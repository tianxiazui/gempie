#!/usr/bin/env node

import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  getHarnessPaths,
  ensureDir,
  readUtf8,
  readJsonSafe,
  readJsonLinesSafe,
  writeJson,
  succeed,
  fail,
} from './harness-lib.mjs';

const { HOME, RUNTIME_DIR, ACTIVE_DIR, ARCHIVE_DIR, TELEMETRY_LOG_PATH } = getHarnessPaths();
const CURSOR_PATH = path.join(RUNTIME_DIR, 'audit-cursor.json');
const REVIEWS_DIR = path.join(RUNTIME_DIR, 'reviews');
const LESSONS_PATH = path.join(RUNTIME_DIR, 'LESSONS-GLOBAL.md');
const DEFAULT_BRAIN_DIR = path.resolve(
  process.env.ANTIGRAVITY_BRAIN_DIR || path.join(HOME, '.gemini', 'antigravity', 'brain')
);

const HARNESS_SIGNAL_RE =
  /(?:harness-auto|handoff\.mjs|codex-worker\.mjs|run-verify\.mjs|verify-gate|rubric-judge|doc-garden|postmortem)/i;
const SELF_AUDIT_MARKER = '[HARNESS_DAILY_AUDIT]';
const FRICTION_RE =
  /(?:\[BeforeTool Guard 拦截\]|Command exited with code [1-9]\d*|CODEX_TOOL_HOST_BROKEN|CODEX_SANDBOX_STALL|CODEX_TIMEOUT|CODEX_INFRA_QUOTA|JUDGE_FAILED|JUDGE_EVIDENCE_INVALID|ARCHIVE_GATE_BLOCKED|SCOPE_OVERLAP|QUEUE_NOT_CONSUMED|VERIFY_EVIDENCE_INVALID|INVALID_PHASE_TRANSITION|STALE_TASK_ATTEMPT)/g;
const FILE_READ_HEADER_RE =
  /^\s*(?:Created At:[^\r\n]*\r?\nCompleted At:[^\r\n]*\r?\n)*Showing lines \d+-\d+ of \d+(?:\r?\n|$)/;
const EVIDENCE_INVALID_RE = /VERIFY_EVIDENCE_INVALID|JUDGE_EVIDENCE_INVALID/g;

function findJsonContainerEnd(content, start) {
  const closers = [];
  let inString = false;

  for (let i = start; i < content.length; i++) {
    const char = content[i];
    if (inString) {
      if (char === '\\') i++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      closers.push('}');
    } else if (char === '[') {
      closers.push(']');
    } else if (char === '}' || char === ']') {
      if (char !== closers.pop()) return -1;
      if (closers.length === 0) return i + 1;
    }
  }
  return -1;
}

function filterExecInspectEvidence(content) {
  if (content.search(EVIDENCE_INVALID_RE) === -1) return content;

  let copiedUntil = 0;
  let filtered = '';

  for (let start = 0; start < content.length; start++) {
    const opener = content[start];
    if (opener !== '{' && opener !== '[') continue;

    const end = findJsonContainerEnd(content, start);
    if (end === -1) continue;
    const block = content.slice(start, end);
    let parsed;
    try {
      parsed = JSON.parse(block);
    } catch {
      continue;
    }
    if (opener === '{' && parsed.action === 'inspect' && parsed.task?.phase === 'EXEC') {
      filtered += content.slice(copiedUntil, start) + block.replace(EVIDENCE_INVALID_RE, ' ');
      copiedUntil = end;
    }
    start = end - 1;
  }

  return filtered + content.slice(copiedUntil);
}

function parseCliArgs(argv) {
  const flags = {};
  const booleanFlags = new Set(['dry-run', 'commit', 'prepare', 'help']);
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const k = token.slice(2, eqIdx);
      const v = token.slice(eqIdx + 1);
      if (booleanFlags.has(k)) {
        const lower = v.trim().toLowerCase();
        flags[k] = lower !== 'false' && lower !== '0' && lower !== '';
      } else {
        flags[k] = v;
      }
      continue;
    }
    const k = token.slice(2);
    if (booleanFlags.has(k)) {
      flags[k] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[k] = next;
      i++;
    } else {
      flags[k] = true;
    }
  }
  return flags;
}

function normalizeText(s, maxLen = 140) {
  const compact = String(s || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (compact.length <= maxLen) return compact;
  return compact.slice(0, maxLen) + '...';
}

function extractUserRequestSnippet(content) {
  const text = String(content || '');
  const m = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return normalizeText(m ? m[1] : text, 120);
}

function normalizeTranscriptPath(filePath) {
  if (typeof filePath !== 'string') return '';

  let normalized = filePath.trim();
  if (normalized.length >= 2 && normalized.startsWith('"') && normalized.endsWith('"')) {
    normalized = normalized.slice(1, -1).replace(/\\"/g, '"').trim();
  }
  return normalized.replace(/[\\/]+/g, '/').toLowerCase();
}

function isHarnessPlanPath(filePath) {
  const norm = normalizeTranscriptPath(filePath);
  return norm.includes('/.gempie/runtime/') || norm.includes('/.gemini/');
}

function analyzeTranscriptFile(transcriptPath, convId, stat, sinceMs = null) {
  const raw = readUtf8(transcriptPath);
  const lines = raw.split(/\r?\n/).filter(Boolean);
  let hasHarnessActivity = false;
  let sawSubagentDelivery = false;
  let sawUserInput = false;
  const userRequests = [];
  const signals = {
    handoff_calls: 0,
    codex_worker_calls: 0,
    run_verify_calls: 0,
    before_tool_denies: 0,
    non_zero_commands: 0,
    codex_infra_errors: 0,
    judge_or_gate_blocks: 0,
    main_agent_read_files: 0,
    main_agent_write_edits: 0,
  };
  const frictionSnippets = [];
  const frictionSeen = new Set();
  const modelsUsed = new Set();
  let lastCreatedAt = null;
  let windowStepCount = 0;

  const pushFriction = (snippet) => {
    const clean = normalizeText(snippet, 160);
    if (!clean || frictionSeen.has(clean) || frictionSnippets.length >= 6) return;
    frictionSeen.add(clean);
    frictionSnippets.push(clean);
  };

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const entryMs = entry.created_at ? Date.parse(entry.created_at) : NaN;
    const inWindow = !(Number.isFinite(sinceMs) && Number.isFinite(entryMs) && entryMs < sinceMs);
    if (inWindow) windowStepCount++;
    if (entry.created_at) {
      lastCreatedAt = entry.created_at;
    }
    if (entry.type === 'USER_INPUT') {
      const isFirstUserInput = !sawUserInput;
      sawUserInput = true;
      if (isFirstUserInput && entry.content) {
        const firstRequest = extractUserRequestSnippet(entry.content);
        if (firstRequest.startsWith(SELF_AUDIT_MARKER)) {
          return { kind: 'self_audit' };
        }
      }
    }
    if (entry.type === 'SYSTEM_MESSAGE' &&
        typeof entry.content === 'string' &&
        /\[Message\][^\n]*\bsender=/.test(entry.content)) {
      sawSubagentDelivery = true;
    }
    // 跳过 SessionStart/SDK 注入的系统引导消息，避免把仅带横幅但从未启用 Harness 的会话误判为命中
    if (entry.type === 'SYSTEM_MESSAGE' || entry.source === 'SYSTEM_SDK') {
      continue;
    }
    if (entry.model && typeof entry.model === 'string') {
      modelsUsed.add(entry.model);
    }
    if (entry.type === 'USER_INPUT' && entry.content) {
      if (HARNESS_SIGNAL_RE.test(String(entry.content))) {
        hasHarnessActivity = true;
      }
      const snippet = extractUserRequestSnippet(entry.content);
      if (snippet && userRequests.length < 3) {
        userRequests.push(snippet);
      }
    }

    if (Array.isArray(entry.tool_calls)) {
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const name = String(tc.name || '');
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        if (name === 'read_file' || name === 'view_file') {
          const target = String(args.Path || args.AbsolutePath || '');
          if (HARNESS_SIGNAL_RE.test(target)) {
            hasHarnessActivity = true;
          }
          if (inWindow && target && !isHarnessPlanPath(target)) {
            signals.main_agent_read_files++;
          }
        } else if (
          name === 'edit_file' ||
          name === 'write_file' ||
          name === 'replace_file_content' ||
          name === 'write_to_file'
        ) {
          const target = String(args.Path || args.TargetFile || '');
          if (inWindow && target && !isHarnessPlanPath(target)) {
            signals.main_agent_write_edits++;
          }
        } else if (name === 'run_command') {
          const cmd = String(args.CommandLine || '');
          if (/\bhandoff\.mjs\b/i.test(cmd)) {
            if (inWindow) signals.handoff_calls++;
            hasHarnessActivity = true;
          }
          if (/\bcodex-worker\.mjs\b/i.test(cmd)) {
            if (inWindow) signals.codex_worker_calls++;
            hasHarnessActivity = true;
          }
          if (/\brun-verify\.mjs\b/i.test(cmd)) {
            if (inWindow) signals.run_verify_calls++;
            hasHarnessActivity = true;
          }
        }
      }
    }

    const content = typeof entry.content === 'string' ? entry.content : '';
    if (content && HARNESS_SIGNAL_RE.test(content)) {
      hasHarnessActivity = true;
    }
    if (inWindow && content) {
      if (entry.type === 'GENERIC' && entry.status !== 'ERROR' &&
          FILE_READ_HEADER_RE.test(content) &&
          !/Command exited with code [1-9]\d*/.test(content) &&
          !/\[BeforeTool Guard 拦截\]/.test(content)) {
        continue;
      }
      const frictionContent = filterExecInspectEvidence(content);
      for (const textLine of frictionContent.split(/\r?\n/)) {
        const matches = textLine.match(FRICTION_RE);
        if (!matches) continue;
        for (const tag of matches) {
          if (tag.includes('BeforeTool')) signals.before_tool_denies++;
          else if (tag.startsWith('Command exited')) signals.non_zero_commands++;
          else if (/CODEX_(?:TOOL_HOST_BROKEN|SANDBOX_STALL|TIMEOUT|INFRA_QUOTA)/.test(tag)) {
            signals.codex_infra_errors++;
          } else {
            signals.judge_or_gate_blocks++;
          }
        }
        pushFriction(textLine);
      }
    }
  }

  if (!sawUserInput && sawSubagentDelivery) {
    return { kind: 'subagent' };
  }
  if (!hasHarnessActivity) {
    return { kind: 'non_harness' };
  }

  return {
    kind: 'matched',
    conversation: {
      conversation_id: convId,
      updated_at: lastCreatedAt || new Date(stat.mtimeMs).toISOString(),
      step_count: lines.length,
      window_step_count: windowStepCount,
      models: Array.from(modelsUsed),
      user_requests: userRequests,
      signals,
      friction_snippets: frictionSnippets,
    },
  };
}

function scanTaskDir(dirPath, statusGroup, cursorTasks, nextCursorTasks, nowMs) {
  if (!fs.existsSync(dirPath)) return { changed: [], staleActive: [] };
  const files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.state.json')).sort();
  const changed = [];
  const staleActive = [];

  for (const file of files) {
    const statePath = path.join(dirPath, file);
    const data = readJsonSafe(statePath, null);
    if (!data || typeof data !== 'object') continue;
    let stat;
    try {
      stat = fs.statSync(statePath);
    } catch {
      continue;
    }
    const taskId = data.task_id || file.replace(/\.state\.json$/, '');
    const updatedAt = data.updated_at || new Date(stat.mtimeMs).toISOString();
    const updatedMs = Date.parse(updatedAt) || stat.mtimeMs;
    const prev = cursorTasks[taskId];

    nextCursorTasks[taskId] = {
      updated_at: updatedAt,
      phase: data.phase || 'PLAN',
      attempt: Number(data.attempt) || 0,
    };

    if (statusGroup === 'active') {
      const ageHours = Math.round(((nowMs - updatedMs) / 3600000) * 10) / 10;
      if (ageHours >= 24) {
        staleActive.push({
          task_id: taskId,
          phase: data.phase || 'PLAN',
          attempt: Number(data.attempt) || 0,
          workspace: data.workspace || '',
          updated_at: updatedAt,
          age_hours: ageHours,
        });
      }
    }

    const isUnchanged =
      prev &&
      prev.updated_at === updatedAt &&
      prev.phase === (data.phase || 'PLAN') &&
      Number(prev.attempt) === (Number(data.attempt) || 0);
    if (isUnchanged) continue;

    changed.push({
      task_id: taskId,
      bucket: statusGroup,
      title: data.title || '',
      workspace: data.workspace || '',
      phase: data.phase || 'PLAN',
      attempt: Number(data.attempt) || 0,
      infra_failures: Number(data.infra_failures) || 0,
      last_infra_error: data.last_infra_error || '',
      route_decision: data.route_decision || 'PENDING',
      last_error_fingerprint: data.last_error_fingerprint || '',
      rejection_reason: data.rejection_reason || '',
      scope_expansions_count: Array.isArray(data.scope_expansions) ? data.scope_expansions.length : 0,
      updated_at: updatedAt,
    });
  }
  return { changed, staleActive };
}

function formatTelemetryUsage({ uncached, cached, output }) {
  const totalInput = uncached + cached;
  return {
    uncached_input_m: Number((uncached / 1_000_000).toFixed(2)),
    cached_input_m: Number((cached / 1_000_000).toFixed(2)),
    output_m: Number((output / 1_000_000).toFixed(2)),
    cache_hit_pct: totalInput > 0 ? Number(((cached / totalInput) * 100).toFixed(1)) : null,
  };
}

function summarizeAuditTelemetry(records, { sinceMs, untilMs, changedTasks }) {
  const totals = { uncached: 0, cached: 0, output: 0 };
  const models = new Map();
  let recordCount = 0;
  let judgeCalls = 0;
  let judgePassCount = 0;

  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    if (typeof record.timestamp !== 'string') continue;
    const ts = Date.parse(record.timestamp);
    if (!Number.isFinite(ts) || ts >= untilMs || (sinceMs !== null && ts < sinceMs)) continue;

    recordCount++;
    if (record.action === 'judge') {
      judgeCalls++;
      if (record.judge_passed === true) judgePassCount++;
    }

    const usage = record.usage ?? {};
    const cached = Number.isFinite(usage.cached_input_tokens) ? Math.max(0, usage.cached_input_tokens) : 0;
    const rawInput = Number.isFinite(usage.input_tokens) ? Math.max(0, usage.input_tokens) : 0;
    const uncached = Number.isFinite(usage.uncached_input_tokens)
      ? Math.max(0, usage.uncached_input_tokens)
      : Math.max(0, rawInput - cached);
    const output = Number.isFinite(usage.output_tokens) ? Math.max(0, usage.output_tokens) : 0;

    const model = record.model || 'default';
    if (!models.has(model)) {
      models.set(model, { model, calls: 0, uncached: 0, cached: 0, output: 0 });
    }
    const group = models.get(model);
    group.calls++;
    for (const target of [totals, group]) {
      target.uncached += uncached;
      target.cached += cached;
      target.output += output;
    }
  }

  const attempts = changedTasks.map((task) => task.attempt)
    .filter((attempt) => Number.isFinite(attempt) && attempt > 0);
  const byModel = [...models.values()]
    .sort((a, b) => b.calls - a.calls || String(a.model).localeCompare(String(b.model)))
    .map((group) => ({ model: group.model, calls: group.calls, ...formatTelemetryUsage(group) }));

  return {
    record_count: recordCount,
    worker_calls: recordCount - judgeCalls,
    judge_calls: judgeCalls,
    judge_pass_count: judgePassCount,
    judge_pass_rate_pct: judgeCalls > 0 ? Number(((judgePassCount / judgeCalls) * 100).toFixed(1)) : null,
    avg_attempts: attempts.length > 0
      ? Number((attempts.reduce((sum, attempt) => sum + attempt, 0) / attempts.length).toFixed(1))
      : null,
    uncached_input_tokens: totals.uncached,
    cached_input_tokens: totals.cached,
    output_tokens: totals.output,
    ...formatTelemetryUsage(totals),
    by_model: byModel,
  };
}

function saveCursor(value) {
  const tmp = `${CURSOR_PATH}.${randomUUID()}.tmp`;
  try {
    writeJson(tmp, value);
    fs.renameSync(tmp, CURSOR_PATH);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function main() {
  const flags = parseCliArgs(process.argv);
  if (flags.help) {
    succeed({
      usage:
        'node audit-digest.mjs [--brain-dir <dir>] [--max-sessions <n>] [--prepare | --ack <batch_id> | --commit | --dry-run]',
    });
    return;
  }

  const brainDir =
    typeof flags['brain-dir'] === 'string' && flags['brain-dir'].trim()
      ? path.resolve(flags['brain-dir'].trim())
      : DEFAULT_BRAIN_DIR;
  const rawMaxSessions = flags['max-sessions'] ?? '20';
  const maxSessions = Number(rawMaxSessions);
  if (!/^\d+$/.test(rawMaxSessions) || !Number.isSafeInteger(maxSessions) || maxSessions < 1) {
    throw new Error('--max-sessions 必须为安全整数范围内的正整数');
  }
  const shouldCommit = Boolean(flags.commit) && !Boolean(flags['dry-run']);
  if ((flags.prepare && (flags.commit || flags.ack || flags['dry-run'])) ||
      (flags.ack && (flags.commit || flags['dry-run'] || typeof flags.ack !== 'string'))) {
    throw new Error('巡检准备、确认与直接提交模式必须单独调用');
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cursor = fs.existsSync(CURSOR_PATH) ? JSON.parse(readUtf8(CURSOR_PATH)) : {
    last_run_at: null,
    conversations: {},
    tasks: {},
  };
  const cursorGeneration = createHash('sha256').update(JSON.stringify(cursor)).digest('hex');
  const pendingFile = path.join(RUNTIME_DIR, `audit-pending-${cursorGeneration}.json`);
  if (flags.ack) {
    if (cursor.batch_id === flags.ack) return succeed({ action: 'ack', committed: true, batch_id: flags.ack });
    const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
    if (pending.digest.batch_id !== flags.ack) throw new Error('巡检批次不匹配');
    const report = readUtf8(pending.digest.report_path);
    if (!report.includes(`<!-- audit-batch ${flags.ack} -->`) || !report.replace(`<!-- audit-batch ${flags.ack} -->`, '').trim()) {
      throw new Error('巡检报告缺少批次标记或正文');
    }
    saveCursor(pending.cursor);
    fs.rmSync(pendingFile, { force: true });
    return succeed({ action: 'ack', committed: true, batch_id: flags.ack });
  }
  if ((flags.prepare || shouldCommit) && fs.existsSync(pendingFile)) {
    if (shouldCommit) throw new Error('存在待确认巡检批次，禁止 --commit，请先使用 --ack <batch_id> 确认');
    return succeed(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).digest);
  }
  const previousRunMs = Date.parse(cursor.last_run_at);
  const sinceMs = cursor.last_run_at && Number.isFinite(previousRunMs) ? previousRunMs : null;
  const prevConvs = cursor.conversations && typeof cursor.conversations === 'object' ? cursor.conversations : {};
  const prevTasks = cursor.tasks && typeof cursor.tasks === 'object' ? cursor.tasks : {};

  const nextConvs = { ...prevConvs };
  const nextTasks = { ...prevTasks };

  let scannedDirs = 0;
  let skippedUnchangedDirs = 0;
  let skippedNonHarnessDirs = 0;
  let skippedSubagentDirs = 0;
  let skippedSelfAuditDirs = 0;
  const matchedConversations = [];

  if (fs.existsSync(brainDir)) {
    const dirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const candidates = [];
    for (const d of dirs) {
      scannedDirs++;
      const tPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(tPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const mtimeMs = Math.round(stat.mtimeMs);
      const prev = prevConvs[d.name];
      if (prev && Number(prev.mtime_ms) === mtimeMs && Number(prev.size) === stat.size) {
        skippedUnchangedDirs++;
        continue;
      }
      candidates.push({ convId: d.name, tPath, stat, mtimeMs });
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // 首轮延后的 null 表示从头统计，后续轮次必须保留这个起点。
    const windowStart = (prev) => prev?.deferred_since_ms === null ? null : sinceMs;
    for (const cand of candidates.slice(0, maxSessions)) {
      const prev = prevConvs[cand.convId];
      const convSinceMs = prev?.analyzed_until_ms ?? prev?.deferred_since_ms ?? windowStart(prev);
      const parsed = analyzeTranscriptFile(cand.tPath, cand.convId, cand.stat, convSinceMs);
      nextConvs[cand.convId] = {
        mtime_ms: cand.mtimeMs,
        size: cand.stat.size,
        kind: parsed.kind,
        analyzed_until_ms: nowMs,
      };
      if (parsed.kind === 'matched') {
        matchedConversations.push(parsed.conversation);
      } else if (parsed.kind === 'subagent') {
        skippedSubagentDirs++;
      } else if (parsed.kind === 'self_audit') {
        skippedSelfAuditDirs++;
      } else {
        skippedNonHarnessDirs++;
      }
    }
    for (const cand of candidates.slice(maxSessions)) {
      const prev = prevConvs[cand.convId];
      nextConvs[cand.convId] = {
        mtime_ms: prev?.mtime_ms ?? 0,
        size: prev?.size ?? 0,
        kind: prev?.kind ?? 'deferred',
        ...(prev?.analyzed_until_ms != null ? { analyzed_until_ms: prev.analyzed_until_ms } : {}),
        deferred_since_ms: prev?.deferred_since_ms ?? prev?.analyzed_until_ms ?? windowStart(prev),
      };
    }
  }

  const activeScan = scanTaskDir(ACTIVE_DIR, 'active', prevTasks, nextTasks, nowMs);
  const archiveScan = scanTaskDir(ARCHIVE_DIR, 'archive', prevTasks, nextTasks, nowMs);
  const changedTasks = [...activeScan.changed, ...archiveScan.changed].sort((a, b) =>
    String(b.updated_at).localeCompare(String(a.updated_at))
  );
  const staleActiveTasks = activeScan.staleActive;
  const hasUpdates = matchedConversations.length > 0 || changedTasks.length > 0;
  const telemetrySummary = summarizeAuditTelemetry(readJsonLinesSafe(TELEMETRY_LOG_PATH), {
    sinceMs, untilMs: nowMs, changedTasks,
  });

  const nextCursor = { ...cursor, last_run_at: nowIso, conversations: nextConvs, tasks: nextTasks };
  if (shouldCommit || (flags.prepare && !hasUpdates)) saveCursor(nextCursor);
  const digest = {
    action: 'audit-digest',
    has_updates: hasUpdates,
    recommended_status: hasUpdates ? 'REVIEW_NEEDED' : 'NO_CHANGE',
    committed: shouldCommit,
    cursor_path: CURSOR_PATH,
    reviews_dir: REVIEWS_DIR,
    lessons_path: LESSONS_PATH,
    brain_dir: brainDir,
    window: {
      previous_run_at: cursor.last_run_at || null,
      current_run_at: nowIso,
    },
    summary_counts: {
      scanned_brain_dirs: scannedDirs,
      skipped_unchanged_dirs: skippedUnchangedDirs,
      skipped_non_harness_dirs: skippedNonHarnessDirs,
      skipped_subagent_dirs: skippedSubagentDirs,
      skipped_self_audit_dirs: skippedSelfAuditDirs,
      matched_conversations: matchedConversations.length,
      changed_tasks: changedTasks.length,
      stale_active_tasks: staleActiveTasks.length,
    },
    telemetry_summary: telemetrySummary,
    matched_conversations: matchedConversations,
    changed_tasks: changedTasks,
    stale_active_tasks: staleActiveTasks,
  };
  if (flags.prepare && hasUpdates) {
    const batchId = randomUUID();
    digest.batch_id = batchId;
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(nowMs).replaceAll('-', '');
    digest.report_path = path.join(REVIEWS_DIR, `reform-${day}-${batchId}.md`);
    ensureDir(RUNTIME_DIR);
    const tmp = `${pendingFile}.${batchId}.tmp`;
    try {
      writeJson(tmp, { digest, cursor: { ...nextCursor, batch_id: batchId } });
      try { fs.linkSync(tmp, pendingFile); } catch (err) { if (err.code !== 'EEXIST') throw err; }
      return succeed(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).digest);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  succeed(digest);
}

try {
  main();
} catch (err) {
  fail('AUDIT_DIGEST_FAILED', err && err.message ? err.message : String(err), {}, 1);
}

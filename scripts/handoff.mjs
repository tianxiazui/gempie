#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_TASK_ATTEMPTS,
  judgeBudgetId,
  createTaskAttempt,
  captureSnapshot,
  loadWorkspaceDefaultIgnores,
  sha256File,
  getHarnessPaths,
  ensureDir,
  isExistingFile,
  readUtf8,
  writeUtf8,
  readJsonSafe,
  writeJson,
  fail,
  succeed,
  parseCliArgs as parseCliArgsLib,
  formatCompactTimestamp,
  resolveDisplayDir,
  normalizeDirKey,
  normalizeRelPath,
  normalizeWorkspaceScopeEntry,
  extractScopeEntries,
  loadIndex as loadIndexFile,
  saveIndex as saveIndexFile,
  scanActiveTasks as scanActiveTasksDir,
  resolveTaskCore as resolveTaskCoreLib,
  collectAcceptanceGate as collectAcceptanceGateLib,
  inspectTaskCore as inspectTaskCoreShared,
  decodeVerifyLogBuffer as decodeVerifyLogBufferShared,
  isSensitiveReviewPath,
  withKernelLock,
  workerPipePrefix,
  resolveKernelLockEndpoint,
} from './harness-lib.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KIT_ROOT = path.resolve(__dirname, '..');
const { CONTROL_ROOT, RUNTIME_DIR, PLANS_DIR, ACTIVE_DIR, ARCHIVE_DIR, LOGS_DIR, INDEX_PATH } = getHarnessPaths();
const VALID_PHASES = new Set(['PLAN', 'FIX_REQUIRED', 'EXEC', 'READY_FOR_ACCEPT', 'BLOCKED', 'ACCEPTED']);
const VALID_ROUTES = new Set(['PENDING', 'PASS', 'IMPL_FIX', 'ARCH_MISMATCH', 'EVIDENCE_ONLY']);
const VALID_TEMPLATES = new Set(['impl', 'bugfix', 'research']);
const STALE_EMPTY_PLAN_MS = 10 * 60 * 1000;

function parseCliArgs(argv) {
  return parseCliArgsLib(argv, { booleanFlags: new Set(['inc-attempt', 'json']), defaultCommand: '' });
}

function toSlug(text, fallback = 'task') {
  const cleaned = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned ? cleaned.slice(0, 48) : fallback;
}

function parseScopeArg(scopeRaw, workspaceDir = '') {
  if (!scopeRaw || typeof scopeRaw !== 'string') return [];
  const seen = new Set(), entries = [];
  for (const s of scopeRaw.split(/[,;]+/)) {
    const v = normalizeWorkspaceScopeEntry(s.trim(), workspaceDir);
    if (!v) continue;
    const key = process.platform === 'win32' ? v.toLowerCase() : v;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(v);
  }
  return entries;
}

const loadIndex = () => loadIndexFile(INDEX_PATH);
const saveIndex = (index) => saveIndexFile(INDEX_PATH, index);
const withIndexLock = (fn) => withKernelLock(`${INDEX_PATH}.lock`, fn);
const scanActiveTasks = () => { ensureDir(ACTIVE_DIR); return scanActiveTasksDir(ACTIVE_DIR, LOGS_DIR); };
const summarizeTask = (task) => { if (!task) return null; const { _updatedMs, ...rest } = task; return rest; };

function resolveTask(flags, defaultRole = 'exec') {
  const role = typeof flags.role === 'string' ? flags.role : defaultRole;
  const res = resolveTaskCoreLib({ task: flags.task, dir: flags.dir, role, paths: getHarnessPaths(), kitRoot: KIT_ROOT });
  if (!res.ok) fail(res.code, res.message, res.candidates ? { candidates: res.candidates } : {}, res.exitCode || 1);
  return res;
}

function buildPlanSkeleton({ taskId, title, workspace, scope, template = 'impl' }) {
  const tpl = VALID_TEMPLATES.has(String(template || '').toLowerCase()) ? String(template).toLowerCase() : 'impl';
  const scopeLines = scope.length ? scope.map((s) => `- \`${s}\``).join('\n') : '- 待只读探查后补充精确文件范围';
  const header = [`# ${title}`, '', `- **交接单 ID**: \`${taskId}\``, `- **任务模板**: \`${tpl}\``, `- **目标目录**: \`${workspace}\``, ''];
  if (tpl === 'bugfix') {
    return [...header, '## 故障现象与复现', '- **观察到的缺陷**: 待补充', '- **期望行为**: 待补充', '', '## Scope', scopeLines, '', '## 修复方案与验证', '- 待补充', ''].join('\n');
  }
  if (tpl === 'research') {
    return [...header, '## 探查问题与目标', `- **目标**: ${title || '待补充'}`, '', '## 只读检索范围 (Scope)', scopeLines, '', '## 关键锚点结论 (<=30行)', '- 待补充', ''].join('\n');
  }
  return [...header, '## 目标', `- ${title || '待补充'}`, '', '## Scope', scopeLines, '', '## 验收标准', '- 完成全部验证与代码审查', ''].join('\n');
}

function pruneSupersededWorkspaceTasks(workspaceKey, nextTaskId, now) {
  const cleanedStalePlans = [], supersededBlockedTasks = [], supersededTasks = [];
  const nowMs = Date.parse(now) || Date.now();
  const staleCutoffMs = nowMs - STALE_EMPTY_PLAN_MS;
  for (const item of scanActiveTasks()) {
    if (item.workspace_key !== workspaceKey || item.task_id === nextTaskId) continue;
    const oldStatePath = path.join(ACTIVE_DIR, `${item.task_id}.state.json`);
    const oldPlanPath = path.join(ACTIVE_DIR, `${item.task_id}.md`);
    let updatedMs = Date.parse(item.updated_at || item.created_at || '');
    if (!Number.isFinite(updatedMs)) { try { updatedMs = fs.statSync(oldStatePath).mtimeMs; } catch { updatedMs = nowMs; } }
    if (item.phase === 'PLAN' && Number(item.attempt || 0) === 0) {
      if (updatedMs > staleCutoffMs) continue;
      const state = readJsonSafe(oldStatePath);
      if (!state?.skeleton_sha256 || !isExistingFile(oldPlanPath) || sha256File(oldPlanPath) !== state.skeleton_sha256 || fs.statSync(oldPlanPath).mtimeMs > staleCutoffMs) continue;
      cleanedStalePlans.push(item.task_id);
    }
    const superseded = item.phase === 'BLOCKED' || item.phase === 'FIX_REQUIRED' || item.phase === 'READY_FOR_ACCEPT'
      || (item.phase === 'EXEC' && (Number(item.attempt || 0) >= MAX_TASK_ATTEMPTS || updatedMs <= staleCutoffMs));
    if (superseded || cleanedStalePlans.includes(item.task_id)) {
      ensureDir(ARCHIVE_DIR);
      const rawState = readJsonSafe(oldStatePath, null);
      if (rawState && typeof rawState === 'object') {
        Object.assign(rawState, { phase: 'SUPERSEDED', superseded_by: nextTaskId, superseded_at: now, updated_at: now });
        writeJson(path.join(ARCHIVE_DIR, `${item.task_id}.state.json`), rawState);
      }
      try { if (fs.existsSync(oldStatePath)) fs.unlinkSync(oldStatePath); } catch {}
      if (fs.existsSync(oldPlanPath)) moveFileSafe(oldPlanPath, path.join(ARCHIVE_DIR, `${item.task_id}.md`));
      cleanupTaskDerivedArtifacts(item.task_id);
      if (item.phase === 'BLOCKED') supersededBlockedTasks.push(item.task_id);
      if (superseded) supersededTasks.push(item.task_id);
    }
  }
  return { cleanedStalePlans, supersededBlockedTasks, supersededTasks };
}

function moveFileSafe(src, dst) {
  ensureDir(path.dirname(dst));
  try { fs.renameSync(src, dst); }
  catch { fs.copyFileSync(src, dst); try { fs.unlinkSync(src); } catch {} }
}

async function cmdInit(flags) {
  const rawDir = flags.dir;
  if (!rawDir || typeof rawDir !== 'string') fail('MISSING_DIR', 'init 命令必须提供 --dir <目标目录>（可选：--plan-file <file> --title <text> --parent-task <id>；不支持 --workspace）。');
  if (!fs.existsSync(rawDir)) fail('DIR_NOT_FOUND', `目标目录不存在: ${rawDir}`);
  if (!fs.statSync(rawDir).isDirectory()) fail('NOT_A_DIRECTORY', `指定路径不是目录: ${rawDir}`);
  const workspace = resolveDisplayDir(rawDir);
  const workspaceKey = normalizeDirKey(workspace);
  const dirSlug = toSlug(path.basename(workspace), 'proj');
  const suffixSlug = flags.slug ? toSlug(flags.slug, formatCompactTimestamp()) : formatCompactTimestamp();
  ensureDir(ACTIVE_DIR); ensureDir(LOGS_DIR);
  let taskId = `${dirSlug}-${suffixSlug}`, seq = 2;
  while (fs.existsSync(path.join(ACTIVE_DIR, `${taskId}.state.json`)) || fs.existsSync(path.join(ACTIVE_DIR, `${taskId}.md`)) ||
    fs.existsSync(path.join(ARCHIVE_DIR, `${taskId}.state.json`)) || fs.existsSync(path.join(LOGS_DIR, `${taskId}-baseline.json`))) {
    taskId = `${dirSlug}-${suffixSlug}-${seq++}`;
  }
  const title = (typeof flags.title === 'string' && flags.title.trim()) || `${path.basename(workspace)} 自动交接任务`;
  const planFile = typeof flags['plan-file'] === 'string' ? path.resolve(flags['plan-file']) : '';
  let planContent = '';
  if (planFile) {
    if (!fs.existsSync(planFile)) fail('PLAN_FILE_NOT_FOUND', `Plan 文件不存在: ${planFile}`);
    planContent = readUtf8(planFile);
  }
  const hasExplicitScope = Object.prototype.hasOwnProperty.call(flags, 'scope');
  if (hasExplicitScope && (typeof flags.scope !== 'string' || !flags.scope.trim())) {
    fail('INVALID_SCOPE', '显式指定的 --scope 不能为空或缺少值。', {}, 2);
  }
  const rawScopeText = hasExplicitScope ? flags.scope : (planContent ? extractScopeEntries(planContent, workspace).join(',') : '');
  const scope = parseScopeArg(rawScopeText, workspace);
  if (hasExplicitScope && scope.length === 0) {
    fail('INVALID_SCOPE', '显式指定的 --scope 未包含任何工作区内有效路径。', {}, 2);
  }
  const workspaceDefaultIgnores = loadWorkspaceDefaultIgnores(workspaceKey);
  const ignorePaths = parseScopeArg(flags.ignore, workspace);
  const template = VALID_TEMPLATES.has(String(flags.template || '').toLowerCase()) ? String(flags.template).toLowerCase() : 'impl';
  const now = new Date().toISOString();
  const planPath = path.join(ACTIVE_DIR, `${taskId}.md`);
  const statePath = path.join(ACTIVE_DIR, `${taskId}.state.json`);
  const verifyLogPath = path.join(LOGS_DIR, `${taskId}-verify.log`);
  const judgeReportPath = path.join(LOGS_DIR, `${taskId}-judge.md`);
  const baselinePath = path.join(LOGS_DIR, `${taskId}-baseline.json`);
  const workerSummaryPath = path.join(LOGS_DIR, `${taskId}-worker-summary.md`);
  const rawMode = typeof flags.mode === 'string' ? flags.mode.trim().toLowerCase() : '';
  if (rawMode && rawMode !== 'exec' && rawMode !== 'queue') fail('INVALID_EXECUTION_MODE', `不支持的 --mode 参数: ${flags.mode}`);
  const codexThreadId = typeof flags.thread === 'string' ? flags.thread.trim() : '';
  const executionMode = rawMode || (codexThreadId ? 'queue' : 'exec');
  const candidates = scanActiveTasks().filter(item => item.workspace_key === workspaceKey);
  let parent;
  if (flags['parent-task'] !== undefined) {
    parent = candidates.find(item => item.task_id === flags['parent-task']);
    if (!parent) fail('INVALID_PARENT_TASK', '接力任务必须指定同工作区的有效活动任务单。', {}, 2);
  } else {
    const family = id => id.replace(/-v\d+(?:-\d+)?$/, '');
    parent = candidates.find(item => family(taskId) === family(item.task_id) && /-v\d+(?:-\d+)?$/.test(taskId));
  }
  const lineage = parent ? { parent_task_id: parent.task_id, judge_budget_id: judgeBudgetId(parent) } : {};

  const snapshot = captureSnapshot(workspace, { ignorePaths, workspaceDefaultIgnores, scope, retainReviewText: true });
  writeJson(baselinePath, { task_id: taskId, workspace, workspace_key: workspaceKey, ...snapshot });
  const stateData = {
    ...lineage,
    task_id: taskId, title, template, workspace, workspace_key: workspaceKey,
    phase: 'PLAN', attempt: 0, attempt_started_at: null, route_decision: 'PENDING',
    same_attempt_impl_fix_count: 0, same_attempt_impl_fix_token: '',
    last_error_fingerprint: '', codex_thread_id: codexThreadId, execution_mode: executionMode,
    last_turn_id: '', last_worker_session: null, scope, ignore_paths: ignorePaths,
    workspace_default_ignores: workspaceDefaultIgnores, created_at: now, updated_at: now,
    artifacts: { plan: planPath, verify_log: verifyLogPath, judge_report: judgeReportPath, baseline: baselinePath, worker_summary: workerSummaryPath },
  };
  let initialPlan = planFile ? planContent : buildPlanSkeleton({ taskId, title, workspace, scope, template });
  if (planFile && scope.length) initialPlan = updatePlanScopeSection(initialPlan, scope, '', now, workspace, true);
  writeUtf8(planPath, initialPlan);
  if (!planFile) stateData.skeleton_sha256 = sha256File(planPath);
  writeJson(statePath, stateData);
  const { cleanedStalePlans, supersededBlockedTasks, supersededTasks } = pruneSupersededWorkspaceTasks(workspaceKey, taskId, now);
  await withIndexLock(() => {
    const index = loadIndex(); index.latestTaskId = taskId; index.byWorkspace[workspaceKey] = taskId; saveIndex(index);
  });
  succeed({
    ...lineage,
    action: 'init', task_id: taskId, title, template, workspace, workspace_key: workspaceKey, phase: 'PLAN',
    codex_thread_id: codexThreadId, execution_mode: executionMode,
    ignore_paths: [...new Set([...workspaceDefaultIgnores, ...ignorePaths])],
    plan_path: planPath, state_path: statePath, verify_log_path: verifyLogPath,
    judge_report_path: judgeReportPath, baseline_path: baselinePath, worker_summary_path: workerSummaryPath,
    cleaned_stale_plans: cleanedStalePlans, superseded_blocked_tasks: supersededBlockedTasks, superseded_tasks: supersededTasks,
    file_count: snapshot.file_count, truncated: snapshot.truncated, leaked_harness_files: snapshot.leaked_harness_files,
  });
}

function cmdResolve(flags) {
  const res = resolveTask(flags, 'exec');
  succeed({ action: 'resolve', matched_by: res.matched_by, task: summarizeTask(res.task) });
}

export async function updateTaskStatus(flags) {
  const res = resolveTask(flags, 'exec');
  const task = res.task;
  const stateLockPath = path.join(LOGS_DIR, `${task.task_id}.state.lock`);
  return await withKernelLock(stateLockPath, async () => {
  const rawState = readJsonSafe(task.state_path, null);
  if (!rawState || typeof rawState !== 'object') fail('STATE_READ_FAILED', `状态文件不存在或损坏: ${task.state_path}`, { task_id: task.task_id });
  if ((flags['expected-token'] !== undefined && rawState.execution_token !== flags['expected-token']) ||
      (flags['expected-phase'] !== undefined && rawState.phase !== flags['expected-phase'])) {
    throw Object.assign(new Error('任务执行令牌或阶段已变更，拒绝过期写入。'), {
      workflowCode: 'STALE_TASK_ATTEMPT',
      exitCode: 2,
      details: {
        expected_token: flags['expected-token'] || '', actual_token: rawState.execution_token || '',
        expected_phase: flags['expected-phase'] || '', actual_phase: rawState.phase,
      },
    });
  }
  const now = new Date().toISOString();
  const previousPhase = rawState.phase || 'PLAN';
  const previousAttempt = Number(rawState.attempt) || 0;
  if (typeof flags.phase === 'string' && flags.phase.trim()) {
    const nextPhase = flags.phase.trim();
    if (!VALID_PHASES.has(nextPhase)) fail('INVALID_PHASE', `不支持的交接阶段: ${nextPhase}`);
    if (nextPhase === 'ACCEPTED') fail('INVALID_PHASE_TRANSITION', 'ACCEPTED 只能由通过归档门禁的 archive 命令写入。');
    rawState.phase = nextPhase;
  }
  if (typeof flags.route === 'string' && flags.route.trim()) {
    const nextRoute = flags.route.trim();
    if (!VALID_ROUTES.has(nextRoute)) fail('INVALID_ROUTE', `不支持的裁判路由: ${nextRoute}`);
    rawState.route_decision = nextRoute;
  }
  if (flags.attempt !== undefined && flags.attempt !== true) {
    const s = String(flags.attempt).trim();
    if (!/^\d+$/.test(s)) fail('INVALID_ATTEMPT', `不支持的 --attempt 参数: ${flags.attempt}`);
    rawState.attempt = Number.parseInt(s, 10);
  } else if (flags['inc-attempt'] || (rawState.phase === 'EXEC' && previousPhase !== 'EXEC')) {
    rawState.attempt = previousAttempt + 1;
  }
  const nextAttempt = Number(rawState.attempt) || 0;
  if (nextAttempt < previousAttempt) fail('INVALID_ATTEMPT', '交接轮次不能通过 status 回退。');
  if (nextAttempt > previousAttempt && nextAttempt > MAX_TASK_ATTEMPTS) fail('TASK_ATTEMPT_LIMIT', `任务最多执行 ${MAX_TASK_ATTEMPTS} 轮。`, { attempt: previousAttempt }, 2);
  if (rawState.phase === 'READY_FOR_ACCEPT' && (flags.phase || nextAttempt !== previousAttempt)) {
    if (previousPhase !== 'EXEC' || nextAttempt !== previousAttempt) fail('INVALID_PHASE_TRANSITION', 'READY_FOR_ACCEPT 只能在 EXEC 当前轮次内进入。');
    const gate = collectAcceptanceGateLib({ ...task, attempt_started_at: rawState.attempt_started_at }, { includeGit: false });
    const { _meta: vm, ...verify } = gate.verify;
    const { _meta: jm, ...judge } = gate.judge;
    if (!verify.valid || !judge.valid || !gate.revision || vm.revision !== gate.revision || jm.revision !== gate.revision) {
      fail('READY_EVIDENCE_INVALID', '进入就绪态前必须提供本轮新鲜且通过的验证日志与裁判报告。', { verify, judge }, 2);
    }
  }
  if (nextAttempt !== previousAttempt || (rawState.phase === 'EXEC' && (previousPhase !== 'EXEC' || !rawState.attempt_started_at))) {
    const { artifacts, ...attemptState } = createTaskAttempt(task.task_id, nextAttempt, now);
    Object.assign(rawState, attemptState);
    rawState.same_attempt_impl_fix_count = 0;
    rawState.same_attempt_impl_fix_token = attemptState.execution_token || '';
    rawState.artifacts = { ...rawState.artifacts, ...artifacts };
  }
  if (typeof flags.fingerprint === 'string') rawState.last_error_fingerprint = flags.fingerprint;
  let pendingPlanScope = null;
  if (Object.prototype.hasOwnProperty.call(flags, 'scope')) {
    if (typeof flags.scope !== 'string' || !flags.scope.trim()) {
      fail('INVALID_SCOPE', '显式指定的 --scope 不能为空或缺少值。', {}, 2);
    }
    const nextScope = parseScopeArg(flags.scope, task.workspace);
    if (nextScope.length === 0) fail('INVALID_SCOPE', '显式指定的 --scope 未包含任何工作区内有效路径。', {}, 2);
    rawState.scope = nextScope;
    pendingPlanScope = nextScope;
  }
  if (typeof flags.note === 'string' && flags.note.trim()) rawState.note = flags.note.trim();
  if (typeof flags['infra-error'] === 'string' && flags['infra-error'].trim()) {
    rawState.infra_failures = (Number(rawState.infra_failures) || 0) + 1;
    rawState.last_infra_error = flags['infra-error'].trim();
  }
  if (typeof flags.thread === 'string' && flags.thread.trim()) rawState.codex_thread_id = flags.thread.trim();
  if (typeof flags.mode === 'string' && flags.mode.trim()) {
    const m = flags.mode.trim().toLowerCase();
    if (m !== 'exec' && m !== 'queue') fail('INVALID_EXECUTION_MODE', `不支持的 --mode 参数: ${flags.mode}`);
    rawState.execution_mode = m;
  }
  if (typeof flags['turn-id'] === 'string' && flags['turn-id'].trim()) rawState.last_turn_id = flags['turn-id'].trim();
  if (typeof flags['worker-thread'] === 'string' && flags['worker-thread'].trim()) {
    rawState.last_worker_session = {
      thread_id: flags['worker-thread'].trim(),
      agent: typeof flags['worker-agent'] === 'string' ? flags['worker-agent'] : null,
      model: typeof flags['worker-model'] === 'string' ? flags['worker-model'] : null,
      effort: typeof flags['worker-effort'] === 'string' ? flags['worker-effort'] : null,
      updated_at: now,
    };
  }
  rawState.updated_at = now;
  writeJson(task.state_path, rawState);
  if (pendingPlanScope && isExistingFile(task.plan_path)) {
    writeUtf8(task.plan_path, updatePlanScopeSection(readUtf8(task.plan_path), pendingPlanScope, '', now, task.workspace, true));
  }
  await withIndexLock(() => {
    const index = loadIndex(); index.latestTaskId = task.task_id;
    if (task.workspace_key) index.byWorkspace[task.workspace_key] = task.task_id;
    saveIndex(index);
  });
  return {
    action: 'status', task_id: task.task_id, phase: rawState.phase, attempt: rawState.attempt,
    execution_token: rawState.execution_token || '', attempt_started_at: rawState.attempt_started_at || '',
    route_decision: rawState.route_decision, last_error_fingerprint: rawState.last_error_fingerprint || '',
    codex_thread_id: rawState.codex_thread_id || '', execution_mode: rawState.execution_mode || 'exec',
    last_turn_id: rawState.last_turn_id || '', last_worker_session: rawState.last_worker_session ?? null,
    updated_at: now, state_path: task.state_path,
    verify_log_path: rawState.artifacts?.verify_log || task.verify_log_path,
    judge_report_path: rawState.artifacts?.judge_report || task.judge_report_path,
  };
  });
}

function cmdInspect(flags) {
  const res = inspectTaskCoreShared({ task: flags.task, dir: flags.dir, role: typeof flags.role === 'string' ? flags.role : 'accept', paths: getHarnessPaths(), kitRoot: KIT_ROOT });
  if (!res.ok) fail(res.code, res.message, res.candidates ? { candidates: res.candidates } : {}, res.exitCode || 1);
  let tail = '';
  try {
    if (res.task.worker_summary_path && fs.existsSync(res.task.worker_summary_path)) {
      const t = readUtf8(res.task.worker_summary_path);
      tail = t.length > 4000 ? t.slice(-4000) : t;
    }
  } catch {}
  succeed({ ...res, task: summarizeTask(res.task), worker_summary: tail });
}

function updatePlanScopeSection(planText, addedEntries, reason, now, workspaceDir = '', replaceScope = false) {
  const lines = String(planText || '').split(/\r?\n/);
  const existingKeys = new Set();
  const idx = lines.findIndex((line) => /^##\s+Scope(?:\s|$|[（(])/i.test(line));
  if (idx !== -1) {
    let nextIdx = lines.length;
    for (let i = idx + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i])) { nextIdx = i; break; }
    const normalizedBullets = [];
    if (!replaceScope) {
      for (let i = idx + 1; i < nextIdx; i++) {
        const line = lines[i];
        const extracted = extractScopeEntries(`## Scope\n${line}`, workspaceDir);
        if (extracted.length > 0) {
          for (const item of extracted) {
            const k = process.platform === 'win32' ? item.toLowerCase() : item;
            if (!existingKeys.has(k)) { existingKeys.add(k); normalizedBullets.push(`- \`${item}\``); }
          }
        } else if (line.trim() !== '') {
          normalizedBullets.push(line);
        }
      }
    }
    for (const entry of addedEntries) {
      const norm = normalizeWorkspaceScopeEntry(entry, workspaceDir);
      if (!norm) continue;
      const k = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (!existingKeys.has(k)) { existingKeys.add(k); normalizedBullets.push(`- \`${norm}\``); }
    }
    lines.splice(idx + 1, nextIdx - (idx + 1), ...normalizedBullets);
  } else if (addedEntries.length > 0) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
    const bullets = [];
    for (const entry of addedEntries) {
      const norm = normalizeWorkspaceScopeEntry(entry, workspaceDir);
      if (!norm) continue;
      const k = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (!existingKeys.has(k)) { existingKeys.add(k); bullets.push(`- \`${norm}\``); }
    }
    lines.push('## Scope', ...bullets);
  }
  let updated = lines.join('\n').replace(/\s*$/, '') + '\n';
  if (reason) {
    const disp = addedEntries.length > 0 ? addedEntries.map((e) => `\`${e}\``).join(', ') : '(无新增，原 Scope 已覆盖)';
    updated += `\n## Scope 扩展记录 (${now})\n- 新增范围: ${disp}\n- 扩展原因: ${reason}\n`;
  }
  return updated;
}

export async function scopeAddCore({ task, dir, add, reason = '' } = {}) {
  const res = resolveTaskCoreLib({ task, dir, role: 'accept', paths: getHarnessPaths(), kitRoot: KIT_ROOT });
  if (!res.ok) return { ok: false, code: res.code, message: res.message, exit_code: res.exitCode || 1 };
  const t = res.task;
  return await withKernelLock(path.join(LOGS_DIR, `${t.task_id}.state.lock`), async () => {
  const candidateAdd = parseScopeArg(add, t.workspace);
  if (!candidateAdd.length) return { ok: false, code: 'MISSING_ADD_SCOPE', message: 'scope-add 命令必须提供 --add <新增相对路径逗号列表>。', exit_code: 1 };
  const now = new Date().toISOString();
  const rawState = readJsonSafe(t.state_path, null);
  if (!rawState || typeof rawState !== 'object') return { ok: false, code: 'STATE_READ_FAILED', message: `状态文件不存在或损坏: ${t.state_path}`, exit_code: 1 };
  let existingPlan = fs.existsSync(t.plan_path) ? readUtf8(t.plan_path) : `# ${t.title || t.task_id}\n`;
  if (typeof t.title === 'string' && t.title.trim()) {
    existingPlan = existingPlan
      .replace(/^## 目标\r?\n- 待补充$/m, () => `## 目标\n- ${t.title}`)
      .replace(/^- \*\*目标\*\*: 待补充$/m, () => `- **目标**: ${t.title}`);
  }
  const baseScope = Array.isArray(rawState.scope) && rawState.scope.length
    ? rawState.scope.map((s) => normalizeWorkspaceScopeEntry(s, t.workspace)).filter(Boolean)
    : extractScopeEntries(existingPlan, t.workspace);
  const seen = new Set(), mergedScope = [], addedEntries = [];
  for (const item of baseScope) {
    const k = process.platform === 'win32' ? item.toLowerCase() : item;
    if (!seen.has(k)) { seen.add(k); mergedScope.push(item); }
  }
  for (const item of candidateAdd) {
    const k = process.platform === 'win32' ? item.toLowerCase() : item;
    if (!seen.has(k)) { seen.add(k); mergedScope.push(item); addedEntries.push(item); }
  }
  rawState.scope = mergedScope; rawState.updated_at = now;
  if (addedEntries.length > 0 || reason) {
    rawState.scope_expansions = [...(Array.isArray(rawState.scope_expansions) ? rawState.scope_expansions : []), { at: now, added: addedEntries, reason }];
  }
  writeJson(t.state_path, rawState);
  writeUtf8(t.plan_path, updatePlanScopeSection(existingPlan, mergedScope, reason, now, t.workspace, true));
  await withIndexLock(() => {
    const index = loadIndex(); index.latestTaskId = t.task_id;
    if (t.workspace_key) index.byWorkspace[t.workspace_key] = t.task_id;
    saveIndex(index);
  });
  return { ok: true, action: 'scope-add', task_id: t.task_id, scope: mergedScope, added: addedEntries, reason, plan_path: t.plan_path, state_path: t.state_path, updated_at: now };
  });
}

async function cmdScopeAdd(flags) {
  const out = await scopeAddCore({ task: flags.task, dir: flags.dir, add: flags.add || flags.scope || '', reason: typeof flags.reason === 'string' ? flags.reason.trim() : '' });
  if (!out.ok) fail(out.code, out.message, {}, out.exit_code || 1);
  succeed(out);
}

async function cmdReject(flags) {
  const reason = typeof flags.reason === 'string' ? flags.reason.trim() : '';
  if (!reason) fail('MISSING_REASON', 'reject 命令必须提供 --reason <打回原因与整改要求>。');
  const requestedRoute = typeof flags.route === 'string' && flags.route.trim() ? flags.route.trim() : 'IMPL_FIX';
  if (!VALID_ROUTES.has(requestedRoute) || requestedRoute === 'PENDING') {
    fail('INVALID_ROUTE', `不支持的裁判路由: ${requestedRoute}`);
  }
  const { task } = resolveTask(flags, 'accept');
  const result = await withKernelLock(path.join(LOGS_DIR, `${task.task_id}.state.lock`), async () => {
    const now = new Date().toISOString();
    const existingPlan = fs.existsSync(task.plan_path) ? readUtf8(task.plan_path) : `# ${task.title || task.task_id}\n`;
    const rawState = readJsonSafe(task.state_path, null);
    if (!rawState || typeof rawState !== 'object') fail('STATE_READ_FAILED', `状态文件不存在或损坏: ${task.state_path}`, { task_id: task.task_id });
    writeUtf8(task.plan_path, `${existingPlan.replace(/\s*$/, '')}\n\n## 验收打回整改项 (${now})\n- ${reason}\n`);
    rawState.route_decision = requestedRoute; rawState.rejection_reason = reason; rawState.updated_at = now;
    rawState.phase = Number(rawState.attempt) >= MAX_TASK_ATTEMPTS ? 'BLOCKED' : 'FIX_REQUIRED';
    writeJson(task.state_path, rawState);
    await withIndexLock(() => {
      const index = loadIndex(); index.latestTaskId = task.task_id;
      if (task.workspace_key) index.byWorkspace[task.workspace_key] = task.task_id;
      saveIndex(index);
    });
    return { action: 'reject', task_id: task.task_id, phase: rawState.phase, attempt: rawState.attempt, route_decision: rawState.route_decision, rejection_reason: reason, plan_path: task.plan_path, state_path: task.state_path };
  });
  succeed(result);
}

function countRecentArchived(workspaceKey, withinMs = 24 * 60 * 60 * 1000) {
  if (!workspaceKey || !fs.existsSync(ARCHIVE_DIR)) return 0;
  const cutoff = Date.now() - withinMs;
  let count = 0;
  for (const file of fs.readdirSync(ARCHIVE_DIR)) {
    if (!file.endsWith('.state.json')) continue;
    const data = readJsonSafe(path.join(ARCHIVE_DIR, file), null);
    if (!data || data.phase !== 'ACCEPTED') continue;
    const ts = Date.parse(data.archived_at || data.updated_at || '');
    if (Number.isFinite(ts) && ts >= cutoff && (data.workspace_key || (data.workspace ? normalizeDirKey(data.workspace) : '')) === workspaceKey) count++;
  }
  return count;
}

function cleanupTaskDerivedArtifacts(taskId) {
  if (typeof taskId !== 'string' || !taskId.trim() || /[\\/]|\.\./.test(taskId)) return [];
  const cleaned = [];
  function removeArtifact(target, fileOnly = false) {
    try {
      const stat = fs.lstatSync(target);
      if (stat.isDirectory()) {
        if (fileOnly) return;
        for (const entry of fs.readdirSync(target)) removeArtifact(path.join(target, entry));
        fs.rmdirSync(target);
      } else {
        fs.unlinkSync(target);
      }
      cleaned.push(target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  function readEntries(dir) {
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [];
    }
  }
  const entries = readEntries(ACTIVE_DIR);
  const otherTaskIds = [...new Set([...entries, ...readEntries(ARCHIVE_DIR)]
    .filter((name) => name.startsWith(`${taskId}-`) && (name.endsWith('.state.json') || name.endsWith('.md')))
    .map((name) => name.replace(/\.(?:state\.json|md)$/, '').replace(/\.\d{8}-\d{6}(?:\.\d+)?$/, '')))];
  for (const name of entries) {
    const isDag = name === `${taskId}.dag.json` || (name.startsWith(`${taskId}-`) && name.endsWith('.dag.json'));
    if (!isDag && name !== `${taskId}-slices`) continue;
    if (otherTaskIds.some((id) => name === id || name === `${id}.dag.json` || name.startsWith(`${id}-`))) continue;
    removeArtifact(path.join(ACTIVE_DIR, name), isDag);
  }

  const target = path.resolve(path.join(PLANS_DIR, taskId));
  if (path.dirname(target) !== path.resolve(PLANS_DIR)) return cleaned;
  try {
    const resolved = fs.realpathSync(target);
    if (path.relative(fs.realpathSync(PLANS_DIR), path.dirname(resolved)) !== '') return cleaned;
    if ([ACTIVE_DIR, ARCHIVE_DIR].some(dir => normalizeDirKey(dir) === normalizeDirKey(resolved))) return cleaned;
    if (fs.lstatSync(target).isDirectory()) removeArtifact(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return cleaned;
}

export async function archiveTaskCore({ task, dir } = {}) {
  const res = resolveTaskCoreLib({ task, dir, role: 'accept', paths: getHarnessPaths(), kitRoot: KIT_ROOT });
  if (!res.ok) return { ok: false, code: res.code, message: res.message, exit_code: res.exitCode || 1 };
  const t = res.task;
  return await withKernelLock(path.join(LOGS_DIR, `${t.task_id}.state.lock`), async () => {
  const liveRes = resolveTaskCoreLib({ task: t.task_id, role: 'accept', paths: getHarnessPaths(), kitRoot: KIT_ROOT });
  if (!liveRes.ok) return { ok: false, code: liveRes.code, message: liveRes.message, task_id: t.task_id, exit_code: liveRes.exitCode || 1 };
  const liveTask = liveRes.task;
  if (!['EXEC', 'READY_FOR_ACCEPT'].includes(liveTask.phase)) {
    return { ok: false, code: 'ARCHIVE_GATE_BLOCKED', message: '任务阶段已变化，拒绝使用过期任务快照归档。', task_id: liveTask.task_id, phase: liveTask.phase, blockers: ['TASK_PHASE_INVALID'], exit_code: 2 };
  }
  const acceptance = collectAcceptanceGateLib(liveTask, { includeGit: true, runtimeDir: RUNTIME_DIR });
  const { _meta: _vMeta, ...publicVerify } = acceptance.verify;
  const { _meta: _jMeta, ...publicJudge } = acceptance.judge;
  if (!acceptance.ok) {
    return { ok: false, code: 'ARCHIVE_GATE_BLOCKED', message: '归档前置证据不完整，任务仍需执行、验证或裁判。', task_id: liveTask.task_id, phase: liveTask.phase, blockers: acceptance.blockers, verify: publicVerify, judge: publicJudge, exit_code: 2 };
  }
  const now = new Date().toISOString();
  const rawState = readJsonSafe(liveTask.state_path, null);
  if (!rawState || typeof rawState !== 'object') return { ok: false, code: 'STATE_READ_FAILED', message: `状态文件不存在或损坏: ${liveTask.state_path}`, task_id: liveTask.task_id, exit_code: 1 };
  ensureDir(ARCHIVE_DIR);
  const stamp = formatCompactTimestamp();
  let dstPlan = path.join(ARCHIVE_DIR, `${liveTask.task_id}.${stamp}.md`), dstState = path.join(ARCHIVE_DIR, `${liveTask.task_id}.${stamp}.state.json`);
  if (fs.existsSync(dstPlan) || fs.existsSync(dstState)) {
    dstPlan = path.join(ARCHIVE_DIR, `${liveTask.task_id}.${stamp}.md`); dstState = path.join(ARCHIVE_DIR, `${liveTask.task_id}.${stamp}.state.json`);
    let seq = 2;
    while (fs.existsSync(dstPlan) || fs.existsSync(dstState)) {
      dstPlan = path.join(ARCHIVE_DIR, `${liveTask.task_id}.${stamp}.${seq}.md`); dstState = path.join(ARCHIVE_DIR, `${liveTask.task_id}.${stamp}.${seq}.state.json`); seq++;
    }
  }
  const archivedBaseline = dstState.replace(/\.state\.json$/, '.baseline.json');
  const cleanedArtifacts = cleanupTaskDerivedArtifacts(liveTask.task_id);
  fs.copyFileSync(liveTask.baseline_path, archivedBaseline);
  rawState.phase = 'ACCEPTED'; rawState.route_decision = 'PASS'; rawState.archived_at = now; rawState.updated_at = now;
  rawState.artifacts = { ...(rawState.artifacts || {}), plan: dstPlan, baseline: archivedBaseline };
  rawState.acceptance_evidence = {
    workspace_sha256: acceptance.revision, baseline_sha256: sha256File(archivedBaseline),
    verify_log_sha256: acceptance.verify._meta.sha256, judge_report_sha256: acceptance.judge._meta.sha256,
    verify_last_exit_code: acceptance.verify.last_exit_code, judge_decision: acceptance.judge.decision, judge_scores: acceptance.judge.scores,
  };
  writeJson(liveTask.state_path, rawState);
  if (fs.existsSync(liveTask.plan_path)) moveFileSafe(liveTask.plan_path, dstPlan);
  if (fs.existsSync(liveTask.state_path)) moveFileSafe(liveTask.state_path, dstState);
  if (normalizeDirKey(liveTask.baseline_path) === normalizeDirKey(path.join(LOGS_DIR, `${liveTask.task_id}-baseline.json`))) fs.unlinkSync(liveTask.baseline_path);

  let nextLatestTaskId = null;
  await withIndexLock(() => {
    const remaining = scanActiveTasks().filter((x) => x.phase !== 'ACCEPTED');
    const index = loadIndex();
    for (const [k, v] of Object.entries(index.byWorkspace)) {
      if (v === liveTask.task_id) {
        const replacement = remaining.find((x) => x.workspace_key === k);
        if (replacement) index.byWorkspace[k] = replacement.task_id; else delete index.byWorkspace[k];
      }
    }
    if (index.latestTaskId === liveTask.task_id) index.latestTaskId = remaining.length > 0 ? remaining[0].task_id : null;
    nextLatestTaskId = index.latestTaskId;
    saveIndex(index);
  });
  const recentArchivedCount = countRecentArchived(liveTask.workspace_key);
  return {
    ok: true, action: 'archive', task_id: liveTask.task_id, phase: 'ACCEPTED', archived_plan: dstPlan, archived_state: dstState,
    archived_baseline: archivedBaseline, next_latest_task_id: nextLatestTaskId, cleaned_baseline: false,
    cleaned_artifacts: cleanedArtifacts, recent_archived_count: recentArchivedCount,
    session_switch_hint: recentArchivedCount >= 2 ? `当前工作区近 24 小时已连续归档 ${recentArchivedCount} 个任务，建议新开干净会话或执行 /compact 以防上下文膨胀。` : '',
    exit_code: 0,
  };
  });
}

async function cmdArchive(flags) {
  const out = await archiveTaskCore({ task: flags.task, dir: flags.dir });
  if (!out.ok) fail(out.code, out.message, out, out.exit_code || 1);
  succeed(out);
}

function cmdList() {
  const tasks = scanActiveTasks();
  const index = loadIndex();
  succeed({ action: 'list', latestTaskId: index.latestTaskId, byWorkspace: index.byWorkspace, count: tasks.length, tasks: tasks.map(summarizeTask) });
}

function inspectTaskActivity(paths, taskId, pipes) {
  if (!pipes) return { worker_active: null, state_locked: null, judge_locked: null };
  const lock = suffix => path.basename(resolveKernelLockEndpoint(path.join(paths.LOGS_DIR, taskId + suffix)));
  const prefix = path.basename(workerPipePrefix(paths.LOGS_DIR, taskId));
  return {
    worker_active: pipes.some(name => name.startsWith(prefix)),
    state_locked: pipes.includes(lock('.state.lock')),
    judge_locked: pipes.includes(lock('.judge.lock')),
  };
}

function runDoctor({ paths = getHarnessPaths(), pruneDays = 7, kitRoot = KIT_ROOT, taskId } = {}) {
  const now = Date.now(), staleCutoff = now - 86400000, pruneCutoff = now - Number(pruneDays) * 86400000;
  const listDir = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const activeFiles = listDir(paths.ACTIVE_DIR);
  const activeStates = activeFiles.filter((n) => n.endsWith('.state.json'));
  const activePlans = new Set(activeFiles.filter((n) => n.endsWith('.md')));
  const activeStateIds = new Set(activeStates.map((n) => n.slice(0, -11)));
  const zombies = activeStates.filter((n) => { try { return fs.statSync(path.join(paths.ACTIVE_DIR, n)).mtimeMs < staleCutoff; } catch { return false; } });
  let pipes = null;
  if (process.platform === 'win32') {
    try { pipes = fs.readdirSync('\\\\.\\pipe\\').filter(name => name.startsWith('gempie-lock-')); }
    catch { pipes = null; }
  }
  const phases = new Map();
  const tasks = scanActiveTasksDir(paths.ACTIVE_DIR, paths.LOGS_DIR).map(task => {
    phases.set(task.phase, (phases.get(task.phase) || 0) + 1);
    const activity = inspectTaskActivity(paths, task.task_id, pipes);
    const info = {
      task_id: task.task_id, phase: task.phase, updated_at: task.updated_at,
      stale: task._updatedMs < staleCutoff, ...activity,
    };
    if (task.task_id === taskId) {
      const gate = collectAcceptanceGateLib(task, { includeGit: false, runtimeDir: paths.RUNTIME_DIR });
      info.archive_blockers = gate.blockers;
      info.can_archive = gate.ok && Object.values(activity).every(value => value === false);
    }
    return info;
  });
  if (taskId && !tasks.some(task => task.task_id === taskId)) fail('TASK_NOT_FOUND', '请指定活动任务编号。');
  let archiveBytes = 0, archiveCount = 0;
  for (const n of listDir(paths.ARCHIVE_DIR)) { try { const s = fs.statSync(path.join(paths.ARCHIVE_DIR, n)); if (s.isFile()) { archiveCount++; archiveBytes += s.size; } } catch {} }
  let oldLogs = 0, oldLogBytes = 0, deprecatedDirs = 0;
  for (const n of listDir(paths.LOGS_DIR)) {
    try { const s = fs.statSync(path.join(paths.LOGS_DIR, n)); if (s.isDirectory()) deprecatedDirs++; else if (s.mtimeMs < pruneCutoff) { oldLogs++; oldLogBytes += s.size; } } catch {}
  }
  const lessonsPath = path.join(paths.RUNTIME_DIR, 'LESSONS-GLOBAL.md');
  const lessonsText = fs.existsSync(lessonsPath) ? readUtf8(lessonsPath) : '';
  const globalPath = path.join(kitRoot, 'assets', 'instructions', 'global-instructions.md');
  const globalText = fs.existsSync(globalPath) ? readUtf8(globalPath) : '';
  return {
    ok: true, action: 'doctor',
    active: {
      count: activeStates.length, unreadable: activeStates.length - tasks.length,
      phases: Object.fromEntries(phases), tasks,
      stale_zombies: zombies.length, orphan_plans: [...activePlans].filter((n) => !activeStateIds.has(n.slice(0, -3))).length, orphan_states: activeStates.filter((n) => !activePlans.has(n.slice(0, -11) + '.md')).length },
    archive: { count: archiveCount, bytes: archiveBytes },
    logs: { older_than_days: Number(pruneDays), count: oldLogs, bytes: oldLogBytes, deprecated_dirs: deprecatedDirs },
    lessons: { lines: lessonsText ? lessonsText.split(/\r?\n/).length : 0, bytes: Buffer.byteLength(lessonsText) },
    global_instructions: { exists: Boolean(globalText), lines: globalText ? globalText.split(/\r?\n/).length : 0, within_limit: !globalText || globalText.split(/\r?\n/).length <= 60 },
  };
}

const REPOMAP_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'target', 'vendor', '__pycache__', '.venv', 'venv', 'coverage', '.turbo', '.cache', '.tmp']);
const REPOMAP_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.cs', '.ps1', '.vue', '.svelte']);
const REPOMAP_SYMBOL_RE = /^\s*(?:(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const)\s+([A-Za-z_$][\w$]*)|def\s+([A-Za-z_]\w*)|class\s+([A-Za-z_]\w*)|func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)|pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)|function\s+([A-Za-z_][\w-]*))/;

function runRepomap({ dir = process.cwd(), out = null, maxFiles = 400 } = {}) {
  const rootDir = path.resolve(dir), files = [], stack = [rootDir];
  while (stack.length > 0 && files.length < maxFiles) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) { if (!REPOMAP_IGNORE_DIRS.has(ent.name) && !ent.name.startsWith('.git')) stack.push(full); continue; }
      if (!ent.isFile() || !REPOMAP_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
      let stat, lines;
      try { stat = fs.statSync(full); if (stat.size > 512 * 1024) continue; lines = readUtf8(full).split(/\r?\n/); } catch { continue; }
      const symbols = [];
      for (let i = 0; i < lines.length && symbols.length < 40; i++) {
        const m = lines[i].match(REPOMAP_SYMBOL_RE);
        const name = m && (m[1] || m[2] || m[3] || m[4] || m[5] || m[6]);
        if (name) symbols.push({ name, line: i + 1 });
      }
      files.push({ file: normalizeRelPath(path.relative(rootDir, full)), bytes: stat.size, lines: lines.length, symbols });
    }
  }
  const payload = { ok: true, action: 'repomap', dir: resolveDisplayDir(rootDir), scanned_files: files.length, total_lines: files.reduce((s, f) => s + f.lines, 0), files };
  if (out) { const outPath = path.resolve(out); writeJson(outPath, payload); payload.out_path = outPath; }
  return payload;
}

const markdownFenceFor = (text) => '`'.repeat((String(text || '').match(/`{3,}/g) || []).reduce((m, s) => Math.max(m, s.length), 2) + 1);

function buildMultiHunkDiff(before, after, maxLines) {
  let start = 0, oldEnd = before.length, newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  const midOld = before.slice(start, oldEnd), midNew = after.slice(start, newEnd);
  if (!midOld.length && !midNew.length) return { preview: '(无行级文本差异)', omitted: 0 };
  if (midOld.length * midNew.length > 2_000_000) {
    return {
      preview: [`@@ -${start + 1},${midOld.length} +${start + 1},${midNew.length} @@`, ...midOld.slice(0, maxLines).map((l) => `-${l}`), ...midNew.slice(0, maxLines).map((l) => `+${l}`)].join('\n'),
      omitted: Math.max(0, midOld.length - maxLines) + Math.max(0, midNew.length - maxLines),
    };
  }
  const m = midOld.length, n = midNew.length, cols = n + 1, dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const r = i * cols, nr = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) dp[r + j] = midOld[i] === midNew[j] ? dp[nr + j + 1] + 1 : Math.max(dp[nr + j], dp[r + j + 1]);
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (midOld[i] === midNew[j]) { ops.push({ type: 'eq', oldLine: start + i + 1, newLine: start + j + 1, line: midOld[i] }); i++; j++; }
    else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) { ops.push({ type: 'del', oldLine: start + i + 1, newLine: start + j + 1, line: midOld[i++] }); }
    else { ops.push({ type: 'add', oldLine: start + i + 1, newLine: start + j + 1, line: midNew[j++] }); }
  }
  while (i < m) ops.push({ type: 'del', oldLine: start + i + 1, newLine: start + j + 1, line: midOld[i++] });
  while (j < n) ops.push({ type: 'add', oldLine: start + i + 1, newLine: start + j + 1, line: midNew[j++] });

  const hunks = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type === 'eq') continue;
    const lo = Math.max(0, k - 2), hi = Math.min(ops.length - 1, k + 2);
    if (hunks.length && lo <= hunks[hunks.length - 1].hi + 1) hunks[hunks.length - 1].hi = hi;
    else hunks.push({ lo, hi });
  }
  const out = [];
  let remaining = maxLines, omitted = 0;
  for (const h of hunks) {
    const slice = ops.slice(h.lo, h.hi + 1);
    if (remaining <= 0) { omitted += slice.filter((o) => o.type !== 'eq').length; continue; }
    out.push(`@@ -${slice[0].oldLine},${slice.filter((o) => o.type !== 'add').length} +${slice[0].newLine},${slice.filter((o) => o.type !== 'del').length} @@`);
    const body = slice.map((o) => (o.type === 'del' ? `-${o.line}` : o.type === 'add' ? `+${o.line}` : ` ${o.line}`));
    if (body.length <= remaining) { out.push(...body); remaining -= body.length; }
    else { out.push(...body.slice(0, remaining)); omitted += slice.slice(remaining).filter((o) => o.type !== 'eq').length; remaining = 0; }
  }
  return { preview: out.join('\n'), omitted };
}

function readGitFileDiff(workspace, rel, maxLines, expectedSha256, currentText) {
  if (!expectedSha256) return null;
  for (const ref of [`:${rel}`, `HEAD:${rel}`]) {
    let base;
    try {
      base = execFileSync('git', ['show', ref], {
        cwd: workspace, stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000, maxBuffer: 2 * 1024 * 1024,
      });
    } catch {
      continue;
    }
    if (createHash('sha256').update(base).digest('hex') !== expectedSha256) continue;
    const baseText = base.toString('utf8');
    if (baseText.includes('\0')) return null;
    return buildMultiHunkDiff(baseText.split(/\r?\n/), currentText.split(/\r?\n/), maxLines);
  }
  return null;
}

function buildReviewPack({ task, diffLines = 120 } = {}) {
  const acceptance = collectAcceptanceGateLib(task, { includeGit: true, runtimeDir: RUNTIME_DIR });
  const { inspection } = acceptance;
  const changed = [...(inspection.changes.added || []), ...(inspection.changes.modified || []), ...(inspection.changes.deleted || [])];
  const snippets = [];
  let completeDiffs = 0;
  for (const rel of changed.slice(0, 12)) {
    if (isSensitiveReviewPath(rel)) {
      snippets.push(`### ${rel}\n（省略差异：敏感路径受保护）`);
      continue;
    }
    const abs = path.resolve(task.workspace, rel);
    const added = inspection.changes.added.includes(rel), deleted = inspection.changes.deleted.includes(rel);
    const original = added ? '' : inspection.baseline?.files?.[rel]?.review_text;
    const withinLimit = deleted || fs.statSync(abs).size <= 512 * 1024;
    if (!withinLimit) {
      snippets.push(`### ${rel}\n（省略差异：缺少原文或文件超过预览上限）`);
      continue;
    }
    const current = deleted ? '' : readUtf8(abs);
    if (current.includes('\0')) { snippets.push(`### ${rel}\n（省略二进制差异）`); continue; }
    let diff = null;
    if (original !== undefined) {
      diff = buildMultiHunkDiff(original.split(/\r?\n/), current.split(/\r?\n/), diffLines);
    } else if (inspection.gitSummary?.is_git_repo) {
      diff = readGitFileDiff(task.workspace, rel, diffLines, inspection.baseline?.files?.[rel]?.sha256, current);
    }
    if (!diff) {
      snippets.push(`### ${rel}\n（省略差异：无法确认与任务基线一致的原文）`);
      continue;
    }
    const { preview, omitted } = diff;
    if (!omitted) completeDiffs++;
    const fence = markdownFenceFor(preview);
    snippets.push(`### ${rel}\n${fence}diff\n${preview}\n${fence}${omitted ? `\n（省略 ${omitted} 行）` : ''}`);
  }
  for (const rel of changed.slice(12)) snippets.push(`### ${rel}\n（超过 12 文件预览上限，省略差异）`);
  const verifyTail = acceptance.verify?._meta?.digest || acceptance.verify?._meta?.tail || '(暂无 verify 日志)';
  const verifyFence = markdownFenceFor(verifyTail);
  const packPath = path.join(LOGS_DIR, `${task.task_id}-review-pack.md`);
  writeUtf8(packPath, [
    `# ${task.task_id} 最小审查包 (Diff-Only Review Pack)`, '',
    `- Workspace: \`${task.workspace}\``, `- Scope: ${(inspection.effectiveScope || []).join(', ') || '(无)'}`,
    `- Changed Files Count: ${changed.length}`,
    `- Scope Violations: ${inspection.scopeViolations.length}`, `- Verify Valid: ${acceptance.verify?.valid === true}`, '',
    '## 变更文件列表', ...(changed.length ? changed.map((f) => `- \`${f}\``) : ['- (无变更)']), '',
    '## 变更摘要片段', ...snippets, '', '## Verify 证据摘要', verifyFence, verifyTail, verifyFence,
  ].join('\n'));
  const { _meta, ...verification } = acceptance.verify;
  return {
    ok: true, action: 'review-pack', task_id: task.task_id, review_pack_path: packPath,
    changed_files: changed, diff_complete: completeDiffs === changed.length,
    scope_violations: inspection.scopeViolations,
    verification,
    workspace_revision: acceptance.revision,
    verify_valid: verification.valid,
    verify_status: verification.status,
    verify_reason: verification.reason,
    baseline_path: task.baseline_path || '',
  };
}

const HANDOFF_HELP = {
  ok: true,
  action: 'help',
  usage: 'node handoff.mjs <command> [flags]',
  commands: {
    init: '初始化任务单与基线；必填: --dir <path>；可选: --plan-file <file> --title <text> --slug <slug> --template <impl|bugfix|research> --parent-task <id>',
    resolve: '解析活动任务；可选: --task <id> | --dir <path>',
    status: '更新任务阶段；可选: --task <id> --phase <PLAN|FIX_REQUIRED|EXEC|READY_FOR_ACCEPT|BLOCKED> --inc-attempt',
    inspect: '检查变更、越界与验证状态；可选: --task <id> | --dir <path>',
    reject: '打回验收；可选: --task <id> --route <IMPL_FIX|ARCH_MISMATCH|EVIDENCE_ONLY> --reason <text>',
    'scope-add': '扩充 Scope 白名单；必填: --add <p1,p2>；可选: --task <id> --reason <text>',
    archive: '门禁验收后归档任务；可选: --task <id> | --dir <path>',
    list: '列出活动任务单',
    doctor: '健康体检，指定 --task <id> 检查归档条件；可选: --prune-days <n> --json',
    repomap: '生成目录符号索引；可选: --dir <path> --out <file> --max-files <n> --json',
    'review-pack': '生成 Diff-Only 最小审查包；可选: --task <id> | --dir <path> --diff-lines <n> --json',
    help: '输出命令帮助信息',
  },
};

async function main() {
  const { command, flags } = parseCliArgs(process.argv);
  const outJson = (res) => flags.json ? process.stdout.write(`${JSON.stringify(res)}\n`) : succeed(res);
  if (flags.help || command === 'help') return outJson(HANDOFF_HELP);
  switch (command) {
    case 'init': return cmdInit(flags);
    case 'resolve': return cmdResolve(flags);
    case 'status': return succeed(await updateTaskStatus(flags));
    case 'inspect': return cmdInspect(flags);
    case 'reject': return await cmdReject(flags);
    case 'scope-add': return await cmdScopeAdd(flags);
    case 'archive': return await cmdArchive(flags);
    case 'list': return cmdList();
    case 'doctor': return outJson(runDoctor({ pruneDays: flags['prune-days'] || 7, taskId: flags.task }));
    case 'repomap': {
      for (const k of ['dir', 'work-dir', 'out']) {
        if (flags[k] !== undefined && (typeof flags[k] !== 'string' || !flags[k].trim())) fail('MISSING_FLAG_VALUE', `--${k} 必须指定非空路径值。`);
      }
      return outJson(runRepomap({ dir: flags.dir || flags['work-dir'] || process.cwd(), out: flags.out || null, maxFiles: Number(flags['max-files']) > 0 ? Number(flags['max-files']) : 400 }));
    }
    case 'review-pack': {
      const { task } = resolveTask(flags, 'accept');
      return outJson(buildReviewPack({ task, diffLines: Number(flags['diff-lines']) > 0 ? Number(flags['diff-lines']) : 120 }));
    }
    default:
      fail('UNKNOWN_COMMAND', `未知子命令: ${command || '(空)'}。支持: init | resolve | status | inspect | reject | scope-add | archive | list | doctor | repomap | review-pack | help`);
  }
}

const isCliMain = (() => { try { return import.meta.url === pathToFileURL(process.argv[1] || '').href; } catch { return false; } })();
if (isCliMain) main().catch((err) => {
  fail(err?.workflowCode || 'UNEXPECTED_ERROR', err?.message || String(err), err?.details || {}, err?.exitCode || 1);
});

export {
  parseCliArgs, runDoctor, runRepomap, buildReviewPack, extractScopeEntries,
  inspectTaskCoreShared as inspectTaskCore,
  decodeVerifyLogBufferShared as decodeVerifyLogBuffer,
};

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_TASK_ATTEMPTS,
  reserveJudgeCalls,
  matchesScopeEntry,
  resolveTaskCore,
  ensureDir,
  normalizeScopeToken,
  getHarnessPaths,
  inspectTaskCore,
  isExistingFile,
  isLunaModel,
  normalizeRelPath,
  readUtf8,
  writeUtf8,
} from './harness-lib.mjs';
import { archiveTaskCore, scopeAddCore, updateTaskStatus } from './handoff.mjs';
import { runPreJudgeChecksAsync } from './pre-judge-check.mjs';
import {
  acquireAppServerEndpoint,
  buildCodexArgs,
  collectSlimCodexArgs,
  buildScopePrefetchContext,
  ensureSlimCodexConfig,
  parseJudgeEvidence,
  recordWorkerTelemetry,
  runAppServerWorker,
  runCodexStreaming,
  selectExecutionChannel,
} from './worker-runtime.mjs';

const { LOGS_DIR } = getHarnessPaths();

// ============================================================================
// 1. PathLeaseTable：路径级读写租约（只读共享并发，互不重叠写并行）
// ============================================================================

function invalidPlan(message, workflowCode = 'INVALID_DAG_FILE') {
  throw Object.assign(new Error(message), { workflowCode });
}

function scopesIntersect(left, right) {
  const normalize = (value) => {
    const token = normalizeScopeToken(value);
    return process.platform === 'win32' ? token.toLowerCase() : token;
  };
  const first = normalize(left);
  const second = normalize(right);
  if (matchesScopeEntry(first, second) || matchesScopeEntry(second, first)) return true;
  if (!first.includes('*') && !second.includes('*')) return false;
  const prefix = (token) => token.split('*')[0];
  const suffix = (token) => token.slice(token.lastIndexOf('*') + 1);
  const compatible = (part, other) => {
    if (!part.includes('*')) return matchesScopeEntry(part, other);
    if (!other.includes('*')) return matchesScopeEntry(other, part);
    return (prefix(part).startsWith(prefix(other)) || prefix(other).startsWith(prefix(part))) &&
      (suffix(part).endsWith(suffix(other)) || suffix(other).endsWith(suffix(part)));
  };
  const parts = first.split('/');
  const others = second.split('/');
  for (let index = 0; index < Math.min(parts.length, others.length); index++) {
    if (parts[index].includes('**') || others[index].includes('**')) {
      return compatible(parts.at(-1), others.at(-1)) || !first.includes('*') || !second.includes('*');
    }
    if (!compatible(parts[index], others[index])) return false;
  }
  return parts.length === others.length || !(parts.length < others.length ? first : second).includes('*');
}

export class PathLeaseTable {
  constructor() {
    this.readers = new Map();
    this.writers = new Set();
    this.waiters = [];
  }

  _norm(p) {
    const n = normalizeRelPath(p);
    return process.platform === 'win32' ? n.toLowerCase() : n;
  }

  _canAcquire(paths, mode) {
    const normPaths = paths.length ? paths.map((p) => this._norm(p)) : ['.'];
    for (const p of normPaths) {
      for (const w of this.writers) if (scopesIntersect(p, w)) return false;
      if (mode === 'write') {
        for (const [r, cnt] of this.readers.entries()) if (cnt > 0 && scopesIntersect(p, r)) return false;
      }
    }
    return true;
  }

  async acquire(paths = [], mode = 'read') {
    const normPaths = paths.length ? paths.map((p) => this._norm(p)) : ['.'];
    if (!this._canAcquire(normPaths, mode)) {
      await new Promise((resolve) => this.waiters.push({ normPaths, mode, resolve }));
      return () => this.release(normPaths, mode);
    }
    if (mode === 'write') {
      for (const p of normPaths) this.writers.add(p);
    } else {
      for (const p of normPaths) this.readers.set(p, (this.readers.get(p) || 0) + 1);
    }
    return () => this.release(normPaths, mode);
  }

  release(normPaths, mode) {
    if (mode === 'write') {
      for (const p of normPaths) this.writers.delete(p);
    } else {
      for (const p of normPaths) {
        const next = (this.readers.get(p) || 0) - 1;
        if (next <= 0) this.readers.delete(p);
        else this.readers.set(p, next);
      }
    }
    for (let i = 0; i < this.waiters.length;) {
      const w = this.waiters[i];
      if (this._canAcquire(w.normPaths, w.mode)) {
        this.waiters.splice(i, 1);
        if (w.mode === 'write') {
          for (const p of w.normPaths) this.writers.add(p);
        } else {
          for (const p of w.normPaths) this.readers.set(p, (this.readers.get(p) || 0) + 1);
        }
        w.resolve();
      } else {
        i++;
      }
    }
  }
}

// ============================================================================
// 2. AimdConcurrencyLimiter：自适应并发窗口（支持 1..150 路）
// ============================================================================

export class AimdConcurrencyLimiter {
  constructor(maxLimit = 10) {
    this.maxLimit = Math.max(1, maxLimit);
    this.window = this.maxLimit;
    this.inFlight = 0;
    this.peakInFlight = 0;
    this.successStreak = 0;
    this.backoffEvents = 0;
    this.queue = [];
  }

  async run(fn) {
    if (this.inFlight >= Math.floor(this.window)) {
      await new Promise((resolve) => this.queue.push(resolve));
    } else {
      this.inFlight++;
    }
    if (this.inFlight > this.peakInFlight) this.peakInFlight = this.inFlight;
    try {
      const res = await fn({
        onRateLimit: () => {
          this.backoffEvents++;
          this.successStreak = 0;
          this.window = Math.max(1, Math.floor(this.window / 2));
        },
      });
      this.successStreak++;
      if (this.successStreak >= 4 && this.window < this.maxLimit) {
        this.window = Math.min(this.maxLimit, this.window + 1);
        this.successStreak = 0;
      }
      return res;
    } finally {
      this.inFlight--;
      this._drain();
    }
  }

  _drain() {
    while (this.queue.length > 0 && this.inFlight < Math.floor(this.window)) {
      const next = this.queue.shift();
      this.inFlight++;
      next();
    }
  }
}

// ============================================================================
// 3. 独立工作副本与基线校验
// ============================================================================

function uniqueOverlayPaths(workDir, scopeFiles) {
  const paths = new Map();
  const root = path.resolve(workDir);
  for (const rel of scopeFiles) {
    const cleanRel = path.relative(root, path.resolve(root, normalizeRelPath(rel))).replace(/\\/g, '/');
    if (!cleanRel || cleanRel === '..' || cleanRel.startsWith('../')) continue;
    const abs = path.resolve(root, cleanRel);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (!paths.has(key)) paths.set(key, cleanRel);
  }
  return paths;
}

export function createHardlinkOverlay(workDir, scopeFiles = []) {
  const overlayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-overlay-'));
  const baseHashes = new Map();
  for (const [key, cleanRel] of uniqueOverlayPaths(workDir, scopeFiles)) {
    const src = path.resolve(workDir, cleanRel);
    const dst = path.resolve(overlayDir, cleanRel);
    if (!isExistingFile(src)) continue;
    ensureDir(path.dirname(dst));
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    baseHashes.set(key, createHash('sha256').update(fs.readFileSync(dst)).digest('hex'));
  }
  return {
    overlayDir,
    baseHashes,
    cleanup() {
      try { fs.rmSync(overlayDir, { recursive: true, force: true }); } catch {}
    },
  };
}

export function commitHardlinkOverlay(workDir, overlay, scopeFiles = []) {
  const committed = [];
  for (const [key, cleanRel] of uniqueOverlayPaths(workDir, scopeFiles)) {
    const dst = path.resolve(workDir, cleanRel);
    const staged = path.resolve(overlay.overlayDir, cleanRel);
    if (!isExistingFile(staged)) continue;
    const expectedBase = overlay.baseHashes.get(key);
    const currentBase = isExistingFile(dst) ? createHash('sha256').update(fs.readFileSync(dst)).digest('hex') : undefined;
    if (currentBase !== expectedBase) throw new Error(`OVERLAY_CAS_CONFLICT: ${cleanRel} 基线已漂移`);
    ensureDir(path.dirname(dst));
    fs.copyFileSync(staged, dst);
    committed.push(cleanRel);
  }
  return committed;
}

// ============================================================================
// 4. DAG 规范化与事件驱动调度器
// ============================================================================

export function normalizeDagNodes(dag = {}, fallbackSpecs = [], defaultAgent = 'fast-coder') {
  if (dag.nodes !== undefined && dag.batches !== undefined) invalidPlan('nodes 和 batches 不能同时声明。');
  if (dag.nodes !== undefined && (!Array.isArray(dag.nodes) || !dag.nodes.length)) invalidPlan('nodes 必须为非空数组。');
  if (dag.batches !== undefined && (!Array.isArray(dag.batches) || !dag.batches.length)) invalidPlan('batches 必须为非空数组。');
  if (Array.isArray(dag.nodes) && dag.nodes.length > 0) {
    for (const node of dag.nodes) {
      if (typeof node?.spec !== 'string' || !node.spec.trim() ||
          (node.id !== undefined && !String(node.id ?? '').trim()) ||
          (node.deps !== undefined && !Array.isArray(node.deps)) ||
          (node.scope !== undefined && (!Array.isArray(node.scope) || node.scope.some((item) => typeof item !== 'string' || !item.trim()))) ||
          (node.channel !== undefined && !['auto', 'exec', 'app-server'].includes(node.channel))) invalidPlan('节点 spec、scope、channel 或 deps 无效。');
    }
    return dag.nodes.map((n, idx) => ({
      id: String(n.id ?? `node-${idx + 1}`),
      agent: String(n.agent || defaultAgent),
      channel: n.channel || '',
      spec: String(n.spec || ''),
      scope: Array.isArray(n.scope) ? n.scope : [],
      deps: Array.isArray(n.deps) ? n.deps.map(String) : [],
    }));
  }
  const batches = Array.isArray(dag.batches) && dag.batches.length > 0
    ? dag.batches
    : (fallbackSpecs.length ? [{ name: 'batch-1', specs: fallbackSpecs }] : []);
  const nodes = [];
  let prevIds = [];
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    if (!Array.isArray(batch?.specs) || !batch.specs.length || batch.specs.some((spec) => typeof spec !== 'string' || !spec.trim())) invalidPlan(`第 ${b + 1} 批 specs 无效。`);
    const curIds = [];
    const list = Array.isArray(batch.specs) ? batch.specs : [];
    for (let i = 0; i < list.length; i++) {
      const raw = String(list[i] || '');
      const m = raw.match(/^([a-z][a-z0-9-]{1,}):(.+)$/i);
      const agent = m ? m[1] : defaultAgent;
      const spec = m ? m[2] : raw;
      const id = `${batch.name || `b${b + 1}`}-w${i + 1}`;
      curIds.push(id);
      nodes.push({ id, agent, channel: '', spec, scope: [], deps: [...prevIds] });
    }
    prevIds = curIds;
  }
  return nodes;
}

export function validateWorkerPlans(nodes, allowOverlap = false) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length) invalidPlan('DAG 节点 ID 重复。');
  const ancestors = new Map();
  const visiting = new Set();
  function collect(id) {
    if (!byId.has(id)) invalidPlan(`依赖节点不存在: ${id}`);
    if (visiting.has(id)) invalidPlan(`DAG 存在循环依赖: ${id}`);
    if (ancestors.has(id)) return ancestors.get(id);
    visiting.add(id);
    const parents = new Set(byId.get(id).deps);
    for (const parent of byId.get(id).deps) {
      for (const ancestor of collect(parent)) parents.add(ancestor);
    }
    visiting.delete(id);
    ancestors.set(id, parents);
    return parents;
  }
  for (const node of nodes) collect(node.id);
  if (allowOverlap) return;
  const writable = nodes.filter((node) => node.logical_sandbox !== 'read-only');
  for (const [index, node] of writable.entries()) {
    for (const other of writable.slice(index + 1)) {
      if (ancestors.get(node.id).has(other.id) || ancestors.get(other.id).has(node.id)) continue;
      if (node.scope_entries.some((entry) => other.scope_entries.some((target) => scopesIntersect(entry, target)))) {
        invalidPlan(`${node.id} 与 ${other.id} 的 Scope 相交。`, 'SCOPE_OVERLAP');
      }
    }
  }
}

const SLICE_BUDGET_BY_AGENT = {
  'fast-coder': { maxFiles: 2, maxBytes: 3072 },
  'dev-worker': { maxFiles: 4, maxBytes: 8192 },
};

export function planWorkerBatches(workers, config, allowCoarseSlice) {
  const warnings = [];
  const batches = new Map();
  for (const worker of workers) {
    const key = JSON.stringify([...worker.deps].sort());
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push(worker);
    const agent = worker.agent_preset?.name || 'fast-coder';
    const budget = worker.logical_sandbox === 'read-only' ? null : SLICE_BUDGET_BY_AGENT[agent];
    if (!budget) continue;
    const files = new Set(worker.scope_entries.map(normalizeScopeToken)).size;
    const bytes = fs.statSync(worker.spec_file).size;
    if (files >= budget.maxFiles || bytes >= budget.maxBytes) {
      warnings.push({ id: worker.id, agent, scope_count: files, spec_bytes: bytes, too_coarse: files > budget.maxFiles || bytes > budget.maxBytes });
    }
  }
  if (!allowCoarseSlice && warnings.some((warning) => warning.too_coarse)) {
    return { ok: false, exit_code: 2, code: 'SLICE_TOO_COARSE', message: '切片过粗：fast-coder 最多 2 文件 / 3 KiB，dev-worker 最多 4 文件 / 8 KiB。', slice_warnings: warnings };
  }
  const configured = config.max_concurrent;
  let maximum = 0;
  for (const batch of batches.values()) {
    const luna = batch.filter((worker) => isLunaModel(worker.effective_model)).length;
    const limit = config.max_concurrent_source === 'cli:--max-concurrent' || luna < 3 ? configured : Math.min(configured, luna === 3 ? 2 : 3);
    for (const worker of batch) worker.batch_limit = limit;
    maximum = Math.max(maximum, limit);
  }
  return { max_concurrent: Math.min(maximum, workers.length), slice_warnings: warnings };
}

export async function runDagNodes({
  nodes,
  maxConcurrent,
  runNodeFn,
  failFast = true,
}) {
  validateWorkerPlans(nodes, true);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const remainingDeps = new Map(nodes.map((n) => [n.id, new Set(n.deps)]));
  const dependents = new Map(nodes.map((n) => [n.id, []]));
  for (const n of nodes) for (const d of remainingDeps.get(n.id)) dependents.get(d).push(n.id);

  const limiter = new AimdConcurrencyLimiter(maxConcurrent);
  const batchLimiters = new Map();
  const leaseTable = new PathLeaseTable();
  const results = new Map();
  let aborted = false;
  let firstError;

  const ready = nodes.filter((n) => remainingDeps.get(n.id).size === 0);
  if (nodes.length > 0 && ready.length === 0) throw new Error('DAG 存在循环依赖，无法调度。');

  await new Promise((resolveAll, rejectAll) => {
    let active = 0;
    const launch = (node) => {
      active++;
      const execute = (batchOnRateLimit = null) => limiter.run(async ({ onRateLimit: globalOnRateLimit }) => {
        const notifyRateLimit = () => {
          globalOnRateLimit();
          batchOnRateLimit?.();
        };
        if (aborted || node.deps.some((id) => results.get(id)?.exit_code !== 0)) return { id: node.id, skipped: true, exit_code: 130 };
        const mode = node.sandbox === 'read-only' ? 'read' : 'write';
        const release = await leaseTable.acquire(node.scope, mode);
        try {
          return await runNodeFn(node, { onRateLimit: notifyRateLimit });
        } finally {
          release();
        }
      });
      let batch;
      if (node.worker?.batch_limit < maxConcurrent) {
        const key = JSON.stringify([...node.deps].sort());
        if (!batchLimiters.has(key)) batchLimiters.set(key, new AimdConcurrencyLimiter(node.worker.batch_limit));
        batch = batchLimiters.get(key);
      }
      (batch ? batch.run(({ onRateLimit }) => execute(onRateLimit)) : execute()).then((res) => {
        results.set(node.id, res);
        active--;
        if (res.exit_code !== 0 && failFast) aborted = true;
        if (!aborted) {
          for (const depId of dependents.get(node.id)) {
            const set = remainingDeps.get(depId);
            set.delete(node.id);
            if (set.size === 0) launch(byId.get(depId));
          }
        }
        if (active === 0) firstError ? rejectAll(firstError) : resolveAll();
      }).catch((err) => {
        aborted = true;
        firstError ??= err;
        active--;
        if (active === 0) rejectAll(firstError);
      });
    };

    if (ready.length === 0) return resolveAll();
    for (const node of ready) launch(node);
  });

  return {
    results: nodes.map((n) => results.get(n.id) || { id: n.id, exit_code: 130, skipped: true }),
    peak_in_flight: limiter.peakInFlight,
    backoff_events: limiter.backoffEvents,
    batch_backoff_events: [...batchLimiters.values()].reduce((total, item) => total + item.backoffEvents, 0),
    final_window: limiter.window,
  };
}

// ============================================================================
// 5. 统一执行与流水线编排入口
// ============================================================================

export async function executeWorkerPool({
  workers,
  workDir,
  task = null,
  maxConcurrent = 10,
  channel = 'auto',
  codexBin = '',
  codexHome = '',
  timeoutSec = undefined,
  stallTimeoutSec = 120,
  ttftTimeoutSec = 60,
  quotaRetryDelayMs = 1500,
  quiet = false,
  actionName = 'parallel',
}) {
  if (!codexBin?.bin) {
    throw Object.assign(new Error('未检测到可用 codex 可执行文件，无法派发原生 Codex Worker。'), {
      workflowCode: 'CODEX_BINARY_NOT_FOUND',
    });
  }
  const nodes = workers.map((w, idx) => ({
    id: w.id || w.label || `W${idx + 1}`,
    agent: w.agent_preset?.name || 'worker',
    channel: w.channel || channel,
    spec: w.spec_file,
    scope: w.scope_entries || [],
    sandbox: w.logical_sandbox || 'read-only',
    deps: w.deps || [],
    worker: w,
  }));

  const nodeChannels = new Map(nodes.map((n) => [n.id, selectExecutionChannel({
    channel: n.channel,
    codexInfo: codexBin,
  })]));
  const judgeCount = nodes.filter(node => actionName === 'judge' || node.agent === 'code-reviewer').length;
  if (task && judgeCount) {
    const budget = await reserveJudgeCalls(task, judgeCount);
    if (!budget.ok) return budget;
  }

  const appServerEndpoints = new Map();
  let slimConfigPath = '';
  const neededSandboxes = new Set();
  for (const n of nodes) {
    if (nodeChannels.get(n.id) === 'app-server') {
      neededSandboxes.add(n.worker.sandbox || 'workspace-write');
    }
  }
  if (codexBin?.bin) {
    slimConfigPath = ensureSlimCodexConfig(codexHome);
  }
  if (neededSandboxes.size > 0 && codexBin?.bin) {
    for (const sb of neededSandboxes) {
      const ws = await acquireAppServerEndpoint(codexBin.bin, { cwd: workDir, sandbox: sb, codexHome, slimConfigPath });
      appServerEndpoints.set(sb, ws || '');
    }
  }

  const dagOut = await runDagNodes({
    nodes,
    maxConcurrent,
    failFast: false,
    runNodeFn: async (node, { onRateLimit }) => {
      const w = node.worker;
      const chosenChannel = nodeChannels.get(node.id);
      const effectiveTimeoutSec = timeoutSec !== undefined ? timeoutSec : (Number.isFinite(w.timeout_sec) ? w.timeout_sec : 600);
      const runCliWithChannel = async (useAppServer) => {
        const prefetch = w.defer_prefetch ? buildScopePrefetchContext(workDir, w.scope_entries, { specText: w.spec_text || '' }) : '';
        const input = prefetch ? `${w.prompt_input}\n\n${prefetch}` : w.prompt_input;
        let remoteWsUrl = '';
        if (useAppServer && codexBin?.bin) {
          if (!appServerEndpoints.has(w.sandbox)) {
            const ws = await acquireAppServerEndpoint(codexBin.bin, { cwd: workDir, sandbox: w.sandbox, codexHome, slimConfigPath });
            appServerEndpoints.set(w.sandbox, ws || '');
          }
          remoteWsUrl = appServerEndpoints.get(w.sandbox) || '';
          if (remoteWsUrl && typeof globalThis.WebSocket === 'function') {
            return runAppServerWorker(remoteWsUrl, {
              cwd: workDir,
              input,
              instructions: w.agent_preset?.developer_instructions || '',
              model: w.model_for_cli,
              effort: w.effective_effort,
              subagentEffort: w.effective_subagent_effort,
              enableSubagentLimits: !w.no_subagents,
              serviceTier: w.service_tier,
              sandbox: w.sandbox,
              ephemeral: w.ephemeral !== false,
              summaryFile: w.attempt_summary_file,
              runLogFile: w.attempt_run_log_file,
              quiet,
              timeoutSec: effectiveTimeoutSec,
              stallTimeoutSec,
              ttftTimeoutSec,
              codexVersion: codexBin?.version || '',
              onRateLimit,
            });
          }
        }
        const args = buildCodexArgs({
          workDir,
          sandbox: w.sandbox,
          requireGit: w.require_git,
          model: w.model_for_cli,
          effortForCli: w.effective_effort,
          subagentEffortForCli: w.effective_subagent_effort,
          enableSubagentLimits: !w.no_subagents,
          serviceTierForCli: w.service_tier,
          ephemeral: w.ephemeral !== false,
          summaryFile: w.attempt_summary_file,
          remoteWsUrl: '',
          ignoreUserConfig: false,
          configArgs: collectSlimCodexArgs(slimConfigPath),
        });
        return runCodexStreaming(codexBin.bin, args, {
          cwd: workDir,
          input: [w.agent_preset?.developer_instructions, input].filter(Boolean).join('\n\n'),
          runLogFile: w.attempt_run_log_file,
          quiet,
          sandbox: w.sandbox,
          channel: 'exec',
          timeoutSec: effectiveTimeoutSec,
          stallTimeoutSec,
          ttftTimeoutSec,
          codexHome,
          onRateLimit,
        });
      };

      const retryQuota = async (result, retry) => {
        if (result.exit_code !== 75) return result;
        if (!result.rate_limit_notified) onRateLimit?.();
        if (quotaRetryDelayMs > 0) await delay(quotaRetryDelayMs);
        const next = await retry();
        const retries_429 = (result.retries_429 || 0) + 1 + (next.retries_429 || 0);
        if (next.exit_code === 0) return { ...next, retries_429 };
        const summary = next.summary || result.summary || '';
        const prefix = '[CODEX_INFRA_QUOTA]';
        return {
          ...next, retries_429, exit_code: 75,
          summary: summary.startsWith(prefix) ? summary : `${prefix} ${summary}`,
        };
      };

      const runCli = () => runCliWithChannel(chosenChannel === 'app-server');
      const res = await retryQuota(await runCli(), runCli);

      const judgeFields = actionName === 'judge' ? {
        judge_passed: res.exit_code === 0 && isExistingFile(w.attempt_summary_file) &&
          parseJudgeEvidence(readUtf8(w.attempt_summary_file)).passed,
      } : {};
      recordWorkerTelemetry({
        ...judgeFields,
        task_id: task?.task_id || '',
        dir: workDir,
        action: actionName,
        worker_id: w.label,
        subagent: w.agent_preset?.name || 'default',
        model: w.effective_model,
        effort: res.effort || w.effective_effort,
        channel: res.channel || chosenChannel,
        exit_code: res.exit_code,
        has_file_change: Boolean(res.has_file_change),
        duration_ms: res.duration_ms,
        requests: res.telemetry?.requests || 0,
        usage: res.telemetry?.usage || {},
        rate_duration_ms: res.telemetry?.rate_duration_ms || 0,
        cache_hit_pct: res.telemetry?.cache_hit_pct ?? null,
        output_tokens_per_sec: res.telemetry?.output_tokens_per_sec ?? null,
        requests_per_min: res.telemetry?.requests_per_min ?? null,
      });

      return {
        ...judgeFields,
        label: w.label,
        subagent: w.agent_preset?.name || 'default',
        spec_file: w.spec_file,
        channel: res.channel || chosenChannel,
        model: w.effective_model,
        effort: res.effort || w.effective_effort,
        exit_code: res.exit_code,
        has_file_change: Boolean(res.has_file_change),
        duration_ms: res.duration_ms,
        retries_429: res.retries_429 || 0,
        summary_file: w.attempt_summary_file,
        run_log_file: w.attempt_run_log_file,
        telemetry: res.telemetry,
        summary_preview: String(res.summary || '').slice(0, 2048),
      };
    },
  });

  return dagOut;
}

export async function runPipelineCore({
  task,
  dag,
  fallbackSpecs = [],
  dryRun = false,
  allowOverlap = false,
  allowCoarseSlice = false,
  tier = 'L1',
  autoFix = tier !== 'L0',
  maxFixRounds = 2,
  autoArchive = false,
  concurrencyCfg,
  resolveWorkerFn,
  runVerifyFn,
  runJudgeFn,
  codexBin,
  codexHome,
}) {
  const nodes = normalizeDagNodes(dag, fallbackSpecs, 'fast-coder');
  if (tier !== 'L0' && !nodes.length) invalidPlan('施工流水线需要非空 DAG 或切片。');
  const workers = tier === 'L0' ? [] : nodes.map((node, index) => {
    const specFile = path.resolve(node.spec);
    if (!isExistingFile(specFile)) invalidPlan(`切片不存在: ${specFile}`, 'SPEC_FILE_NOT_FOUND');
    const label = `W${index + 1}`;
    const worker = resolveWorkerFn({ ...node, label, specFile, attempt: task.attempt + 1 });
    const scope = node.scope.length ? node.scope : worker.scope_entries;
    if (!scope.length && worker.logical_sandbox !== 'read-only') invalidPlan(`可写节点 ${node.id} 缺少 Scope。`, 'SCOPE_EMPTY');
    return { ...worker, label, id: node.id, deps: node.deps, channel: node.channel, scope_entries: scope };
  });
  validateWorkerPlans(workers, allowOverlap);
  const plan = planWorkerBatches(workers, concurrencyCfg, allowCoarseSlice);
  if (plan.code) return plan;
  if (dryRun) return { ok: true, action: 'pipeline-dry-run', tier, auto_fix: autoFix, workers, ...plan, exit_code: 0 };
  async function beginAttempt() {
    const statusRes = await updateTaskStatus({ task: task.task_id, phase: 'EXEC', 'inc-attempt': true });
    task = {
      ...task,
      execution_token: statusRes.execution_token,
      attempt: statusRes.attempt,
      attempt_started_at: statusRes.attempt_started_at,
      phase: statusRes.phase,
      verify_log_path: statusRes.verify_log_path,
      judge_report_path: statusRes.judge_report_path,
    };
  }
  async function transitionPhaseSafely(phase = 'BLOCKED', extraFlags = {}) {
    const latest = resolveTaskCore({ task: task.task_id });
    if (!latest.ok || latest.task.execution_token !== task.execution_token || latest.task.phase !== 'EXEC') {
      return { ok: false, code: 'STALE_TASK_ATTEMPT', exit_code: 2 };
    }
    try {
      await updateTaskStatus({
        ...extraFlags,
        task: task.task_id, phase,
        'expected-token': task.execution_token, 'expected-phase': 'EXEC',
      });
    } catch (err) {
      if (err?.workflowCode === 'STALE_TASK_ATTEMPT') {
        return { ok: false, code: 'STALE_TASK_ATTEMPT', exit_code: 2 };
      }
      throw err;
    }
  }
  function markBlockedSafely(extraFlags = {}) {
    return transitionPhaseSafely('BLOCKED', extraFlags);
  }
  if (workers.length) {
    const scopeUnion = workers.flatMap((worker) => worker.scope_entries);
    if (scopeUnion.length > 0 && (!task.scope || task.scope.length === 0)) {
      const expanded = await scopeAddCore({ task: task.task_id, add: [...new Set(scopeUnion)].join(','), reason: 'pipeline 自动汇总切片 Scope' });
      if (!expanded.ok) return expanded;
    }
    await beginAttempt();
    const poolRes = await executeWorkerPool({
      workers,
      workDir: task.workspace,
      task,
      maxConcurrent: plan.max_concurrent,
      channel: concurrencyCfg.channel,
      codexBin,
      codexHome,
      actionName: 'parallel',
    });
    if (poolRes.ok === false) {
      const stale = await markBlockedSafely();
      return stale || { ...poolRes, stage: 'parallel' };
    }
    if (poolRes.results.some((r) => r.exit_code !== 0)) {
      const quotaFailed = poolRes.results.filter((r) => r.exit_code === 75);
      if (quotaFailed.length > 0) {
        const quotaLabels = quotaFailed.map((r) => r.label);
        const completedWorkers = poolRes.results.filter((r) => r.exit_code === 0).map((r) => r.label);
        const stale = await markBlockedSafely({
          'infra-error': `USAGE_LIMIT_EXCEEDED: ${quotaLabels.join(',')}`,
        });
        if (stale) return stale;
        return {
          ok: false, stage: 'parallel', blocked_reason: 'USAGE_LIMIT_EXCEEDED',
          completed_workers: completedWorkers, quota_failed_workers: quotaLabels,
          exit_code: 75, ...plan, ...poolRes,
        };
      }
      const timedOutWithEdits = poolRes.results
        .filter((r) => r.exit_code === 124 && r.has_file_change)
        .map((r) => r.label);
      const stale = await markBlockedSafely();
      if (stale) return stale;
      return {
        ok: false, stage: 'parallel', exit_code: 1,
        ...(timedOutWithEdits.length ? {
          timed_out_with_edits: timedOutWithEdits,
          resume_hint: `超时节点 ${timedOutWithEdits.join(',')} 已产生文件变更，请保留工作区改动并执行定向验证/收尾修复，无需整批重跑。`,
        } : {}),
        ...plan, ...poolRes,
      };
    }
  }

  let lastFingerprint = '';
  let fixRounds = 0;
  let inspectData = null;
  let verifyRes = null;

  while (true) {
    inspectData = inspectTaskCore({ task: task.task_id });
    if (!inspectData.ok || inspectData.task.execution_token !== task.execution_token) {
      return { ok: false, code: 'STALE_TASK_ATTEMPT', exit_code: 2 };
    }
    const precheck = await runPreJudgeChecksAsync({ workspace: task.workspace, inspectSnapshot: inspectData, requireVerifyLog: false });
    const skipVerifyForStaticPrecheck = !precheck.ok && tier !== 'L0' && autoFix &&
      (inspectData.scope_violations || []).length <= 10 &&
      (precheck.blocking_issues || []).some((issue) => [
        'SYNTAX_ERROR', 'HARDCODED_SECRET', 'TEST_SKIP_GUARD',
        'GOFMT_FAILED', 'GOFMT_UNFORMATTED', 'GO_VET_FAILED', 'TS_TYPECHECK_FAILED',
      ].includes(issue.code));
    verifyRes = skipVerifyForStaticPrecheck
      ? { skipped: true, reason: 'precheck_failed', exit_code: 0, steps: [] }
      : await runVerifyFn(task);
    const latest = resolveTaskCore({ task: task.task_id });
    if (!latest.ok || latest.task.execution_token !== task.execution_token) {
      return { ok: false, code: 'STALE_TASK_ATTEMPT', exit_code: 2 };
    }
    const clean = precheck.ok && verifyRes.exit_code === 0 && !inspectData.scope_violations?.length && inspectData.zero_git_clean;
    if (clean) break;

    const normalize = (text) => String(text ?? '').trim().replace(/\x1b\[[0-9;]*m/g, '').replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?)\b/gi, '<time>');
    const failedSteps = (verifyRes.steps || []).filter((step) => step.exit_code && !step.aborted);
    const failures = failedSteps.map((step) => [step.stage, step.command, step.exit_code, normalize(step.diagnostic)]);
    const fingerprint = createHash('sha256').update(JSON.stringify([
      precheck.blocking_issues?.map((issue) => [issue.code, issue.file, normalize(issue.message)]),
      inspectData.scope_violations,
      inspectData.changes_since_baseline.leaked_harness_files,
      verifyRes.exit_code, verifyRes.code, normalize(verifyRes.message), failures,
    ])).digest('hex');

    let nonFixableReason = '';
    if (verifyRes.code === 'NO_VERIFY_PLAN') {
      nonFixableReason = 'NO_VERIFY_PLAN';
    } else if (failedSteps.length > 0 && failedSteps.every((step) => /ENOENT/i.test(String(step.diagnostic || ''))) &&
        !(precheck.blocking_issues || []).length && !(inspectData.scope_violations || []).length) {
      nonFixableReason = 'MISSING_TOOLCHAIN';
    } else if ((inspectData.scope_violations || []).length > 10) {
      nonFixableReason = 'BULK_OUT_OF_SCOPE';
    }

    if (!autoFix || fixRounds >= maxFixRounds || fingerprint === lastFingerprint || nonFixableReason) {
      if (autoFix || nonFixableReason) {
        const stale = await markBlockedSafely({ fingerprint });
        if (stale) return stale;
      }
      return {
        ok: false,
        stage: 'verify_circuit_break',
        circuit_broken: fingerprint === lastFingerprint || Boolean(nonFixableReason),
        blocked_reason: nonFixableReason,
        error_fingerprint: fingerprint,
        fix_rounds: fixRounds,
        precheck,
        verify: verifyRes,
        exit_code: 2,
      };
    }
    lastFingerprint = fingerprint;
    fixRounds++;
    await beginAttempt();
    const fixSpec = path.join(LOGS_DIR, `${task.task_id}-${task.execution_token}-autofix-r${fixRounds}.md`);
    writeUtf8(fixSpec, [
      `# ${task.task_id} 自动修复 R${fixRounds}`, '## Scope',
      ...inspectData.effective_scope.map((entry) => `- \`${entry}\``),
      '## 验证失败', JSON.stringify({ failures, issues: precheck.blocking_issues, message: verifyRes.message, violations: inspectData.scope_violations }),
    ].join('\n'));
    const fixWorker = resolveWorkerFn({ label: `F${fixRounds}`, agent: 'fast-coder', specFile: fixSpec, attempt: task.attempt });
    const fixRes = await executeWorkerPool({
      workers: [fixWorker],
      workDir: task.workspace,
      task,
      maxConcurrent: 1,
      channel: concurrencyCfg.channel,
      codexBin,
      codexHome,
      actionName: 'parallel',
    });
    if (fixRes.results[0]?.exit_code !== 0) {
      if (fixRes.results[0]?.exit_code === 75) {
        const stale = await markBlockedSafely({
          fingerprint,
          'infra-error': `USAGE_LIMIT_EXCEEDED: F${fixRounds}`,
        });
        if (stale) return stale;
        return {
          ok: false, stage: 'auto_fix_failed', fix_rounds: fixRounds,
          blocked_reason: 'USAGE_LIMIT_EXCEEDED', exit_code: 75,
        };
      }
      const stale = await markBlockedSafely({ fingerprint });
      if (stale) return stale;
      return { ok: false, stage: 'auto_fix_failed', fix_rounds: fixRounds, exit_code: 1 };
    }
  }

  const current = inspectTaskCore({ task: task.task_id });
  if (!current.ok || current.task.execution_token !== task.execution_token || current.workspace_revision !== inspectData.workspace_revision) {
    return { ok: false, stage: 'verify_revision_drift', code: 'VERIFY_REVISION_MISMATCH', exit_code: 2 };
  }
  const judge = runJudgeFn ? await runJudgeFn(task) : null;
  if (judge && !judge.ok) {
    if (judge.code !== 'JUDGE_REVISION_DRIFT' && judge.code !== 'JUDGE_IN_PROGRESS') {
      const targetPhase = judge.code === 'JUDGE_BUDGET_EXHAUSTED' || Number(task.attempt || 0) >= MAX_TASK_ATTEMPTS ? 'BLOCKED' : 'FIX_REQUIRED';
      const route = judge.code === 'JUDGE_IMPL_FIX_LIMIT' ? 'IMPL_FIX' : undefined;
      const stale = await transitionPhaseSafely(targetPhase, route ? { route } : {});
      if (stale) return stale;
    }
    return { ok: false, stage: 'judge_failed', judge, code: judge.code, exit_code: judge.exit_code || 3 };
  }
  const reviewed = inspectTaskCore({ task: task.task_id });
  if (!reviewed.ok || reviewed.task.execution_token !== task.execution_token || reviewed.workspace_revision !== inspectData.workspace_revision) {
    return { ok: false, stage: 'judge_revision_drift', code: 'JUDGE_REVISION_DRIFT', exit_code: 2 };
  }
  const archiveRes = autoArchive ? await archiveTaskCore({ task: task.task_id }) : null;
  if (archiveRes && !archiveRes.ok) return { ...archiveRes, stage: 'archive_failed', archive: archiveRes };
  return { ok: true, stage: 'done', ...plan, fix_rounds: fixRounds, verify: verifyRes, judge, ...(archiveRes ? { archive: archiveRes } : {}), exit_code: 0 };
}

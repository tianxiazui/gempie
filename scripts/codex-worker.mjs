#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MAX_TASK_ATTEMPTS,
  acquireKernelLock,
  normalizeDirKey,
  parseJudgeEvidenceText,
  ensureCodexAgentTomlModel,
  extractJudgeBlockers,
  extractScopeEntries,
  fail as failCli,
  formatCompactTimestamp,
  getHarnessPaths,
  inspectTaskCore,
  isCompleteJudgeReport,
  isExistingFile,
  isStrictlyCompleteJudgeVerdict,
  parseCliArgs as parseCliArgsLib,
  parseTomlTable,
  readJsonLinesSafe,
  readJsonSafe,
  readMagpieLibrarySubagentModels,
  readUtf8,
  resolveConcurrencyConfig,
  resolveDisplayDir,
  resolveMagpieLibraryJsonPath,
  resolveTaskCore,
  runWithConcurrency,
  splitJudgeReviewerSections,
  succeed,
  summarizeJudgeVerdicts,
  withKernelLock,
  writeJson,
  writeUtf8,
} from './harness-lib.mjs';
import { archiveTaskCore, buildReviewPack, updateTaskStatus } from './handoff.mjs';
import { runPreJudgeChecksAsync } from './pre-judge-check.mjs';
import {
  detectWindowsSandboxMode,
  findCodexBinary,
  findPathExecutable,
  findRipgrepBinary,
  formatToolchainHint,
  hasRipgrepInstalled,
  loadCatalogModelSlugs,
  loadMagpieAgentPresets,
  probeMagpieCodex,
  probeToolchain,
  normalizeAgentIdentity,
  resolveAgentPreset,
  resolveEffectiveWorkerConfig,
  resolveModelCatalogPath,
  resolveWorkerTimeoutSec,
  buildScopePrefetchContext,
} from './worker-runtime.mjs';
import { executeWorkerPool, planWorkerBatches, runPipelineCore, validateWorkerPlans } from './dag-scheduler.mjs';
import { emitHarnessReport } from './harness-report.mjs';

const { CONTROL_ROOT, LOGS_DIR, TELEMETRY_LOG_PATH } = getHarnessPaths();
const MAX_SAME_ATTEMPT_IMPL_FIX = 2;
const JUDGE_NO_EXTERNAL_SKILL_HINT = '评分规则、输出格式与增量复审要求均已内联于本提示，禁止读取 .codex/skills 或 .gemini 目录下的 SKILL.md 及主目录配置文件。';
const SUBCOMMANDS = new Set(['probe', 'agents', 'run', 'parallel', 'research', 'judge', 'precheck', 'gate', 'pipeline', 'rework', 'stats', 'help']);
const BOOLEAN_FLAGS = new Set([
  'resume-last', 'fresh', 'resume', 'no-auto-preset', 'fix', 'no-verify', 'no-judge',
  'no-archive', 'auto-archive', 'no-subagents', 'no-cache', 'no-probe-cache', 'skip-git-check',
  'dry-run', 'ephemeral', 'persist-session', 'json', 'json-only', 'quiet', 'raw-spec',
  'allow-overlap', 'allow-coarse-slice', 'no-state', 'skip-precheck', 'strict-precheck',
  'fast', 'only-failed-dimensions', 'turbo', 'auto-judge-spec', 'auto-fix', 'no-auto-fix', 'full', 'help',
]);
const ARRAY_FLAGS = new Set(['image', 'spec']);

function parseParallelSpecs(flags) {
  const rawList = [];
  if (typeof flags.specs === 'string' && flags.specs.trim()) rawList.push(...flags.specs.split(',').map((s) => s.trim()).filter(Boolean));
  if (Array.isArray(flags.spec)) rawList.push(...flags.spec.map((s) => String(s).trim()).filter(Boolean));
  if (typeof flags['spec-file'] === 'string' && flags['spec-file'].trim()) rawList.push(flags['spec-file'].trim());
  return rawList.map((entry) => {
    const m = entry.match(/^([a-z][a-z0-9-]{1,})\s*:(.+)$/i);
    return {
      agentName: m ? m[1].trim() : '',
      specFile: path.resolve(m ? m[2].trim() : entry),
    };
  });
}

function resolveHandoffTask(flags, { optional = false, role = 'exec' } = {}) {
  const res = resolveTaskCore({ task: flags.task, dir: flags.dir, role, paths: getHarnessPaths() });
  if (!res.ok) {
    if (optional) return null;
    failCli(res.code, res.message, res.candidates ? { candidates: res.candidates } : {}, res.exitCode || 1);
  }
  if ([flags['work-dir'], flags.task && flags.dir].some((dir) => dir && normalizeDirKey(dir) !== normalizeDirKey(res.task.workspace))) {
    failCli('WORKSPACE_MISMATCH', '派发目录与任务登记目录不一致。', {}, 2);
  }
  return res.task;
}

function parseOptionalTimeoutFlag(raw, name = 'timeout') {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  const n = Number(text);
  if (raw === true || !text || !Number.isFinite(n) || n < 0) {
    failCli('INVALID_TIMEOUT', `无效的 --${name} 参数 (${raw})，必须为非负数字（秒）。`, {}, 2);
  }
  return n;
}

function watchdogOptions(flags) {
  const turbo = Boolean(flags.turbo);
  return {
    turbo,
    stallTimeoutSec: parseOptionalTimeoutFlag(flags['stall-timeout'], 'stall-timeout'),
    ttftTimeoutSec: parseOptionalTimeoutFlag(flags['ttft-timeout'], 'ttft-timeout') ?? (turbo ? 45 : 60),
  };
}

function parseCoarsePlanVerdict(text) {
  const lines = String(text || '').split(/\r?\n/);
  let inFence = false;
  const maxLines = Math.min(lines.length, 25);
  for (let i = 0; i < maxLines; i++) {
    const trimmed = lines[i].trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(?:[-*]\s+)?(?:\*\*)?(?:verdict|裁决)(?:\*\*)?\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (!match) continue;
    const rawValue = match[1].replace(/^\*\*/, '').replace(/\*\*$/, '').trim();
    const tokenMatch = /^(adopt|adapt|reject|ask)(?=$|[\s(（,，;；。.：:])/i.exec(rawValue);
    if (tokenMatch) {
      return { verdict: tokenMatch[1].toLowerCase(), raw: rawValue, line: i + 1 };
    }
  }
  return null;
}

function loadCoarsePlanText(coarsePlanFile, { allowUnadopted = false } = {}) {
  const file = String(coarsePlanFile || '').trim();
  if (!file) return '';
  const abs = path.resolve(file);
  if (!isExistingFile(abs)) {
    failCli('COARSE_PLAN_NOT_FOUND', `Gemini 一级粗拆文件不存在: ${file}`, {}, 2);
  }
  const text = readUtf8(abs);
  if (text.length > 12000) {
    failCli('COARSE_PLAN_TOO_LARGE', 'Gemini 一级粗拆文件超过 12000 字符，请先压缩粗拆内容后再派发。', { size: text.length }, 2);
  }
  if (!allowUnadopted) {
    const decision = parseCoarsePlanVerdict(text);
    if (decision && (decision.verdict === 'reject' || decision.verdict === 'ask')) {
      failCli(
        'COARSE_PLAN_NOT_ADOPTED',
        `Gemini 一级粗拆前置证伪裁决为 "${decision.verdict}"（第 ${decision.line} 行），禁止进入施工派发；请向用户报告证伪结论或在确认方案后更新裁决。`,
        { verdict: decision.verdict, line: decision.line, coarse_plan_file: abs },
        2,
      );
    }
  }
  return text;
}

function buildWorkerPlanItem({ item, idx, specContent, workDir, baseName, nextAttempt, codexHome, cfgTable, opts, actionName, tag, scopeEntriesOverride }) {
  const num = idx + 1;
  const label = `${tag.toUpperCase()}${num}`;
  const catalogSlugs = loadCatalogModelSlugs(codexHome);
  const allPresets = loadMagpieAgentPresets(codexHome, catalogSlugs);
  const defaultAgent = String(opts.agent || '').trim() || (actionName === 'research' && !flagsNoAuto(opts) ? 'file-searcher' : '');
  const agentName = String(item.agentName || defaultAgent).trim();
  const agentPreset = agentName ? resolveAgentPreset(agentName, codexHome, allPresets, failCli) : null;
  const wCfg = resolveEffectiveWorkerConfig({
    modelOverride: opts.model,
    effortOverride: opts.effort,
    subagentEffortOverride: opts.subagentEffort,
    serviceTierOverride: opts.serviceTier,
    sandbox: opts.sandbox,
    codexHome,
    configDefaultModel: cfgTable?.getField('model') || '',
    configDefaultEffort: cfgTable?.getField('model_reasoning_effort') || 'medium',
    configSubagentEffort: cfgTable?.getField('agents', 'default_subagent_reasoning_effort') || 'medium',
    agentPreset,
    isJudge: actionName === 'judge',
    fastJudge: opts.fastJudge,
  });
  const attemptSummaryFile = path.join(LOGS_DIR, `${baseName}-attempt-${nextAttempt}-${tag}${num}-summary.md`);
  const attemptRunLogFile = path.join(LOGS_DIR, `${baseName}-attempt-${nextAttempt}-${tag}${num}-run.log`);
  const gitHint = !opts.rawSpec && !fs.existsSync(path.join(workDir, '.git'))
    ? '[环境提示: 当前工作区无 .git，不要执行 git status/diff]\n'
    : '';
  const windowsHint = !opts.rawSpec && process.platform === 'win32'
    ? '[环境提示: Windows PowerShell 5.1 禁用 Bash 花括号展开 {a,b}；沙箱内禁止读取主目录 .codex/.config；严禁多次单文件调用 Get-Content，需用单次命令或 rg 批量检索读取；全量验证由外部 run-verify.mjs 执行]\n'
    : '';
  const rgHint = !opts.rawSpec && !hasRipgrepInstalled()
    ? '[环境提示: 本机未安装 rg (ripgrep)，检索代码请直接使用 git grep 或 PowerShell Select-String，不要调用 rg]\n'
    : '';
  const pipelineHint = !opts.rawSpec && opts.pipelineMode && wCfg.logicalSandbox !== 'read-only'
    ? '[流水线切片模式: 仅执行本切片 Scope 的最小定向检查（如单文件语法检查或受影响单包测试），禁止在单切片内运行全仓构建与全量 E2E 测试；全仓验证由汇总后 run-verify.mjs 统一执行]\n'
    : '';
  const toolchainHint = !opts.rawSpec && wCfg.logicalSandbox !== 'read-only'
    ? (opts.toolchainHint ?? formatToolchainHint(probeToolchain({ workDir })))
    : '';
  const toolchainHintBlock = toolchainHint ? `${toolchainHint}\n` : '';
  const reviewMode = actionName === 'judge' && agentPreset?.name === 'code-reviewer'
    ? (opts.fastJudge ? '[本次评审模式：L1 快审]' : '[本次评审模式：L2 深度评审]')
    : '';
  const hasScopeOverride = Array.isArray(scopeEntriesOverride) && scopeEntriesOverride.length > 0;
  const scopeEntries = hasScopeOverride ? [...scopeEntriesOverride] : extractScopeEntries(specContent, workDir);
  const prefetch = !opts.rawSpec && wCfg.logicalSandbox !== 'read-only';
  const scopePrefetch = prefetch && !opts.deferPrefetch && scopeEntries.length > 0
    ? buildScopePrefetchContext(workDir, scopeEntries, { specText: specContent })
    : '';
  if (opts.coarsePlanText && String(opts.coarsePlanText).length > 12000) {
    failCli('COARSE_PLAN_TOO_LARGE', 'Gemini 一级粗拆文件超过 12000 字符，请先压缩粗拆内容后再派发。', { size: String(opts.coarsePlanText).length }, 2);
  }
  const coarsePlanHint = opts.coarsePlanText ? `\n[Gemini 一级粗拆]\n${String(opts.coarsePlanText)}\n[/Gemini 一级粗拆]` : '';
  const scopeContract = hasScopeOverride
    ? `\n[最终执行 Scope]\n${scopeEntries.map((entry) => `- ${entry}`).join('\n')}\n[/最终执行 Scope]`
    : '';
  const promptInput = opts.rawSpec
    ? `${specContent}${scopeContract}${coarsePlanHint}`
    : `[工作目录: ${workDir}]\n${agentPreset?.developer_instructions ? `[角色: ${agentPreset.name}]\n` : ''}${gitHint}${windowsHint}${rgHint}${toolchainHintBlock}${pipelineHint}\n${specContent}${scopeContract}${coarsePlanHint}${scopePrefetch ? `\n\n${scopePrefetch}` : ''}`;

  return {
    id: label,
    deps: [],
    index: num,
    label,
    spec_file: item.specFile,
    scope_entries: scopeEntries,
    defer_prefetch: prefetch && Boolean(opts.deferPrefetch),
    ...(prefetch && opts.deferPrefetch ? { spec_text: specContent } : {}),
    agent_preset: agentPreset ? {
      name: agentPreset.name, model: agentPreset.model, healthy: agentPreset.healthy,
      developer_instructions: agentPreset.developer_instructions,
    } : null,
    effective_model: wCfg.effectiveModel,
    model_for_cli: wCfg.modelForCli,
    effective_effort: wCfg.effectiveEffort,
    effective_subagent_effort: wCfg.effectiveSubagentEffort,
    luna_forced_max: wCfg.lunaForcedMax,
    service_tier: wCfg.configuredServiceTier,
    sandbox: wCfg.sandbox,
    logical_sandbox: wCfg.logicalSandbox,
    timeout_sec: resolveWorkerTimeoutSec({
      explicitTimeoutSec: opts.timeoutSec,
      agentName: agentPreset?.name || '',
      fastJudge: opts.fastJudge,
    }),
    no_subagents: opts.noSubagents,
    require_git: opts.requireGit,
    ephemeral: opts.ephemeral,
    attempt_summary_file: attemptSummaryFile,
    attempt_run_log_file: attemptRunLogFile,
    prompt_input: reviewMode ? `${reviewMode}\n${promptInput}` : promptInput,
  };
}

function resolveEphemeralFlag(flags) {
  if (flags['persist-session']) return false;
  if (flags.ephemeral !== undefined) return Boolean(flags.ephemeral);
  return true;
}

function flagsNoAuto(opts) {
  return Boolean(opts.noAutoPreset || opts.rawSpec);
}

function cmdProbe(flags) {
  const noCache = Boolean(flags['no-probe-cache']);
  const magpie = probeMagpieCodex({ noCache });
  const codexHome = magpie.codex_home;
  const codex = findCodexBinary({ explicitBin: flags['codex-bin'] || '', noCache });
  const presets = loadMagpieAgentPresets(codexHome, loadCatalogModelSlugs(codexHome));
  const conc = resolveConcurrencyConfig({
    cliMaxConcurrent: flags['max-concurrent'],
    cliChannel: flags.channel,
    codexHome,
    magpieDataDir: magpie.data_dir,
  });
  succeed({
    action: 'probe',
    codex_bin: codex.bin,
    version: codex.version,
    ripgrep: hasRipgrepInstalled({ noCache }),
    ripgrep_bin: findRipgrepBinary({ noCache }),
    magpie,
    windows_sandbox: detectWindowsSandboxMode(codexHome),
    concurrency_config: conc,
    agent_presets: {
      total: presets.length,
      healthy: presets.filter((p) => p.healthy).length,
      names: presets.map((p) => p.name),
    },
  });
}

function cmdAgents(flags) {
  const magpie = probeMagpieCodex({ noCache: Boolean(flags['no-probe-cache']) });
  const codexHome = magpie.codex_home;
  const catalogPath = resolveModelCatalogPath(codexHome);
  const catalogSlugs = loadCatalogModelSlugs(codexHome);
  if (flags.fix) {
    const libModels = readMagpieLibrarySubagentModels(resolveMagpieLibraryJsonPath({ codexHome }));
    for (const [slug, info] of libModels.entries()) {
      const tomlPath = path.join(codexHome, 'agents', `${slug}.toml`);
      if (isExistingFile(tomlPath)) ensureCodexAgentTomlModel(tomlPath, info.model, { syncExisting: true });
    }
  }
  const presets = loadMagpieAgentPresets(codexHome, catalogSlugs);
  const warnings = presets.flatMap((p) => p.warnings.map((w) => `${p.name}: ${w}`));
  const fallbackCount = presets.filter((p) => p.model_source !== 'toml' && p.model).length;
  succeed({
    action: 'agents',
    codex_home: codexHome,
    catalog_path: catalogPath,
    catalog_found: catalogSlugs.size > 0,
    total: presets.length,
    ok_count: presets.filter((p) => p.healthy && p.model_source === 'toml').length,
    inherit_count: presets.filter((p) => !p.model).length,
    fallback_count: fallbackCount,
    warning_count: warnings.length,
    notes: warnings,
    agents: presets.map(({ developer_instructions, ...rest }) => rest),
  });
}

function cmdStats(flags) {
  const rows = readJsonLinesSafe(TELEMETRY_LOG_PATH).filter((r) => !flags.task || r.task_id === flags.task);
  const byModel = new Map();
  for (const r of rows) {
    const m = r.model || 'unknown';
    if (!byModel.has(m)) byModel.set(m, { model: m, calls: 0, ok: 0, fail: 0, uncached_in: 0, cached_in: 0, out: 0, dur_ms: 0, rate_ms: 0 });
    const agg = byModel.get(m);
    agg.calls++;
    if (r.exit_code === 0) agg.ok++; else agg.fail++;
    agg.uncached_in += r.usage?.uncached_input_tokens || 0;
    agg.cached_in += r.usage?.cached_input_tokens || 0;
    agg.out += r.usage?.output_tokens || 0;
    agg.dur_ms += r.duration_ms || 0;
    agg.rate_ms += r.rate_duration_ms || r.duration_ms || 0;
  }
  const models = Array.from(byModel.values()).map((a) => {
    const totalIn = a.uncached_in + a.cached_in;
    return {
      model: a.model,
      calls: a.calls,
      ok_rate_pct: a.calls ? Number(((a.ok / a.calls) * 100).toFixed(1)) : 0,
      input_m: Number((a.uncached_in / 1e6).toFixed(2)),
      cached_m: Number((a.cached_in / 1e6).toFixed(2)),
      output_m: Number((a.out / 1e6).toFixed(2)),
      output_tps: a.rate_ms > 0 ? Number(((a.out * 1000) / a.rate_ms).toFixed(1)) : 0,
      cache_hit_pct: totalIn > 0 ? Number(((a.cached_in / totalIn) * 100).toFixed(1)) : 0,
    };
  });
  const lines = ['| 模型 | 调用 | 输入(M) | 已缓存(M) | 输出(M) | 实测速率(t/s) | 缓存(%) |', '|---|---:|---:|---:|---:|---:|---:|'];
  for (const m of models) lines.push(`| ${m.model} | ${m.calls} | ${m.input_m.toFixed(2)} | ${m.cached_m.toFixed(2)} | ${m.output_m.toFixed(2)} | ${m.output_tps} | ${m.cache_hit_pct}% |`);
  const payload = { action: 'stats', total_calls: rows.length, models, markdown_table: models.length ? lines.join('\n') : '无 Codex 用量' };
  if (flags['json-only']) process.stdout.write(`${JSON.stringify(payload)}\n`);
  else succeed(payload);
}

async function runVerifyChild(task, extraFlags = {}) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run-verify.mjs');
  const fallbackScript = path.join(CONTROL_ROOT, 'scripts', 'run-verify.mjs');
  const target = isExistingFile(script) ? script : fallbackScript;
  const inspect = inspectTaskCore({ task: task.task_id });
  if (inspect.ok && inspect.task?.attempt !== undefined) {
    const inspectPath = path.join(LOGS_DIR, `${task.task_id}-attempt-${inspect.task.attempt}-inspect.json`);
    writeJson(inspectPath, inspect);
  }
  const args = [target, '--task', task.task_id];
  if (extraFlags.serial) args.push('--serial');
  if (extraFlags.full) args.push('--full');
  return new Promise((resolve) => {
    execFile(process.execPath, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch {}
      resolve({ ...(parsed || {}), exit_code: err?.code ?? (parsed?.ok ? 0 : 1) });
    });
  });
}

async function executeAction(actionName, flags, boundTask = null) {
  const magpie = probeMagpieCodex({ noCache: Boolean(flags['no-probe-cache']) });
  const codexHome = magpie.codex_home;
  const cfgPath = path.join(codexHome, 'config.toml');
  const cfgTable = isExistingFile(cfgPath) ? parseTomlTable(readUtf8(cfgPath)) : null;
  let concCfg;
  try {
    concCfg = resolveConcurrencyConfig({
      cliMaxConcurrent: flags['max-concurrent'],
      cliChannel: flags.channel,
      codexHome,
      magpieDataDir: magpie.data_dir,
    });
  } catch (e) { failCli(e.workflowCode || 'INVALID_MAX_CONCURRENT', e.message, {}, 2); }

  const task = boundTask || ((!flags['work-dir'] || flags.task || flags.dir) ? resolveHandoffTask(flags) : null);
  const workDir = resolveDisplayDir(flags['work-dir'] || task?.workspace || process.cwd());
  const parsedSpecs = parseParallelSpecs(flags);
  const fellBackToPlan = parsedSpecs.length === 0 && task?.plan_path && isExistingFile(task.plan_path);
  if (fellBackToPlan) {
    parsedSpecs.push({ agentName: flags.agent || '', specFile: path.resolve(task.plan_path) });
  }
  if (parsedSpecs.length === 0) failCli('MISSING_SPEC_FILES', `${actionName} 模式必须提供 --specs 或 --spec-file。`, {}, 2);

  if (actionName === 'rework' && fellBackToPlan && task && isExistingFile(task.judge_report_path)) {
    const blockers = extractJudgeBlockers(readUtf8(task.judge_report_path));
    if (blockers.length > 0) {
      const reworkSpecPath = path.join(LOGS_DIR, `${task.task_id}-attempt-${task.attempt + 1}-rework-spec.md`);
      const scopeLines = (task.scope?.length ? task.scope : extractScopeEntries(readUtf8(task.plan_path), workDir))
        .map((entry) => `- \`${entry}\``);
      writeUtf8(reworkSpecPath, [
        `# ${task.task_id} 阻塞项定向修复`, '',
        '## Scope', ...(scopeLines.length ? scopeLines : ['- `.`']), '',
        '## 上轮裁判阻塞清单（逐条修复后核销）',
        ...blockers.map((b, idx) => `${idx + 1}. ${b}`),
      ].join('\n'));
      parsedSpecs[0] = { agentName: flags.agent || 'fast-coder', specFile: reworkSpecPath };
    }
  }

  const specContents = parsedSpecs.map(({ specFile }) => {
    if (!isExistingFile(specFile)) failCli('SPEC_FILE_NOT_FOUND', `Spec 文件不存在: ${specFile}`, {}, 2);
    return readUtf8(specFile);
  });
  const coarsePlanFile = String(flags['coarse-plan'] || '').trim();
  const coarsePlanText = loadCoarsePlanText(coarsePlanFile, { allowUnadopted: actionName === 'research' });

  const tag = actionName === 'judge' ? 'j' : actionName === 'research' ? 'r' : 'w';
  const baseName = task && actionName !== 'judge' ? task.task_id : `${task?.task_id || actionName}-${formatCompactTimestamp()}-${process.pid}`;
  const writable = !['judge', 'research'].includes(actionName);
  const nextAttempt = task ? task.attempt + (writable ? 1 : 0) : 1;
  const watchdog = watchdogOptions(flags);
  const opts = {
    agent: flags.agent || '',
    model: typeof flags.model === 'string' ? flags.model.trim() : '',
    effort: typeof flags['reasoning-effort'] === 'string' ? flags['reasoning-effort'].trim().toLowerCase() : '',
    subagentEffort: typeof flags['subagent-effort'] === 'string' ? flags['subagent-effort'].trim().toLowerCase() : '',
    serviceTier: typeof flags['service-tier'] === 'string' ? flags['service-tier'].trim() : '',
    sandbox: actionName === 'research' || actionName === 'judge' ? 'read-only' : (flags.sandbox || 'workspace-write'),
    noSubagents: Boolean(flags['no-subagents']),
    requireGit: !Boolean(flags['skip-git-check']),
    ephemeral: resolveEphemeralFlag(flags),
    rawSpec: Boolean(flags['raw-spec']),
    noAutoPreset: Boolean(flags['no-auto-preset']),
    fastJudge: Boolean(flags.fast || flags.turbo),
    pipelineMode: Boolean(flags['pipeline-mode']),
    timeoutSec: parseOptionalTimeoutFlag(flags.timeout),
    toolchainHint: !flags['raw-spec'] && writable ? formatToolchainHint(probeToolchain({ workDir })) : '',
    coarsePlanText,
  };

  const workers = parsedSpecs.map((item, idx) => buildWorkerPlanItem({
    item, idx, specContent: specContents[idx], workDir, baseName, nextAttempt, codexHome, cfgTable, opts, actionName, tag,
  }));
  validateWorkerPlans(workers, flags['allow-overlap']);
  const plan = actionName === 'parallel'
    ? planWorkerBatches(workers, concCfg, flags['allow-coarse-slice'])
    : { max_concurrent: Math.min(workers.length, concCfg.max_concurrent) };
  if (plan.code) return plan;
  if (!opts.rawSpec && flags.reviewContext) {
    for (const worker of workers) {
      worker.prompt_input += `\n${flags.reviewContext}`;
      const keyPrev = flags.reviewContextByKey?.get(`${normalizeAgentIdentity(worker.agent_preset?.name)}|${normalizeDirKey(worker.spec_file)}`);
      if (keyPrev) {
        worker.prompt_input += `\n[增量复审模式: 仅复核你上一轮未达 4 分的维度、既定阻塞项与本次修复影响的维度，并按完整四维 5 分制格式输出全部四项评分及独立裁判结论]\n你上一轮裁决全文:\n${keyPrev}`;
      }
    }
  }

  if (opts.rawSpec && actionName === 'judge') {
    for (const worker of workers) worker.prompt_input += `\n${JUDGE_NO_EXTERNAL_SKILL_HINT}`;
  }

  if (flags['dry-run']) {
    return {
      action: `${actionName}-dry-run`,
      task_id: task?.task_id || null,
      work_dir: workDir,
      ...plan,
      configured_max_concurrent: concCfg.max_concurrent,
      max_concurrent_source: concCfg.max_concurrent_source,
      channel: concCfg.channel,
      workers,
      exit_code: 0,
    };
  }

  emitHarnessReport({
    phase: actionName === 'research' ? '二级拆解开始' : 'Codex 执行开始',
    progress: actionName === 'research' ? 'Codex 已接收 Gemini 的一级粗拆输入，开始核对文件、符号和切片边界。' : `Codex 开始执行 ${workers.length} 个已确定范围的切片。`,
    resultAndReason: `当前执行角色为 ${workers.map((worker) => worker.agent_preset?.name || 'default').join('、')}，执行入口为 Codex。`,
    handling: actionName === 'research' ? '生成二级切片所需的文件和行号锚点。' : '按既定 Scope 派发 Worker，并保留验证和评审证据。',
    taskId: task?.task_id,
    attempt: nextAttempt,
      workspace: workDir,
  });

  const codexBin = findCodexBinary({ explicitBin: flags['codex-bin'] || '', noCache: Boolean(flags['no-probe-cache']) });
  const startedAt = Date.now();
  if (task && !flags['no-state'] && workers.some((worker) => worker.logical_sandbox !== 'read-only')) {
    await updateTaskStatus({ task: task.task_id, phase: 'EXEC', 'inc-attempt': true });
  }
  const poolOut = await executeWorkerPool({
    workers,
    workDir,
    task,
    maxConcurrent: plan.max_concurrent,
    channel: concCfg.channel,
    codexBin,
    codexHome,
    timeoutSec: parseOptionalTimeoutFlag(flags.timeout),
    ...watchdog,
    quiet: Boolean(flags.quiet),
    actionName,
  });

  if (poolOut.ok === false) return poolOut;
  const failed = poolOut.results.filter((r) => r.exit_code !== 0);
  const payload = {
    ...plan,
    action: actionName,
    task_id: task?.task_id || null,
    work_dir: workDir,
    wall_duration_ms: Date.now() - startedAt,
    configured_max_concurrent: concCfg.max_concurrent,
    max_concurrent_source: concCfg.max_concurrent_source,
    peak_in_flight: poolOut.peak_in_flight,
    backoff_events: poolOut.backoff_events,
    final_window: poolOut.final_window,
    total_workers: poolOut.results.length,
    succeeded_workers: poolOut.results.length - failed.length,
    failed_workers: failed.length,
    results: poolOut.results,
  };
  emitHarnessReport({
    phase: `${actionName} 完成`,
    severity: failed.length ? 'error' : 'info',
    progress: `${actionName} 已结束，完成 ${poolOut.results.length - failed.length}/${poolOut.results.length} 个执行单元。`,
    resultAndReason: failed.length ? `存在 ${failed.length} 个失败单元，原因已记录在对应摘要和运行日志中。` : '所有执行单元均返回成功退出码。',
    handling: failed.length ? '保留工作区和证据，交由流水线决定重试、修复或阻塞。' : '进入后续验证或评审阶段。',
    taskId: task?.task_id,
    attempt: nextAttempt,
    workspace: workDir,
  });
  return { ...payload, ok: failed.length === 0, exit_code: failed[0]?.exit_code || 0 };
}

function acquireJudgeLock(taskId) {
  return acquireKernelLock(path.join(LOGS_DIR, `${taskId}.judge.lock`));
}

async function runJudge(task, flags) {
  const request = { ...flags, task: task.task_id };
  if (!parseParallelSpecs(request).length) request['spec-file'] = task.plan_path;
  if (flags['dry-run']) return executeAction('judge', request, task);
  const before = inspectTaskCore({ task: task.task_id });
  if (!before.workspace_revision || !task.attempt_started_at || before.task.execution_token !== task.execution_token) {
    return { ok: false, code: 'JUDGE_CONTEXT_INVALID', exit_code: 2 };
  }
  const lock = await acquireJudgeLock(task.task_id);
  if (!lock.acquired) {
    return {
      ok: false,
      code: 'JUDGE_IN_PROGRESS',
      message: '当前任务已有正在执行的裁判进程，禁止并发重复派发。',
      exit_code: 2,
    };
  }
  try {
    return await runLockedJudge(task, flags, request, before, lock);
  } finally {
    await lock.release();
  }
}

async function rejectPreflight(task, code, message, details) {
  let phase = task.phase;
  if (phase === 'EXEC' || phase === 'READY_FOR_ACCEPT') {
    if (['MISSING_TOOLCHAIN', 'NO_VERIFY_PLAN'].includes(code)) phase = 'BLOCKED';
    else if (code === 'VERIFY_EVIDENCE_MISSING') phase = 'EXEC';
    else phase = task.attempt >= MAX_TASK_ATTEMPTS ? 'BLOCKED' : 'FIX_REQUIRED';
  }
  try {
    await updateTaskStatus({
      task: task.task_id, phase, attempt: task.attempt,
      'expected-token': task.execution_token, 'expected-phase': task.phase,
    });
  } catch (error) {
    if (error.workflowCode !== 'STALE_TASK_ATTEMPT') throw error;
    return { ok: false, code: 'JUDGE_REVISION_DRIFT', exit_code: 2 };
  }
  return { ok: false, exit_code: 2, code, message, preflight_phase: phase, ...details };
}

async function runLockedJudge(task, flags, request, before, lock) {
  const judgeState = readJsonSafe(task.state_path, null);
  if (!judgeState || judgeState.execution_token !== task.execution_token || judgeState.phase !== task.phase) {
    return { ok: false, code: 'JUDGE_REVISION_DRIFT', exit_code: 2 };
  }
  const sameAttemptImplFixCount = judgeState && judgeState.same_attempt_impl_fix_token === task.execution_token
    ? (Number(judgeState.same_attempt_impl_fix_count) || 0) : 0;
  if (sameAttemptImplFixCount >= MAX_SAME_ATTEMPT_IMPL_FIX) {
    return {
      ok: false,
      code: 'JUDGE_IMPL_FIX_LIMIT',
      message: `当前轮次 (attempt ${task.attempt}) 已连续 ${sameAttemptImplFixCount} 次判定 IMPL_FIX，禁止继续在同轮零散点修后空转重审；请先通过 fast-coder 或开启新 attempt 批量核销阻塞项后再复审。`,
      same_attempt_impl_fix_count: sameAttemptImplFixCount,
      exit_code: 2,
    };
  }
  const report = task.judge_report_path;
  const pack = buildReviewPack({ task });
  if (pack.workspace_revision !== before.workspace_revision) {
    return { ok: false, code: 'JUDGE_REVISION_DRIFT', exit_code: 2 };
  }
  if (pack.scope_violations.length) {
    return rejectPreflight(task, 'SCOPE_DRIFT_BEFORE_JUDGE',
      '裁判前检测到 Scope 越界，请核对文件并通过 handoff.mjs scope-add 登记允许的变更。',
      { scope_violations: pack.scope_violations, review_pack_path: pack.review_pack_path });
  }
  if (!pack.verification.valid) {
    const code = pack.verification.status === 'failed' ? 'VERIFY_FAILED' : 'VERIFY_EVIDENCE_MISSING';
    return rejectPreflight(task, code, pack.verification.reason + '，请重新执行 run-verify.mjs。', {
      verify_status: pack.verification.status, verify_reason: pack.verification.reason,
      review_pack_path: pack.review_pack_path,
    });
  }
  request.reviewContext = [
    readUtf8(pack.review_pack_path),
    '独立评审以上实际变更与验证证据。输出独立裁判结论（PASS、IMPL_FIX、ARCH_MISMATCH 或 EVIDENCE_ONLY），',
    '并分别按 5 分制输出需求贴合与 Scope 纯净度、边界与异常完备性、架构契约一致性、可运行证据完整度，每项格式为 名称: N/5。',
    !pack.diff_complete
      ? `[评审包差异不完整] 必须定向核对省略的变更（可结合任务基线${pack.baseline_path ? ` ${pack.baseline_path}` : ''} 或 git diff 补查），禁止全仓扫描或读取敏感路径。无法核实的差异须列为证据缺口，不得判定 PASS。`
      : (flags.fast || flags.turbo || flags['only-failed-dimensions'])
      ? '[终端只读裁剪: 本次 Review Pack 已内联 Diff 与 verify 摘要，禁止调用终端命令扫描全仓，直接基于 Review Pack 裁决]'
      : '',
    JUDGE_NO_EXTERNAL_SKILL_HINT,
  ].filter(Boolean).join('\n');
  const isValidFailedVerdict = (text) => {
    const s = summarizeJudgeVerdicts([text]);
    return s.valid && !s.passed;
  };
  const findPreviousFailedJudge = () => {
    const checkFile = (file) => {
      if (!isExistingFile(file)) return '';
      const text = readUtf8(file).replace(/裁判进行中/g, '').trim();
      if (!text) return '';
      const sec = splitJudgeReviewerSections(text);
      return sec.valid && !sec.allNodesPass ? text : '';
    };
    const direct = checkFile(report);
    if (direct) return direct;
    try {
      const prefix = `${task.task_id}-attempt-`;
      const candidates = fs.readdirSync(LOGS_DIR)
        .filter((name) => name.startsWith(prefix) && name.endsWith('-judge.md'))
        .map((name) => ({ full: path.join(LOGS_DIR, name), mtime: fs.statSync(path.join(LOGS_DIR, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const item of candidates) {
        const text = checkFile(item.full);
        if (text) return text;
      }
    } catch {}
    return '';
  };
  const failedBodyByKey = new Map();
  let onlyFailed = flags['only-failed-dimensions'];
  if (onlyFailed) {
    const previousSummary = findPreviousFailedJudge();
    if (previousSummary) {
      const sec = splitJudgeReviewerSections(previousSummary);
      const callerSpecs = parseParallelSpecs(request);
      const defaultAgent = String(request.agent || '').trim();
      const requestedPairs = callerSpecs.length
        ? callerSpecs.map((s) => ({ agent: String(s.agentName || defaultAgent).trim() || 'default', spec: s.specFile }))
        : [{ agent: defaultAgent || 'default', spec: task.plan_path }];
      if (sec.hasTags) {
        const nextSpecPairs = [];
        for (const reqPair of requestedPairs) {
          const reqAgentNorm = normalizeAgentIdentity(reqPair.agent);
          const reqSpecKey = normalizeDirKey(reqPair.spec);
          const exactMatches = sec.sections.filter((s) =>
            normalizeAgentIdentity(s.agent) === reqAgentNorm && s.spec && normalizeDirKey(s.spec) === reqSpecKey
          );
          if (exactMatches.length > 1) {
            return { ok: false, code: 'AMBIGUOUS_JUDGE_HISTORY', message: '历史裁决存在重复的裁判与规格记录。', exit_code: 2 };
          }
          if (exactMatches.length === 1) {
            if (isValidFailedVerdict(exactMatches[0].body)) {
              nextSpecPairs.push(reqAgentNorm === 'default' ? reqPair.spec : `${reqPair.agent.trim()}:${reqPair.spec}`);
              failedBodyByKey.set(`${reqAgentNorm}|${reqSpecKey}`, exactMatches[0].body);
            }
            continue;
          }
          const untagged = sec.sections.filter((s) =>
            normalizeAgentIdentity(s.agent) === reqAgentNorm && !s.spec
          );
          const reqCount = requestedPairs.filter((p) =>
            normalizeAgentIdentity(p.agent) === reqAgentNorm
          ).length;
          if (untagged.length > 1 || (untagged.length === 1 && reqCount > 1)) {
            return { ok: false, code: 'AMBIGUOUS_JUDGE_HISTORY', message: '历史裁决存在无法唯一匹配的无规格裁判记录。', exit_code: 2 };
          }
          if (untagged.length === 1 && isValidFailedVerdict(untagged[0].body)) {
            nextSpecPairs.push(reqAgentNorm === 'default' ? reqPair.spec : `${reqPair.agent.trim()}:${reqPair.spec}`);
            failedBodyByKey.set(`${reqAgentNorm}|${reqSpecKey}`, untagged[0].body);
          }
        }
        if (nextSpecPairs.length > 0) {
          delete request['spec-file'];
          delete request.specs;
          delete request.agent;
          request.spec = nextSpecPairs;
        } else if (flags['auto-only-failed']) {
          onlyFailed = false;
          request['only-failed-dimensions'] = false;
        } else {
          return { ok: false, code: 'NO_MATCHING_FAILED_REVIEWERS', message: '历史失败裁判与当前请求规格无匹配项。', exit_code: 2 };
        }
      } else if (requestedPairs.length === 1) {
        request.reviewContext += `\n[增量复审模式: 仅复核上一轮裁判未达 4 分的维度、既定阻塞项与本次修复影响的维度，并按完整四维 5 分制格式输出全部四项评分及独立裁判结论]\n上轮裁决全文:\n${previousSummary}`;
      } else {
        return { ok: false, code: 'AMBIGUOUS_JUDGE_HISTORY', message: '无节点标记的历史裁决无法唯一匹配多个复审节点。', exit_code: 2 };
      }
    }
  }
  if (failedBodyByKey.size > 0) {
    request.reviewContextByKey = failedBodyByKey;
  }
  const result = await executeAction('judge', request, task);
  if (!result.ok) return result;
  const after = inspectTaskCore({ task: task.task_id });
  if (before.workspace_revision !== after.workspace_revision || after.task.execution_token !== task.execution_token) {
    return { ok: false, code: 'JUDGE_REVISION_DRIFT', exit_code: 2 };
  }
  const rawReviews = result.results.map((item) => isExistingFile(item.summary_file) ? readUtf8(item.summary_file) : '');
  const summary = summarizeJudgeVerdicts(rawReviews);
  if (!summary.valid) {
    return {
      ...result,
      judge_report_path: report,
      ok: false,
      exit_code: 3,
      code: onlyFailed ? 'JUDGE_INCOMPLETE_VERDICT' : 'JUDGE_FAILED',
    };
  }
  const reviews = result.results.map((item, idx) => {
    const text = rawReviews[idx];
    const agentTag = item.subagent || 'default';
    return `[裁判角色: ${agentTag} | 规格: ${item.spec_file || ''}]\n${text}\n[/裁判节点]`;
  });
  const passed = summary.passed;
  const finalReport = [`Attempt-ID: ${before.task.execution_token}`, `Workspace-SHA256: ${before.workspace_revision}`, ...reviews,
    ...(passed ? [] : [`独立裁判结论: ${summary.decision}`])].join('\n');
  if (!isCompleteJudgeReport(finalReport)) {
    return {
      ...result,
      judge_report_path: report,
      ok: false,
      exit_code: 3,
      code: onlyFailed ? 'JUDGE_INCOMPLETE_VERDICT' : 'JUDGE_FAILED',
    };
  }
  const tmpReport = `${report}.${process.pid}.${Date.now()}.tmp`;
  writeUtf8(tmpReport, finalReport);
  const stateLockPath = path.join(LOGS_DIR, `${task.task_id}.state.lock`);
  const commit = await withKernelLock(stateLockPath, () => {
    const liveState = readJsonSafe(task.state_path, null);
    if (Number(liveState?.attempt) !== Number(task.attempt) ||
        liveState?.execution_token !== task.execution_token || !lock.ownsLock()) {
      fs.rmSync(tmpReport, { force: true });
      return { drifted: true };
    }
    fs.renameSync(tmpReport, report);
    const prevCount = liveState.same_attempt_impl_fix_token === task.execution_token
      ? (Number(liveState.same_attempt_impl_fix_count) || 0) : 0;
    const nextCount = passed !== true && summary.decision === 'IMPL_FIX' ? prevCount + 1 : 0;
    liveState.same_attempt_impl_fix_count = nextCount;
    liveState.same_attempt_impl_fix_token = task.execution_token;
    writeJson(task.state_path, liveState);
    return { drifted: false, nextCount };
  });
  if (commit.drifted) {
    return { ok: false, code: 'JUDGE_REVISION_DRIFT', exit_code: 2 };
  }
  const blockers = !passed && summary.decision === 'IMPL_FIX' ? extractJudgeBlockers(finalReport) : [];
  return {
    ...result,
    judge_report_path: report,
    same_attempt_impl_fix_count: commit.nextCount,
    ...(blockers.length ? { blockers } : {}),
    ok: passed,
    exit_code: passed ? 0 : 3,
    ...(!passed && { code: 'JUDGE_FAILED' }),
  };
}

async function runGate(flags) {
  let task = resolveHandoffTask(flags, { role: 'accept' });
  if (flags['dry-run']) return { action: 'gate-dry-run', task_id: task.task_id, verify: !flags['no-verify'], judge: !flags['no-judge'] };
  const retryFix = task.phase === 'FIX_REQUIRED' && !flags['no-judge'];
  if (!flags['no-verify'] && (!task.attempt_started_at || retryFix)) {
    await updateTaskStatus({
      task: task.task_id, phase: 'EXEC',
      'expected-phase': task.phase, 'expected-token': task.execution_token,
    });
    task = resolveHandoffTask({ task: task.task_id });
  }
  const verify = flags['no-verify'] ? { skipped: true } : await runVerifyChild(task, flags);
  if (verify.exit_code) {
    const failed = { ok: false, stage: 'verify', verify, exit_code: verify.exit_code };
    if (!task.execution_token || !['EXEC', 'READY_FOR_ACCEPT'].includes(task.phase)) return failed;
    const infrastructure = ['MISSING_TOOLCHAIN', 'NO_VERIFY_PLAN'].includes(verify.code);
    const rejection = await rejectPreflight(task, infrastructure ? verify.code : 'VERIFY_FAILED',
      verify.message || '门禁验证失败', {});
    return { ...failed, ...rejection, exit_code: verify.exit_code };
  }
  let judgeFlags = flags;
  const callerSpecs = parseParallelSpecs(flags);
  const hasExplicitAgentSpec = callerSpecs.some((item) => Boolean(item.agentName));
  if (!flags['no-judge'] && !flags.agent && !flags.model && !hasExplicitAgentSpec) {
    const baseSpec = callerSpecs[0]?.specFile || task.plan_path;
    const suggested = pipelineReviewers({ ...task, plan_path: baseSpec }, flags.fast ? 'fast' : 'full', '');
    const { codex_home: codexHome } = probeMagpieCodex();
    const presets = loadMagpieAgentPresets(codexHome, loadCatalogModelSlugs(codexHome));
    const healthyTomlNames = new Set(presets.filter((p) => p.healthy && p.ext === '.toml' && p.model_source === 'toml' && typeof p.model === 'string' && p.model.trim()).map((p) => p.name));
    const reviewers = suggested.agent ? [suggested.agent] : parseParallelSpecs(suggested).map((item) => item.agentName);
    if (reviewers.length && reviewers.every((name) => healthyTomlNames.has(name))) {
      if (suggested.spec) {
        const { 'spec-file': _omit1, specs: _omit2, ...rest } = flags;
        const specTargets = callerSpecs.length
          ? reviewers.flatMap((agent) => callerSpecs.map((item) => `${agent}:${item.specFile}`))
          : suggested.spec;
        judgeFlags = { ...rest, spec: specTargets };
      } else {
        judgeFlags = { ...flags, ...suggested };
      }
    } else if (reviewers.length) {
      const missing = reviewers.filter((name) => !healthyTomlNames.has(name));
      return {
        ok: false,
        stage: 'judge',
        code: 'JUDGE_PRESET_UNAVAILABLE',
        message: `缺少或未绑定健康 TOML 模型的裁判预设: ${missing.join(', ')}`,
        missing_presets: missing,
        exit_code: 2,
      };
    }
  }
  const judge = flags['no-judge'] ? { skipped: true } : await runJudge(task, judgeFlags);
  if (judge.exit_code) return { ok: false, stage: 'judge', judge, exit_code: judge.exit_code };
  const archive = flags['auto-archive'] ? await archiveTaskCore({ task: task.task_id }) : undefined;
  return { action: 'gate', verify, judge, archive, ok: archive?.ok ?? true, exit_code: archive?.exit_code ?? 0, code: archive?.code };
}

function pipelineReviewers(task, judgeTier, override) {
  if (override) return { agent: override };
  return { agent: 'code-reviewer' };
}

async function cmdPipeline(flags) {
  parseOptionalTimeoutFlag(flags.timeout);
  const task = resolveHandoffTask(flags);
  const magpie = probeMagpieCodex({ noCache: Boolean(flags['no-probe-cache']) });
  const codexHome = magpie.codex_home;
  const cfgTable = isExistingFile(path.join(codexHome, 'config.toml')) ? parseTomlTable(readUtf8(path.join(codexHome, 'config.toml'))) : null;
  let concCfg;
  try {
    concCfg = resolveConcurrencyConfig({ cliMaxConcurrent: flags['max-concurrent'], cliChannel: flags.channel, codexHome, magpieDataDir: magpie.data_dir });
  } catch (e) { failCli(e.workflowCode || 'INVALID_MAX_CONCURRENT', e.message, {}, 2); }
  const dag = flags.dag === undefined ? {} : typeof flags.dag === 'string' && readJsonSafe(path.resolve(flags.dag), null);
  if (!dag || typeof dag !== 'object' || Array.isArray(dag)) failCli('INVALID_DAG_FILE', '无法读取有效的 DAG 对象。', {}, 2);
  const coarsePlanFile = String(flags['coarse-plan'] || dag.coarse_plan_file || '').trim();
  const coarsePlanText = loadCoarsePlanText(coarsePlanFile);
  if (!flags['dry-run']) {
    emitHarnessReport({
      phase: '一级粗拆交接',
      progress: coarsePlanText ? 'Codex 已收到 Gemini 的一级粗拆文件。' : 'Codex 未收到 Gemini 的独立粗拆文件，改用当前 Plan 和明确 Scope 继续细化。',
      resultAndReason: coarsePlanText ? '粗拆内容已注入二级 Worker 上下文。' : '当前入口没有提供 coarse_plan_file，因此没有额外粗拆上下文。',
      handling: coarsePlanText ? '按粗拆边界生成二级 DAG 并执行。' : '继续依据现有规格生成二级 DAG，并在回报中保留输入缺失记录。',
      taskId: task?.task_id,
      workspace: task?.workspace,
    });
  }
  const tier = String(flags.tier || dag.tier || 'L1').toUpperCase();
  const judgeTier = flags['judge-tier'] ?? dag.judge_tier ?? (tier === 'L1' ? 'fast' : 'full');
  const rounds = flags['max-fix-rounds'] ?? dag.max_fix_rounds ?? 2;
  const maxFixRounds = Number(rounds);
  if (!['L0', 'L1', 'L2'].includes(tier) || !['skip', 'fast', 'full'].includes(judgeTier) ||
      !/^\d+$/.test(String(rounds)) || !Number.isSafeInteger(maxFixRounds) ||
      ['auto_fix', 'auto_archive'].some((key) => dag[key] !== undefined && typeof dag[key] !== 'boolean')) {
    failCli('INVALID_DAG_FILE', '流水线层级、自动修复、归档或修复轮次配置无效。', {}, 2);
  }
  const codexBin = flags['dry-run'] ? null : findCodexBinary({ explicitBin: flags['codex-bin'] || '', noCache: Boolean(flags['no-probe-cache']) });

  const toolchain = probeToolchain({ workDir: task.workspace });
  const toolchainHint = formatToolchainHint(toolchain);
  const out = await runPipelineCore({
    toolchain,
    watchdog: watchdogOptions(flags),
    task,
    dag,
    tier,
    fallbackSpecs: parseParallelSpecs(flags).map(({ agentName, specFile }) => agentName ? `${agentName}:${specFile}` : specFile),
    dryRun: Boolean(flags['dry-run']),
    allowOverlap: Boolean(flags['allow-overlap']),
    allowCoarseSlice: Boolean(flags['allow-coarse-slice']),
    autoFix: !flags['no-auto-fix'] && (flags['auto-fix'] ?? dag.auto_fix ?? (tier !== 'L0')),
    maxFixRounds,
    autoArchive: !flags['no-archive'] && Boolean(flags['auto-archive'] || dag.auto_archive),
    runJudgeFn: tier === 'L0' || judgeTier === 'skip' ? null : (current) => runJudge(current, {
      task: current.task_id, channel: flags.channel, 'codex-bin': flags['codex-bin'],
      ...pipelineReviewers(current, judgeTier, flags['judge-agent']),
      fast: judgeTier === 'fast',
      turbo: flags.turbo,
      'stall-timeout': flags['stall-timeout'],
      'ttft-timeout': flags['ttft-timeout'],
      ...(flags.timeout !== undefined ? { timeout: flags.timeout } : {}),
      ...(flags['only-failed-dimensions'] === undefined && Number(current.attempt) >= 2
        ? { 'only-failed-dimensions': true, 'auto-only-failed': true }
        : { 'only-failed-dimensions': [true, 'true'].includes(flags['only-failed-dimensions']) }),
    }),
    concurrencyCfg: concCfg,
    codexBin,
    codexHome,
    resolveWorkerFn: ({ label, agent, specFile, attempt, scope_entries }) => buildWorkerPlanItem({
      item: { agentName: agent, specFile },
      idx: 0,
      specContent: readUtf8(specFile),
      workDir: task.workspace,
      baseName: task.task_id,
      nextAttempt: attempt,
      codexHome,
      cfgTable,
      opts: {
        agent,
        model: flags.model || '',
        effort: flags['reasoning-effort'] || '',
        subagentEffort: flags['subagent-effort'] || '',
        serviceTier: flags['service-tier'] || '',
        sandbox: 'workspace-write',
        ephemeral: resolveEphemeralFlag(flags),
        pipelineMode: true,
        toolchainHint,
        deferPrefetch: !flags['dry-run'],
        timeoutSec: flags.timeout,
        coarsePlanText,
      },
      actionName: 'parallel',
      tag: label.toLowerCase(),
      scopeEntriesOverride: scope_entries,
    }),
    runVerifyFn: (t) => runVerifyChild(t, flags),
  });
  process.exitCode = out.exit_code || 0;
  succeed(out);
}

async function main() {
  const { command, flags } = parseCliArgsLib(process.argv, { booleanFlags: BOOLEAN_FLAGS, arrayFlags: ARRAY_FLAGS, subcommands: SUBCOMMANDS, defaultCommand: 'run' });
  if (flags['dry-run']) flags['no-probe-cache'] = true;
  if (command === 'help' || flags.help) return succeed({
    action: 'help', commands: [...SUBCOMMANDS],
    usage: 'node scripts/codex-worker.mjs <command> [flags]',
    options: {
      '--task <id> | --dir <path>': '通过编号或工作区定位活动任务',
      '--work-dir <path>': '独立执行目录，使用 --spec-file 或 --specs 提供规格',
      '--spec-file <path> | --specs <a,b>': '单个或多个规格，可使用角色名前缀',
      '--agent <name>': '指定默认执行角色',
      '--channel auto|app-server|exec': '选择执行通道',
      '--timeout <sec>': '单次执行总时限，0 关闭',
      '--stall-timeout <sec>': '首次输出后的静默时限，0 关闭',
      '--ttft-timeout <sec>': '首次输出前的静默时限，0 关闭',
      '--no-auto-preset': '关闭 research 默认角色',
      '--raw-spec': '使用原始规格，关闭自动预设和源码预取',
      '--coarse-plan <file>': '读取 Gemini 生成的一级粗拆结果并注入二级切片 Worker',
    },
    examples: [
      'node scripts/codex-worker.mjs research --work-dir . --spec-file plan.md --dry-run',
      'node scripts/codex-worker.mjs pipeline --task <id> --dag dag.json --dry-run',
    ],
  });
  if (flags.workspace !== undefined) failCli('UNKNOWN_FLAG', '请用 --dir 定位活动任务，独立执行请用 --work-dir。', {}, 2);
  for (const key of ['task', 'dir', 'work-dir', 'spec-file', 'specs', 'agent', 'channel', 'dag', 'coarse-plan']) {
    if (flags[key] !== undefined && (typeof flags[key] !== 'string' || !flags[key].trim())) {
      failCli('MISSING_FLAG_VALUE', '请为 --' + key + ' 提供非空参数值。', {}, 2);
    }
  }
  if (!Array.isArray(flags.spec) || flags.spec.some(value => !value.trim())) {
    failCli('MISSING_FLAG_VALUE', '请为 --spec 提供规格文件路径。', {}, 2);
  }
  for (const dir of [flags.dir, flags['work-dir']]) {
    if (dir && !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      failCli('DIR_NOT_FOUND', '工作目录不存在或不是目录 ' + dir, {}, 2);
    }
  }
  if (command === 'probe') return cmdProbe(flags);
  if (command === 'agents') return cmdAgents(flags);
  if (command === 'stats') return cmdStats(flags);
  if (command === 'precheck') {
    const snap = inspectTaskCore({ task: flags.task, dir: flags.dir });
    if (!snap.ok) failCli(snap.code, snap.message, {}, snap.exitCode || 1);
    const res = await runPreJudgeChecksAsync({ workspace: snap.task.workspace, inspectSnapshot: snap, requireVerifyLog: !flags['no-verify'] });
    if (!res.ok) process.exitCode = 2;
    return succeed({ action: 'precheck', ...res });
  }
  if (command === 'pipeline') return cmdPipeline(flags);
  let result;
  if (command === 'gate') result = await runGate(flags);
  else if (command === 'judge' && (flags.task || !flags['work-dir'])) result = await runJudge(resolveHandoffTask(flags, { role: 'accept' }), flags);
  else result = await executeAction(command, flags);
  process.exitCode = result.exit_code || 0;
  succeed(result);
}

const isCliMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCliMain) {
  main().catch((err) => failCli(err.workflowCode || 'CODEX_WORKER_FATAL', err?.message || String(err), {}, err.workflowCode ? 2 : 1));
}

export { probeMagpieCodex, findCodexBinary, findRipgrepBinary, hasRipgrepInstalled, findPathExecutable, loadCatalogModelSlugs, runWithConcurrency };

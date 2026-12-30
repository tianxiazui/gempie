import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import {
  CLAUDE_MODEL_RE,
  appendJsonLine,
  buildWinCmdSpawn,
  enforceLunaMaxEffort,
  ensureDir,
  findMagpieExe,
  getHarnessPaths,
  isExistingFile,
  isLunaModel,
  isSensitiveReviewPath,
  normalizeDirKey,
  normalizeRelPath,
  parseCodexAgentToml,
  parseJudgeEvidenceText,
  parseTomlTable,
  readJsonSafe,
  readMagpieLibrarySubagentModels,
  readMagpieProviderModels,
  readUtf8,
  resolveConcurrencyConfig,
  resolveMagpieLibraryJsonPath,
  resolveMagpieProvidersJsonPath,
  writeUtf8,
} from './harness-lib.mjs';

const { CONTROL_ROOT, RUNTIME_DIR, LOGS_DIR } = getHarnessPaths();
const PROBE_CACHE_PATH = path.join(RUNTIME_DIR, '.probe-cache.json');
const PROBE_TTL_MS = 10 * 60 * 1000;
const USAGE_FIELDS = ['input_tokens', 'uncached_input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const TOOL_ITEM_TYPES = new Set(['command_execution', 'mcp_tool_call', 'file_change', 'web_search', 'collab_tool_call', 'SpawnAgent']);
const pathLookupCache = new Map();
const execProbeCache = new Map();

export function findPathExecutable(cmdName, { noCache = false, env = process.env } = {}) {
  const useCache = env === process.env;
  if (useCache && !noCache && pathLookupCache.has(cmdName)) return pathLookupCache.get(cmdName);
  const pathKey = Object.keys(env || {}).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const pathEnv = String(env?.[pathKey] || '');
  const dirs = pathEnv.split(path.delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const exts = process.platform === 'win32' ? (env?.PATHEXT || process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  let found = null;
  outer: for (const dir of dirs) {
    for (const ext of exts) {
      for (const s of ext ? [ext.toLowerCase(), ext] : ['']) {
        const candidate = path.join(dir, cmdName + s);
        if (isExistingFile(candidate)) { found = candidate; break outer; }
      }
    }
  }
  if (useCache) pathLookupCache.set(cmdName, found);
  return found;
}

export function probeToolchain({ workDir = '', env = process.env, noCache = false, controlRoot } = {}) {
  const effectiveEnv = buildChildEnvWithManagedBin(env, controlRoot || getHarnessPaths().CONTROL_ROOT);
  const rgBin = env === process.env
    ? findRipgrepBinary({ noCache, controlRoot })
    : (findPathExecutable('rg', { noCache, env: effectiveEnv }) || (() => {
        const root = controlRoot || getHarnessPaths().CONTROL_ROOT;
        const cand = path.join(path.resolve(root), 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg');
        return isExistingFile(cand) ? cand : null;
      })());
  const tools = {
    node: findPathExecutable('node', { noCache, env: effectiveEnv }),
    rg: rgBin,
    go: findPathExecutable('go', { noCache, env: effectiveEnv }),
    gofmt: findPathExecutable('gofmt', { noCache, env: effectiveEnv }),
    cargo: findPathExecutable('cargo', { noCache, env: effectiveEnv }),
  };
  const project = {
    has_go: Boolean(workDir && isExistingFile(path.join(workDir, 'go.mod'))),
    has_node: Boolean(workDir && isExistingFile(path.join(workDir, 'package.json'))),
    has_rust: Boolean(workDir && isExistingFile(path.join(workDir, 'Cargo.toml'))),
  };
  const missing = [];
  if (project.has_go) {
    if (!tools.go) missing.push('go');
    if (!tools.gofmt) missing.push('gofmt');
  }
  if (project.has_rust && !tools.cargo) missing.push('cargo');
  return { tools, project, missing };
}

export function formatToolchainHint(toolchain) {
  if (!toolchain?.missing?.length) return '';
  const relevant = new Set(['node', 'rg']);
  if (toolchain.project?.has_go) { relevant.add('go'); relevant.add('gofmt'); }
  if (toolchain.project?.has_rust) relevant.add('cargo');
  const lines = ['[本机工具链]'];
  for (const name of relevant) {
    lines.push(`${name}: ${toolchain.tools?.[name] ? 'available' : 'unavailable'}`);
  }
  lines.push('[执行约束] 禁止跨磁盘搜索缺失的编译器；继续完成本切片代码修改；摘要中明确记录待验证项目；全量验证由调度器统一执行。');
  return lines.join('\n');
}

export function findRipgrepBinary({ noCache = false, controlRoot } = {}) {
  if (controlRoot) {
    const exeName = process.platform === 'win32' ? 'rg.exe' : 'rg';
    const managed = path.join(path.resolve(controlRoot), 'bin', exeName);
    if (isExistingFile(managed)) return managed;
  }
  const pathHit = findPathExecutable('rg', { noCache });
  if (pathHit) return pathHit;
  const root = controlRoot || getHarnessPaths().CONTROL_ROOT;
  const exeName = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const managed = path.join(path.resolve(root), 'bin', exeName);
  return isExistingFile(managed) ? managed : null;
}

export const hasRipgrepInstalled = (opts = {}) => Boolean(findRipgrepBinary(opts));

export function buildChildEnvWithManagedBin(baseEnv = process.env, controlRoot = getHarnessPaths().CONTROL_ROOT) {
  const env = { ...baseEnv };
  if (!Object.keys(env).some((key) => key.toLowerCase() === 'gocache')) {
    env.GOCACHE = path.join(os.tmpdir(), 'gempie-go-build-cache');
  }
  const binDir = path.join(path.resolve(controlRoot), 'bin');
  if (!fs.existsSync(binDir)) return env;
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || (process.platform === 'win32' ? 'Path' : 'PATH');
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const targetNorm = norm(binDir);
  const existing = String(env[pathKey] || '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter((d) => d && norm(d.replace(/^"(.*)"$/, '$1')) !== targetNorm);
  env[pathKey] = [binDir, ...existing].join(path.delimiter);
  return env;
}

export function probeMagpieCodex({ noCache = false } = {}) {
  const empty = { detected: false, magpie_bin: null, codex_home: null, agents_dir: null, sessions_dir: null, data_dir: null, source: 'none' };
  const envHome = process.env.CODEX_HOME?.trim();
  if (envHome) {
    const abs = path.resolve(envHome);
    return { ...empty, codex_home: abs, agents_dir: path.join(abs, 'agents'), sessions_dir: path.join(abs, 'sessions'), source: 'env:CODEX_HOME' };
  }
  const cacheKey = process.env.MAGPIE_BIN || 'default';
  if (!noCache && !process.env.GEMPIE_NO_PROBE_CACHE) {
    const cache = readJsonSafe(PROBE_CACHE_PATH, null);
    if (cache?.magpie?.[cacheKey] && Date.now() - cache.magpie[cacheKey].ts < PROBE_TTL_MS) return cache.magpie[cacheKey].data;
  }
  const magpieExe = findMagpieExe();
  let codexHome = path.join(os.homedir(), '.codex');
  let detected = false;
  if (magpieExe) {
    try {
      const out = execFileSync(magpieExe, ['codex'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true });
      const m = out.match(/codex[_\s-]*home\s*[:=]\s*(.+)/i);
      if (m?.[1]) codexHome = path.resolve(m[1].trim());
      detected = true;
    } catch {}
  }
  if (!detected && fs.existsSync(path.join(os.homedir(), '.config', 'magpie', 'gateway.json'))) detected = true;
  const result = {
    detected,
    magpie_bin: magpieExe,
    codex_home: codexHome,
    agents_dir: path.join(codexHome, 'agents'),
    sessions_dir: path.join(codexHome, 'sessions'),
    data_dir: process.env.MAGPIE_DATA_DIR?.trim() || path.join(os.homedir(), '.config', 'magpie'),
    source: detected ? 'magpie' : 'default',
  };
  if (noCache || process.env.GEMPIE_NO_PROBE_CACHE) return result;
  try {
    const cache = readJsonSafe(PROBE_CACHE_PATH, {}) || {};
    cache.magpie ??= {}; cache.magpie[cacheKey] = { ts: Date.now(), data: result };
    writeUtf8(PROBE_CACHE_PATH, JSON.stringify(cache, null, 2));
  } catch {}
  return result;
}

export function findCodexBinary({ explicitBin = '', noCache = false } = {}) {
  const override = explicitBin || process.env.CODEX_BIN || '';
  if (override) {
    const resolved = path.resolve(override);
    if (isExistingFile(resolved)) return { bin: resolved, version: 'override', is_override: true };
  }
  const cacheKey = 'codex';
  if (!noCache && !process.env.GEMPIE_NO_PROBE_CACHE) {
    const cache = readJsonSafe(PROBE_CACHE_PATH, null);
    if (cache?.codex?.[cacheKey] && Date.now() - cache.codex[cacheKey].ts < PROBE_TTL_MS && isExistingFile(cache.codex[cacheKey].bin)) {
      return { bin: cache.codex[cacheKey].bin, version: cache.codex[cacheKey].version, is_override: false };
    }
  }
  let bin = findPathExecutable('codex', { noCache });
  if (!bin && process.platform === 'win32') {
    const codexCfgPath = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
    if (isExistingFile(codexCfgPath)) {
      const cliPath = parseTomlTable(readUtf8(codexCfgPath)).getField('mcp_servers', 'node_repl', 'env', 'CODEX_CLI_PATH').trim();
      if (cliPath && isExistingFile(cliPath)) bin = cliPath;
    }
    if (!bin) {
      try {
        const loc = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-AppxPackage OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation)'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true,
        }).trim();
        if (loc) {
          const cand = path.join(loc, 'app', 'resources', 'codex.exe');
          if (isExistingFile(cand)) bin = cand;
        }
      } catch {}
    }
    if (!bin) {
      const appsDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), '..', 'Program Files', 'WindowsApps');
      for (const root of ['C:\\Program Files\\WindowsApps', appsDir]) {
        try {
          const dirs = fs.readdirSync(root).filter((d) => /^OpenAI\.Codex_/i.test(d)).sort().reverse();
          for (const d of dirs) {
            const cand = path.join(root, d, 'app', 'resources', 'codex.exe');
            if (isExistingFile(cand)) { bin = cand; break; }
          }
          if (bin) break;
        } catch {}
      }
    }
  }
  let version = 'unknown';
  if (bin) {
    try {
      const spec = buildWinCmdSpawn(bin, ['--version']);
      const r = spawnSync(spec.cmd, spec.args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (r.status === 0 && r.stdout) version = r.stdout.trim().split(/\r?\n/)[0];
    } catch {}
    if (noCache || process.env.GEMPIE_NO_PROBE_CACHE) return { bin, version, is_override: false };
    try {
      const cache = readJsonSafe(PROBE_CACHE_PATH, {}) || {};
      cache.codex ??= {}; cache.codex[cacheKey] = { ts: Date.now(), bin, version };
      writeUtf8(PROBE_CACHE_PATH, JSON.stringify(cache, null, 2));
    } catch {}
  }
  return { bin, version, is_override: false };
}

export function resolveModelCatalogPath(codexHome) {
  const resolvedCodexHome = codexHome ? path.resolve(codexHome) : path.join(os.homedir(), '.codex');
  const cfgPath = path.join(resolvedCodexHome, 'config.toml');
  const srcTable = isExistingFile(cfgPath) ? parseTomlTable(readUtf8(cfgPath)) : null;
  const rawCatalog = (srcTable?.getField('model_catalog_json') || 'magpie-desktop-models.json').trim();
  return path.isAbsolute(rawCatalog) ? rawCatalog : path.resolve(resolvedCodexHome, rawCatalog);
}

export function loadCatalogModelSlugs(codexHome) {
  const slugs = new Set();
  const catPath = resolveModelCatalogPath(codexHome);
  const data = readJsonSafe(catPath, null);
  const list = Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
  for (const m of list) {
    const slug = String(m?.slug || m?.id || '').trim();
    if (slug) slugs.add(slug);
  }
  return slugs;
}

export function loadMagpieAgentPresets(codexHome, catalogSlugs = new Set()) {
  const agentsDir = path.join(codexHome, 'agents');
  const libModels = readMagpieLibrarySubagentModels(resolveMagpieLibraryJsonPath({ codexHome }));
  const providerModels = readMagpieProviderModels(resolveMagpieProvidersJsonPath({ codexHome }));
  if (!fs.existsSync(agentsDir)) return [];
  const files = fs.readdirSync(agentsDir).filter((f) => f.endsWith('.toml') || f.endsWith('.md')).sort();
  const byName = new Map();
  for (const file of files) {
    const name = file.replace(/\.(?:toml|md)$/, '');
    const ext = path.extname(file);
    const full = path.join(agentsDir, file);
    if (byName.has(name) && ext !== '.toml') continue;
    let model = '', devInstr = '', sandboxMode = '', modelConflict = false, tomlError = null;
    try {
      const text = readUtf8(full);
      if (ext === '.toml') {
        const parsed = parseCodexAgentToml(text);
        modelConflict = parsed.modelConflict;
        model = parsed.getField('model').trim();
        devInstr = parsed.getField('developer_instructions');
        sandboxMode = parsed.getField('sandbox_mode').trim();
      } else {
        const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
        if (m) {
          for (const l of m[1].split(/\r?\n/)) {
            const idx = l.indexOf(':');
            if (idx > 0 && l.slice(0, idx).trim() === 'model') model = l.slice(idx + 1).trim();
          }
          devInstr = m[2].trim();
        } else devInstr = text.trim();
      }
    } catch (e) { tomlError = e.message; }
    const libEntry = libModels.get(name.toLowerCase());
    const effectiveModel = model || libEntry?.model || '';
    const modelSource = model ? 'toml' : libEntry?.model ? 'magpie-library' : 'inherit';
    const warnings = [];
    if (tomlError) warnings.push(`TOML 解析失败: ${tomlError}`);
    if (modelConflict) warnings.push('顶层 model 键冲突');
    if (effectiveModel && CLAUDE_MODEL_RE.test(effectiveModel)) warnings.push(`禁止绑定 Claude 模型: ${effectiveModel}`);
    if (effectiveModel && catalogSlugs.size > 0 && !catalogSlugs.has(effectiveModel) && !providerModels.enabled.has(effectiveModel)) {
      warnings.push(`模型未在目录中注册: ${effectiveModel}`);
    }
    byName.set(name, {
      name, file: full, ext, model: effectiveModel, model_source: modelSource,
      developer_instructions: devInstr || byName.get(name)?.developer_instructions || libEntry?.prompt || '', sandbox_mode: sandboxMode || null,
      healthy: warnings.length === 0, warnings,
    });
  }
  return Array.from(byName.values());
}

export function normalizeAgentIdentity(agentName) {
  return String(agentName || '').trim().toLowerCase() || 'default';
}

export function resolveAgentPreset(agentName, codexHome, allPresets = null, failFn = null) {
  const presets = allPresets || loadMagpieAgentPresets(codexHome, loadCatalogModelSlugs(codexHome));
  const target = String(agentName || '').trim().toLowerCase();
  const hit = target ? presets.find((p) => normalizeAgentIdentity(p.name) === target) : null;
  if (!hit && failFn) failFn('UNKNOWN_AGENT_PRESET', `未找到 Magpie 预设子代理: ${agentName}`, { available: presets.map((p) => p.name) }, 2);
  return hit || null;
}

export function resolveEffectiveWorkerConfig({
  modelOverride = '',
  effortOverride = '',
  subagentEffortOverride = '',
  serviceTierOverride = '',
  sandbox = 'workspace-write',
  codexHome = '',
  configDefaultModel = '',
  configDefaultEffort = 'medium',
  configSubagentEffort = 'medium',
  agentPreset = null,
  isJudge = false,
  fastJudge = false,
} = {}) {
  const rawModel = String(modelOverride || agentPreset?.model || configDefaultModel || '').trim();
  const effectiveModel = rawModel || 'inherit';
  const lunaForcedMax = isLunaModel(effectiveModel);
  const presetRoleDefaultEffort = (isJudge && !fastJudge) ? 'high' : 'medium';
  const rawEffort = effortOverride === 'inherit' ? configDefaultEffort : (effortOverride || presetRoleDefaultEffort);
  const effectiveEffort = enforceLunaMaxEffort(effectiveModel, rawEffort);
  const rawSubEffort = subagentEffortOverride === 'inherit' ? configSubagentEffort : (subagentEffortOverride || 'medium');
  const effectiveSubagentEffort = enforceLunaMaxEffort(effectiveModel, rawSubEffort);
  const configuredServiceTier = serviceTierOverride || (lunaForcedMax ? 'priority' : '');
  const sandboxLockedByAgent = agentPreset?.sandbox_mode === 'read-only' ||
    ['file-searcher', 'code-reviewer'].includes(agentPreset?.name);
  const logicalSandbox = sandboxLockedByAgent ? 'read-only' : sandbox;
  return {
    effectiveModel,
    modelForCli: rawModel,
    effectiveEffort,
    effortForCli: effectiveEffort,
    effectiveSubagentEffort,
    subagentEffortForCli: effectiveSubagentEffort,
    configuredServiceTier,
    serviceTierForCli: configuredServiceTier,
    lunaForcedMax,
    logicalSandbox,
    sandbox: logicalSandbox,
    sandboxLockedByAgent,
  };
}

export function detectWindowsSandboxMode(codexHome) {
  if (process.platform !== 'win32') return { platform: process.platform, mode: 'none', elevated_hang_risk: false };
  const env = String(process.env.HARNESS_WINDOWS_ELEVATED_SANDBOX || '').trim().toLowerCase();
  if (['1', 'true', 'elevated'].includes(env)) return { platform: 'win32', mode: 'elevated', elevated_hang_risk: true, source: 'env' };
  if (['0', 'false', 'none'].includes(env)) return { platform: 'win32', mode: 'unelevated', elevated_hang_risk: false, source: 'env' };
  const cfgPath = path.join(codexHome, 'config.toml');
  const mode = isExistingFile(cfgPath) ? parseTomlTable(readUtf8(cfgPath)).getField('windows', 'sandbox').trim() || 'default' : 'default';
  return { platform: 'win32', mode, elevated_hang_risk: mode === 'elevated' };
}

export function parseJudgeEvidence(text) {
  const { decision, scores, validCore } = parseJudgeEvidenceText(text);
  return { decision, scores, passed: validCore };
}

function addUsage(target, usage) {
  const input = Number.isFinite(usage?.input_tokens) ? usage.input_tokens : 0;
  const cached = Number.isFinite(usage?.cached_input_tokens) ? usage.cached_input_tokens : (Number.isFinite(usage?.input_tokens_details?.cached_tokens) ? usage.input_tokens_details.cached_tokens : 0);
  const reasoning = Number.isFinite(usage?.reasoning_output_tokens) ? usage.reasoning_output_tokens : (Number.isFinite(usage?.output_tokens_details?.reasoning_tokens) ? usage.output_tokens_details.reasoning_tokens : 0);
  const normalized = {
    input_tokens: input,
    uncached_input_tokens: Number.isFinite(usage?.uncached_input_tokens) ? usage.uncached_input_tokens : Math.max(0, input - cached),
    cached_input_tokens: cached,
    cache_write_input_tokens: Number.isFinite(usage?.cache_write_input_tokens) ? usage.cache_write_input_tokens : 0,
    output_tokens: Number.isFinite(usage?.output_tokens) ? usage.output_tokens : 0,
    reasoning_output_tokens: reasoning,
  };
  for (const f of USAGE_FIELDS) target[f] = (target[f] || 0) + normalized[f];
  target.total_tokens = target.input_tokens + target.output_tokens;
  return target;
}

export function measureTelemetry(usage, requests, rateDurationMs, wallDurationMs = rateDurationMs) {
  const { input_tokens, cached_input_tokens, output_tokens } = usage;
  return {
    requests,
    usage,
    rate_duration_ms: rateDurationMs,
    cache_hit_pct: input_tokens > 0 ? Number(((cached_input_tokens / input_tokens) * 100).toFixed(1)) : null,
    output_tokens_per_sec: rateDurationMs > 0 && output_tokens > 0 ? Number((output_tokens / (rateDurationMs / 1000)).toFixed(1)) : null,
    requests_per_min: wallDurationMs > 0 && requests > 0 ? Number((requests / (wallDurationMs / 60000)).toFixed(1)) : null,
  };
}

export function recordWorkerTelemetry(entry, telemetryPath = '') {
  try {
    const targetPath = telemetryPath || getHarnessPaths().TELEMETRY_LOG_PATH;
    appendJsonLine(targetPath, {
      timestamp: new Date().toISOString(),
      ...entry,
      telemetry_source: entry.channel === 'app-server' ? 'codex-app-server' : 'codex-cli',
    });
  } catch {}
}

// ============================================================================
// 上下文预取与原生 Codex 客户端标识解析
// ============================================================================

export const SCOPE_PREFETCH_MAX_FILES = 2;
export const SCOPE_PREFETCH_MAX_BYTES = 48 * 1024;
const SCOPE_PREFETCH_EXCERPT_MAX_SOURCE_BYTES = 1024 * 1024;
const SCOPE_PREFETCH_MIN_EXCERPT_BYTES = 1024;
const SCOPE_PREFETCH_WINDOW_PADDING_LINES = 120;

function extractAnchoredFileExcerpt(content, specText, maxBytes, paddingLines = SCOPE_PREFETCH_WINDOW_PADDING_LINES) {
  if (!specText || maxBytes < SCOPE_PREFETCH_MIN_EXCERPT_BYTES) return null;
  const lines = String(content || '').split(/\r?\n/);
  const totalLines = lines.length;
  if (!totalLines) return null;
  const anchors = new Set();
  for (const m of specText.matchAll(/(?:#L|\bL|:\s*|第\s*)(\d{1,6})(?:\s*[-–~]\s*L?(\d{1,6}))?/g)) {
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : start;
    if (start >= 1 && start <= totalLines) {
      anchors.add(start);
      if (end >= start && end <= totalLines) anchors.add(end);
    }
  }
  const stopWords = new Set(['true', 'false', 'null', 'undefined', 'scope', 'file', 'path', 'test', 'json', 'bash', 'node', 'code', 'return', 'const', 'function']);
  const symbols = [];
  const seenSym = new Set();
  for (const m of specText.matchAll(/`([A-Za-z_][A-Za-z0-9_]{3,63})`/g)) {
    const sym = m[1];
    const key = sym.toLowerCase();
    if (stopWords.has(key) || seenSym.has(key)) continue;
    seenSym.add(key);
    symbols.push(sym);
  }
  let symHits = 0;
  for (let i = 0; i < totalLines && symHits < 6; i++) {
    for (const sym of symbols) {
      if (lines[i].includes(sym)) {
        anchors.add(i + 1);
        symHits++;
        break;
      }
    }
  }
  if (!anchors.size) return null;
  const sorted = [...anchors].sort((a, b) => a - b);
  const windows = [];
  for (const lineNo of sorted) {
    const s = Math.max(1, lineNo - paddingLines);
    const e = Math.min(totalLines, lineNo + paddingLines);
    const prev = windows[windows.length - 1];
    if (prev && s <= prev[1] + 1) prev[1] = Math.max(prev[1], e);
    else windows.push([s, e]);
  }
  const chunks = [];
  const ranges = [];
  let usedBytes = 0;
  for (const [s, e] of windows) {
    const header = ranges.length > 0 ? '\n// ...\n' : '';
    const body = lines.slice(s - 1, e).map((line, idx) => `${s + idx}: ${line}`).join('\n');
    const piece = header + body;
    const pieceBytes = Buffer.byteLength(piece, 'utf8');
    if (usedBytes + pieceBytes <= maxBytes) {
      chunks.push(piece);
      ranges.push(`${s}-${e}`);
      usedBytes += pieceBytes;
      continue;
    }
    const remain = maxBytes - usedBytes - Buffer.byteLength(header, 'utf8');
    if (remain >= 256) {
      const sliced = [];
      let curBytes = 0;
      let lastLine = s - 1;
      for (let ln = s; ln <= e; ln++) {
        const formatted = `${ln}: ${lines[ln - 1]}\n`;
        const b = Buffer.byteLength(formatted, 'utf8');
        if (curBytes + b > remain) break;
        sliced.push(formatted);
        curBytes += b;
        lastLine = ln;
      }
      if (sliced.length) {
        chunks.push(header + sliced.join('').replace(/\n$/, ''));
        ranges.push(`${s}-${lastLine}`);
      }
    }
    break;
  }
  if (!chunks.length) return null;
  return { content: chunks.join(''), lineRange: `${ranges.join(',')}/${totalLines}` };
}

export function safeResolveInWorkspace(workDir, relPath) {
  const rawRoot = path.resolve(workDir);
  const root = fs.existsSync(rawRoot) ? fs.realpathSync(rawRoot) : rawRoot;
  const abs = path.resolve(root, String(relPath || ''));
  const rel = path.relative(root, abs);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`路径越界: ${relPath}`);
  }
  let probe = abs;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (probe && fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    const realRel = path.relative(root, realProbe);
    if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new Error(`路径越界: ${relPath}`);
    }
  }
  return { abs, rel: normalizeRelPath(rel) };
}

export function buildScopePrefetchContext(workDir, allowedScope = [], {
  maxFiles = SCOPE_PREFETCH_MAX_FILES,
  maxTotalBytes = SCOPE_PREFETCH_MAX_BYTES,
  specText = '',
  windowPaddingLines = SCOPE_PREFETCH_WINDOW_PADDING_LINES,
} = {}) {
  if (!workDir || !Array.isArray(allowedScope) || allowedScope.length === 0) return '';
  const seen = new Set();
  const files = [];
  let totalBytes = 0;

  for (const rawEntry of allowedScope) {
    const entry = String(rawEntry || '').trim();
    if (!entry) continue;
    if (/[*?[\]]/.test(entry) || entry.endsWith('/') || entry.endsWith('\\')) return '';
    let resolved;
    try { resolved = safeResolveInWorkspace(workDir, entry); } catch { return ''; }
    if (isSensitiveReviewPath(resolved.rel)) continue;
    const dedupeKey = normalizeDirKey(resolved.abs);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (files.length >= maxFiles) return '';

    const stat = fs.lstatSync(resolved.abs, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return '';
    if (stat) {
      const remaining = maxTotalBytes - totalBytes;
      if (stat.size > remaining) {
        if (!specText || remaining < SCOPE_PREFETCH_MIN_EXCERPT_BYTES || stat.size > SCOPE_PREFETCH_EXCERPT_MAX_SOURCE_BYTES) return '';
        const buf = fs.readFileSync(resolved.abs);
        if (buf.subarray(0, 8192).includes(0)) return '';
        const excerpt = extractAnchoredFileExcerpt(buf.toString('utf8'), specText, remaining, windowPaddingLines);
        if (!excerpt) return '';
        totalBytes += Buffer.byteLength(excerpt.content, 'utf8');
        files.push({ rel: resolved.rel, status: 'excerpt', lines: excerpt.lineRange, content: excerpt.content });
        continue;
      }
      const buf = fs.readFileSync(resolved.abs);
      if (buf.subarray(0, 8192).includes(0)) return '';
      totalBytes += buf.length;
      if (totalBytes > maxTotalBytes) return '';
      files.push({ rel: resolved.rel, status: 'existing', content: buf.toString('utf8') });
    } else {
      files.push({ rel: resolved.rel, status: 'new', content: '' });
    }
  }
  if (!files.length) return '';
  const blocks = files.map((f) => [
    `<<<FILE_START path="${f.rel}" status="${f.status}"${f.lines ? ` lines="${f.lines}"` : ''}>>>`,
    f.content,
    '<<<FILE_END>>>',
  ].join('\n'));
  return [
    '<scope_files>',
    '以下是当前切片 Scope 文件原文或按锚点截取窗口（宿主机预取），可直接按内容修改，无需逐个调用 Get-Content 重复读取：',
    ...blocks,
    '</scope_files>',
  ].join('\n');
}

export function resolveWorkerTimeoutSec({ explicitTimeoutSec = undefined, agentName = '', fastJudge = false } = {}) {
  if (explicitTimeoutSec !== undefined && explicitTimeoutSec !== null && String(explicitTimeoutSec).trim() !== '') {
    const n = Number(explicitTimeoutSec);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const role = normalizeAgentIdentity(agentName);
  if (role === 'file-searcher' || (role === 'code-reviewer' && fastJudge)) return 240;
  if (role === 'fast-coder') return 360;
  return 600;
}

export function resolveWorkerStallTimeoutSec({ explicitStallTimeoutSec = undefined, agentName = '', turbo = false } = {}) {
  if (explicitStallTimeoutSec !== undefined && explicitStallTimeoutSec !== null && String(explicitStallTimeoutSec).trim() !== '') {
    const n = Number(explicitStallTimeoutSec);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (turbo) return 75;
  const role = normalizeAgentIdentity(agentName);
  if (role === 'dev-worker') return 180;
  if (role === 'code-reviewer') return 150;
  return 120;
}

function readShapeHeader(shape, targetKey) {
  if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return '';
  const want = String(targetKey || '').toLowerCase();
  for (const [key, val] of Object.entries(shape)) {
    if (key.toLowerCase() !== want) continue;
    if (Array.isArray(val)) {
      const hit = val.find((item) => typeof item === 'string' && item.trim());
      if (hit) return hit.trim();
    } else if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function extractSemver(raw) {
  const m = String(raw || '').match(/\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?/);
  return m ? m[0] : '';
}

export function resolveNativeCodexClient({ magpieDataDir = '', codexVersion = '' } = {}) {
  const dataDir = process.env.MAGPIE_DATA_DIR?.trim() || String(magpieDataDir || '').trim() || path.join(os.homedir(), '.config', 'magpie');
  const shapes = readJsonSafe(path.join(dataDir, 'client-shapes.json'), null);
  const codexShape = shapes?.codex;
  const shapeOriginator = readShapeHeader(codexShape, 'originator');
  const shapeVersion = readShapeHeader(codexShape, 'version');
  const shapeUserAgent = readShapeHeader(codexShape, 'user-agent');
  const originator = shapeOriginator || 'codex_cli_rs';
  const version = shapeVersion || extractSemver(codexVersion) || '0.178.0';
  const userAgent = shapeUserAgent || `${originator}/${version} (${os.platform()} ${os.release()}; ${os.arch()})`;
  return {
    source: (shapeOriginator || shapeUserAgent || shapeVersion) ? 'magpie-client-shapes' : 'codex-default',
    clientInfo: { name: originator, version },
    httpHeaders: {
      Originator: originator,
      'User-Agent': userAgent,
      Version: version,
    },
  };
}

// ============================================================================
// 原生 Codex 执行引擎：常驻 codex app-server 守护池 + codex exec
// ============================================================================

export function ensureSlimCodexConfig(codexHome) {
  const resolvedCodexHome = codexHome ? path.resolve(codexHome) : path.join(os.homedir(), '.codex');
  const catalog = resolveModelCatalogPath(resolvedCodexHome);
  const cfgPath = path.join(resolvedCodexHome, 'config.toml');
  const srcTable = isExistingFile(cfgPath) ? parseTomlTable(readUtf8(cfgPath)) : null;
  const baseUrl = srcTable?.getField('model_providers', 'magpie', 'base_url') || 'http://127.0.0.1:3425/v1';
  const slimConfigPath = path.join(getHarnessPaths().RUNTIME_DIR, 'harness-slim.config.toml');
  const slim = [
    `model_catalog_json = ${JSON.stringify(catalog)}`,
    `openai_base_url = "http://127.0.0.1:3425/backend-api/codex"`,
    `[analytics]`,
    `enabled = false`,
    `[model_providers.magpie]`,
    `name = "magpie"`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    `wire_api = "responses"`,
    `experimental_bearer_token = "magpie"`,
    `http_headers = { "x-openai-actor-authorization" = "magpie" }`,
    `requires_openai_auth = true`,
    `[shell_environment_policy.set]`,
    `CI = "true"`,
    `NO_COLOR = "1"`,
    `PAGER = "cat"`,
    `[agents]`,
    `default_subagent_reasoning_effort = "medium"`,
    '',
  ].join('\n');
  writeUtf8(slimConfigPath, slim);
  return slimConfigPath;
}

export function collectSlimCodexArgs(slimConfigPath) {
  if (!slimConfigPath || !isExistingFile(slimConfigPath)) return [];
  const table = parseTomlTable(readUtf8(slimConfigPath));
  const values = [
    ['model_catalog_json', table.getField('model_catalog_json'), 'string'],
    ['openai_base_url', table.getField('openai_base_url'), 'string'],
    ['analytics.enabled', table.getField('analytics', 'enabled'), 'boolean'],
    ['model_providers.magpie.name', table.getField('model_providers', 'magpie', 'name'), 'string'],
    ['model_providers.magpie.base_url', table.getField('model_providers', 'magpie', 'base_url'), 'string'],
    ['model_providers.magpie.wire_api', table.getField('model_providers', 'magpie', 'wire_api'), 'string'],
    ['model_providers.magpie.experimental_bearer_token', table.getField('model_providers', 'magpie', 'experimental_bearer_token'), 'string'],
    ['model_providers.magpie.requires_openai_auth', table.getField('model_providers', 'magpie', 'requires_openai_auth'), 'boolean'],
    ['agents.default_subagent_reasoning_effort', table.getField('agents', 'default_subagent_reasoning_effort'), 'string'],
  ];
  const args = [];
  for (const [key, value, type] of values) {
    if (value === '' || value === undefined || value === null) continue;
    if (type === 'boolean') {
      if (value !== 'true' && value !== 'false') {
        throw new Error(`Slim Codex 配置项 ${key} 的布尔值无效: ${value}`);
      }
      args.push('-c', `${key}=${value}`);
      continue;
    }
    args.push('-c', `${key}=${typeof value === 'string' ? JSON.stringify(value) : String(value)}`);
  }
  return args;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const activeAppServers = new Map();
const startingAppServers = new Map();
let exitCleanupRegistered = false;

function terminateChildTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
      if (result.status !== 0) child.kill();
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

export function collectCodexDisableArgs(codexHome = '') {
  const args = ['--disable', 'apps', '-c', 'notify=[]', '-c', 'mcp_servers={}'];
  const cfgPath = path.join(codexHome || path.join(os.homedir(), '.codex'), 'config.toml');
  if (!isExistingFile(cfgPath)) return args;
  const mcpNames = new Set();
  const pluginIds = new Set();
  for (const rawLine of readUtf8(cfgPath).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const mcpMatch = trimmed.match(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]$/);
    if (mcpMatch) { mcpNames.add(mcpMatch[1]); continue; }
    const pluginMatch = trimmed.match(/^\[plugins\.([^\]]+)\]$/);
    if (pluginMatch) {
      const pid = pluginMatch[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      if (pid) pluginIds.add(pid);
    }
  }
  for (const name of [...mcpNames].sort()) args.push('-c', `mcp_servers.${name}.enabled=false`);
  for (const pid of [...pluginIds].sort()) args.push('-c', `plugins.${JSON.stringify(pid)}.enabled=false`);
  return args;
}

export function shutdownActiveAppServers() {
  for (const entry of activeAppServers.values()) {
    entry.alive = false;
    const child = entry.child;
    if (!child || child.exitCode !== null || !child.pid) continue;
    try {
      terminateChildTree(child);
    } catch {
      try { child.kill(); } catch {}
    }
  }
  activeAppServers.clear();
}

export async function acquireAppServerEndpoint(codexBin, { cwd = process.cwd(), sandbox = '', codexHome = '', slimConfigPath = '' } = {}) {
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once('exit', () => shutdownActiveAppServers());
  }
  const key = `${path.resolve(codexBin)}|${path.resolve(cwd)}|${sandbox || 'default'}|${codexHome ? normalizeDirKey(codexHome) : 'default'}`;
  const cached = activeAppServers.get(key);
  if (cached?.alive) return cached.wsUrl;
  const pending = startingAppServers.get(key);
  if (pending) return pending;
  const start = (async () => {
   try {
    const port = await getFreePort();
    const wsUrl = `ws://127.0.0.1:${port}`;
    const serverArgs = ['app-server', ...collectCodexDisableArgs(codexHome), ...collectSlimCodexArgs(slimConfigPath), ...(sandbox ? ['-c', `sandbox_mode=${JSON.stringify(sandbox)}`] : []), '--listen', wsUrl];
    const spec = buildWinCmdSpawn(codexBin, serverArgs);
    const child = spawn(spec.cmd, spec.args, {
      cwd,
      stdio: ['ignore', 'ignore', 'ignore'],
      env: buildChildEnvWithManagedBin({ ...process.env, ...(codexHome ? { CODEX_HOME: path.resolve(codexHome) } : {}) }),
      windowsHide: true,
      windowsVerbatimArguments: spec.isWinCmd,
    });
    child.on('error', () => {});
    child.unref?.();
    const ready = await new Promise((resolve) => {
      const started = Date.now();
      const poll = () => {
        if (child.exitCode !== null) return resolve(false);
        const sock = net.connect(port, '127.0.0.1', () => { sock.destroy(); resolve(true); });
        sock.on('error', () => {
          if (Date.now() - started > 4000) resolve(false);
          else setTimeout(poll, 120);
        });
      };
      poll();
    });
    if (ready) {
      const entry = { wsUrl, child, alive: true };
      activeAppServers.set(key, entry);
      child.once('exit', () => {
        if (activeAppServers.get(key)?.child === child) activeAppServers.delete(key);
      });
      return wsUrl;
    }
    terminateChildTree(child);
   } catch {}
   return '';
  })();
  startingAppServers.set(key, start);
  try {
    return await start;
  } finally {
    if (startingAppServers.get(key) === start) startingAppServers.delete(key);
  }
}

export function buildCodexArgs({
  workDir, sandbox, resumeLast = false, resumeSessionId = '', requireGit = false,
  model = '', effortForCli = '', subagentEffortForCli = '', enableSubagentLimits = false,
  provider = '', serviceTierForCli = '', useJson = true, ephemeral = true, images = [],
  summaryFile = '', remoteWsUrl = '', ignoreUserConfig = false, configArgs = [],
}) {
  if (remoteWsUrl && !resumeLast) {
    const args = ['exec', '--remote', remoteWsUrl, '--color', 'never'];
    if (useJson) args.push('--json');
    if (resumeSessionId) args.push('resume', resumeSessionId);
    if (model) args.push('--model', model);
    if (effortForCli) args.push('-c', `model_reasoning_effort="${effortForCli}"`);
    for (const img of images) args.push('--image', img);
    args.push('--output-last-message', summaryFile, '-');
    return args;
  }
  const args = ['exec', '--cd', workDir, '--sandbox', sandbox, '--color', 'never', '--disable', 'apps', '-c', 'approval_policy="never"', '-c', 'notify=[]'];
  if (remoteWsUrl) args.push('--remote', remoteWsUrl);
  if (ignoreUserConfig) args.push('--ignore-user-config');
  if (useJson) args.push('--json');
  if (resumeSessionId) args.push('resume', resumeSessionId);
  else if (resumeLast) args.push('resume', '--last');
  if (ephemeral && !resumeLast && !resumeSessionId) args.push('--ephemeral');
  if (!requireGit) args.push('--skip-git-repo-check');
  if (model) args.push('--model', model);
  if (provider) args.push('-c', `model_provider="${provider}"`);
  if (serviceTierForCli) args.push('-c', `service_tier=${JSON.stringify(serviceTierForCli)}`);
  if (effortForCli) args.push('-c', `model_reasoning_effort="${effortForCli}"`);
  if (subagentEffortForCli) args.push('-c', `agents.default_subagent_reasoning_effort="${subagentEffortForCli}"`);
  if (enableSubagentLimits) { args.push('-c', 'agents.max_depth=1'); args.push('-c', 'agents.max_threads=32'); }
  args.push(...configArgs);
  for (const img of images) args.push('--image', img);
  args.push('--output-last-message', summaryFile, '-');
  return args;
}

const APP_SERVER_TOOL_ITEM_TYPES = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall', 'dynamicToolCall']);

function mergeIntervalsMs(intervals) {
  if (!intervals.length) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= curEnd) curEnd = Math.max(curEnd, e);
    else { total += curEnd - curStart; [curStart, curEnd] = [s, e]; }
  }
  return total + (curEnd - curStart);
}

export function isQuotaOrRateLimitError(errorInfo, message) {
  const infoText = String(errorInfo ?? '').trim().toLowerCase();
  return infoText === '429'
    || /usage.?limit|rate.?limit|quota|insufficient.?quota/.test(infoText)
    || /out of credits|usageLimitExceeded|rate[_\s-]?limit|too many requests|\b429\b/i.test(String(message || ''));
}

function trackWorkerCommands(cwd, input) {
  const prefetched = new Set();
  const readFiles = new Set();
  const fileKey = file => normalizeDirKey(path.resolve(cwd || '.', file));
  for (const match of String(input).matchAll(/^<<<FILE_START path="([^"]+)" status="existing"/gm)) {
    prefetched.add(fileKey(match[1]));
  }
  const counts = {
    scope_prefetch_files: prefetched.size, read_commands: 0, duplicate_full_reads: 0,
    cross_disk_searches: 0, verification_commands: 0, full_reads_after_test: 0,
  };
  let passedTest = false;
  let lastTool = '';

  function splitCommandSegments(commandText) {
    const segments = [];
    let current = '', quote = '';
    for (const ch of String(commandText || '')) {
      if (quote) { current += ch; if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
      if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
      current += ch;
    }
    if (current.trim()) segments.push(current.trim());
    return segments;
  }

  function isVerificationSegment(segment) {
    return /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*(?:go\s+(?:test|vet|build)\b|node(?:\.exe)?\s+--(?:test|check)\b|npm\s+(?:test|run)\b|cargo\s+(?:test|check|build)\b|pytest\b)/i.test(segment);
  }

  function hasCrossDiskSearch(segment) {
    if (!/^(?:rg\s+--files|where(?:\.exe)?\b|Get-ChildItem\b)/i.test(segment)) return false;
    const drive = path.parse(path.resolve(cwd || '.')).root.slice(0, 1).toLowerCase();
    return [...segment.matchAll(/(?:^|[\s"'=])([a-z]):[\\/]/gi)]
      .some((match) => match[1].toLowerCase() !== drive);
  }

  function completed(item) {
    lastTool = item.type;
    if (!['commandExecution', 'command_execution'].includes(item.type)) return;
    const command = String(item.command || '');
    const segments = splitCommandSegments(command);
    if (segments.some(isVerificationSegment)) {
      counts.verification_commands++;
      if ((item.exitCode ?? item.exit_code) === 0 && segments.some((segment) => /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*(?:go\s+test\b|node(?:\.exe)?\s+--test\b|npm\s+test\b|cargo\s+test\b|pytest\b)/i.test(segment))) passedTest = true;
    }
    if (process.platform === 'win32' && segments.some(hasCrossDiskSearch)) counts.cross_disk_searches++;
    for (const segment of segments) {
      if (!/\b(?:Get-Content|cat|rg|Select-String)\s/i.test(segment)) continue;
      counts.read_commands++;
      if (/-TotalCount|-Tail|-Head|Select-Object|\|\s*head\b|\|\s*tail\b/i.test(segment)) continue;
      for (const match of segment.matchAll(/\b(?:Get-Content|cat)\s+(?:-(?:LiteralPath|Path|Raw)\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;|'"()]+))/gi)) {
        const file = match[1] || match[2] || match[3];
        if (/^[-$]|[*?]/.test(file)) continue;
        const key = fileKey(file);
        if (prefetched.has(key) || readFiles.has(key)) counts.duplicate_full_reads++;
        if (passedTest) counts.full_reads_after_test++;
        readFiles.add(key);
      }
    }
  }

  function diagnostics(started, intervals, finishedAt, lastEventAt, reason) {
    const active = [...started.values()].map(start => [start, finishedAt]);
    return {
      ...counts, last_tool_type: lastTool, tool_active: started.size > 0,
      tool_duration_ms: mergeIntervalsMs([...intervals, ...active]),
      last_progress_at: new Date(lastEventAt).toISOString(), termination_reason: reason,
    };
  }
  return { completed, diagnostics, started(type) { lastTool = type; } };
}

export async function runAppServerWorker(wsUrl, {
  cwd, input, instructions = '', model = '', effort = '', subagentEffort = '',
  enableSubagentLimits = false, serviceTier = '', sandbox = 'workspace-write',
  ephemeral = true, summaryFile = '', runLogFile, quiet = false,
  timeoutSec = 900, stallTimeoutSec = 120, ttftTimeoutSec = 60,
  nowFn = Date.now, WebSocketImpl = globalThis.WebSocket, onRateLimit = null,
  magpieDataDir = '', codexVersion = '', clientInfo = null,
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    throw Object.assign(new Error('当前 Node 运行时不支持 WebSocket，无法直连 app-server'), { code: 'WEBSOCKET_UNAVAILABLE' });
  }
  const commands = trackWorkerCommands(cwd, input);
  const startedAt = nowFn();
  const enforcedEffort = enforceLunaMaxEffort(model, effort);
  ensureDir(path.dirname(runLogFile));
  const logStream = fs.createWriteStream(runLogFile, { flags: 'a', encoding: 'utf8' });
  const writeLog = (line) => {
    logStream.write(`${line}\n`);
    if (!quiet) process.stderr.write(`${line}\n`);
  };

  let ws = null;
  let seq = 1;
  const pending = new Map();
  let lastEventAt = startedAt;
  let lastEventMethod = 'init';
  let lastItemType = '';
  let firstTokenSeen = false;
  let completionEventSeen = false;
  let settled = false;
  let timedOut = false;
  let stalled = false;
  let threadId = '';
  let lastMsg = '';
  let requests = 0;
  let toolCalls = 0;
  let hasFileChange = false;
  let rateLimitNotified = false;
  const toolStarts = new Map();
  const toolIntervals = [];
  let latestUsage = addUsage({});

  return new Promise((resolve) => {
    const closeWs = () => {
      try { ws?.close(); } catch {}
    };

    const finish = (code, overrideSummary = '') => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      for (const p of pending.values()) p.reject(new Error('APP_SERVER_SESSION_CLOSED'));
      pending.clear();
      closeWs();
      logStream.end();
      const finishedAt = nowFn();
      const dur = finishedAt - startedAt;
      const silenceMs = Math.max(0, finishedAt - lastEventAt);
      const toolDurationMs = mergeIntervalsMs(toolIntervals);
      const llmDurationMs = toolDurationMs > 0 && toolDurationMs < dur ? Math.max(1, dur - toolDurationMs) : dur;
      const exitCode = timedOut ? 124 : stalled ? 126 : (code ?? 1);
      resolve({
        exit_code: exitCode,
        channel: 'app-server',
        diagnostics: commands.diagnostics(toolStarts, toolIntervals, finishedAt, lastEventAt,
          timedOut ? 'APP_SERVER_TIMEOUT' : stalled ? 'APP_SERVER_STALLED' : exitCode ? 'APP_SERVER_FAILED' : 'COMPLETED'),
        timed_out: timedOut,
        stalled,
        session_id: threadId,
        summary: overrideSummary || lastMsg,
        rate_limit_notified: rateLimitNotified,
        has_file_change: hasFileChange,
        duration_ms: dur,
        tool_calls: toolCalls,
        effort: enforcedEffort,
        last_event_method: lastEventMethod,
        last_item_type: lastItemType,
        silence_ms: silenceMs,
        first_token_seen: firstTokenSeen,
        completion_event_seen: completionEventSeen,
        stall_timeout_sec: stallTimeoutSec,
        telemetry: measureTelemetry(latestUsage, Math.max(requests, 1), llmDurationMs, dur),
      });
    };

    const watchdog = setInterval(() => {
      const now = nowFn();
      if (timeoutSec > 0 && now - startedAt > timeoutSec * 1000) { timedOut = true; return finish(124, 'APP_SERVER_TIMEOUT'); }
      const silenceLimitSec = firstTokenSeen ? stallTimeoutSec : ttftTimeoutSec;
      const silenceLimit = silenceLimitSec * 1000;
      if (silenceLimit > 0 && now - lastEventAt > silenceLimit) {
        stalled = true;
        const silenceMs = Math.max(0, now - lastEventAt);
        return finish(126, `APP_SERVER_STALLED (last=${lastEventMethod}/${lastItemType || '-'}, silence=${silenceMs}ms, firstToken=${firstTokenSeen}, limit=${silenceLimitSec}s)`);
      }
    }, 1000);
    watchdog.unref?.();

    const rpc = (method, params) => new Promise((res, rej) => {
      if (settled) return rej(new Error('APP_SERVER_SESSION_CLOSED'));
      const id = seq++;
      pending.set(id, { resolve: res, reject: rej });
      try {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        pending.delete(id);
        rej(err);
      }
    });

    const handleNotification = (msg) => {
      const method = msg.method || '';
      const params = msg.params || {};
      const evThreadId = params.threadId || params.thread?.id || '';
      if (!threadId || evThreadId !== threadId) return;
      if (!/delta$/i.test(method)) writeLog(JSON.stringify(msg));
      if (method === 'thread/tokenUsage/updated') {
        const total = params.tokenUsage?.total;
        if (!total) return;
        const usage = addUsage({}, {
          input_tokens: total.inputTokens,
          cached_input_tokens: total.cachedInputTokens,
          cache_write_input_tokens: total.cacheWriteInputTokens,
          output_tokens: total.outputTokens,
          reasoning_output_tokens: total.reasoningOutputTokens,
        });
        if (USAGE_FIELDS.every(field => usage[field] === latestUsage[field])) return;
        latestUsage = usage;
      } else if (method.startsWith('item/')) {
        if (/delta$/i.test(method)) {
          if (typeof params.delta !== 'string' || !params.delta.length) return;
        } else if (!params.item?.type && !params.itemId) return;
      } else if (!method.startsWith('turn/')) return;
      lastEventAt = nowFn();
      lastEventMethod = method;
      if (params.item?.type) lastItemType = String(params.item.type);
      else if (method === 'turn/started' || method === 'turn/completed' || method === 'thread/tokenUsage/updated') lastItemType = '';

      if (method === 'turn/started') {
        requests++;
      } else if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
        firstTokenSeen = true;
      } else if (method === 'item/started' && APP_SERVER_TOOL_ITEM_TYPES.has(params.item?.type)) {
        completionEventSeen = false;
        commands.started(params.item.type);
        toolStarts.set(params.item.id ?? params.item.type, lastEventAt);
      } else if (method === 'item/completed' && params.item) {
        firstTokenSeen = true;
        if (APP_SERVER_TOOL_ITEM_TYPES.has(params.item.type)) {
          toolCalls++;
          commands.completed(params.item);
          if (params.item.type === 'fileChange') hasFileChange = true;
          const key = params.item.id ?? params.item.type;
          const toolStart = toolStarts.get(key);
          if (toolStart !== undefined) {
            if (lastEventAt > toolStart) toolIntervals.push([toolStart, lastEventAt]);
            toolStarts.delete(key);
          }
        }
        if (params.item.type === 'agentMessage' && typeof params.item.text === 'string') {
          lastMsg = params.item.text;
        }
      } else if (method === 'turn/completed') {
        const turn = params.turn || {};
        if (!lastMsg && Array.isArray(turn.items)) {
          for (const item of turn.items) {
            if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text) lastMsg = item.text;
          }
        }
        if (turn.status === 'completed') {
          completionEventSeen = true;
          if (summaryFile) writeUtf8(summaryFile, lastMsg);
          return finish(0);
        }
        const errInfo = turn.error?.codexErrorInfo || turn.error?.code || '';
        const errMsg = turn.error?.message || `app-server turn 状态异常: ${turn.status || 'unknown'}`;
        if (isQuotaOrRateLimitError(errInfo, errMsg)) {
          rateLimitNotified = true;
          onRateLimit?.();
          writeLog(`[app-server] [CODEX_INFRA_QUOTA] turn failed: ${errMsg}`);
          return finish(75, `[CODEX_INFRA_QUOTA] ${errMsg}`);
        }
        writeLog(`[app-server] turn failed: ${errMsg}`);
        return finish(1, errMsg);
      }
    };

    try {
      ws = new WebSocketImpl(wsUrl);
    } catch (err) {
      return finish(1, `WebSocket 创建失败: ${err?.message || err}`);
    }

    ws.addEventListener('message', (ev) => {
      if (settled) return;
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id !== undefined && pending.has(msg.id) && !msg.method && ('result' in msg || msg.error)) {
        lastEventAt = nowFn();
        lastEventMethod = 'rpc/response';
        lastItemType = '';
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          p.reject(Object.assign(new Error(msg.error.message || JSON.stringify(msg.error)), {
            code: msg.error.code, data: msg.error.data,
          }));
        } else p.resolve(msg.result);
        return;
      }
      if (typeof msg.method === 'string') handleNotification(msg);
    });

    ws.addEventListener('error', (err) => {
      if (!settled) {
        const msg = err?.message || 'WebSocket 连接错误';
        writeLog(`[app-server] ws error: ${msg}`);
        finish(1, msg);
      }
    });

    ws.addEventListener('close', () => {
      if (!settled) finish(1, 'WebSocket 连接意外关闭');
    });

    ws.addEventListener('open', async () => {
      try {
        const resolvedClientInfo = clientInfo || resolveNativeCodexClient({ magpieDataDir, codexVersion }).clientInfo;
        await rpc('initialize', {
          clientInfo: resolvedClientInfo,
          capabilities: { experimentalApi: true },
        });
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
        const threadConfig = {
          notify: [],
          ...(subagentEffort ? { 'agents.default_subagent_reasoning_effort': subagentEffort } : {}),
          ...(enableSubagentLimits ? { 'agents.max_depth': 1, 'agents.max_threads': 32 } : {}),
        };
        const threadRes = await rpc('thread/start', {
          cwd: path.resolve(cwd),
          sandbox,
          approvalPolicy: 'never',
          ephemeral: Boolean(ephemeral),
          ...(model ? { model } : {}),
          ...(instructions ? { developerInstructions: instructions } : {}),
          ...(serviceTier ? { serviceTier } : {}),
          config: threadConfig,
        });
        threadId = threadRes?.thread?.id || threadRes?.threadId || '';
        if (!threadId) return finish(1, 'app-server thread/start 未返回 threadId');
        await rpc('turn/start', {
          threadId,
          input: [{ type: 'text', text: String(input ?? '') }],
          ...(enforcedEffort ? { effort: enforcedEffort } : {}),
          ...(serviceTier ? { serviceTier } : {}),
        });
      } catch (err) {
        if (!settled) {
          const msg = err?.message || String(err);
          const errInfo = err?.data?.codexErrorInfo || err?.data?.code || err?.code || '';
          const errDetail = [err?.message, err?.data?.message, err?.data ? JSON.stringify(err.data) : '']
            .filter(Boolean).join(' ');
          if (isQuotaOrRateLimitError(errInfo, errDetail)) {
            rateLimitNotified = true;
            onRateLimit?.();
            writeLog(`[app-server] [CODEX_INFRA_QUOTA] rpc error: ${msg}`);
            return finish(75, `[CODEX_INFRA_QUOTA] ${msg}`);
          }
          writeLog(`[app-server] rpc error: ${msg}`);
          finish(1, msg);
        }
      }
    });
  });
}

export async function runCodexStreaming(codexBin, args, {
  cwd, input, runLogFile, quiet = false, sandbox = 'workspace-write', channel = 'exec',
  timeoutSec = 900, stallTimeoutSec = 120, ttftTimeoutSec = 60, nowFn = Date.now, spawnFn = spawn,
  codexHome = '', onRateLimit = null,
}) {
  const commands = trackWorkerCommands(cwd, input);
  const startedAt = nowFn();
  ensureDir(path.dirname(runLogFile));
  const logStream = fs.createWriteStream(runLogFile, { flags: 'a', encoding: 'utf8' });
  const spec = buildWinCmdSpawn(codexBin, args);
  return new Promise((resolve) => {
    const child = spawnFn(spec.cmd, spec.args, {
      cwd,
      env: buildChildEnvWithManagedBin({ ...process.env, ...(codexHome ? { CODEX_HOME: path.resolve(codexHome) } : {}) }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.isWinCmd,
    });
    let lastEventAt = startedAt;
    let lastEventMethod = 'init';
    let lastItemType = '';
    let firstTokenSeen = false;
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let sessionId = '';
    let lastMsg = '';
    const usage = addUsage({});
    let requests = 0;
    let toolCalls = 0;
    let hasFileChange = false;
    let rateLimitNotified = false;
    let quotaDetected = false;
    let quotaMessage = '';
    let completionEventSeen = false;
    let completionSucceeded = false;
    let stdoutEventSeen = false;
    const toolStarts = new Map();
    const toolIntervals = [];

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      logStream.end();
      const finishedAt = nowFn();
      const dur = finishedAt - startedAt;
      const silenceMs = Math.max(0, finishedAt - lastEventAt);
      const toolDurationMs = mergeIntervalsMs(toolIntervals);
      const llmDurationMs = toolDurationMs > 0 && toolDurationMs < dur ? Math.max(1, dur - toolDurationMs) : dur;
      resolve({
        exit_code: timedOut ? 124 : stalled ? 126 : (code ?? 1),
        channel,
        diagnostics: commands.diagnostics(toolStarts, toolIntervals, finishedAt, lastEventAt,
          timedOut ? 'EXEC_TIMEOUT' : stalled ? 'EXEC_STALLED' : code !== 0 ? 'EXEC_FAILED' : 'COMPLETED'),
        timed_out: timedOut,
        stalled,
        session_id: sessionId,
        summary: lastMsg,
        rate_limit_notified: rateLimitNotified,
        has_file_change: hasFileChange,
        duration_ms: dur,
        tool_calls: toolCalls,
        last_event_method: lastEventMethod,
        last_item_type: lastItemType,
        silence_ms: silenceMs,
        first_token_seen: firstTokenSeen,
        stall_timeout_sec: stallTimeoutSec,
        telemetry: measureTelemetry(usage, requests, llmDurationMs, dur),
      });
    };

    const killChild = () => {
      try {
        if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
        else child.kill('SIGKILL');
      } catch {}
    };

    const watchdog = setInterval(() => {
      const now = nowFn();
      if (timeoutSec > 0 && now - startedAt > timeoutSec * 1000) { timedOut = true; killChild(); return finish(124); }
      const silenceLimit = (firstTokenSeen ? stallTimeoutSec : ttftTimeoutSec) * 1000;
      if (silenceLimit > 0 && now - lastEventAt > silenceLimit) { stalled = true; killChild(); return finish(126); }
    }, 1000);
    watchdog.unref?.();

    const decoder = new StringDecoder('utf8');
    let buf = '';
    const onLine = (line) => {
      logStream.write(`${line}\n`);
      if (!quiet) process.stderr.write(`${line}\n`);
      const t = line.trimStart();
      if (!t.startsWith('{')) return;
      try {
        const ev = JSON.parse(t);
        stdoutEventSeen = true;
        const eventType = String(ev.type || '');
        const isProgress = eventType === 'thread.started'
          || eventType === 'turn.started'
          || eventType === 'turn.completed'
          || eventType === 'item.started'
          || eventType === 'item.completed'
          || eventType === 'item.delta'
          || eventType.endsWith('.delta');
        const errorInfo = ev.error?.codexErrorInfo || ev.error?.code || ev.codexErrorInfo || ev.code || '';
        const errorMessage = ev.error?.message || ev.message || '';
        if (isQuotaOrRateLimitError(errorInfo, errorMessage)) {
          quotaMessage = errorMessage || String(errorInfo);
          quotaDetected = true;
        }
        if (isProgress) {
          lastEventAt = nowFn();
          lastEventMethod = eventType;
          lastItemType = ev.item?.type ? String(ev.item.type) : '';
        }
        if (ev.type === 'thread.started' && ev.thread_id) sessionId = ev.thread_id;
        if (ev.type === 'turn.started') requests++;
        if (ev.type === 'turn.completed') {
          completionEventSeen = true;
          completionSucceeded = ev.status !== 'failed';
          if (ev.usage) { firstTokenSeen = true; addUsage(usage, ev.usage); }
        }
        if (ev.type === 'item.started' && TOOL_ITEM_TYPES.has(ev.item?.type)) {
          commands.started(ev.item.type);
          toolStarts.set(ev.item.id ?? ev.item.type, lastEventAt);
        }
        if (ev.type === 'item.completed' && ev.item) {
          firstTokenSeen = true;
          if (TOOL_ITEM_TYPES.has(ev.item.type)) {
            toolCalls++;
            commands.completed(ev.item);
            if (ev.item.type === 'file_change') hasFileChange = true;
            const key = ev.item.id ?? ev.item.type;
            const toolStart = toolStarts.get(key);
            if (toolStart !== undefined) {
              if (lastEventAt > toolStart) toolIntervals.push([toolStart, lastEventAt]);
              toolStarts.delete(key);
            }
          }
          if (ev.item.type === 'agent_message' && ev.item.text) lastMsg = ev.item.text;
        }
      } catch {}
    };
    child.stdout.on('data', (chunk) => {
      buf += decoder.write(chunk);
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() || '';
      for (const p of parts) if (p) onLine(p);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      logStream.write(chunk);
      const text = String(chunk);
      if (isQuotaOrRateLimitError('', text)) {
        quotaMessage = text.trim();
        quotaDetected = true;
      }
    });
    child.on('error', () => finish(1));
    child.on('close', (code) => {
      setImmediate(() => {
        const tail = buf + decoder.end();
        if (tail.trim()) onLine(tail);
        const successfulCompletion = code === 0 && completionSucceeded;
        if (quotaDetected && !successfulCompletion) {
          rateLimitNotified = true;
          onRateLimit?.();
        }
        if (rateLimitNotified && !lastMsg) lastMsg = `[CODEX_INFRA_QUOTA] ${quotaMessage || 'rate limit'}`;
        finish(rateLimitNotified ? 75 : code);
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function selectExecutionChannel({ channel = 'auto', codexInfo = null } = {}) {
  const hasNativeWebSocket = typeof globalThis.WebSocket === 'function';
  if (channel === 'exec') return channel;
  if (channel === 'app-server') {
    if (!hasNativeWebSocket) {
      throw Object.assign(new Error('app-server 通道需要 Node.js 原生 WebSocket，请使用支持 WebSocket 的 Node.js 版本或启动参数。'), {
        workflowCode: 'WEBSOCKET_UNAVAILABLE',
      });
    }
    return channel;
  }
  if (channel && channel !== 'auto') {
    throw Object.assign(new Error(`不支持的执行通道: ${channel}。可选: auto | app-server | exec`), {
      workflowCode: 'INVALID_CHANNEL',
    });
  }
  if (codexInfo?.is_override) return 'exec';
  return hasNativeWebSocket ? 'app-server' : 'exec';
}

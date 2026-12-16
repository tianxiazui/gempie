import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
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
  matchesAnyPath,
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
const SECRET_RE = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bsk-[A-Za-z0-9]{20,}\b|\bghp_[A-Za-z0-9]{24,}\b|\bAIza[0-9A-Za-z_-]{30,}\b)/;
const pathLookupCache = new Map();
const execProbeCache = new Map();

export function findPathExecutable(cmdName, { noCache = false } = {}) {
  if (!noCache && pathLookupCache.has(cmdName)) return pathLookupCache.get(cmdName);
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  let found = null;
  outer: for (const dir of dirs) {
    for (const ext of exts) {
      for (const s of ext ? [ext.toLowerCase(), ext] : ['']) {
        const candidate = path.join(dir, cmdName + s);
        if (isExistingFile(candidate)) { found = candidate; break outer; }
      }
    }
  }
  pathLookupCache.set(cmdName, found);
  return found;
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

export function loadCatalogModelSlugs(codexHome) {
  const slugs = new Set();
  const catPath = path.join(codexHome, 'magpie-desktop-models.json');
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
  const presetRoleDefaultEffort = (isJudge && !fastJudge) || agentPreset?.name === 'system-architect' ? 'high' : 'medium';
  const rawEffort = effortOverride === 'inherit' ? configDefaultEffort : (effortOverride || presetRoleDefaultEffort);
  const effectiveEffort = enforceLunaMaxEffort(effectiveModel, rawEffort);
  const rawSubEffort = subagentEffortOverride === 'inherit' ? configSubagentEffort : (subagentEffortOverride || 'medium');
  const effectiveSubagentEffort = enforceLunaMaxEffort(effectiveModel, rawSubEffort);
  const configuredServiceTier = serviceTierOverride || (lunaForcedMax ? 'priority' : '');
  const sandboxLockedByAgent = agentPreset?.sandbox_mode === 'read-only' ||
    ['file-searcher', 'system-architect', 'contract-checker', 'backend-code-reviewer', 'frontend-code-reviewer', 'frontend-visual-reviewer'].includes(agentPreset?.name);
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
      telemetry_source: entry.channel === 'http' ? 'magpie-direct' : entry.channel === 'app-server' ? 'codex-app-server' : 'codex-cli',
    });
  } catch {}
}

// ============================================================================
// 通道 A：Direct Magpie Responses API 协程引擎 + 进程内受控工具与 CAS 落盘
// ============================================================================

function safeResolveInWorkspace(workDir, relPath) {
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

function executeInProcessReadTool(name, args, workDir) {
  if (name === 'list_files') {
    const dirInfo = safeResolveInWorkspace(workDir, args?.dir || '.');
    const max = Math.min(200, Math.max(1, Number(args?.limit) || 100));
    const files = [];
    const stack = [dirInfo.abs];
    while (stack.length && files.length < max) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (files.length >= max) break;
        if (['.git', 'node_modules', 'dist', 'build'].includes(e.name)) continue;
        const p = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) files.push(normalizeRelPath(path.relative(workDir, p)));
      }
    }
    return JSON.stringify({ files });
  }
  if (name === 'read_range') {
    const { abs } = safeResolveInWorkspace(workDir, args?.path);
    if (!isExistingFile(abs)) return JSON.stringify({ error: `文件不存在: ${args?.path}` });
    const lines = readUtf8(abs).split(/\r?\n/);
    const start = Math.max(1, Number(args?.start_line) || 1);
    const requestedEnd = Number(args?.end_line) || (start + 399);
    const end = Math.min(lines.length, requestedEnd, start + 399);
    return JSON.stringify({ path: args?.path, total_lines: lines.length, start_line: start, end_line: end, content: lines.slice(start - 1, end).join('\n') });
  }
  if (name === 'search_text') {
    const dirInfo = safeResolveInWorkspace(workDir, args?.dir || '.');
    const q = String(args?.query || '').trim();
    if (!q) return JSON.stringify({ error: 'query 不能为空' });
    const hits = [];
    const stack = [dirInfo.abs];
    while (stack.length && hits.length < 40) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (hits.length >= 40) break;
        if (['.git', 'node_modules', 'dist', 'build'].includes(e.name)) continue;
        const p = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) {
          try {
            const s = fs.statSync(p);
            if (s.size > 256 * 1024) continue;
            const lines = readUtf8(p).split(/\r?\n/);
            for (let i = 0; i < lines.length && hits.length < 40; i++) {
              if (lines[i].includes(q)) hits.push({ file: normalizeRelPath(path.relative(workDir, p)), line: i + 1, text: lines[i].slice(0, 160) });
            }
          } catch {}
        }
      }
    }
    return JSON.stringify({ matches: hits });
  }
  return JSON.stringify({ error: `未知工具: ${name}` });
}

const READONLY_HTTP_TOOLS = [
  {
    type: 'function',
    name: 'list_files',
    description: 'List files inside the workspace.',
    parameters: { type: 'object', properties: { dir: { type: 'string' }, limit: { type: 'integer' } }, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'read_range',
    description: 'Read a line range from a file in the workspace.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'], additionalProperties: false },
  },
  {
    type: 'function',
    name: 'search_text',
    description: 'Search literal text inside workspace files.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, dir: { type: 'string' } }, required: ['query'], additionalProperties: false },
  },
];

export const HTTP_WRITE_MAX_FILES = 2;
export const HTTP_WRITE_MAX_BYTES = 48 * 1024;
export const HTTP_WRITE_RESPONSE_FORMAT = {
  type: 'json_schema',
  name: 'http_structured_edits',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      edits: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
            expected_sha256: { type: ['string', 'null'] },
          },
          required: ['path', 'content', 'expected_sha256'],
          additionalProperties: false,
        },
      },
      noop: { type: 'boolean' },
      reason: { type: ['string', 'null'] },
    },
    required: ['edits', 'noop', 'reason'],
    additionalProperties: false,
  },
};

export function inspectHttpWriteScope(workDir, allowedScope = [], { maxFiles = HTTP_WRITE_MAX_FILES, maxTotalBytes = HTTP_WRITE_MAX_BYTES } = {}) {
  if (!workDir || !Array.isArray(allowedScope) || allowedScope.length === 0) {
    return { eligible: false, reason: 'empty_scope', files: [], totalBytes: 0 };
  }
  const seen = new Set();
  const files = [];
  let totalBytes = 0;

  for (const rawEntry of allowedScope) {
    const entry = String(rawEntry || '').trim();
    if (!entry) continue;
    if (/[*?[\]]/.test(entry) || entry.endsWith('/') || entry.endsWith('\\')) {
      return { eligible: false, reason: 'glob_or_dir', files: [], totalBytes: 0 };
    }
    let resolved;
    try {
      resolved = safeResolveInWorkspace(workDir, entry);
    } catch {
      return { eligible: false, reason: 'invalid_target', files: [], totalBytes: 0 };
    }
    const dedupeKey = normalizeDirKey(resolved.abs);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const stat = fs.lstatSync(resolved.abs, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      return { eligible: false, reason: 'invalid_target', files: [], totalBytes: 0 };
    }
    if (stat) {
      const buf = fs.readFileSync(resolved.abs);
      if (buf.subarray(0, 8192).includes(0)) {
        return { eligible: false, reason: 'binary_file', files: [], totalBytes: 0 };
      }
      totalBytes += buf.length;
      if (files.length + 1 > maxFiles || totalBytes > maxTotalBytes) {
        return { eligible: false, reason: 'exceeds_budget', files: [], totalBytes };
      }
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      files.push({ rel: resolved.rel, exists: true, bytes: buf.length, sha256, content: buf.toString('utf8') });
    } else {
      if (files.length + 1 > maxFiles) {
        return { eligible: false, reason: 'exceeds_budget', files: [], totalBytes };
      }
      files.push({ rel: resolved.rel, exists: false, bytes: 0, sha256: '', content: '' });
    }
  }
  if (!files.length) return { eligible: false, reason: 'empty_scope', files: [], totalBytes: 0 };
  return { eligible: true, reason: 'ok', files, totalBytes };
}

export function formatHttpScopeContext(scopeInfo) {
  if (!scopeInfo?.eligible || !Array.isArray(scopeInfo.files) || scopeInfo.files.length === 0) return '';
  const blocks = scopeInfo.files.map((f) => [
    `<<<FILE_START path="${f.rel}" status="${f.exists ? 'existing' : 'new'}" sha256="${f.sha256}">>>`,
    f.content,
    '<<<FILE_END>>>',
  ].join('\n'));
  return [
    '<scope_files>',
    '以下是允许修改的 Scope 文件当前内容。返回 JSON 补丁时仅包含需要修改或新建的文件，每个文件的 content 必须为完整文件内容，可附带 expected_sha256。',
    ...blocks,
    '</scope_files>',
  ].join('\n');
}

function extractResponseText(resp) {
  if (typeof resp?.output_text === 'string' && resp.output_text) return resp.output_text;
  const parts = [];
  for (const item of resp?.output || []) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const c of item.content) if (typeof c?.text === 'string') parts.push(c.text);
    }
  }
  return parts.join('\n').trim();
}

export function applyStructuredEdits(workDir, edits, allowedScope = []) {
  const targets = new Set();
  const changes = edits.map((edit) => {
    if (typeof edit?.path !== 'string' || !edit.path.trim()) throw new Error('HTTP 补丁缺少有效路径');
    const { abs, rel } = safeResolveInWorkspace(workDir, edit.path);
    const key = normalizeDirKey(abs);
    if (!rel || typeof edit.content !== 'string' || targets.has(key)) throw new Error(`HTTP 补丁路径重复或内容无效: ${rel}`);
    targets.add(key);
    if (allowedScope.length && !matchesAnyPath(rel, allowedScope)) throw new Error(`HTTP 补丁越界: ${rel} 不在允许 Scope 内`);
    const nextText = edit.content;
    if (SECRET_RE.test(nextText)) throw new Error(`红线拦截: ${rel} 疑似包含硬编码密钥`);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error(`HTTP 补丁目标不是普通文件: ${rel}`);
    const previous = stat ? fs.readFileSync(abs) : null;
    const digest = previous ? crypto.createHash('sha256').update(previous).digest('hex') : '';
    if (edit.expected_sha256 !== undefined && edit.expected_sha256 !== null && digest !== edit.expected_sha256) {
      throw new Error(`CAS_CONFLICT: ${rel} 已被其他并发写入修改`);
    }
    const temporary = `${abs}.${crypto.randomUUID()}`;
    return { abs, rel, previous, nextText, mode: stat?.mode, temporary, backup: `${temporary}.bak` };
  }).filter(({ previous, nextText }) => !previous?.equals(Buffer.from(nextText)));
  if (!changes.length) throw new Error('HTTP 补丁没有实际变更');
  const committed = [];
  try {
    for (const change of changes) {
      ensureDir(path.dirname(change.abs));
      fs.writeFileSync(change.temporary, change.nextText, { flag: 'wx', mode: change.mode });
    }
    for (const change of changes) {
      if (change.previous) {
        fs.linkSync(change.abs, change.backup);
        if (!fs.readFileSync(change.backup).equals(change.previous)) throw new Error(`CAS_CONFLICT: ${change.rel}`);
        fs.renameSync(change.temporary, change.abs);
      } else {
        fs.linkSync(change.temporary, change.abs);
      }
      committed.push(change);
    }
  } catch (error) {
    const failures = [error];
    for (const change of committed.reverse()) {
      try {
        if (change.previous) fs.renameSync(change.backup, change.abs);
        else fs.unlinkSync(change.abs);
      } catch (rollbackError) {
        change.keepBackup = true;
        failures.push(rollbackError);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, `补丁回滚失败，已保留备份: ${failures.map((item) => item.message).join(' / ')}`);
    throw error;
  } finally {
    for (const change of changes) {
      fs.rmSync(change.temporary, { force: true });
      if (!change.keepBackup) fs.rmSync(change.backup, { force: true });
    }
  }
  return changes.map((change) => change.rel);
}

function extractHttpPatchJson(text) {
  const firstFence = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/m.exec(text);
  if (!firstFence) return text;
  if (!/^json[ \t]*$/i.test(firstFence[2])) throw new Error('HTTP 补丁包含多个代码块或非 JSON 代码块');

  const openings = [...text.matchAll(/^[ ]{0,3}(`{3,}|~{3,})json[ \t]*$/gim)];
  if (openings.length > 1) throw new Error('HTTP 补丁包含多个 JSON 代码块');

  const [opening] = openings;
  const fence = opening[1];
  const body = text.slice(opening.index + opening[0].length);
  const closingRe = new RegExp(`^[ ]{0,3}${fence[0]}{${fence.length}}[ \\t]*$`, 'gm');
  let end = -1;
  let closingLen = 0;
  for (const closing of body.matchAll(closingRe)) {
    end = closing.index;
    closingLen = closing[0].length;
  }
  if (end < 0) throw new Error('HTTP 补丁的 JSON 代码块未闭合');
  const trailing = body.slice(end + closingLen);
  if (/^[ ]{0,3}(?:`{3,}|~{3,})/m.test(trailing)) throw new Error('HTTP 补丁包含多个 JSON 代码块');
  return body.slice(0, end);
}

export async function runDirectHttpWorker({
  gatewayUrl,
  model,
  effort,
  serviceTier = '',
  instructions = '',
  input,
  workDir,
  summaryFile,
  runLogFile,
  sandbox = 'read-only',
  enableTools = true,
  allowedScope = [],
  timeoutSec = 900,
  maxTurns = undefined,
  onRetry = null,
}) {
  const startedAt = Date.now();
  const effectiveMaxTurns = Number.isInteger(maxTurns) && maxTurns > 0 ? maxTurns : (sandbox === 'read-only' ? 16 : 8);
  const enforcedEffort = enforceLunaMaxEffort(model, effort);
  const url = `${gatewayUrl.replace(/\/+$/, '')}/v1/responses`;
  const usage = addUsage({});
  let requests = 0;
  let rateDurationMs = 0;
  let retries429 = 0;
  let convInput = input;
  let previousResponseId = '';
  let finalText = '';
  let lastError = null;
  let finalStatus = 200;

  ensureDir(path.dirname(runLogFile));
  const writeLog = (line) => fs.appendFileSync(runLogFile, `${line}\n`, 'utf8');
  const writable = sandbox !== 'read-only';
  if (writable && workDir && Array.isArray(allowedScope) && allowedScope.length > 0 && typeof convInput === 'string') {
    const scopeInfo = inspectHttpWriteScope(workDir, allowedScope);
    if (scopeInfo.eligible) {
      const scopeContext = formatHttpScopeContext(scopeInfo);
      if (scopeContext) convInput = `${convInput}\n\n${scopeContext}`;
    }
  }
  const requestInstructions = [instructions, writable &&
    '请严格按 JSON Schema 返回修改：{"edits":[{"path":"相对路径","content":"完整文件内容","expected_sha256":null}],"noop":false,"reason":null}；若确认 Scope 文件已满足要求无需改动，返回 {"edits":[],"noop":true,"reason":"无需修改的原因"}。仅修改允许的 Scope。',
  ].filter(Boolean).join('\n');
  const finish = (exitCode, summary) => {
    const duration = Date.now() - startedAt;
    if (exitCode) writeLog(`[http] failed ${summary}`);
    return {
      exit_code: exitCode, channel: 'http', summary, duration_ms: duration,
      retries_429: retries429, effort: enforcedEffort,
      telemetry: measureTelemetry(usage, requests, rateDurationMs, duration),
    };
  };

  for (let turn = 0; turn < effectiveMaxTurns; turn++) {
    const body = {
      model,
      input: convInput,
      reasoning: { effort: enforcedEffort },
      store: Boolean(enableTools && effectiveMaxTurns > 1),
      stream: false,
      ...(requestInstructions ? { instructions: requestInstructions } : {}),
      ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
      ...(serviceTier ? { service_tier: serviceTier } : {}),
      ...(writable ? { text: { format: HTTP_WRITE_RESPONSE_FORMAT } } : {}),
      ...(enableTools && sandbox === 'read-only' ? { tools: READONLY_HTTP_TOOLS, tool_choice: 'auto' } : {}),
    };

    let resJson = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const reqStart = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error(`HTTP_TIMEOUT_${timeoutSec}s`)), timeoutSec * 1000);
      timer.unref?.();
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer magpie',
            'x-openai-actor-authorization': 'magpie',
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        rateDurationMs += Date.now() - reqStart;
        requests++;
        finalStatus = res.status;
        if (res.status === 429 || res.status === 503) {
          retries429++;
          const retryAfter = Number(res.headers.get('retry-after')) || (1 + attempt * 2);
          onRetry?.({ status: res.status, retryAfterSec: retryAfter });
          writeLog(`[http] status=${res.status}, retry_after=${retryAfter}s, attempt=${attempt + 1}`);
          await new Promise((r) => setTimeout(r, Math.min(15000, retryAfter * 1000)));
          continue;
        }
        const text = await res.text();
        if (!res.ok) {
          lastError = `HTTP_${res.status}: ${text.slice(0, 400)}`;
          writeLog(`[http] error ${lastError}`);
          break;
        }
        try { resJson = JSON.parse(text); }
        catch { lastError = 'HTTP 响应为空或 JSON 无效'; }
        break;
      } catch (err) {
        rateDurationMs += Date.now() - reqStart;
        lastError = err?.message || String(err);
        writeLog(`[http] exception ${lastError}`);
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      } finally {
        clearTimeout(timer);
      }
    }

    if (!resJson) {
      return finish(finalStatus === 429 ? 75 : 1, lastError || `HTTP_${finalStatus}: 无有效响应`);
    }

    if (resJson.usage) addUsage(usage, resJson.usage);
    if (resJson.status !== 'completed' || resJson.error || resJson.incomplete_details) {
      const reason = resJson.error?.message || resJson.incomplete_details?.reason || '未成功完成';
      return finish(1, `HTTP 响应 ${resJson.status ?? '缺少状态'}: ${reason}`);
    }
    const output = resJson.output ?? [];
    if (!Array.isArray(output) || output.some((item) => item?.status && item.status !== 'completed')) {
      return finish(1, 'HTTP 输出格式无效或未完成');
    }
    const toolCalls = output.filter((item) => item?.type === 'function_call');
    if (!toolCalls.length) {
      finalText = extractResponseText(resJson).trim();
      if (!finalText) return finish(1, 'HTTP 响应正文为空');
      break;
    }

    if (!enableTools || writable) return finish(1, 'HTTP 返回了未启用的工具调用');
    if (turn + 1 >= effectiveMaxTurns) return finish(1, 'HTTP 工具调用轮次耗尽');
    if (!resJson.id || toolCalls.some((call) => !call.call_id)) return finish(1, 'HTTP 工具调用缺少标识');
    previousResponseId = resJson.id;
    const outputs = toolCalls.map((tc) => {
      let args = {};
      try { args = JSON.parse(tc.arguments || '{}'); } catch {}
      let result = '';
      try { result = executeInProcessReadTool(tc.name, args, workDir); }
      catch (e) { result = JSON.stringify({ error: e.message }); }
      writeLog(`[http-tool] ${tc.name} -> ${result.slice(0, 120)}`);
      return { type: 'function_call_output', call_id: tc.call_id, output: result };
    });
    if (sandbox === 'read-only' && effectiveMaxTurns >= 4 && turn === effectiveMaxTurns - 2) {
      outputs.push({ role: 'user', content: '提示：剩余最后 1 轮调用，请停止调用工具并立即输出最终结构化结论。' });
    }
    convInput = outputs;
  }

  if (!finalText) return finish(1, 'HTTP 工具调用轮次耗尽');
  if (writable) {
    try {
      const parsed = JSON.parse(extractHttpPatchJson(finalText));
      if (Array.isArray(parsed?.edits) && parsed.edits.length === 0 && parsed?.noop === true && typeof parsed?.reason === 'string' && parsed.reason.trim()) {
        writeLog(`[http] completed noop=true reason=${parsed.reason.trim().slice(0, 200)}`);
      } else if (!Array.isArray(parsed?.edits) || !parsed.edits.length) {
        throw new Error('缺少非空 edits 数组');
      } else {
        applyStructuredEdits(workDir, parsed.edits, allowedScope);
      }
    } catch (error) {
      return finish(2, `HTTP 补丁无效: ${error.message}`);
    }
  }

  if (summaryFile) writeUtf8(summaryFile, finalText);
  writeLog(`[http] completed duration_ms=${Date.now() - startedAt} effort=${enforcedEffort} model=${model}`);
  return finish(0, finalText);
}

// ============================================================================
// 通道 B：常驻 codex app-server 守护池 + 精简配置 + 降级 codex exec
// ============================================================================

export function ensureSlimCodexConfig(codexHome) {
  const cfgPath = path.join(codexHome, 'config.toml');
  const srcTable = isExistingFile(cfgPath) ? parseTomlTable(readUtf8(cfgPath)) : null;
  const catalog = srcTable?.getField('model_catalog_json') || 'magpie-desktop-models.json';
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
let exitCleanupRegistered = false;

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
      if (process.platform === 'win32') {
        const res = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
        if (res.status !== 0) try { child.kill(); } catch {}
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      try { child.kill(); } catch {}
    }
  }
  activeAppServers.clear();
}

export async function acquireAppServerEndpoint(codexBin, { cwd = process.cwd(), sandbox = '', codexHome = '' } = {}) {
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once('exit', () => shutdownActiveAppServers());
  }
  const key = `${path.resolve(codexBin)}|${path.resolve(cwd)}|${sandbox || 'default'}|${codexHome ? normalizeDirKey(codexHome) : 'default'}`;
  const cached = activeAppServers.get(key);
  if (cached?.alive) return cached.wsUrl;
  try {
    const port = await getFreePort();
    const wsUrl = `ws://127.0.0.1:${port}`;
    const serverArgs = ['app-server', ...collectCodexDisableArgs(codexHome), ...(sandbox ? ['-c', `sandbox_mode=${JSON.stringify(sandbox)}`] : []), '--listen', wsUrl];
    const child = spawn(codexBin, serverArgs, {
      cwd,
      stdio: ['ignore', 'ignore', 'ignore'],
      env: buildChildEnvWithManagedBin(),
      windowsHide: true,
    });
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
    try { child.kill(); } catch {}
  } catch {}
  return '';
}

export function buildCodexArgs({
  workDir, sandbox, resumeLast = false, resumeSessionId = '', requireGit = false,
  model = '', effortForCli = '', subagentEffortForCli = '', enableSubagentLimits = false,
  provider = '', serviceTierForCli = '', useJson = true, ephemeral = true, images = [],
  summaryFile = '', remoteWsUrl = '', ignoreUserConfig = false,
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

export async function runAppServerWorker(wsUrl, {
  cwd, input, instructions = '', model = '', effort = '', subagentEffort = '',
  enableSubagentLimits = false, serviceTier = '', sandbox = 'workspace-write',
  ephemeral = true, summaryFile = '', runLogFile, quiet = false,
  timeoutSec = 900, stallTimeoutSec = 120, ttftTimeoutSec = 60,
  nowFn = Date.now, WebSocketImpl = globalThis.WebSocket, onRateLimit = null,
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    throw Object.assign(new Error('当前 Node 运行时不支持 WebSocket，无法直连 app-server'), { code: 'WEBSOCKET_UNAVAILABLE' });
  }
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
  let firstTokenSeen = false;
  let settled = false;
  let timedOut = false;
  let stalled = false;
  let threadId = '';
  let lastMsg = '';
  let requests = 0;
  let toolCalls = 0;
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
      const dur = nowFn() - startedAt;
      const toolDurationMs = mergeIntervalsMs(toolIntervals);
      const llmDurationMs = toolDurationMs > 0 && toolDurationMs < dur ? Math.max(1, dur - toolDurationMs) : dur;
      const exitCode = timedOut ? 124 : stalled ? 126 : (code ?? 1);
      resolve({
        exit_code: exitCode,
        channel: 'app-server',
        timed_out: timedOut,
        stalled,
        session_id: threadId,
        summary: overrideSummary || lastMsg,
        duration_ms: dur,
        tool_calls: toolCalls,
        effort: enforcedEffort,
        telemetry: measureTelemetry(latestUsage, Math.max(requests, 1), llmDurationMs, dur),
      });
    };

    const watchdog = setInterval(() => {
      const now = Date.now();
      if (timeoutSec > 0 && now - startedAt > timeoutSec * 1000) { timedOut = true; return finish(124, 'APP_SERVER_TIMEOUT'); }
      const silenceLimit = (firstTokenSeen ? stallTimeoutSec : ttftTimeoutSec) * 1000;
      if (silenceLimit > 0 && now - lastEventAt > silenceLimit) { stalled = true; return finish(126, 'APP_SERVER_STALLED'); }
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
      if (threadId && evThreadId && evThreadId !== threadId) return;

      lastEventAt = nowFn();
      if (!/delta$/i.test(method)) writeLog(JSON.stringify(msg));

      if (method === 'turn/started') {
        requests++;
      } else if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
        firstTokenSeen = true;
      } else if (method === 'item/started' && APP_SERVER_TOOL_ITEM_TYPES.has(params.item?.type)) {
        toolStarts.set(params.item.id ?? params.item.type, lastEventAt);
      } else if (method === 'item/completed' && params.item) {
        firstTokenSeen = true;
        if (APP_SERVER_TOOL_ITEM_TYPES.has(params.item.type)) {
          toolCalls++;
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
      } else if (method === 'thread/tokenUsage/updated' && params.tokenUsage?.total) {
        const t = params.tokenUsage.total;
        latestUsage = addUsage({}, {
          input_tokens: t.inputTokens ?? 0,
          cached_input_tokens: t.cachedInputTokens ?? 0,
          cache_write_input_tokens: t.cacheWriteInputTokens ?? 0,
          output_tokens: t.outputTokens ?? 0,
          reasoning_output_tokens: t.reasoningOutputTokens ?? 0,
        });
      } else if (method === 'turn/completed') {
        const turn = params.turn || {};
        if (!lastMsg && Array.isArray(turn.items)) {
          for (const item of turn.items) {
            if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text) lastMsg = item.text;
          }
        }
        if (turn.status === 'completed') {
          if (summaryFile) writeUtf8(summaryFile, lastMsg);
          return finish(0);
        }
        const errInfo = turn.error?.codexErrorInfo || turn.error?.code || '';
        const errMsg = turn.error?.message || `app-server turn 状态异常: ${turn.status || 'unknown'}`;
        if (isQuotaOrRateLimitError(errInfo, errMsg)) {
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
      lastEventAt = nowFn();
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          p.reject(Object.assign(new Error(msg.error.message || JSON.stringify(msg.error)), {
            code: msg.error.code, data: msg.error.data,
          }));
        } else p.resolve(msg.result);
        return;
      }
      if (msg.method) handleNotification(msg);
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
        await rpc('initialize', {
          clientInfo: { name: 'gempie', version: '1.0.0' },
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
}) {
  const startedAt = nowFn();
  ensureDir(path.dirname(runLogFile));
  const logStream = fs.createWriteStream(runLogFile, { flags: 'a', encoding: 'utf8' });
  const spec = buildWinCmdSpawn(codexBin, args);
  return new Promise((resolve) => {
    const child = spawnFn(spec.cmd, spec.args, {
      cwd,
      env: buildChildEnvWithManagedBin(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.isWinCmd,
    });
    let lastEventAt = startedAt;
    let firstTokenSeen = false;
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let sessionId = '';
    let lastMsg = '';
    const usage = addUsage({});
    let requests = 0;
    let toolCalls = 0;
    const toolStarts = new Map();
    const toolIntervals = [];

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      logStream.end();
      const dur = nowFn() - startedAt;
      const toolDurationMs = mergeIntervalsMs(toolIntervals);
      const llmDurationMs = toolDurationMs > 0 && toolDurationMs < dur ? Math.max(1, dur - toolDurationMs) : dur;
      resolve({
        exit_code: timedOut ? 124 : stalled ? 126 : (code ?? 1),
        channel,
        timed_out: timedOut,
        stalled,
        session_id: sessionId,
        summary: lastMsg,
        duration_ms: dur,
        tool_calls: toolCalls,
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
      const now = Date.now();
      if (timeoutSec > 0 && now - startedAt > timeoutSec * 1000) { timedOut = true; killChild(); return finish(124); }
      const silenceLimit = (firstTokenSeen ? stallTimeoutSec : ttftTimeoutSec) * 1000;
      if (silenceLimit > 0 && now - lastEventAt > silenceLimit) { stalled = true; killChild(); return finish(126); }
    }, 1000);
    watchdog.unref?.();

    const decoder = new StringDecoder('utf8');
    let buf = '';
    const onLine = (line) => {
      lastEventAt = nowFn();
      logStream.write(`${line}\n`);
      if (!quiet) process.stderr.write(`${line}\n`);
      const t = line.trimStart();
      if (!t.startsWith('{')) return;
      try {
        const ev = JSON.parse(t);
        if (ev.type === 'thread.started' && ev.thread_id) sessionId = ev.thread_id;
        if (ev.type === 'turn.started') requests++;
        if (ev.type === 'turn.completed' && ev.usage) { firstTokenSeen = true; addUsage(usage, ev.usage); }
        if (ev.type === 'item.started' && TOOL_ITEM_TYPES.has(ev.item?.type)) {
          toolStarts.set(ev.item.id ?? ev.item.type, lastEventAt);
        }
        if (ev.type === 'item.completed' && ev.item) {
          firstTokenSeen = true;
          if (TOOL_ITEM_TYPES.has(ev.item.type)) {
            toolCalls++;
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
    child.stderr.on('data', (chunk) => { lastEventAt = Date.now(); logStream.write(chunk); });
    child.on('error', () => finish(1));
    child.on('close', (code) => {
      const tail = buf + decoder.end();
      if (tail.trim()) onLine(tail);
      finish(code);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function selectExecutionChannel({ channel = 'auto', sandbox = 'read-only', agentName = '', codexInfo = null, workDir = '', scopeEntries = null } = {}) {
  if (channel === 'http') return 'http';
  if (channel === 'exec' || channel === 'app-server') return channel;
  if (codexInfo?.is_override) return 'exec';
  const lightAgents = new Set(['file-searcher', 'contract-checker', 'backend-code-reviewer', 'frontend-code-reviewer', 'fast-coder', 'auto-fixer']);
  if (sandbox === 'read-only') return 'http';
  if (lightAgents.has(String(agentName || ''))) {
    if (workDir || Array.isArray(scopeEntries)) {
      return inspectHttpWriteScope(workDir, scopeEntries || []).eligible ? 'http' : 'app-server';
    }
    return 'http';
  }
  return 'app-server';
}

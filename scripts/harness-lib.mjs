import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const MAX_TASK_ATTEMPTS = 5;
export const MAX_JUDGE_CALLS = 12;

export function judgeBudgetId(task) {
  if (task.judge_budget_id === undefined && !task.parent_task_id) {
    return crypto.createHash('sha256').update(JSON.stringify([task.workspace_key, task.task_id, task.created_at])).digest('hex');
  }
  if (typeof task.judge_budget_id !== 'string' || !/^[a-f0-9]{64}$/.test(task.judge_budget_id)) {
    throw Object.assign(new Error('裁判预算标识损坏'), { workflowCode: 'INVALID_JUDGE_BUDGET' });
  }
  return task.judge_budget_id;
}

export async function reserveJudgeCalls(task, count) {
  const file = path.join(getHarnessPaths().RUNTIME_DIR, 'judge-budgets', judgeBudgetId(task) + '.json');
  return withKernelLock(file, async () => {
    let used;
    try {
      used = JSON.parse(readUtf8(file))?.used;
    } catch (error) {
      if (error.code !== 'ENOENT') throw Object.assign(new Error('裁判调用计数不可读取，停止派发'), { workflowCode: 'INVALID_JUDGE_BUDGET' });
      used = 0;
    }
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(count) || count < 1) {
      throw Object.assign(new Error('裁判调用计数无效，停止派发'), { workflowCode: 'INVALID_JUDGE_BUDGET' });
    }
    if (used + count > MAX_JUDGE_CALLS) {
      return { ok: false, code: 'JUDGE_BUDGET_EXHAUSTED', exit_code: 2, used, requested: count, limit: MAX_JUDGE_CALLS,
        message: `本次派发超出原任务与接力单共用的 ${MAX_JUDGE_CALLS} 次裁判上限，停止重试并交由人工裁决。` };
    }
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      writeJson(temporary, { used: used + count });
      await replaceFileWithRetry(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return { ok: true, used: used + count, limit: MAX_JUDGE_CALLS };
  });
}

async function replaceFileWithRetry(source, target, { attempts = 8, delayMs = 25 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code) || attempt === attempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
    }
  }
  throw lastError;
}
export const CLAUDE_MODEL_RE = /(?:claude-(?:opus|sonnet|haiku)|remote-magpie\/claude\/)/i;
export const LUNA_MODEL_RE = /(?:^|\/)(?:gpt-6-luna|6luna|luna)(?:$|[/:_-])/i;
export const DEFAULT_MAX_CONCURRENT = 10;
export const MAX_ALLOWED_CONCURRENT = 150;

export function isLunaModel(model) {
  const s = String(model || '').trim();
  return Boolean(s) && (LUNA_MODEL_RE.test(s) || /(?:gpt-6-luna|6luna)/i.test(s));
}

export function enforceLunaMaxEffort(model, effort) {
  if (isLunaModel(model)) return 'max';
  const norm = String(effort || '').trim().toLowerCase();
  return ['medium', 'high', 'xhigh', 'max', 'ultra'].includes(norm) ? norm : 'medium';
}

export function getHarnessPaths() {
  const HOME = os.homedir();
  const CONTROL_ROOT = path.resolve(process.env.GEMPIE_HOME || path.join(HOME, '.gempie'));
  const RUNTIME_DIR = path.join(CONTROL_ROOT, 'runtime');
  const PLANS_DIR = path.join(RUNTIME_DIR, 'plans');
  const ACTIVE_DIR = path.join(PLANS_DIR, 'active');
  const ARCHIVE_DIR = path.join(PLANS_DIR, 'archive');
  const LOGS_DIR = path.join(RUNTIME_DIR, 'logs');
  return {
    HOME,
    CONTROL_ROOT,
    RUNTIME_DIR,
    PLANS_DIR,
    ACTIVE_DIR,
    ARCHIVE_DIR,
    LOGS_DIR,
    TELEMETRY_LOG_PATH: path.join(LOGS_DIR, 'telemetry.jsonl'),
    INDEX_PATH: path.join(PLANS_DIR, 'handoff-index.json'),
  };
}

export function createTaskAttempt(taskId, attempt, startedAt = new Date().toISOString()) {
  const executionToken = randomUUID();
  const evidencePrefix = path.join(getHarnessPaths().LOGS_DIR, `${taskId}-attempt-${attempt}-${executionToken}`);
  return {
    attempt,
    attempt_started_at: startedAt,
    execution_token: executionToken,
    artifacts: {
      verify_log: `${evidencePrefix}-verify.log`,
      judge_report: `${evidencePrefix}-judge.md`,
    },
  };
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function isExistingFile(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function readUtf8(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

export function writeUtf8(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, 'utf8');
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(readUtf8(filePath).replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export function writeJson(filePath, data) {
  writeUtf8(filePath, JSON.stringify(data, null, 2) + '\n');
}

export function resolveKernelLockEndpoint(lockKey, platform = process.platform) {
  const hash = sha256Bytes(Buffer.from(normalizeDirKey(String(lockKey || '')), 'utf8')).slice(0, 32);
  if (platform === 'win32') return `\\\\.\\pipe\\gempie-lock-${hash}`;
  const error = new Error(`当前平台 (${platform}) 不支持无文件端点内核锁`);
  error.code = 'UNSUPPORTED_LOCK_PLATFORM';
  throw error;
}

export function workerPipePrefix(logsDir, taskId) {
  return resolveKernelLockEndpoint(path.join(logsDir, taskId + '.workers')) + '-';
}

export async function acquireKernelLock(lockKey) {
  const endpoint = resolveKernelLockEndpoint(lockKey);
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      server.close();
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        return resolve({ acquired: false, endpoint });
      }
      reject(err);
    });
    server.once('listening', () => {
      server.unref();
      resolve({
        acquired: true,
        endpoint,
        ownsLock: () => server.listening,
        release: () => new Promise((done) => {
          if (!server.listening) return done();
          server.close(() => done());
        }),
      });
    });
    server.listen({ path: endpoint, exclusive: true });
  });
}

export async function withKernelLock(lockKey, fn, { timeoutMs = 5000, pollMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const lock = await acquireKernelLock(lockKey);
    if (lock.acquired) {
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  } while (Date.now() < deadline);
  const error = new Error(`Timed out acquiring lock: ${lockKey}`);
  error.code = 'LOCK_TIMEOUT';
  throw error;
}

export function appendJsonLine(filePath, obj) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n', 'utf8');
}

export function readJsonLinesSafe(filePath) {
  let text;
  try {
    text = readUtf8(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object' && !Array.isArray(record)) records.push(record);
    } catch {
      // 跳过损坏行
    }
  }
  return records;
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function sha256Bytes(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(65536);
  const fd = fs.openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function fail(code, message, extra = {}, exitCode = 1) {
  process.stdout.write(JSON.stringify({ ok: false, code, message, ...extra }, null, 2) + '\n');
  process.exit(exitCode);
}

export function succeed(data) {
  process.stdout.write(JSON.stringify({ ok: true, ...data }, null, 2) + '\n');
}

export function parseCliArgs(argv, { booleanFlags = new Set(), arrayFlags = new Set(), subcommands = null, defaultCommand = '' } = {}) {
  let command = defaultCommand;
  let startIdx = 2;
  if (argv[2] && !argv[2].startsWith('-')) {
    if (subcommands && !subcommands.has(argv[2])) {
      fail('UNKNOWN_COMMAND', `未知子命令: ${argv[2]}。支持: ${[...subcommands].join(' | ')}`, {}, 2);
    }
    command = argv[2];
    startIdx = 3;
  }
  const flags = {};
  for (const k of arrayFlags) flags[k] = [];
  const positionals = [];
  for (let i = startIdx; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const key = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    if (eq >= 0) {
      const val = token.slice(eq + 1);
      if (booleanFlags.has(key)) {
        if (/^true$/i.test(val)) flags[key] = true;
        else if (/^false$/i.test(val)) flags[key] = false;
        else fail('INVALID_BOOLEAN_FLAG', `布尔参数 --${key} 只接受 true 或 false。`, { value: val }, 2);
      } else if (arrayFlags.has(key)) flags[key].push(val);
      else flags[key] = val;
      continue;
    }
    if (booleanFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      if (arrayFlags.has(key)) flags[key].push(next);
      else flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { command, flags, positionals };
}

export function findMagpieExe() {
  if (process.env.MAGPIE_BIN && fs.existsSync(process.env.MAGPIE_BIN)) return process.env.MAGPIE_BIN;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    for (const c of [
      path.join(localAppData, 'Programs', 'magpie', 'magpie.exe'),
      path.join(localAppData, 'magpie', 'magpie.exe'),
    ]) {
      if (fs.existsSync(c)) return c;
    }
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['magpie'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0];
    if (out && fs.existsSync(out)) return out;
  } catch {
    // ignore
  }
  return null;
}

function unquoteTomlValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) return s.slice(3, -3).replace(/^\r?\n/, '');
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) return s.slice(3, -3).replace(/^\r?\n/, '');
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1);
  return s;
}

function stripTomlInlineComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

export function parseTomlTable(text) {
  const root = new Map();
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';
  let multiline = null;
  const layout = { insertAt: undefined, modelConflict: false, modelLineIdx: -1 };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (multiline) {
      const endIdx = rawLine.indexOf(multiline.delim);
      if (endIdx >= 0) {
        multiline.buf.push(rawLine.slice(0, endIdx));
        const val = multiline.buf.join('\n').replace(/^\r?\n/, '');
        root.set(multiline.fullKey, val);
        multiline = null;
      } else {
        multiline.buf.push(rawLine);
      }
      continue;
    }
    const clean = stripTomlInlineComment(rawLine).trim();
    if (!clean) continue;
    if (clean.startsWith('[')) {
      if (layout.insertAt === undefined) layout.insertAt = i;
      const m = clean.match(/^\[\[?([^\]]+)\]\]?$/);
      if (m) {
        section = m[1].split('.').map((p) => unquoteTomlValue(p.trim())).join('.');
        if (section === 'model' || section.startsWith('model.')) layout.modelConflict = true;
      }
      continue;
    }
    const eq = clean.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = clean.slice(0, eq).trim();
    const keyParts = rawKey.split('.').map((p) => unquoteTomlValue(p.trim()));
    const fullKey = section ? `${section}.${keyParts.join('.')}` : keyParts.join('.');
    const rhs = clean.slice(eq + 1).trim();
    if ((rhs.startsWith('"""') && !rhs.slice(3).includes('"""')) || (rhs.startsWith("'''") && !rhs.slice(3).includes("'''"))) {
      const delim = rhs.slice(0, 3);
      multiline = { delim, fullKey, buf: [rhs.slice(3)] };
      continue;
    }
    if (fullKey === 'model') layout.modelLineIdx = i;
    root.set(fullKey, unquoteTomlValue(rhs));
  }
  return {
    getField: (...parts) => root.get(parts.join('.')) ?? '',
    entries: root,
    layout,
  };
}

export function parseCodexAgentToml(text) {
  const parsed = parseTomlTable(text);
  return { getField: parsed.getField, modelConflict: parsed.layout.modelConflict };
}

export function ensureTomlSectionKey(text, sectionName, keyName, defaultValue, { overwrite = false } = {}) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = String(text || '').split(/\r?\n/);
  const secHeader = `[${sectionName}]`;
  let secIdx = -1;
  let nextSecIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const t = stripTomlInlineComment(lines[i]).trim();
    if (/^\[/.test(t)) {
      if (secIdx >= 0) { nextSecIdx = i; break; }
      if (t === secHeader) secIdx = i;
    } else if (secIdx >= 0) {
      const m = t.match(/^("[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+'|[A-Za-z0-9_.-]+)\s*=/);
      if (m && unquoteTomlValue(m[1]) === keyName) {
        if (!overwrite) return { text, updated: false, value: unquoteTomlValue(t.slice(t.indexOf('=') + 1)) };
        lines[i] = `${keyName} = ${JSON.stringify(String(defaultValue))}`;
        return { text: lines.join(eol), updated: true, value: String(defaultValue) };
      }
    }
  }
  const lineToInsert = `${keyName} = ${JSON.stringify(String(defaultValue))}`;
  if (secIdx >= 0) {
    lines.splice(nextSecIdx, 0, lineToInsert);
  } else {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(secHeader, lineToInsert);
  }
  return { text: lines.join(eol), updated: true, value: String(defaultValue) };
}

export function resolveConcurrencyConfig({ cliMaxConcurrent, cliChannel, codexHome } = {}) {
  const home = codexHome || path.join(os.homedir(), '.codex');
  const cfgPath = path.join(home, 'config.toml');
  const cfgTable = isExistingFile(cfgPath) ? parseTomlTable(readUtf8(cfgPath)) : null;

  const parseLimit = (raw, source) => {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1 || n > MAX_ALLOWED_CONCURRENT) {
      throw new Error(`并发数配置无效 (${source}=${raw})，必须为 1..${MAX_ALLOWED_CONCURRENT} 的整数。`);
    }
    return { value: n, source };
  };

  const resolvedLimit =
    parseLimit(cliMaxConcurrent, 'cli:--max-concurrent') ||
    parseLimit(process.env.GEMPIE_MAX_CONCURRENT, 'env:GEMPIE_MAX_CONCURRENT') ||
    parseLimit(cfgTable?.getField('shell_environment_policy', 'set', 'GEMPIE_MAX_CONCURRENT'), 'config.toml:shell_environment_policy.set') ||
    { value: DEFAULT_MAX_CONCURRENT, source: 'default' };

  const channelRaw = String(
    cliChannel ||
    process.env.GEMPIE_CHANNEL ||
    cfgTable?.getField('shell_environment_policy', 'set', 'GEMPIE_CHANNEL') ||
    'auto'
  ).trim().toLowerCase();
  if (!['auto', 'app-server', 'exec'].includes(channelRaw)) {
    throw Object.assign(new Error(`执行通道配置无效 (${channelRaw})，仅支持 auto | app-server | exec。`), {
      workflowCode: 'INVALID_CHANNEL',
    });
  }

  return {
    max_concurrent: resolvedLimit.value,
    max_concurrent_source: resolvedLimit.source,
    channel: channelRaw,
  };
}

export async function runWithConcurrency(items, limit, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let aborted = false;
  let firstError;
  const lanes = Array.from({ length: Math.min(items.length, Math.max(1, limit)) }, async () => {
    while (!aborted && nextIndex < items.length) {
      const index = nextIndex++;
      try {
        results[index] = await workerFn(items[index], index);
      } catch (error) {
        if (!aborted) {
          firstError = error;
          aborted = true;
        }
        break;
      }
    }
  });
  await Promise.all(lanes);
  if (aborted) throw firstError;
  return results;
}

export function readMagpieLibrarySubagentModels(libraryJsonPath) {
  const models = new Map();
  if (!libraryJsonPath) return models;
  const parsed = readJsonSafe(libraryJsonPath);
  if (!Array.isArray(parsed?.subagents)) return models;
  for (const entry of parsed.subagents) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name || '').trim();
    const model = String(entry.model || '').trim();
    const agents = Array.isArray(entry.agents) ? entry.agents : null;
    if (name && model && !CLAUDE_MODEL_RE.test(model) && (!agents || agents.includes('codex'))) {
      models.set(name.toLowerCase(), { name, model, agents, prompt: typeof entry.prompt === 'string' ? entry.prompt.trim() : '' });
    }
  }
  return models;
}

export function resolveMagpieLibraryJsonPath({ codexHome = '', magpieDataDir = '' } = {}) {
  const libraryJson = process.env.MAGPIE_LIBRARY_JSON?.trim();
  if (libraryJson) return path.resolve(libraryJson);
  const dataDir = process.env.MAGPIE_DATA_DIR?.trim() || String(magpieDataDir || '').trim();
  if (dataDir) return path.join(path.resolve(dataDir), 'library.json');
  const { HOME } = getHarnessPaths();
  if (!codexHome || normalizeDirKey(codexHome) === normalizeDirKey(path.join(HOME, '.codex'))) {
    return path.join(HOME, '.config', 'magpie', 'library.json');
  }
  return '';
}

export function resolveMagpieProvidersJsonPath({ codexHome = '', magpieDataDir = '' } = {}) {
  const providersJson = process.env.MAGPIE_PROVIDERS_JSON?.trim();
  if (providersJson) return path.resolve(providersJson);
  const dataDir = process.env.MAGPIE_DATA_DIR?.trim() || String(magpieDataDir || '').trim();
  if (dataDir) return path.join(path.resolve(dataDir), 'providers.json');
  const { HOME } = getHarnessPaths();
  if (!codexHome || normalizeDirKey(codexHome) === normalizeDirKey(path.join(HOME, '.codex'))) {
    return path.join(HOME, '.config', 'magpie', 'providers.json');
  }
  return '';
}

export function readMagpieProviderModels(providersJsonPath) {
  const enabled = new Map();
  const disabled = new Map();
  const parsed = providersJsonPath ? readJsonSafe(providersJsonPath, null) : null;
  if (parsed === null) return { found: false, enabled, disabled };
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : [];
  for (const provider of list) {
    if (!provider || typeof provider !== 'object') continue;
    const providerId = String(provider.id || '').trim();
    if (!providerId || providerId === 'codex' || provider.switchOnly || provider.noModels || !Array.isArray(provider.models)) continue;
    const providerName = String(provider.name || providerId).trim();
    const hasKey = Boolean(provider.key || provider.apiKey || provider.api_key);
    const targetMap = provider.off ? disabled : enabled;
    for (const model of provider.models) {
      const modelId = String(model || '').trim();
      if (!modelId) continue;
      const slug = `${providerId}/${modelId}`;
      targetMap.set(slug, { slug, providerId, providerName, modelId, hasKey });
    }
  }
  return { found: true, enabled, disabled };
}

function prepareCodexAgentModel(tomlPath, raw, trimmedModel, syncExisting) {
  const parsed = parseTomlTable(raw);
  if (parsed.layout.modelConflict) return { result: { updated: false, reason: 'model_key_conflict' } };
  const existingModel = parsed.getField('model').trim();
  if (existingModel) {
    if (!syncExisting) return { result: { updated: false, reason: 'already_present' } };
    if (existingModel === trimmedModel) return { result: { updated: false, reason: 'already_synced' } };
  }
  const modelValue = trimmedModel.includes("'") || /[\r\n]/.test(trimmedModel) ? JSON.stringify(trimmedModel) : `'${trimmedModel}'`;
  const modelLine = `model = ${modelValue}`;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  if (parsed.layout.modelLineIdx >= 0) {
    lines[parsed.layout.modelLineIdx] = modelLine;
  } else if (parsed.layout.insertAt !== undefined) {
    lines.splice(parsed.layout.insertAt, 0, modelLine);
  } else {
    lines.unshift(modelLine);
  }
  const updated = bom + lines.join(eol);
  const verified = parseCodexAgentToml(updated);
  if (verified.modelConflict || verified.getField('model').trim() !== trimmedModel) {
    throw new Error(`Failed to verify Codex agent model in ${tomlPath}`);
  }
  const result = existingModel
    ? { updated: true, reason: 'updated_model', previousModel: existingModel, model: trimmedModel }
    : { updated: true, reason: parsed.layout.modelLineIdx >= 0 ? 'replaced_empty_model' : 'inserted_model', model: trimmedModel };
  return { text: updated, result };
}

export function ensureCodexAgentTomlModel(tomlPath, model, { syncExisting = false } = {}) {
  const trimmedModel = String(model || '').trim();
  if (!trimmedModel || CLAUDE_MODEL_RE.test(trimmedModel) || !isExistingFile(tomlPath)) return { updated: false, reason: 'skipped' };
  const { text, result } = prepareCodexAgentModel(tomlPath, readUtf8(tomlPath), trimmedModel, syncExisting);
  if (result.updated) fs.writeFileSync(tomlPath, text, 'utf8');
  return result;
}

export async function ensureCodexAgentTomlModelAsync(tomlPath, model, { syncExisting = false } = {}) {
  const trimmedModel = String(model || '').trim();
  if (!trimmedModel || CLAUDE_MODEL_RE.test(trimmedModel) || !tomlPath) return { updated: false, reason: 'skipped' };
  const stat = await fs.promises.stat(tomlPath).catch(() => null);
  if (!stat?.isFile()) return { updated: false, reason: 'skipped' };
  const { text, result } = prepareCodexAgentModel(tomlPath, await fs.promises.readFile(tomlPath, 'utf8'), trimmedModel, syncExisting);
  if (result.updated) await fs.promises.writeFile(tomlPath, text, 'utf8');
  return result;
}

export function formatCompactTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function resolveDisplayDir(dir) {
  const resolved = path.resolve(dir);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

export function normalizeDirKey(dir) {
  if (!dir || typeof dir !== 'string') return '';
  let normalized = resolveDisplayDir(dir).replace(/\\/g, '/');
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) normalized = normalized.replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function normalizeRelPath(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

export function normalizeScopeToken(raw) {
  return normalizeRelPath(String(raw || '').trim()).replace(/\/\*+$/, '').replace(/\/+$/, '');
}

export function normalizeWorkspaceScopeEntry(raw, workspaceDir = '') {
  const entry = String(raw || '').trim();
  if (!entry) return '';
  if (!workspaceDir) return normalizeScopeToken(entry);
  const resolvedEntry = path.isAbsolute(entry) ? entry : path.resolve(workspaceDir, entry);
  let relative = path.relative(workspaceDir, resolvedEntry);
  if (process.platform === 'win32' && relative.startsWith(`..${path.sep}`)) {
    const parent = resolveDisplayDir(path.dirname(resolvedEntry));
    relative = path.relative(resolveDisplayDir(workspaceDir), path.join(parent, path.basename(resolvedEntry)));
  }
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return '';
  return normalizeScopeToken(relative || '.');
}

export function extractScopeEntries(specText, workspaceDir = '') {
  const lines = String(specText || '').split(/\r?\n/);
  const entries = [];
  let inScope = false;
  for (const line of lines) {
    if (/^##\s+Scope(?:\s|$|[（(])/i.test(line)) { inScope = true; continue; }
    if (inScope && /^##\s+/.test(line)) break;
    if (!inScope) continue;
    const codeMatch = line.match(/^\s*[-*]\s+`([^`]+)`/);
    if (codeMatch?.[1]) {
      const candidate = normalizeWorkspaceScopeEntry(codeMatch[1], workspaceDir);
      if (candidate && !/^待(?:补充|只读探查|确定|填写)/.test(candidate)) entries.push(candidate);
      continue;
    }
    const plainMatch = line.match(/^\s*[-*]\s+((?:[A-Za-z]:)?[A-Za-z0-9_./\\*-]+)(?:\s|$)/);
    if (plainMatch?.[1]) {
      const candidate = normalizeWorkspaceScopeEntry(plainMatch[1], workspaceDir);
      if (candidate && (candidate.includes('/') || candidate.includes('.') || path.isAbsolute(plainMatch[1]))) entries.push(candidate);
    }
  }
  if (process.platform !== 'win32') return [...new Set(entries)];
  const unique = new Map();
  for (const entry of entries) {
    const key = entry.toLowerCase();
    if (!unique.has(key)) unique.set(key, entry);
  }
  return [...unique.values()];
}

const JUDGE_SCORE_PATTERNS = [
  /(?:需求贴合与\s*Scope\s*纯净度|Correctness\s*&\s*Scope\s*Purity)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
  /(?:边界与异常完备性|Anti-Defensiveness\s*&\s*Edge\s*Cases)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
  /(?:架构契约一致性|Architecture\s*&\s*Contract\s*Consistency)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
  /(?:可运行证据完整度(?:与视觉\/UX表现)?|Verification\s*&\s*Visual\/UX\s*Polish)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
];

export function isStrictlyCompleteJudgeVerdict(text) {
  const src = String(text || '');
  const parsed = parseJudgeEvidenceText(src);
  if (parsed.decisions.length !== 1) return false;
  return JUDGE_SCORE_PATTERNS.every((pattern) => {
    const matches = Array.from(src.matchAll(pattern), (m) => Number.parseInt(m[1], 10));
    return matches.length === 1 && Number.isInteger(matches[0]) && matches[0] >= 1 && matches[0] <= 5;
  });
}

export function summarizeJudgeVerdicts(rawTexts) {
  const items = Array.isArray(rawTexts) ? rawTexts : [];
  if (!items.length || !items.every(isStrictlyCompleteJudgeVerdict)) {
    return { valid: false, passed: false, decision: null };
  }
  const effectiveDecisions = items.map((t) => {
    const p = parseJudgeEvidenceText(t);
    if (p.validCore) return 'PASS';
    return p.decision && p.decision !== 'PASS' ? p.decision : 'IMPL_FIX';
  });
  const passed = effectiveDecisions.every((d) => d === 'PASS');
  const decision = passed ? 'PASS' : (effectiveDecisions.find((d) => d !== 'PASS') || 'IMPL_FIX');
  return { valid: true, passed, decision };
}

export function splitJudgeReviewerSections(text) {
  const headerLines = new Set(['attempt-id', 'workspace-sha256']);
  const lines = String(text || '').split(/\r?\n/);
  let headerEnd = 0;
  while (headerEnd < lines.length) {
    const match = lines[headerEnd].match(/^\s*([^:]+):\s*/);
    if (!match || !headerLines.has(match[1].trim().toLowerCase())) break;
    headerEnd++;
  }
  const body = lines.slice(headerEnd).join('\n').trim();
  if (!body) return { hasTags: false, valid: false, allNodesPass: false, decision: null, sections: [] };
  if (!/\[裁判角色:/.test(body)) {
    const summary = summarizeJudgeVerdicts([body]);
    return { hasTags: false, valid: summary.valid, allNodesPass: summary.passed, decision: summary.decision, sections: [] };
  }
  const trailingMatch = body.match(/\r?\n独立裁判结论:\s*(PASS|IMPL_FIX|ARCH_MISMATCH|EVIDENCE_ONLY)\s*$/i);
  const cleaned = trailingMatch ? body.slice(0, trailingMatch.index).trim() : body;
  const re = /(?:^|\r?\n)\[裁判角色:\s*([a-z0-9-]+)(?:\s*\|\s*规格:\s*([^\]]*))?\]\r?\n([\s\S]*?)\r?\n\[\/裁判节点\]/gi;
  const sections = [];
  let lastEnd = 0;
  for (const m of cleaned.matchAll(re)) {
    if (cleaned.slice(lastEnd, m.index).trim()) return { hasTags: true, valid: false, allNodesPass: false, decision: null, sections: [] };
    sections.push({ agent: m[1], spec: (m[2] || '').trim(), body: m[3].trim() });
    lastEnd = m.index + m[0].length;
  }
  if (!sections.length || cleaned.slice(lastEnd).trim()) return { hasTags: true, valid: false, allNodesPass: false, decision: null, sections: [] };
  const summary = summarizeJudgeVerdicts(sections.map((s) => s.body));
  if (!summary.valid) return { hasTags: true, valid: false, allNodesPass: false, decision: null, sections: [] };
  if (trailingMatch && trailingMatch[1].toUpperCase() !== summary.decision) {
    return { hasTags: true, valid: false, allNodesPass: false, decision: null, sections: [] };
  }
  return { hasTags: true, valid: true, allNodesPass: summary.passed, decision: summary.decision, sections };
}

export function isCompleteJudgeReport(text) {
  const cleaned = String(text || '').replace(/裁判进行中/g, '').trim();
  return splitJudgeReviewerSections(cleaned).valid;
}

export function parseJudgeEvidenceText(text) {
  const src = String(text || '');
  const decisions = Array.from(
    src.matchAll(/(?:独立裁判结论|裁判结论)\s*[:：]\s*[\*`]*\s*(PASS|IMPL_FIX|ARCH_MISMATCH|EVIDENCE_ONLY)\b/gi),
    (m) => m[1].toUpperCase()
  );
  const allPass = decisions.length > 0 && decisions.every((d) => d === 'PASS');
  const decision = decisions.length === 0 ? null : allPass ? 'PASS' : decisions.find((d) => d !== 'PASS') || decisions[0];
  const scorePatterns = [
    /(?:需求贴合与\s*Scope\s*纯净度|Correctness\s*&\s*Scope\s*Purity)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
    /(?:边界与异常完备性|Anti-Defensiveness\s*&\s*Edge\s*Cases)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
    /(?:架构契约一致性|Architecture\s*&\s*Contract\s*Consistency)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
    /(?:可运行证据完整度(?:与视觉\/UX表现)?|Verification\s*&\s*Visual\/UX\s*Polish)[^\r\n]{0,120}?(\d+)\s*\/\s*5/gi,
  ];
  const scores = scorePatterns.map((p) => {
    const vals = Array.from(src.matchAll(p), (m) => Number.parseInt(m[1], 10)).filter(Number.isInteger);
    return vals.length > 0 ? Math.min(...vals) : null;
  });
  const validCore = allPass && scores.every((s) => Number.isInteger(s) && s >= 4 && s <= 5);
  return { decisions, allPass, decision, scores, validCore };
}

export function extractJudgeBlockers(text) {
  const lines = String(text || '').split(/\r?\n/);
  const blockers = [];
  let inSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{2,4}\s*阻塞问题与修复指令/.test(line)) { inSection = true; continue; }
    if (inSection) {
      if (/^(?:#{2,4}\s|\[\/裁判节点\]|独立裁判结论[:：])/.test(line)) { inSection = false; continue; }
      if (/^(?:\d+\.\s+|[-*]\s+)/.test(line)) {
        const cleaned = line.replace(/^(?:\d+\.\s+|[-*]\s+)/, '').trim();
        if (cleaned) blockers.push(cleaned);
      }
      continue;
    }
    const inlineMatch = line.match(/^阻塞项[:：]\s*(.+)$/);
    if (inlineMatch?.[1]?.trim()) blockers.push(inlineMatch[1].trim());
  }
  return [...new Set(blockers)];
}

export function loadIndex(indexPath) {
  const raw = readJsonSafe(indexPath, null);
  if (!raw || typeof raw !== 'object') return { latestTaskId: null, byWorkspace: {}, updated_at: null };
  return {
    latestTaskId: raw.latestTaskId || null,
    byWorkspace: raw.byWorkspace && typeof raw.byWorkspace === 'object' ? { ...raw.byWorkspace } : {},
    updated_at: raw.updated_at || null,
  };
}

export function saveIndex(indexPath, index) {
  index.updated_at = new Date().toISOString();
  ensureDir(path.dirname(indexPath));
  const tmpPath = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeJson(tmpPath, index);
    fs.renameSync(tmpPath, indexPath);
  } finally {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
}

export function scanActiveTasks(activeDir, logsDir) {
  if (!fs.existsSync(activeDir)) return [];
  const files = fs.readdirSync(activeDir).filter((f) => f.endsWith('.state.json')).sort();
  const tasks = [];
  for (const file of files) {
    const statePath = path.join(activeDir, file);
    const data = readJsonSafe(statePath, null);
    if (!data || typeof data !== 'object') continue;
    let stat;
    try { stat = fs.statSync(statePath); } catch { continue; }
    const taskId = data.task_id || file.replace(/\.state\.json$/, '');
    const workspace = data.workspace ? resolveDisplayDir(data.workspace) : '';
    const workspaceKey = data.workspace_key || (workspace ? normalizeDirKey(workspace) : '');
    const artifacts = data.artifacts && typeof data.artifacts === 'object' ? data.artifacts : {};
    tasks.push({
      ...data,
      task_id: taskId,
      workspace,
      workspace_key: workspaceKey,
      phase: data.phase || 'PLAN',
      attempt: Number(data.attempt) || 0,
      codex_thread_id: data.codex_thread_id || '',
      execution_mode: data.execution_mode || 'exec',
      last_turn_id: data.last_turn_id || '',
      last_worker_session: data.last_worker_session ?? null,
      scope: Array.isArray(data.scope) ? data.scope : [],
      ignore_paths: Array.isArray(data.ignore_paths) ? data.ignore_paths : [],
      updated_at: data.updated_at || new Date(stat.mtimeMs).toISOString(),
      _updatedMs: data.updated_at ? Date.parse(data.updated_at) || stat.mtimeMs : stat.mtimeMs,
      state_path: statePath,
      plan_path: artifacts.plan || path.join(activeDir, `${taskId}.md`),
      verify_log_path: artifacts.verify_log || path.join(logsDir, `${taskId}-verify.log`),
      judge_report_path: artifacts.judge_report || path.join(logsDir, `${taskId}-judge.md`),
      baseline_path: artifacts.baseline || path.join(logsDir, `${taskId}-baseline.json`),
      worker_summary_path: artifacts.worker_summary || path.join(logsDir, `${taskId}-worker-summary.md`),
    });
  }
  tasks.sort((a, b) => b._updatedMs - a._updatedMs);
  return tasks;
}

export function quoteWinCmdArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^%()]/.test(s)) return s;
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

export function buildWinCmdSpawn(bin, args) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    const cmdLine = '"' + [quoteWinCmdArg(bin), ...args.map(quoteWinCmdArg)].join(' ') + '"';
    return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', cmdLine], isWinCmd: true };
  }
  return { cmd: bin, args, isWinCmd: false };
}

const IGNORED_DIRS = new Set([
  '.gocache', '.gomodcache',
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', 'target',
  '__pycache__', '.venv', 'venv', '.turbo', 'coverage', '.cache', '.idea',
  '.vscode', '.runtime', 'test-results', '.dsh-runtime', '.playwright', '.pytest_cache', '.tools',
]);
const MAX_SNAPSHOT_FILES = 15000;
const MAX_HASH_BYTES = 2 * 1024 * 1024;
const INSPECT_MAX_TAIL_CHARS = 4000;
const INSPECT_EXEC_PHASES = new Set(['PLAN', 'FIX_REQUIRED', 'EXEC']);
const INSPECT_ACCEPT_PHASES = new Set(['READY_FOR_ACCEPT', 'BLOCKED']);
const scopePatterns = new Map();

function isLeakedHarnessFile(relPath) {
  const norm = normalizeRelPath(relPath);
  const base = path.posix.basename(norm);
  return /(?:^|\/)(?:\.codex-tasks|\.gempie|exec-plans\/active|runtime\/plans\/active)(?:\/|$)/i.test(norm) ||
    /^(?:handoff-index|harness-state)\.json$/i.test(base);
}

export function matchesScopeEntry(relPath, scopeEntry) {
  let entry = normalizeRelPath(scopeEntry).replace(/\/\*+$/, '').replace(/\/+$/, '');
  let target = normalizeRelPath(relPath);
  if (!entry || entry === '.' || entry === '*') return true;
  if (process.platform === 'win32') { entry = entry.toLowerCase(); target = target.toLowerCase(); }
  if (entry.includes('*')) {
    const key = `${process.platform}:${entry}`;
    let pattern = scopePatterns.get(key);
    if (!pattern) {
      const escaped = entry
        .replace(/\*\*\//g, '__GLOBSTAR_SLASH__').replace(/\*\*/g, '__GLOBSTAR__')
        .replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
        .replace(/__GLOBSTAR_SLASH__/g, '(?:.*/)?').replace(/__GLOBSTAR__/g, '.*');
      pattern = new RegExp(`^${escaped}$`);
      scopePatterns.set(key, pattern);
    }
    return pattern.test(target);
  }
  return target === entry || target.startsWith(entry + '/');
}

export function matchesAnyPath(relPath, pathList) {
  return Array.isArray(pathList) && pathList.length > 0 && pathList.some((entry) => matchesScopeEntry(relPath, entry));
}

function shouldTraverseIgnoredDirectory(relPath, includePaths) {
  const target = process.platform === 'win32' ? normalizeRelPath(relPath).toLowerCase() : normalizeRelPath(relPath);
  return Array.isArray(includePaths) && includePaths.some((entry) => {
    let norm = normalizeRelPath(entry);
    if (process.platform === 'win32') norm = norm.toLowerCase();
    return norm === target || norm.startsWith(`${target}/`);
  });
}

export function loadWorkspaceDefaultIgnores(workspaceKey, runtimeDir = getHarnessPaths().RUNTIME_DIR) {
  const key = normalizeDirKey(workspaceKey);
  const defaults = readJsonSafe(path.join(runtimeDir, 'workspace-ignores.json'));
  if (!key || !defaults || typeof defaults !== 'object' || Array.isArray(defaults)) return [];
  const match = Object.entries(defaults).find(([dir]) => normalizeDirKey(dir) === key);
  return Array.isArray(match?.[1])
    ? match[1].filter((e) => typeof e === 'string').map((e) => normalizeRelPath(e.trim())).filter(Boolean)
    : [];
}

function mayContainScopedFiles(relPath, scope) {
  return scope.some((entry) => {
    if (matchesScopeEntry(relPath, entry)) return true;
    const wildcard = entry.indexOf('*');
    const prefix = wildcard < 0 ? entry : entry.slice(0, wildcard).split('/').slice(0, -1).join('/');
    return matchesScopeEntry(prefix, relPath) || matchesScopeEntry(relPath, prefix);
  });
}

export function isSensitiveReviewPath(relPath) {
  return /(?:^|\/)\.env(?:\..*)?$/i.test(relPath) ||
    /(?:^|\/)(?:id_rsa|id_ed25519|credentials?\.json|secrets?\.(?:ya?ml|json|toml)|.*\.(?:pem|key|p12|pfx))$/i.test(relPath);
}

export function captureSnapshot(rootDir, { ignorePaths = [], workspaceDefaultIgnores = [], scope = [], previousFiles, previousCapturedAt, retainReviewText = false } = {}) {
  const startedAt = Date.now();
  const previousCaptureMs = Date.parse(previousCapturedAt);
  const files = Object.create(null);
  let fileCount = 0;
  let truncated = false;
  const leaked = [];
  const scopedLinks = [];
  let reviewBytes = 0;

  function walk(currentDir, relPrefix, parentDefaultIgnored = false) {
    if (truncated) return;
    let entries;
    try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); }
    catch (error) { if (mayContainScopedFiles(relPrefix, scope) || !relPrefix) throw error; return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) break;
      const absPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (matchesAnyPath(relPath, ignorePaths)) continue;
      const defaultIgnored = parentDefaultIgnored || matchesAnyPath(relPath, workspaceDefaultIgnores);
      if (entry.isSymbolicLink()) {
        if (matchesAnyPath(relPath, scope) || shouldTraverseIgnoredDirectory(relPath, scope)) scopedLinks.push(relPath);
        continue;
      }
      if (entry.isDirectory()) {
        if ((defaultIgnored && !mayContainScopedFiles(relPath, scope)) || (IGNORED_DIRS.has(entry.name) && !shouldTraverseIgnoredDirectory(relPath, scope))) continue;
        walk(absPath, relPath, defaultIgnored);
        continue;
      }
      if (!entry.isFile()) continue;
      const inScope = matchesAnyPath(relPath, scope);
      if (defaultIgnored && !inScope) continue;
      if (fileCount >= MAX_SNAPSHOT_FILES) { truncated = true; break; }
      if (isLeakedHarnessFile(relPath)) leaked.push(relPath);
      try {
        const stat = fs.statSync(absPath);
        const mtimeMs = Math.round(stat.mtimeMs);
        const meta = { size: stat.size, mtimeMs };
        if (stat.size <= MAX_HASH_BYTES || inScope) {
          const prev = previousFiles?.[relPath];
          const canReuse = !inScope && prev?.sha256 && stat.size === prev.size && mtimeMs === prev.mtimeMs &&
            Date.now() - stat.mtimeMs > 1000 && stat.ctimeMs < previousCaptureMs;
          meta.sha256 = canReuse ? prev.sha256 : sha256File(absPath);
        }
        const reviewCap = inScope ? 8 * 1024 * 1024 : 4 * 1024 * 1024;
        if (retainReviewText && !isSensitiveReviewPath(relPath) && stat.size <= 512 * 1024 && reviewBytes + stat.size <= reviewCap) {
          const bytes = fs.readFileSync(absPath);
          const text = bytes.toString('utf8');
          if (!text.includes('\0') && Buffer.from(text).equals(bytes)) { meta.review_text = text; reviewBytes += bytes.length; }
        }
        files[relPath] = meta;
        fileCount++;
      } catch (error) {
        if (inScope) throw error;
      }
    }
  }
  walk(rootDir, '');
  return {
    captured_at: new Date(startedAt).toISOString(),
    truncated,
    file_count: fileCount,
    ...(scopedLinks.length && { unresolved_scope_links: scopedLinks }),
    leaked_harness_files: leaked.sort(),
    files,
  };
}

export function workspaceRevision(snapshot, scope) {
  if (!snapshot || snapshot.truncated || snapshot.unresolved_scope_links?.length || !Array.isArray(scope) || !scope.length) return null;
  const files = Object.entries(snapshot.files).filter(([file]) => matchesAnyPath(file, scope)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (files.some(([, meta]) => !meta.sha256)) return null;
  return crypto.createHash('sha256').update(JSON.stringify([[...scope].sort(), files.map(([f, m]) => [f, m.sha256])])).digest('hex');
}

export function readEvidenceRevision(text) {
  return /^Workspace-SHA256: ([a-f0-9]{64})(?:\r?\n|$)/m.exec(String(text ?? ''))?.[1];
}

export function readEvidenceAttempt(text) {
  return /^Attempt-ID: ([^\r\n]+)(?:\r?\n|$)/m.exec(String(text ?? ''))?.[1]?.trim() || '';
}

export function diffSnapshot(baseSnap, currSnap) {
  if (!baseSnap?.files || typeof baseSnap.files !== 'object') {
    return { baseline_available: false, truncated: Boolean(currSnap?.truncated), added: [], modified: [], deleted: [], leaked_harness_files: currSnap?.leaked_harness_files || [] };
  }
  const added = [], modified = [], deleted = [];
  const currentFiles = currSnap?.files || {};
  const baselineLeaks = new Set(baseSnap.leaked_harness_files || []);
  for (const [rel, current] of Object.entries(currentFiles)) {
    if (!Object.hasOwn(baseSnap.files, rel)) added.push(rel);
    else {
      const prev = baseSnap.files[rel];
      if (prev.sha256 && current.sha256 ? prev.sha256 !== current.sha256 : prev.size !== current.size || prev.mtimeMs !== current.mtimeMs) modified.push(rel);
    }
  }
  for (const rel of Object.keys(baseSnap.files)) if (!Object.hasOwn(currentFiles, rel)) deleted.push(rel);
  return {
    baseline_available: true,
    truncated: Boolean(baseSnap.truncated || currSnap?.truncated),
    added: added.sort(), modified: modified.sort(), deleted: deleted.sort(),
    leaked_harness_files: (currSnap?.leaked_harness_files || []).filter((f) => !baselineLeaks.has(f)).sort(),
  };
}

export function detectLogEncoding(buf) {
  if (buf[0] === 0xFF && buf[1] === 0xFE) return { encoding: 'utf-16le', bomSize: 2 };
  if (buf[0] === 0xFE && buf[1] === 0xFF) return { encoding: 'utf-16be', bomSize: 2 };
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return { encoding: 'utf-8', bomSize: 3 };
  if (!buf.includes(0)) return { encoding: 'utf-8', bomSize: 0 };
  const sampleLength = Math.min(buf.length - (buf.length % 2), 4096);
  let evenZeros = 0, oddZeros = 0;
  for (let i = 0; i < sampleLength; i += 1) if (buf[i] === 0) (i % 2 ? oddZeros++ : evenZeros++);
  const minZeros = sampleLength / 8;
  if (oddZeros >= minZeros && oddZeros > 4 * evenZeros) return { encoding: 'utf-16le', bomSize: 0 };
  if (evenZeros >= minZeros && evenZeros > 4 * oddZeros) return { encoding: 'utf-16be', bomSize: 0 };
  return { encoding: null, bomSize: 0 };
}

export function decodeVerifyLogBuffer(buf) {
  const invalid = (reason) => ({ text: '', ok: false, reason });
  if (buf.length === 0) return invalid('EMPTY_LOG');
  const { encoding, bomSize } = detectLogEncoding(buf);
  if (!encoding) return invalid('CORRUPTED_OR_BINARY_LOG');
  const utf16 = encoding !== 'utf-8';
  const content = buf.subarray(bomSize);
  if (utf16 && content.length % 2 !== 0) return invalid(bomSize ? (encoding === 'utf-16le' ? 'TRUNCATED_UTF16LE' : 'TRUNCATED_UTF16BE') : 'CORRUPTED_OR_BINARY_LOG');
  let text;
  try { text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(content); }
  catch { return invalid(utf16 ? 'CORRUPTED_OR_BINARY_LOG' : 'INVALID_UTF8'); }
  if (/[\x00-\x08\x0B\x0E-\x1A\x1C-\x1F\x7F]/.test(text) || (utf16 && text.includes('\uFFFD'))) return invalid('CORRUPTED_OR_BINARY_LOG');
  return { text, ok: true, reason: null };
}

export function readGitSummary(workspace) {
  if (!workspace || !fs.existsSync(path.join(workspace, '.git'))) return null;
  try {
    const opts = { cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 };
    const status = execFileSync('git', ['status', '--short'], opts).trim();
    const diffStat = execFileSync('git', ['diff', '--stat'], opts).trim();
    return { is_git_repo: true, git_status: status ? status.split(/\r?\n/) : [], git_diff_stat: diffStat };
  } catch { return null; }
}

export function resolveTaskCore({ task, dir, role = 'accept', paths = getHarnessPaths(), kitRoot } = {}) {
  const activeDir = paths.activePlansDir || paths.ACTIVE_DIR || paths.activeDir || path.join(paths.PLANS_DIR, 'active');
  const logsDir = paths.logsDir || paths.LOGS_DIR || path.join(paths.RUNTIME_DIR, 'logs');
  const tasks = scanActiveTasks(activeDir, logsDir);
  const byId = new Map(tasks.map((item) => [item.task_id, item]));
  if (typeof task === 'string' && task.trim()) {
    const direct = readJsonSafe(path.join(activeDir, `${task}.state.json`), null);
    if (direct && typeof direct === 'object') {
      const found = byId.get(task) || scanActiveTasks(activeDir, logsDir).find((item) => item.task_id === task);
      return { ok: true, matched_by: 'task', task: found || direct };
    }
    return { ok: false, code: 'TASK_NOT_FOUND', message: `未找到活动交接单: ${task}`, exitCode: 1 };
  }
  const dirKey = typeof dir === 'string' && dir.trim() ? normalizeDirKey(dir) : '';
  const index = loadIndex(paths.INDEX_PATH || path.join(paths.PLANS_DIR, 'handoff-index.json'));
  if (dirKey) {
    const indexed = index.byWorkspace?.[dirKey];
    if (indexed && byId.has(indexed)) return { ok: true, matched_by: 'index_exact_dir', task: byId.get(indexed) };
    const exact = tasks.find((item) => item.workspace_key === dirKey);
    if (exact) return { ok: true, matched_by: 'exact_dir', task: exact };
    const ancestors = tasks.filter((item) => item.workspace_key && dirKey.startsWith(item.workspace_key.replace(/\/+$/, '') + '/'))
      .sort((a, b) => b.workspace_key.length - a.workspace_key.length || b._updatedMs - a._updatedMs);
    if (ancestors.length) return { ok: true, matched_by: 'ancestor_dir', task: ancestors[0] };
  }
  const nonAccepted = tasks.filter((item) => item.phase !== 'ACCEPTED');
  const latest = index.latestTaskId ? byId.get(index.latestTaskId) : null;
  if (!nonAccepted.length) return { ok: false, code: 'NO_ACTIVE_TASKS', message: '当前没有任何活动中的交接单。', exitCode: 1 };
  if (role === 'accept') {
    const ready = nonAccepted.filter((item) => INSPECT_ACCEPT_PHASES.has(item.phase));
    if (latest && INSPECT_ACCEPT_PHASES.has(latest.phase)) return { ok: true, matched_by: 'accept_latest_ready', task: latest };
    if (ready.length) return { ok: true, matched_by: 'accept_recent_ready', task: ready[0] };
  }
  if (role === 'exec') {
    const execCandidates = nonAccepted.filter((item) => INSPECT_EXEC_PHASES.has(item.phase));
    if (latest && INSPECT_EXEC_PHASES.has(latest.phase)) return { ok: true, matched_by: 'exec_index_latest', task: latest };
    if (execCandidates.length === 1) return { ok: true, matched_by: 'exec_single_candidate', task: execCandidates[0] };
    if (execCandidates.length > 1) return { ok: false, code: 'AMBIGUOUS_WORKSPACE', message: '检测到多个不同目录的待执行交接单，请传入 --dir 或 --task 指定。', candidates: execCandidates, exitCode: 2 };
  }
  return latest && latest.phase !== 'ACCEPTED'
    ? { ok: true, matched_by: 'latest', task: latest }
    : { ok: true, matched_by: 'recent', task: nonAccepted[0] };
}

export function inspectFreshness(filePath, attemptStartedAt) {
  const required = typeof attemptStartedAt === 'string' ? Date.parse(attemptStartedAt) : NaN;
  if (!filePath || !fs.existsSync(filePath)) return { fresh: false, mtime_ms: null, required_at: attemptStartedAt || null };
  try { const mtime = fs.statSync(filePath).mtimeMs; return { fresh: Number.isFinite(required) && mtime >= required, mtime_ms: Math.round(mtime), required_at: attemptStartedAt || null }; }
  catch { return { fresh: false, mtime_ms: null, required_at: attemptStartedAt || null }; }
}

export function formatVerifyLogDigest(text, { maxChars = INSPECT_MAX_TAIL_CHARS, tailLinesPerStep = 10 } = {}) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  if (!str.trim()) return '';
  const firstStep = str.search(/^--- \[/m);
  if (firstStep < 0) return str.slice(-maxChars);

  const preamble = str.slice(0, firstStep).split(/\r?\n/).filter((line) => line.trim()).slice(0, 6);
  const exitCode = /^(?:ExitCode|EXIT_CODE)[ \t]*[:=][ \t]*-?\d+[ \t]*$/i;
  const summary = /^\s*(?:(?:#|ℹ)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|not ok\b|✖|\[FAIL\]|ARCH_CONTRACTS_OK\b|=== 验证汇总|\[PASS\]\s+Node|built in\b|Skipped:\s*)|"status"\s*:/i;
  const steps = str.slice(firstStep).split(/(?=^--- \[)/m).map((section) => {
    const [header, ...lines] = section.split(/\r?\n/);
    let bodyCount = 0;
    const rows = lines.filter((line) => line.trim()).map((line) => {
      if (exitCode.test(line)) return { line, keep: true };
      return { line, keep: summary.test(line), index: bodyCount++ };
    });
    return { header, rows, bodyCount };
  });

  for (const limit of [tailLinesPerStep, 4, 2, 0]) {
    const output = [...preamble];
    for (const { header, rows, bodyCount } of steps) {
      output.push(header);
      let omitted = 0;
      let position;
      for (const row of rows) {
        if (row.keep || row.index >= bodyCount - limit) {
          output.push(row.line);
        } else {
          position ??= output.length;
          omitted++;
        }
      }
      if (omitted) output.splice(position, 0, `  ... (省略 ${omitted} 行输出)`);
    }
    const digest = output.join('\n');
    if (digest.length <= maxChars || limit === 0) return digest;
  }
}

function inspectEvidence(filePath, attemptStartedAt, judge = false) {
  let buf = null;
  if (filePath) { try { buf = fs.readFileSync(filePath); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  const freshness = inspectFreshness(filePath, attemptStartedAt);
  if (!buf) return judge
    ? { exists: false, valid: false, size: 0, decision: null, decisions: [], scores: [], freshness, _meta: { exists: false, size: 0, tail: '', sha256: null } }
    : { exists: false, valid: false, size: 0, exit_codes: [], failed_exit_codes: [], last_exit_code: null, freshness, _meta: { exists: false, size: 0, tail: '', digest: '', sha256: null } };
  const decoded = judge ? { ok: true, text: buf.toString('utf8') } : decodeVerifyLogBuffer(buf);
  const text = decoded.ok ? decoded.text : buf.toString('utf8');
  const tail = judge ? text.slice(-INSPECT_MAX_TAIL_CHARS) : formatVerifyLogDigest(text);
  const meta = {
    exists: true,
    size: Buffer.byteLength(text),
    tail,
    sha256: sha256Bytes(buf),
    revision: readEvidenceRevision(text),
    attempt_id: readEvidenceAttempt(text),
  };
  if (!judge) meta.digest = tail;
  if (judge) {
    const parsed = parseJudgeEvidenceText(text);
    const sec = splitJudgeReviewerSections(text);
    return {
      exists: true,
      valid: sec.valid && sec.allNodesPass && freshness.fresh,
      size: meta.size,
      decision: sec.valid ? sec.decision : parsed.decision,
      decisions: parsed.decisions,
      scores: parsed.scores,
      freshness,
      _meta: meta,
    };
  }
  if (!decoded.ok) return { exists: true, valid: false, size: meta.size, exit_codes: [], failed_exit_codes: [], last_exit_code: null, decode_error: decoded.reason, freshness, _meta: meta };
  const steps = text.split(/^--- \[/m).slice(1).map((section) => {
    const header = section.match(/^([^\]\r\n]+)\][ \t]+([^\r\n]+?)[ \t]+---[ \t]*\r?\n/);
    const codes = Array.from(section.matchAll(/^(?:ExitCode|EXIT_CODE)[ \t]*[:=][ \t]*(-?\d+)[ \t]*$/gim), (m) => Number.parseInt(m[1], 10));
    return { valid: Boolean(header?.[1].trim() && header?.[2].trim()) && codes.length === 1, skipped: /^Skipped:[ \t]/m.test(section), codes };
  });
  const exitCodes = steps.flatMap((s) => s.codes);
  const failed = exitCodes.filter((c) => c !== 0);
  return { exists: true, valid: steps.some((s) => !s.skipped) && steps.every((s) => s.valid) && failed.length === 0 && freshness.fresh, size: meta.size, exit_codes: exitCodes, failed_exit_codes: failed, last_exit_code: exitCodes.at(-1) ?? null, freshness, _meta: meta };
}

function classifyVerification(verify, revision, expectedAttemptId = '') {
  if (!verify.exists) return { status: 'missing', reason: '未找到当前轮次验证日志' };
  if (!verify.freshness.fresh) return { status: 'stale', reason: '验证日志已过期' };
  if (verify._meta.revision && verify._meta.revision !== revision) {
    return { status: 'stale', reason: '验证日志对应的工作区版本已变化' };
  }
  if (expectedAttemptId && verify._meta.attempt_id !== expectedAttemptId) {
    return { status: 'stale', reason: '验证日志不属于当前执行轮次' };
  }
  if (verify.failed_exit_codes.length) {
    return { status: 'failed', reason: '验证失败退出码 ' + verify.failed_exit_codes.join(', ') };
  }
  if (!verify.valid || !revision || !verify._meta.revision) {
    return { status: 'invalid', reason: '验证日志缺少有效步骤或工作区版本' };
  }
  return { status: 'valid', reason: '' };
}

export function collectAcceptanceGate(task, { includeGit = true, runtimeDir } = {}) {
  const planContent = task.plan_path && fs.existsSync(task.plan_path) ? readUtf8(task.plan_path) : '';
  const rawScope = Array.isArray(task.scope) && task.scope.length
    ? task.scope.map((s) => normalizeWorkspaceScopeEntry(s, task.workspace)).filter(Boolean)
    : extractScopeEntries(planContent, task.workspace);
  const scopeSeen = new Set();
  const effectiveScope = [];
  for (const entry of rawScope) {
    const key = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (!scopeSeen.has(key)) {
      scopeSeen.add(key);
      effectiveScope.push(entry);
    }
  }
  const baseline = readJsonSafe(task.baseline_path, null);
  const current = task.workspace && fs.existsSync(task.workspace)
    ? captureSnapshot(task.workspace, { ignorePaths: task.ignore_paths, workspaceDefaultIgnores: task.workspace_default_ignores || [], scope: effectiveScope, previousFiles: baseline?.files, previousCapturedAt: baseline?.captured_at })
    : null;
  const revision = workspaceRevision(current, effectiveScope);
  const changes = diffSnapshot(baseline, current);
  const allChanged = [...new Set([...changes.added, ...changes.modified, ...changes.deleted])].sort();
  const ignored = [...new Set([...(task.ignore_paths || []), ...(task.workspace_default_ignores || []), ...loadWorkspaceDefaultIgnores(task.workspace_key || task.workspace, runtimeDir)])];
  const scopeViolations = allChanged.filter((file) => {
    if (!effectiveScope.length || matchesAnyPath(file, effectiveScope)) return false;
    for (let entry = file; entry !== '.'; entry = path.posix.dirname(entry)) {
      if (matchesAnyPath(entry, ignored)) return false;
    }
    return true;
  });
  const inspection = { planContent, effectiveScope, ignorePaths: ignored, baseline, changes, scopeViolations, gitSummary: includeGit ? readGitSummary(task.workspace) : null };
  const expectedAttemptId = task.execution_token || '';
  const verify = inspectEvidence(task.verify_log_path, task.attempt_started_at, false);
  const judge = inspectEvidence(task.judge_report_path, task.attempt_started_at, true);
  const classification = classifyVerification(verify, revision, expectedAttemptId);
  Object.assign(verify, classification, {
    valid: classification.status === 'valid',
    log_path: task.verify_log_path,
    workspace_revision: verify._meta.revision || '',
    attempt_id: verify._meta.attempt_id || '',
  });
  if (expectedAttemptId && judge.exists && judge._meta.attempt_id !== expectedAttemptId) {
    judge.valid = false;
    judge.stale = true;
    judge.reason = '裁判报告不属于当前执行轮次';
  }
  const blockers = [];
  if (!['EXEC', 'READY_FOR_ACCEPT'].includes(task.phase)) blockers.push(`PHASE_NOT_READY:${task.phase || 'UNKNOWN'}`);
  if (!effectiveScope.length) blockers.push('SCOPE_EMPTY');
  if (!baseline || !changes.baseline_available) blockers.push('BASELINE_MISSING');
  if (changes.truncated) blockers.push('SNAPSHOT_TRUNCATED');
  if (scopeViolations.length) blockers.push(`SCOPE_VIOLATIONS:${scopeViolations.join(',')}`);
  if (changes.leaked_harness_files.length) blockers.push(`HARNESS_FILES_LEAKED:${changes.leaked_harness_files.join(',')}`);
  if (!Number.isFinite(Date.parse(task.attempt_started_at))) blockers.push('ATTEMPT_START_MISSING');
  if (!verify.valid) blockers.push('VERIFY_EVIDENCE_INVALID');
  if (!judge.valid) blockers.push('JUDGE_EVIDENCE_INVALID');
  if (verify.valid && verify._meta.revision !== revision) blockers.push('VERIFY_REVISION_MISMATCH');
  if (judge.valid && judge._meta.revision !== revision) blockers.push('JUDGE_REVISION_MISMATCH');
  return { ok: blockers.length === 0, blockers, verify, judge, inspection, revision };
}

export function inspectTaskCore({ task, dir, role = 'accept', paths = getHarnessPaths(), kitRoot, includeGit = true } = {}) {
  const resolved = resolveTaskCore({ task, dir, role, paths, kitRoot });
  if (!resolved.ok) return resolved;
  const acceptance = collectAcceptanceGate(resolved.task, { includeGit, runtimeDir: paths.RUNTIME_DIR });
  const { _meta: verifyMeta, ...verify } = acceptance.verify;
  const { _meta: judgeMeta, ...judge } = acceptance.judge;
  return {
    ok: true, action: 'inspect', matched_by: resolved.matched_by,
    task: resolved.task,
    workspace_revision: acceptance.revision,
    effective_scope: acceptance.inspection.effectiveScope,
    ignore_paths: acceptance.inspection.ignorePaths,
    changes_since_baseline: acceptance.inspection.changes,
    scope_violations: acceptance.inspection.scopeViolations,
    zero_git_clean: acceptance.inspection.changes.leaked_harness_files.length === 0,
    git: acceptance.inspection.gitSummary,
    plan_content: acceptance.inspection.planContent,
    verify_log: { exists: verifyMeta.exists, size: verifyMeta.size, tail: verifyMeta.tail },
    judge_report: { exists: judgeMeta.exists, size: judgeMeta.size, tail: judgeMeta.tail },
    acceptance_gate: { ok: acceptance.ok, blockers: acceptance.blockers, verify, judge },
  };
}

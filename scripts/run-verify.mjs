#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const DEFAULT_TIMEOUT_SEC = 300;
const MAX_PARALLEL_CHECKS = 8;
const MAX_STEP_OUTPUT_BYTES = 2 * 1024 * 1024;
const ignoredDirs = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', 'tests', 'test', 'fixtures', '__pycache__', 'assets', 'scripts', 'docs']);
const manifests = ['package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml', 'requirements.txt'];
const webDirs = ['web', 'frontend', 'public', 'static'];
const jsFile = /\.(?:js|mjs|cjs)$/i;
const webFile = /\.(?:jsx?|tsx?|[cm][jt]s|vue|svelte|astro|css|scss|sass|less|html)$/i;
const docsFile = /\.(?:md|rst|txt|adoc)$/i;
const nodeManifest = /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?)$/i;
const rustManifest = /^cargo\.(?:toml|lock)$/i;
const goManifest = /^go\.(?:mod|sum|work|work\.sum)$/i;
const pythonManifest = /^(?:pyproject\.toml|requirements[^/]*\.txt|setup\.cfg|poetry\.lock|uv\.lock)$/i;
const commandCache = new Map();

function readJsonSafe(filePath, fallback = null) {
  try { return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) : fallback; }
  catch { return fallback; }
}

function parseChangedFiles(value, snapshotOverride = undefined) {
  const snapshot = snapshotOverride === undefined ? readJsonSafe(value) : snapshotOverride;
  const changes = snapshot?.changes_since_baseline;
  if (changes && ['added', 'modified', 'deleted'].every((k) => Array.isArray(changes[k]) && changes[k].every((f) => typeof f === 'string'))) {
    return [...changes.added, ...changes.modified, ...changes.deleted];
  }
  if (/\.json$/i.test(value) && (path.isAbsolute(value) || fs.existsSync(value))) return [];
  return String(value || '').split(',').map((f) => f.trim()).filter(Boolean);
}

function parseCliArgs(argv) {
  const flags = {};
  const bools = new Set(['serial', 'dry-run', 'no-fail-fast', 'full', 'help']);
  for (let i = 2; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) continue;
    const eq = t.indexOf('=');
    if (eq !== -1) { flags[t.slice(2, eq)] = t.slice(eq + 1); continue; }
    const k = t.slice(2);
    if (bools.has(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[k] = next; i++; }
    else flags[k] = true;
  }
  if (typeof flags['changed-files'] === 'string') flags.changedFiles = parseChangedFiles(flags['changed-files']);
  if (typeof flags.plan === 'string') flags.planPath = path.resolve(flags.plan);
  return flags;
}

function resolveCommand(cmdName) {
  const cacheKey = `${cmdName}\0${process.platform}\0${process.env.PATH || ''}\0${process.env.PATHEXT || ''}`;
  if (!commandCache.has(cacheKey)) {
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
    let hit = null;
    outer: for (const dir of dirs) {
      for (const ext of exts) {
        for (const suffix of ext ? [ext.toLowerCase(), ext] : ['']) {
          try { if (fs.statSync(path.join(dir, cmdName + suffix)).isFile()) { hit = cmdName + suffix; break outer; } } catch {}
        }
      }
    }
    commandCache.set(cacheKey, hit);
  }
  return commandCache.get(cacheKey);
}

function resolvePackageRunner(pkg, targetDir = '') {
  let name = (typeof pkg.packageManager === 'string' ? pkg.packageManager : '').split('@')[0].toLowerCase();
  if (!name && targetDir) {
    if (fs.existsSync(path.join(targetDir, 'pnpm-lock.yaml'))) name = 'pnpm';
    else if (fs.existsSync(path.join(targetDir, 'yarn.lock'))) name = 'yarn';
    else if (fs.existsSync(path.join(targetDir, 'bun.lockb')) || fs.existsSync(path.join(targetDir, 'bun.lock'))) name = 'bun';
  }
  const win = process.platform === 'win32';
  if (name === 'pnpm') return { bin: win ? 'pnpm.cmd' : 'pnpm', runArgs: ['run'], execArgs: ['exec'] };
  if (name === 'yarn') return { bin: win ? 'yarn.cmd' : 'yarn', runArgs: [], execArgs: [] };
  if (name === 'bun') return { bin: win ? 'bun.exe' : 'bun', runArgs: ['run'], execArgs: ['x'] };
  return { bin: win ? 'npm.cmd' : 'npm', runArgs: ['run'], execArgs: ['exec', '--no', '--'] };
}

function parseTimeoutSec(raw) {
  if (raw === undefined || raw === true || raw === false || String(raw).trim() === '') return DEFAULT_TIMEOUT_SEC;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_TIMEOUT_SEC;
}

function quoteWinCmdArg(arg) {
  const s = String(arg);
  if (!s.length) return '""';
  return !/[\s"&|<>^%()]/.test(s) ? s : `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function buildWinCmdSpawn(bin, args) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', `"${[quoteWinCmdArg(bin), ...args.map(quoteWinCmdArg)].join(' ')}"`], isWinCmd: true };
  }
  return { cmd: bin, args, isWinCmd: false };
}

async function terminateProcessTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      const err = await new Promise((r) => execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000, killSignal: 'SIGKILL' }, r));
      if (err && child.exitCode === null) child.kill('SIGKILL');
    } else process.kill(-child.pid, 'SIGKILL');
  } catch {}
}

const readEntries = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return []; } };

function relativePath(file) {
  if (typeof file !== 'string') return null;
  const slashPath = file.replace(/\\/g, '/');
  if (!slashPath || slashPath.startsWith('/') || /^[a-z]:/i.test(slashPath)) return null;
  const norm = path.posix.normalize(slashPath).replace(/\/$/, '');
  return norm === '..' || norm.startsWith('../') ? null : norm;
}

function within(file, dir) {
  if (process.platform === 'win32') { file = file.toLowerCase(); dir = dir.toLowerCase(); }
  return !dir || dir === '.' || file === dir || file.startsWith(`${dir}/`);
}

function rootConfig(file) {
  return !file.includes('/') && (file.startsWith('.') || /config/i.test(file) || /^verify\.ps1$/i.test(file) ||
    nodeManifest.test(file) || rustManifest.test(file) || goManifest.test(file) || pythonManifest.test(file));
}

function stackMatches(stack, file) {
  const name = path.posix.basename(file);
  if (stack.name === 'WebJS') return webFile.test(file);
  if (stack.name === 'JSCheck') return jsFile.test(file);
  if (stack.name === 'Node') return webFile.test(file) || nodeManifest.test(name);
  if (stack.name === 'Go') return /\.go$/i.test(file) || goManifest.test(name);
  if (stack.name === 'Rust') return /\.rs$/i.test(file) || rustManifest.test(name);
  if (stack.name === 'Python') return /\.pyi?$/i.test(file) || pythonManifest.test(name);
  return false;
}

function selectChangedStacks(stacks, changedFiles) {
  const full = { selected: stacks };
  if (!changedFiles?.length) return full;
  const selected = new Set();
  for (const file of changedFiles) {
    if (!file || rootConfig(file)) return full;
    const owners = stacks.filter((s) => within(file, s.relDir));
    const deepest = Math.max(...owners.map((s) => s.relDir.length));
    const matches = owners.filter((s) => s.relDir.length === deepest && stackMatches(s, file));
    if (!matches.length && !docsFile.test(file)) return full;
    for (const s of matches) selected.add(s);
  }
  const chosen = stacks.filter((s) => selected.has(s));
  return chosen.some((s) => s.parallelChecks.length || s.serialSteps.length) ? { selected: chosen, changedFiles } : full;
}

function collectJsFiles(dir, { recursive = true } = {}) {
  const files = [];
  function visit(subdir) {
    for (const entry of readEntries(path.join(dir, subdir))) {
      const file = path.posix.join(subdir, entry.name);
      if (entry.isFile() && jsFile.test(entry.name)) files.push(file);
      if (recursive && entry.isDirectory() && !entry.name.startsWith('.') && !ignoredDirs.has(entry.name)) visit(file);
    }
  }
  visit('');
  return files;
}

const jsChecks = (files) => files.map((file) => ({ stage: 'Syntax', cmd: 'node', args: ['--check', `./${file}`] }));

function fastChecks(stack, changedFiles) {
  if (!changedFiles) return stack.parallelChecks;
  const files = changedFiles.filter((f) => within(f, stack.relDir)).map((f) => (stack.relDir ? f.slice(stack.relDir.length + 1) : f));
  if (stack.name === 'Go' && files.length && files.every((f) => /\.go$/i.test(f))) {
    const dirs = [...new Set(files.map((f) => path.posix.dirname(f)))].sort();
    if (dirs.length <= 8 && !dirs.includes('.')) {
      const pkgs = dirs.map((d) => `./${d}`);
      return stack.parallelChecks.map((s) => ({ ...s, args: [s.args[0], ...pkgs], incremental_go_packages: pkgs }));
    }
  }
  if (stack.name === 'WebJS' || stack.name === 'JSCheck') {
    const jsChanges = [...new Set(files.filter((f) => jsFile.test(f) && fs.existsSync(path.join(stack.cwd, f))))].sort();
    if (jsChanges.length) return jsChecks(jsChanges);
  }
  return stack.parallelChecks;
}

function readConfigObject(file) {
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error(`${file}: ${error.message}`); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${file}: 配置必须为对象`);
  return config;
}

function detectManifestStacks(targetDir, tools) {
  const stacks = [];
  const pkgPath = path.join(targetDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = readConfigObject(pkgPath);
    const { scripts = {} } = pkg;
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) throw new Error(`${pkgPath}: scripts 必须为对象`);
    for (const [name, command] of Object.entries(scripts)) {
      if (typeof command !== 'string' || !command.trim()) throw new Error(`${pkgPath}: scripts.${name} 必须为非空字符串`);
    }
    const runner = resolvePackageRunner(pkg, targetDir);
    const pChecks = [], sSteps = [], skSteps = [];
    if (scripts.typecheck) pChecks.push({ stage: 'Typecheck', cmd: runner.bin, args: [...runner.runArgs, 'typecheck'] });
    else if (fs.existsSync(path.join(targetDir, 'tsconfig.json'))) pChecks.push({ stage: 'Typecheck', cmd: runner.bin, args: [...runner.execArgs, 'tsc', '--noEmit'] });
    if (scripts.lint) pChecks.push({ stage: 'Lint', cmd: runner.bin, args: [...runner.runArgs, 'lint'] });
    else skSteps.push({ stage: 'Lint', cmd: '(not configured)', args: [], skipped: true, skip_reason: '未配置 lint 脚本' });
    if (scripts.test) pChecks.push({ stage: 'Test', cmd: runner.bin, args: [...runner.runArgs, 'test'] });
    if (scripts.build) sSteps.push({ stage: 'Build', cmd: runner.bin, args: [...runner.runArgs, 'build'] });
    if (scripts.verify) sSteps.push({ stage: 'ProjectVerify', cmd: runner.bin, args: [...runner.runArgs, 'verify'] });
    if (pChecks.length || sSteps.length) stacks.push({ name: 'Node', parallelChecks: pChecks, serialSteps: sSteps, skippedSteps: skSteps });
  }
  if (fs.existsSync(path.join(targetDir, 'pyproject.toml')) || fs.existsSync(path.join(targetDir, 'requirements.txt'))) {
    const pChecks = [];
    const ruff = resolveCommand('ruff'); if (ruff) pChecks.push({ stage: 'Lint', cmd: ruff, args: ['check', '.'] });
    const pytest = resolveCommand('pytest'); if (pytest) pChecks.push({ stage: 'Test', cmd: pytest, args: [] });
    if (pChecks.length) stacks.push({ name: 'Python', parallelChecks: pChecks, serialSteps: [], skippedSteps: [] });
  }
  if (fs.existsSync(path.join(targetDir, 'go.mod'))) {
    const goBin = tools ? tools.go : resolveCommand('go');
    const parallelChecks = [
      { stage: 'Typecheck', cmd: goBin || 'go', args: ['vet', './...'] },
      { stage: 'Test', cmd: goBin || 'go', args: ['test', './...'] },
    ];
    const serialSteps = [{ stage: 'Build', cmd: goBin || 'go', args: ['build', './...'], goBuildTempOut: true }];
    if (goBin) {
      stacks.push({ name: 'Go', parallelChecks, serialSteps, skippedSteps: [] });
    } else {
      const skippedSteps = [...parallelChecks, ...serialSteps].map((step) => ({ ...step, skipped: true, skip_reason: '未检测到 go 工具链' }));
      stacks.push({ name: 'Go', parallelChecks: [], serialSteps: [], skippedSteps });
    }
  }
  if (fs.existsSync(path.join(targetDir, 'Cargo.toml'))) {
    const cargo = tools ? tools.cargo : resolveCommand('cargo');
    const checks = [
      { stage: 'Typecheck', cmd: cargo || 'cargo', args: ['check'] },
      { stage: 'Test', cmd: cargo || 'cargo', args: ['test'] },
    ];
    stacks.push({
      name: 'Rust', parallelChecks: cargo ? checks : [], serialSteps: [],
      skippedSteps: cargo ? [] : checks.map(step => ({ ...step, skipped: true, skip_reason: '未检测到 cargo 工具链' })),
    });
  }
  return stacks;
}

function configuredSteps(targetDir, changedFiles) {
  const configFile = path.join(targetDir, '.gempie-verify.json');
  if (!fs.existsSync(configFile)) return null;
  const invalid = (msg) => { throw new Error(`${configFile}: ${msg}`); };
  const config = readConfigObject(configFile);
  const readSteps = (key) => {
    if (!Object.hasOwn(config, key)) return [];
    if (!Array.isArray(config[key])) invalid(`${key} 必须为数组`);
    return config[key].map((step, idx) => {
      const label = `${key}[${idx}]`;
      if (typeof step?.name !== 'string' || !step.name.trim()) invalid(`${label}.name 缺失`);
      if (typeof step.cmd !== 'string' || !step.cmd.trim()) invalid(`${label}.cmd 缺失`);
      if (!Array.isArray(step.args) || !step.args.every((a) => typeof a === 'string')) invalid(`${label}.args 无效`);
      const relDir = step.cwd === undefined ? '' : typeof step.cwd === 'string' ? relativePath(step.cwd) : null;
      if (relDir === null) invalid(`${label}.cwd 无效`);
      const cwd = path.join(targetDir, relDir);
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) invalid(`${label}.cwd 目录不存在: ${cwd}`);
      const paths = step.paths === undefined ? [] : Array.isArray(step.paths) ? step.paths.map((p) => typeof p === 'string' ? relativePath(p) : null) : [null];
      if (paths.includes(null)) invalid(`${label}.paths 无效`);
      return { stage: step.name, cmd: step.cmd, args: step.args, cwd, relDir: relDir === '.' ? '' : relDir, paths };
    });
  };
  const parallel = readSteps('parallel'), serial = readSteps('serial');
  if (!parallel.length && !serial.length) invalid('未声明可执行步骤');
  if (changedFiles?.length && changedFiles.every((f) => f && !rootConfig(f))) {
    const steps = [...parallel, ...serial];
    const matches = (s, f) => s.paths.some((p) => within(f, p));
    if (changedFiles.every((f) => steps.some((s) => matches(s, f)))) {
      const rel = (s) => !s.paths.length || changedFiles.some((f) => matches(s, f));
      return [parallel.filter(rel), serial.filter(rel)];
    }
  }
  return [parallel, serial];
}

export function parseLeadingEnvAssignments(raw) {
  let rest = String(raw || '').trim();
  const env = {};
  let hasAssignments = false;
  while (rest.length > 0) {
    const m = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (!m) break;
    const key = m[1];
    let i = m[0].length;
    let value = '';
    if (rest[i] === '"' || rest[i] === "'") {
      const quote = rest[i++];
      let closed = false;
      while (i < rest.length) {
        const ch = rest[i++];
        if (quote === '"' && ch === '\\' && i < rest.length) {
          if (!['"', '\\', '$', '`'].includes(rest[i])) value += '\\';
          value += rest[i++];
          continue;
        }
        if (quote === '"' && (ch === '$' || ch === '`')) throw new Error('环境变量赋值包含复杂 Shell 表达式');
        if (ch === quote) { closed = true; break; }
        value += ch;
      }
      if (!closed) throw new Error(`环境变量赋值引号未闭合: ${raw}`);
      if (i < rest.length && !/\s/.test(rest[i])) throw new Error(`环境变量赋值语法不支持: ${raw}`);
    } else {
      const start = i;
      while (i < rest.length && !/\s/.test(rest[i])) i++;
      value = rest.slice(start, i);
      if (/[;&|`$<>]/.test(value)) throw new Error(`环境变量赋值包含复杂 Shell 表达式: ${raw}`);
    }
    env[key] = value;
    hasAssignments = true;
    rest = rest.slice(i).trimStart();
  }
  if (!hasAssignments) return { env: null, command: rest };
  if (!rest) throw new Error(`环境变量赋值缺少可执行命令: ${raw}`);
  return { env, command: rest };
}

function planCommands(targetDir, planPath) {
  if (!planPath) return [];
  let text;
  try { text = fs.readFileSync(planPath, 'utf8'); } catch { return []; }
  const out = [];
  let inVerify = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^##\s+(?:验证|Verify|验收命令|Verification)/i.test(line)) { inVerify = true; continue; }
    if (inVerify && /^##\s+/.test(line)) break;
    if (!inVerify) continue;
    const m = line.match(/^\s*(?:[-*]\s+)?`([^`]+)`/);
    if (!m?.[1]) continue;
    const raw = m[1].trim();
    if (!raw || /[\n\r]/.test(raw)) continue;
    const win = process.platform === 'win32';
    const parsed = win ? parseLeadingEnvAssignments(raw) : { command: raw };
    out.push({
      stage: 'PlanVerify',
      cmd: win ? 'powershell.exe' : 'sh',
      args: win ? ['-NoProfile', '-Command', parsed.command] : ['-lc', parsed.command],
      ...(parsed.env ? { env: parsed.env } : {}),
      cwd: targetDir,
      relDir: '',
      displayCommand: raw,
    });
  }
  return out;
}

const contractStackLabel = (s) => (s.relDir ? `${s.name}:${s.relDir}` : s.name);
const stackLabel = (s) => contractStackLabel(s);

export function detectVerifyPlan(targetDir, forceSerial = false, { changedFiles, planPath, tools, planMode = 'merge' } = {}) {
  const filesNorm = Array.isArray(changedFiles) ? changedFiles.map(relativePath) : undefined;
  const changes = !filesNorm || filesNorm.some((f) => !f) ? undefined : filesNorm;
  const configured = configuredSteps(targetDir, changes);
  const stacks = [];
  const register = (relDir, stack) => stacks.push({ ...stack, relDir, cwd: path.join(targetDir, relDir) });
  if (configured) register('', { name: 'Configured', parallelChecks: configured[0], serialSteps: configured[1], skippedSteps: [] });
  const planSteps = planCommands(targetDir, planPath);
  const forcePlan = planMode === 'override' && planSteps.length > 0;
  if (!configured && !forcePlan) {
    const dirs = ['', ...readEntries(targetDir).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !ignoredDirs.has(e.name)).map((e) => e.name)];
    const projectDirs = dirs.filter((d) => manifests.some((f) => fs.existsSync(path.join(targetDir, d, f))));
    for (const d of projectDirs) for (const s of detectManifestStacks(path.join(targetDir, d), tools)) register(d, s);
    if (stacks.length) {
      for (const d of new Set(['', ...projectDirs])) {
        for (const wd of webDirs) {
          const relDir = path.posix.join(d, wd), cwd = path.join(targetDir, relDir);
          if (fs.existsSync(path.join(cwd, 'package.json'))) continue;
          const checks = jsChecks(collectJsFiles(cwd));
          if (checks.length) register(relDir, { name: 'WebJS', parallelChecks: checks, serialSteps: [], skippedSteps: [] });
        }
      }
    }
  }
  if (!configured && !forcePlan && stacks.length === 0 && fs.existsSync(path.join(targetDir, 'verify.ps1'))) {
    const win = process.platform === 'win32';
    register('', { name: 'PowerShell', parallelChecks: [], serialSteps: [{ stage: 'Verify', cmd: win ? 'powershell.exe' : 'pwsh', args: ['-NoProfile', ...(win ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', 'verify.ps1'] }], skippedSteps: [] });
  }
  if (!configured && !forcePlan && stacks.length === 0 && planSteps.length) register('', { name: 'Plan', parallelChecks: [], serialSteps: planSteps, skippedSteps: [] });
  if (!configured && !forcePlan && stacks.length === 0) {
    const files = collectJsFiles(targetDir, { recursive: false });
    for (const dir of ['web', 'src']) files.push(...collectJsFiles(path.join(targetDir, dir)).map((f) => `${dir}/${f}`));
    if (files.length) register('', { name: 'JSCheck', parallelChecks: jsChecks(files), serialSteps: [], skippedSteps: [] });
  }
  if (forcePlan) { stacks.length = 0; register('', { name: 'Plan', parallelChecks: [], serialSteps: planSteps, skippedSteps: [] }); }
  const multiStack = stacks.length > 1;
  const tagStage = (step, s) => ({ ...step, stage: s.relDir ? `${step.stage}(${s.name}:${s.relDir})` : multiStack ? `${step.stage}(${s.name})` : step.stage, cwd: step.cwd || s.cwd, relDir: s.relDir });
  const parallelChecks = [], serialSteps = [], skippedSteps = [];
  const selection = selectChangedStacks(stacks, changes);
  const skippedStacks = changes?.length ? stacks.filter((s) => !selection.selected.includes(s)).map(stackLabel) : [];
  for (const s of selection.selected) {
    parallelChecks.push(...fastChecks(s, selection.changedFiles).map((st) => tagStage(st, s)));
    serialSteps.push(...s.serialSteps.map((st) => tagStage(st, s)));
    skippedSteps.push(...s.skippedSteps.map((st) => tagStage(st, s)));
  }
  let planMergedCount = 0;
  let contractSource = forcePlan ? 'plan-override' : configured ? 'config(.gempie-verify.json)' : stacks.some((s) => s.name === 'Plan') ? 'plan-fallback' : stacks.length ? `auto(${stacks.map(contractStackLabel).join('+')})` : 'auto(PowerShell)';
  const mergeable = stacks.filter((s) => s.name !== 'Plan');
  if (!configured && !forcePlan && planMode === 'merge' && planSteps.length && mergeable.length) {
    const existing = new Set(mergeable.flatMap((s) => [...s.parallelChecks, ...s.serialSteps]).map((st) => formatStepCmd(st)));
    const additions = planSteps.filter((st) => !existing.has(formatStepCmd(st)));
    planMergedCount = additions.length;
    serialSteps.push(...additions.map((st) => ({ ...st, cwd: st.cwd || targetDir, relDir: st.relDir || '' })));
    if (additions.length) contractSource += `+plan-merge(${additions.length})`;
  }
  return {
    stacks: stacks.map(stackLabel),
    parallel_checks: forceSerial ? [] : parallelChecks,
    serial_steps: forceSerial ? [...parallelChecks, ...serialSteps] : serialSteps,
    skipped_steps: skippedSteps, plan_mode: planMode, contract_source: contractSource,
    plan_merged_count: planMergedCount, skipped_stacks: skippedStacks,
  };
}

const formatStepCmd = (step) => step.displayCommand || [step.cmd, ...step.args].join(' ');
const stepLocation = (step, targetDir = '') => {
  const cwd = (step.cwd && targetDir ? path.relative(targetDir, step.cwd).replace(/\\/g, '/') : '') || step.relDir || '';
  return { ...(cwd ? { cwd } : {}), ...(step.incremental_go_packages ? { incremental_go_packages: step.incremental_go_packages } : {}) };
};

function runStepAsync(step, targetDir, timeoutSec = DEFAULT_TIMEOUT_SEC, signal) {
  const startedAt = Date.now();
  const env = { ...process.env, ...(step.env || {}), CI: 'true', NO_COLOR: '1', PAGER: 'cat' };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    let tempBuildDir = '', execArgs = step.args;
    if (step.goBuildTempOut) {
      tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-go-build-'));
      execArgs = ['build', '-o', tempBuildDir.endsWith(path.sep) ? tempBuildDir : `${tempBuildDir}${path.sep}`, ...step.args.slice(1)];
    }
    const cleanup = () => { if (tempBuildDir) { const d = tempBuildDir; tempBuildDir = ''; try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } };
    let child, timer, settled = false, timedOut = false, aborted = false, output = '';
    let outputBytes = 0, outputTruncated = false;
    const appendOutput = (chunk) => {
      if (outputTruncated) return;
      const text = String(chunk ?? '');
      const bytes = Buffer.byteLength(text, 'utf8');
      const remaining = MAX_STEP_OUTPUT_BYTES - outputBytes;
      if (bytes <= remaining) {
        output += text;
        outputBytes += bytes;
        return;
      }
      let clipped = text;
      while (Buffer.byteLength(clipped, 'utf8') > Math.max(0, remaining)) {
        const currentBytes = Buffer.byteLength(clipped, 'utf8');
        const removeChars = Math.max(1, Math.ceil((currentBytes - remaining) / 2));
        clipped = clipped.slice(0, Math.max(0, clipped.length - removeChars));
      }
      output += clipped;
      output += '\n[VerifyGate] STEP_OUTPUT_TRUNCATED\n';
      outputBytes = MAX_STEP_OUTPUT_BYTES;
      outputTruncated = true;
    };
    const finish = (code, extra = '') => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); cleanup();
      appendOutput(extra);
      resolve({ stage: step.stage, command: formatStepCmd(step), ...stepLocation(step, targetDir), exit_code: code, timed_out: timedOut, aborted, duration_ms: Date.now() - startedAt, output, output_truncated: outputTruncated });
    };
    const finishChild = (code, extra = '') => {
      if (aborted) return finish(130, '\n[VerifyGate] FAIL-FAST ABORTED');
      if (timedOut) return finish(124, `\n[VerifyGate] STEP TIMEOUT (${timeoutSec}s)`);
      finish(code ?? 1, extra);
    };
    const onAbort = () => {
      if (settled || timedOut || aborted) return;
      aborted = true;
      clearTimeout(timer);
      terminateProcessTree(child).finally(() => finishChild());
    };
    if (signal?.aborted) { aborted = true; cleanup(); return resolve({ stage: step.stage, command: formatStepCmd(step), ...stepLocation(step, targetDir), exit_code: 130, timed_out: false, aborted: true, duration_ms: 0, output: '[VerifyGate] FAIL-FAST ABORTED' }); }
    try {
      const spec = buildWinCmdSpawn(step.cmd, execArgs);
      child = spawn(spec.cmd, spec.args, { cwd: step.cwd || targetDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: spec.isWinCmd, detached: process.platform !== 'win32' });
    } catch (e) { return finish(1, e.message); }
    timer = timeoutSec > 0 ? setTimeout(() => {
      if (settled || aborted || timedOut) return;
      timedOut = true;
      terminateProcessTree(child).finally(() => finishChild());
    }, timeoutSec * 1000) : null;
    timer?.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', appendOutput); child.stderr.on('data', appendOutput);
    child.on('error', (e) => finishChild(1, e.message));
    child.on('close', (code) => finishChild(code));
  });
}

function writeVerifyLog(logPath, targetDir, mode, results, plan) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const lines = [
    ...(plan.attempt_id ? [`Attempt-ID: ${plan.attempt_id}`] : []),
    ...(plan.revision ? [`Workspace-SHA256: ${plan.revision}`] : []),
    `[VerifyGate] Target directory: ${targetDir}`,
    `[VerifyGate] Mode: ${mode} | Timestamp: ${new Date().toISOString()}`,
    `[VerifyGate] Contract: ${plan.contract_source} | PlanMode: ${plan.plan_mode}`,
    ...(plan.skipped_stacks?.length ? [`[VerifyGate] SkippedStacks: ${plan.skipped_stacks.join(', ')} (reason: changed-files)`] : []),
    '',
  ];
  for (const r of results) {
    lines.push(`--- [${r.stage.replace(/]/g, '\\u005d').replace(/\r?\n|\r/g, '\\n')}] ${r.command.replace(/\r?\n|\r/g, '\\n')} (${r.duration_ms}ms) ---`);
    if (r.cwd) lines.push(`Cwd: ${r.cwd}`);
    if (r.skipped) lines.push(`Skipped: ${r.skip_reason || 'not configured'}`);
    if (r.output) lines.push(`  ${r.output.replace(/\r\n|[\r\n]/g, '$&  ')}`);
    if (r.output_truncated) lines.push('Output: truncated at 2097152 bytes');
    lines.push(`ExitCode: ${r.exit_code}`, '');
  }
  const tmp = `${logPath}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(tmp, lines.join('\n'), 'utf8'); fs.renameSync(tmp, logPath); } finally { fs.rmSync(tmp, { force: true }); }
}

async function main() {
  const flags = parseCliArgs(process.argv);
  if (flags.help) { process.stdout.write(JSON.stringify({ ok: true, usage: 'node run-verify.mjs [--dir <targetDir>] [--plan <path>] [--serial] [--timeout <sec>] [--log <file>] [--dry-run] [--changed-files <filesOrSnapshot>] [--no-fail-fast]' }, null, 2) + '\n'); return; }
  let taskState = null;
  if (typeof flags.task === 'string' && flags.task.trim()) {
    const controlRoot = process.env.GEMPIE_HOME || path.join(os.homedir(), '.gempie');
    const taskId = flags.task.trim();
    taskState = readJsonSafe(path.join(controlRoot, 'runtime', 'plans', 'active', `${taskId}.state.json`));
    if (!taskState || typeof taskState !== 'object') { process.stdout.write(JSON.stringify({ ok: false, code: 'TASK_NOT_FOUND', message: `任务状态不存在或无法解析: ${taskId}` }, null, 2) + '\n'); process.exitCode = 2; return; }
    if (typeof flags.dir !== 'string' && typeof taskState.workspace === 'string') flags.dir = taskState.workspace;
    if (typeof flags.log !== 'string') flags.log = taskState.artifacts?.verify_log || taskState.verify_log_path;
    if (typeof flags.plan !== 'string') { flags.plan = taskState.artifacts?.plan || taskState.plan_path; if (typeof flags.plan === 'string') flags.planPath = path.resolve(flags.plan); }
    if (typeof flags['changed-files'] !== 'string' && taskState.attempt !== undefined) {
      const inspectPath = path.join(controlRoot, 'runtime', 'logs', `${taskId}-attempt-${taskState.attempt}-inspect.json`);
      const snap = readJsonSafe(inspectPath);
      if (snap) { flags['changed-files'] = inspectPath; flags.changedFiles = parseChangedFiles(inspectPath, snap); }
    }
  }
  const dryRun = Boolean(flags['dry-run']);
  const logPath = typeof flags.log === 'string' && flags.log.trim() ? path.resolve(flags.log.trim()) : '';
  if (!dryRun && logPath) { fs.mkdirSync(path.dirname(logPath), { recursive: true }); fs.writeFileSync(logPath, '[VerifyGate] 验证进行中\n', 'utf8'); }
  const planMode = flags['plan-mode'] === undefined ? 'merge' : String(flags['plan-mode']);
  if (!['merge', 'override', 'fallback'].includes(planMode)) { process.stdout.write(JSON.stringify({ ok: false, code: 'INVALID_PLAN_MODE', message: `无效的 --plan-mode: ${planMode}` }, null, 2) + '\n'); process.exitCode = 2; return; }
  const targetDir = path.resolve(typeof flags.dir === 'string' ? flags.dir : '.');
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) { process.stdout.write(JSON.stringify({ ok: false, code: 'DIR_NOT_FOUND', message: `目标目录不存在: ${targetDir}` }, null, 2) + '\n'); process.exitCode = 2; return; }
  const forceSerial = Boolean(flags.serial), timeoutSec = parseTimeoutSec(flags.timeout);
  let currentRevision, tools;
  if (taskState) {
    const libFile = [fileURLToPath(new URL('./harness-lib.mjs', import.meta.url)), fileURLToPath(new URL('../../../../scripts/harness-lib.mjs', import.meta.url)), path.join(process.env.GEMPIE_HOME || path.join(os.homedir(), '.gempie'), 'scripts', 'harness-lib.mjs')].find((f) => fs.existsSync(f));
    if (!libFile) throw new Error('缺少任务快照模块 harness-lib.mjs');
    const lib = await import(pathToFileURL(libFile).href);
    const runtime = await import(pathToFileURL(path.join(path.dirname(libFile), 'worker-runtime.mjs')).href);
    tools = runtime.probeToolchain({ workDir: targetDir }).tools;
    if (lib.normalizeDirKey(targetDir) !== lib.normalizeDirKey(taskState.workspace)) throw new Error('WORKSPACE_MISMATCH: 验证目录与任务目录不一致');
    const scope = taskState.scope?.length ? taskState.scope : lib.extractScopeEntries(flags.planPath ? fs.readFileSync(flags.planPath, 'utf8') : '');
    if (!dryRun && scope.length) currentRevision = () => { const snap = lib.captureSnapshot(targetDir, { scope, ignorePaths: taskState.ignore_paths, workspaceDefaultIgnores: taskState.workspace_default_ignores }); const rev = lib.workspaceRevision(snap, scope); if (!rev) throw new Error('无法取得完整 Scope 摘要'); return rev; };
  }
  const revision = currentRevision?.();
  let plan;
  const effectiveChangedFiles = flags.full ? undefined : flags.changedFiles;
  try { plan = detectVerifyPlan(targetDir, forceSerial, { changedFiles: effectiveChangedFiles, tools, planPath: flags.planPath, planMode }); }
  catch (e) { if (!dryRun && logPath) fs.writeFileSync(logPath, `[VerifyGate] 验证计划无效\n${e.message}\n`, 'utf8'); throw e; }
  plan.revision = revision;
  plan.attempt_id = taskState?.execution_token || '';
  const hasExecutableStep = plan.parallel_checks.length > 0 || plan.serial_steps.length > 0;
  const mode = plan.parallel_checks.length === 0 ? 'serial' : 'parallel';
  if (dryRun && hasExecutableStep) {
    process.stdout.write(JSON.stringify({
      ok: true, action: 'dry-run', target_dir: targetDir, mode, full_mode: Boolean(flags.full), plan_mode: plan.plan_mode, contract_source: plan.contract_source, plan_merged_count: plan.plan_merged_count, skipped_stacks: plan.skipped_stacks, timeout_sec: timeoutSec,
      parallel_checks: plan.parallel_checks.map((s) => ({ stage: s.stage, command: formatStepCmd(s), skipped: Boolean(s.skipped), ...stepLocation(s, targetDir) })),
      serial_steps: plan.serial_steps.map((s) => ({ stage: s.stage, command: formatStepCmd(s), ...stepLocation(s, targetDir) })),
      skipped_steps: plan.skipped_steps.map((s) => ({ stage: s.stage, command: formatStepCmd(s), skipped: true, skip_reason: s.skip_reason, ...stepLocation(s, targetDir) })),
    }, null, 2) + '\n');
    return;
  }
  if (!hasExecutableStep) {
    const missingTools = [...new Set(
      (plan.skipped_steps || [])
        .map((s) => String(s.skip_reason || '').match(/未检测到\s+([A-Za-z0-9_.-]+)\s+工具链/)?.[1])
        .filter(Boolean)
    )];
    const hasMissingToolchain = missingTools.length > 0;
    const code = hasMissingToolchain ? 'MISSING_TOOLCHAIN' : 'NO_VERIFY_PLAN';
    const msg = hasMissingToolchain
      ? `[VerifyGate] 缺少所需工具链（${missingTools.join(', ')}），无法执行对应验证命令。`
      : '[VerifyGate] 未检测到可执行的标准验证命令，请按项目实际测试命令手工验证。';
    const emptyCmd = hasMissingToolchain ? `(missing toolchain: ${missingTools.join(', ')})` : '(no executable verification command detected)';
    const empty = { stage: 'VerifyPlan', command: emptyCmd, exit_code: 2, duration_ms: 0, output: msg };
    if (logPath && !dryRun) writeVerifyLog(logPath, targetDir, mode, [empty], plan);
    process.stdout.write(JSON.stringify({
      ok: false, code, target_dir: targetDir, mode, plan_mode: plan.plan_mode,
      contract_source: plan.contract_source, plan_merged_count: plan.plan_merged_count,
      skipped_stacks: plan.skipped_stacks, skipped_steps: plan.skipped_steps.map((s) => ({ stage: s.stage, command: formatStepCmd(s), skipped: true, skip_reason: s.skip_reason, ...stepLocation(s, targetDir) })),
      ...(hasMissingToolchain ? { missing_toolchains: missingTools } : {}),
      message: msg, steps: [{ stage: empty.stage, command: empty.command, exit_code: 2, duration_ms: 0 }],
    }, null, 2) + '\n');
    process.exitCode = 2; return;
  }
  const results = plan.skipped_steps.map((s) => ({ stage: s.stage, command: formatStepCmd(s), ...stepLocation(s, targetDir), exit_code: 0, duration_ms: 0, output: '', skipped: true, skip_reason: s.skip_reason }));
  if (plan.parallel_checks.length > 0) {
    const ctrl = flags['no-fail-fast'] ? null : new AbortController();
    const pending = plan.parallel_checks.entries();
    const completed = [];
    const worker = async () => {
      for (const [index, step] of pending) {
        const result = await runStepAsync(step, targetDir, timeoutSec, ctrl?.signal);
        completed[index] = result;
        if (result.exit_code !== 0 && !result.aborted) ctrl?.abort();
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_CHECKS, plan.parallel_checks.length) }, worker));
    results.push(...completed);
  }
  if (results.every((r) => r.exit_code === 0)) {
    for (const s of plan.serial_steps) { const r = await runStepAsync(s, targetDir, timeoutSec); results.push(r); if (r.exit_code !== 0) break; }
  }
  if (currentRevision && currentRevision() !== revision) results.push({ stage: 'WorkspaceRevision', command: 'SHA-256', exit_code: 1, duration_ms: 0, output: '验证期间 Scope 文件发生变化，请重新运行验证。' });
  if (logPath) writeVerifyLog(logPath, targetDir, mode, results, plan);
  const allOk = results.every((r) => r.exit_code === 0);
  process.stdout.write(JSON.stringify({
    ok: allOk, target_dir: targetDir, mode, plan_mode: plan.plan_mode, contract_source: plan.contract_source, plan_merged_count: plan.plan_merged_count, skipped_stacks: plan.skipped_stacks, timeout_sec: timeoutSec, log_file: logPath || null,
    steps: results.map((r) => ({ stage: r.stage, command: r.command, ...(r.cwd ? { cwd: r.cwd } : {}), ...(r.incremental_go_packages ? { incremental_go_packages: r.incremental_go_packages } : {}), exit_code: r.exit_code, timed_out: Boolean(r.timed_out), ...(r.aborted ? { aborted: true } : {}), ...(r.output_truncated ? { output_truncated: true } : {}), ...(r.exit_code !== 0 && !r.aborted ? { diagnostic: r.output?.trim().slice(-4096) || '' } : {}), duration_ms: r.duration_ms, skipped: Boolean(r.skipped), ...(r.skip_reason ? { skip_reason: r.skip_reason } : {}) })),
  }, null, 2) + '\n');
  process.exitCode = allOk ? 0 : results.some((r) => Boolean(r.timed_out)) ? 124 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => { process.stdout.write(JSON.stringify({ ok: false, code: 'VERIFY_FATAL', message: err?.message || String(err) }, null, 2) + '\n'); process.exitCode = 1; });
}

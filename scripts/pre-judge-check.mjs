import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { buildWinCmdSpawn, runWithConcurrency } from './harness-lib.mjs';
import { findPathExecutable, probeToolchain } from './worker-runtime.mjs';

const JS_FILE = /\.(?:js|mjs|cjs)$/i;
const ARTIFACT = /(?:\.(?:exe|dll|so|dylib|pdb|tmp)$|(?:^|\/)(?:dist|build|\.next)\/)/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.(?:test|spec|smoke)\.[A-Za-z0-9]+)$/i;
const TEST_SKIP_RE = /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\bx(?:it|test|describe)\s*\(|@pytest\.mark\.skip\b/;
const SECRET_LINE_RE = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bsk-[A-Za-z0-9]{20,}\b|\bghp_[A-Za-z0-9]{24,}\b|\bAIza[0-9A-Za-z_-]{30,}\b)/;
const SECRET_IGNORE_HINT_RE = /\b(?:mock|dummy|example|placeholder|fake|fixture|redacted)\b/i;
const LAYOUT_PROPERTIES = new Set([
  'grid-template-columns', 'grid-template-rows', 'width', 'height', 'top', 'left',
  'right', 'bottom', 'margin', 'padding', 'font-size', 'all',
]);
const SYNTAX_CHECK_TIMEOUT_MS = 15000;
const STATIC_CHECK_TIMEOUT_MS = 60000;
const packageTypeCache = new Map();

function collectPaths(...lists) {
  return new Set(lists.flatMap((list) => Array.isArray(list) ? list : [])
    .filter((file) => typeof file === 'string' && file.trim())
    .map((file) => file.replaceAll('\\', '/').replace(/^\.\//, '')));
}

function fileStat(file) {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : null;
  } catch (error) {
    if (error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function maskCssNonCode(source) {
  let output = '';
  for (let i = 0; i < source.length;) {
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      output += source.slice(i, stop).replace(/[^\r\n]/g, ' ');
      i = stop;
      continue;
    }
    const q = source[i];
    if (q === '"' || q === "'") {
      let stop = i + 1;
      while (stop < source.length) {
        if (source[stop] === '\\') { stop += 2; continue; }
        if (source[stop] === q) { stop++; break; }
        stop++;
      }
      output += source.slice(i, stop).replace(/[^\r\n]/g, ' ');
      i = stop;
      continue;
    }
    output += source[i++];
  }
  return output;
}

function checkCssTransitions(file, source) {
  const css = maskCssNonCode(source);
  const issues = [];
  for (const decl of css.matchAll(/(?:^|(?<=[;{}]))\s*(transition(?:-property)?)\s*:\s*([^;{}]*)/gi)) {
    const line = css.slice(0, decl.index + decl[0].indexOf(decl[1])).split(/\r\n?|\n/).length;
    let depth = 0;
    const props = new Set();
    for (const [token] of decl[2].matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()]|[\w-]+/g)) {
      if (token === '(') depth++;
      else if (token === ')' && depth > 0) depth--;
      else if (depth === 0 && LAYOUT_PROPERTIES.has(token.toLowerCase())) props.add(token.toLowerCase());
    }
    for (const property of props) {
      issues.push({ code: 'CSS_NON_COMPOSITED_TRANSITION', file, line, property, message: `过渡属性 ${property} 可能触发布局重排。` });
    }
  }
  return issues;
}

function nearestPackageType(file) {
  let dir = path.dirname(file);
  const cached = packageTypeCache.get(dir);
  if (cached !== undefined) return cached;
  const startDir = dir;
  while (true) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const val = pkg.type === 'module' ? 'module' : 'commonjs';
      packageTypeCache.set(startDir, val);
      return val;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return 'commonjs';
    }
    const parent = path.dirname(dir);
    if (parent === dir) { packageTypeCache.set(startDir, ''); return ''; }
    dir = parent;
  }
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: SYNTAX_CHECK_TIMEOUT_MS, ...options }, (error, stdout, stderr) => {
      resolve({ error, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function checkEsmSyntaxWithSpawn(source, timeoutMs = SYNTAX_CHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '--check'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '', settled = false, timedOut = false;
    const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
      finish({ error: new Error(`Node ESM 语法检查超时（>${timeoutMs}ms）。`), stdout, stderr });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdin.on('error', () => {});
    child.on('error', (error) => finish({ error, stdout, stderr }));
    child.on('close', (code, signal) => {
      if (!timedOut) finish({ error: code === 0 ? null : new Error(`Node 语法检查失败（${signal ?? code}）。`), stdout, stderr });
    });
    child.stdin.end(source);
  });
}

async function checkJavaScriptSyntaxAsync(file, source) {
  const ext = path.extname(file).toLowerCase();
  const pkgType = ext === '.js' ? nearestPackageType(file) : '';
  const first = pkgType === 'module'
    ? await checkEsmSyntaxWithSpawn(source)
    : await execFileAsync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
  if (!first.error) return null;
  if (ext === '.js' && pkgType !== 'module' && /Cannot use import statement outside a module|Unexpected token ['"]?export|MODULE_TYPELESS_PACKAGE_JSON/i.test(first.stderr || '')) {
    const esm = await checkEsmSyntaxWithSpawn(source);
    if (!esm.error) return null;
    return { message: esm.stderr?.trim() || first.stderr?.trim() || esm.error.message };
  }
  const timeoutMsg = first.error?.killed ? `Node 语法检查超时（>${SYNTAX_CHECK_TIMEOUT_MS}ms）。` : '';
  return { message: timeoutMsg || first.stderr?.trim() || first.error?.message || 'Node 语法检查失败。' };
}

function collectOutsideIssues(inspectSnapshot) {
  const outside = collectPaths(
    inspectSnapshot.scope_violations, inspectSnapshot.out_of_scope,
    inspectSnapshot.out_of_scope_files, inspectSnapshot.changes_since_baseline?.leaked_harness_files
  );
  const outsideKeys = new Set();
  const issues = [];
  for (const file of outside) {
    outsideKeys.add(process.platform === 'win32' ? file.toLowerCase() : file);
    const artifact = ARTIFACT.test(file);
    issues.push({
      code: artifact ? 'ARTIFACT_LEAK' : 'OUT_OF_SCOPE',
      file,
      message: artifact ? 'Scope 外发现构建产物或临时文件。' : '文件改动超出声明的 Scope。',
      hint: artifact ? '清理构建产物或临时文件后重新预检。' : '撤回本任务产生的越界改动后重新预检。',
    });
  }
  return { outsideKeys, issues };
}

function collectStaticEntries(workspace, inspectSnapshot) {
  const changes = inspectSnapshot.changes_since_baseline;
  const files = collectPaths(
    inspectSnapshot.in_scope, inspectSnapshot.changed_files,
    inspectSnapshot.modified_files, inspectSnapshot.added_files,
    changes?.modified, changes?.added
  );
  const root = path.resolve(workspace);
  const entries = [];
  for (const file of files) {
    const isJs = JS_FILE.test(file);
    if (!isJs && !/\.css$/i.test(file)) continue;
    const absPath = path.resolve(root, file);
    const rel = path.relative(root, absPath);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    if (!fileStat(absPath)) continue;
    entries.push({ file, absPath, isJs, source: fs.readFileSync(absPath, 'utf8') });
  }
  return entries;
}

function collectGeneralStaticIssues(workspace, inspectSnapshot, outsideKeys) {
  const blocking = [];
  const advisory = [];
  const checkedPaths = new Set();
  if (!workspace) return { blocking, advisory, checkedPaths };
  const changes = inspectSnapshot.changes_since_baseline;
  const files = collectPaths(
    inspectSnapshot.in_scope, inspectSnapshot.changed_files,
    inspectSnapshot.modified_files, inspectSnapshot.added_files,
    changes?.modified, changes?.added
  );
  const root = path.resolve(workspace);
  for (const file of files) {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (outsideKeys.has(key)) continue;
    const absPath = path.resolve(root, file);
    const rel = path.relative(root, absPath);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    const stat = fileStat(absPath);
    if (!stat || stat.size > 512 * 1024) continue;
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    checkedPaths.add(key);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (SECRET_LINE_RE.test(line) && !SECRET_IGNORE_HINT_RE.test(line)) {
        blocking.push({ code: 'HARDCODED_SECRET', file, line: i + 1, message: '疑似包含硬编码密钥或私钥内容。', hint: '移除明文密钥并改用环境变量或本地凭据存储。' });
      }
      if (TEST_FILE_RE.test(file) && TEST_SKIP_RE.test(line)) {
        blocking.push({ code: 'TEST_SKIP_GUARD', file, line: i + 1, message: '测试文件包含 skip/only 跳过标记。', hint: '移除 skip/only 标记并确保测试真实运行。' });
      }
      if (/\bconsole\.log\s*\(/.test(line) && !TEST_FILE_RE.test(file) && !/(?:^|\/)(?:scripts|bin|cli)\//i.test(file)) {
        advisory.push({ code: 'CONSOLE_LOG_LEFT', file, line: i + 1, message: '生产代码中保留了 console.log 调用。' });
      }
    }
  }
  return { blocking, advisory, checkedPaths };
}

function collectVerifyLogIssues(inspectSnapshot, { requireVerifyLog = true } = {}) {
  const verify = inspectSnapshot.acceptance_gate?.verify;
  const verifyPath = inspectSnapshot.task?.verify_log_path || inspectSnapshot.verify_log?.path || null;
  if (!verify) {
    return requireVerifyLog
      ? [{ code: 'MISSING_VERIFY_LOG', file: verifyPath, message: 'inspect 快照缺少 acceptance_gate.verify 结构，禁止放行。', hint: '先执行 run-verify.mjs 生成完整验证日志后再裁判。' }]
      : [];
  }
  const issues = [];
  if (!verify.exists) {
    if (requireVerifyLog) {
      issues.push({
        code: 'MISSING_VERIFY_LOG',
        file: verifyPath,
        expected_verify_log_path: verifyPath,
        message: '缺少 verify_log 验证证据文件。',
        hint: inspectSnapshot.task?.task_id
          ? `请运行 run-verify.mjs --task "${inspectSnapshot.task.task_id}" 后重新预检。`
          : verifyPath
            ? `请运行 run-verify.mjs --log "${verifyPath}" 后重新预检。`
            : '请运行 run-verify.mjs 生成验证日志后重新预检。',
      });
    }
    return issues;
  }
  if (!verify.freshness?.fresh) {
    issues.push({ code: 'STALE_VERIFY_LOG', file: verifyPath, message: 'verify_log 过期（早于本轮 attempt_started_at）。', hint: '请在当前执行轮次重新运行 run-verify.mjs 覆盖生成最新日志。' });
  }
  if (verify.decode_error) {
    issues.push({ code: 'INVALID_VERIFY_LOG', file: verifyPath, message: `verify_log 解码失败: ${verify.decode_error}`, hint: '请用 UTF-8 输出重新运行 run-verify.mjs。' });
  }
  if (Array.isArray(verify.failed_exit_codes) && verify.failed_exit_codes.length > 0) {
    issues.push({ code: 'FAILED_VERIFY_LOG', file: verifyPath, message: `verify_log 包含非零退出码: ${verify.failed_exit_codes.join(', ')}`, hint: '修复失败的验证步骤后重新运行 run-verify.mjs。' });
  } else if (!verify.valid && !verify.decode_error && verify.freshness?.fresh) {
    issues.push({ code: 'INVALID_VERIFY_LOG', file: verifyPath, message: 'verify_log 缺少有效已执行步骤或退出码记录。', hint: '确保 run-verify.mjs 至少执行 1 个有效检查步骤且输出 ExitCode=0。' });
  }
  return issues;
}

function findNearestFileUpward(startFileOrDir, stopRoot, targetFileName) {
  const root = path.resolve(stopRoot);
  let cur = path.resolve(startFileOrDir);
  try {
    if (fs.statSync(cur, { throwIfNoEntry: false })?.isFile()) cur = path.dirname(cur);
  } catch {
    cur = path.dirname(cur);
  }
  while (true) {
    const candidate = path.join(cur, targetFileName);
    if (fileStat(candidate)) return { dir: cur, file: candidate };
    if (cur === root) break;
    const rel = path.relative(root, cur);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

async function collectGoStaticIssuesAsync(workspace, files, outsideKeys, toolchain) {
  const blocking = [];
  const root = path.resolve(workspace);
  const goFiles = [];
  for (const file of files) {
    if (!/\.go$/i.test(file)) continue;
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (outsideKeys.has(key)) continue;
    const absPath = path.resolve(root, file);
    if (fileStat(absPath)) goFiles.push({ file, absPath });
  }
  if (!goFiles.length) return blocking;

  const { gofmt: gofmtBin, go: goBin } = (toolchain ?? probeToolchain({ workDir: root })).tools;
  if (gofmtBin) {
    const res = await execFileAsync(gofmtBin, ['-l', '--', ...goFiles.map((g) => g.file)], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (res.error) {
      const detail = (res.stderr.trim() || res.error.message).slice(0, 600);
      blocking.push({ code: 'GOFMT_FAILED', message: `gofmt 检查失败: ${detail}`, hint: '检查 Go 语法和 gofmt 执行环境后重新预检。' });
    }
    const unformatted = `${res.stdout}\n`.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const bad of unformatted) {
      blocking.push({ code: 'GOFMT_UNFORMATTED', file: bad.replaceAll('\\', '/'), message: 'Go 文件未通过 gofmt 格式检查。', hint: '执行 gofmt -w 修复格式后重新预检。' });
    }
  }

  if (goBin) {
    const byModRoot = new Map();
    for (const { absPath } of goFiles) {
      const mod = findNearestFileUpward(absPath, root, 'go.mod');
      if (!mod) continue;
      const pkgRel = path.relative(mod.dir, path.dirname(absPath)).replaceAll('\\', '/');
      const pkgSpec = pkgRel && pkgRel !== '.' ? `./${pkgRel}` : '.';
      if (!byModRoot.has(mod.dir)) byModRoot.set(mod.dir, new Set());
      byModRoot.get(mod.dir).add(pkgSpec);
    }
    for (const [modDir, pkgSet] of byModRoot.entries()) {
      const pkgs = [...pkgSet].sort();
      const vet = await execFileAsync(goBin, ['vet', ...pkgs], { cwd: modDir, encoding: 'utf8', windowsHide: true, timeout: STATIC_CHECK_TIMEOUT_MS });
      if (vet.error) {
        const detail = `${vet.stderr || vet.stdout || vet.error.message}`.trim().slice(0, 600);
        blocking.push({ code: 'GO_VET_FAILED', file: pkgs[0], message: `go vet 静态检查失败: ${detail}`, hint: '修复 go vet 报告的静态问题后重新预检。' });
      }
    }
  }
  return blocking;
}

async function collectTsStaticIssuesAsync(workspace, files, outsideKeys) {
  const blocking = [];
  const root = path.resolve(workspace);
  const tsConfigs = new Map();
  for (const file of files) {
    if (!/\.(?:ts|tsx)$/i.test(file)) continue;
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (outsideKeys.has(key)) continue;
    const absPath = path.resolve(root, file);
    if (!fileStat(absPath)) continue;
    const cfg = findNearestFileUpward(absPath, root, 'tsconfig.json');
    if (cfg && !tsConfigs.has(cfg.file)) tsConfigs.set(cfg.file, cfg.dir);
  }
  if (!tsConfigs.size) return blocking;

  for (const [cfgFile, cfgDir] of tsConfigs.entries()) {
    const binName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
    const localCandidates = [
      path.join(cfgDir, 'node_modules', '.bin', binName),
      path.join(root, 'node_modules', '.bin', binName),
    ];
    const tscBin = localCandidates.find((c) => fileStat(c)) || findPathExecutable('tsc');
    if (!tscBin) continue;
    const spec = buildWinCmdSpawn(tscBin, ['--noEmit', '-p', cfgFile]);
    const res = await execFileAsync(spec.cmd, spec.args, { cwd: cfgDir, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: spec.isWinCmd, timeout: STATIC_CHECK_TIMEOUT_MS });
    if (res.error) {
      const detail = `${res.stdout || res.stderr || res.error.message}`.trim().slice(0, 600);
      blocking.push({ code: 'TS_TYPECHECK_FAILED', file: path.relative(root, cfgFile).replaceAll('\\', '/'), message: `TypeScript 类型检查失败: ${detail}`, hint: '修复 TypeScript 类型或契约错误后重新预检。' });
    }
  }
  return blocking;
}

export async function runPreJudgeChecksAsync({ workspace, inspectSnapshot, toolchain, requireVerifyLog = true } = {}) {
  const started = performance.now();
  const blocking = [];
  const advisory = [];
  let outsideKeys = new Set();
  if (inspectSnapshot) {
    const out = collectOutsideIssues(inspectSnapshot);
    outsideKeys = out.outsideKeys;
    blocking.push(...out.issues);
    blocking.push(...collectVerifyLogIssues(inspectSnapshot, { requireVerifyLog }));
  }
  const staticEntries = workspace && inspectSnapshot ? collectStaticEntries(workspace, inspectSnapshot) : [];
  const checkedKeys = new Set();
  const jsEntries = staticEntries.filter((e) => {
    const k = process.platform === 'win32' ? e.file.toLowerCase() : e.file;
    if (outsideKeys.has(k)) return false;
    checkedKeys.add(k);
    return e.isJs;
  });

  const concurrency = Math.max(2, Math.min(os.cpus().length || 4, 16));
  const syntaxResults = await runWithConcurrency(jsEntries, concurrency, async (entry) => ({
    file: entry.file,
    syntax: await checkJavaScriptSyntaxAsync(entry.absPath, entry.source),
  }));
  for (const res of syntaxResults) {
    if (res.syntax) {
      blocking.push({ code: 'SYNTAX_ERROR', file: res.file, message: res.syntax.message, hint: '修复语法错误后重新预检。' });
    }
  }
  for (const entry of staticEntries) {
    if (!entry.isJs) advisory.push(...checkCssTransitions(entry.file, entry.source));
  }
  for (const file of collectPaths(inspectSnapshot?.changes_since_baseline?.added, inspectSnapshot?.added_files)) {
    const k = process.platform === 'win32' ? file.toLowerCase() : file;
    if (!outsideKeys.has(k) && ARTIFACT.test(file)) {
      advisory.push({ code: 'ARTIFACT_LEAK', file, message: 'Scope 内新增文件命中构建产物或临时文件特征。' });
    }
    if (!outsideKeys.has(k) && /(?:^|\/)(?:utils|common|shared)\//i.test(file) && !TEST_FILE_RE.test(file)) {
      advisory.push({ code: 'GENERIC_DIR_ADVISED', file, message: '新增源码位于 utils/common/shared 通用目录，请确认是否应按业务语义归位。' });
    }
  }
  const general = collectGeneralStaticIssues(workspace, inspectSnapshot || {}, outsideKeys);
  blocking.push(...general.blocking);
  advisory.push(...general.advisory);
  for (const k of general.checkedPaths) checkedKeys.add(k);
  if (workspace && inspectSnapshot) {
    const allScopeFiles = collectPaths(
      inspectSnapshot.in_scope, inspectSnapshot.changed_files,
      inspectSnapshot.modified_files, inspectSnapshot.added_files,
      inspectSnapshot.changes_since_baseline?.modified, inspectSnapshot.changes_since_baseline?.added
    );
    const [goBlocking, tsBlocking] = await Promise.all([
      collectGoStaticIssuesAsync(workspace, allScopeFiles, outsideKeys, toolchain),
      collectTsStaticIssuesAsync(workspace, allScopeFiles, outsideKeys),
    ]);
    blocking.push(...goBlocking, ...tsBlocking);
  }
  return {
    ok: blocking.length === 0,
    blocking_issues: blocking,
    advisory_issues: advisory,
    checked_files: checkedKeys.size,
    duration_ms: Math.round(performance.now() - started),
  };
}

const isCliMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCliMain) {
  const args = process.argv.slice(2);
  let snapshotPath = '', workspace = '', requireVerifyLog = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--snapshot' && args[i + 1]) snapshotPath = args[++i];
    else if (args[i] === '--workspace' && args[i + 1]) workspace = args[++i];
    else if (args[i] === '--no-verify-log') requireVerifyLog = false;
  }
  const inspectSnapshot = snapshotPath && fs.existsSync(snapshotPath) ? JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) : null;
  if (!workspace && inspectSnapshot?.task?.workspace) workspace = inspectSnapshot.task.workspace;
  const result = await runPreJudgeChecksAsync({ workspace, inspectSnapshot, requireVerifyLog });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.ok) process.exit(2);
}

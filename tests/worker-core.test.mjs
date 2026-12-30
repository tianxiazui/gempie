import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { KIT_ROOT, createMockAppServerCodexBin, createMockCodexBin, makeTempDir, rmTempDir, runNode, startLocalWsRpcServer, writeFile } from './helpers/fixture.mjs';
import { runPreJudgeChecksAsync } from '../scripts/pre-judge-check.mjs';
import {
  acquireAppServerEndpoint,
  buildCodexArgs,
  buildChildEnvWithManagedBin,
  buildScopePrefetchContext,
  collectCodexDisableArgs,
  collectSlimCodexArgs,
  ensureSlimCodexConfig,
  formatToolchainHint,
  loadCatalogModelSlugs,
  probeToolchain,
  resolveModelCatalogPath,
  resolveNativeCodexClient,
  resolveWorkerStallTimeoutSec,
  resolveWorkerTimeoutSec,
  runAppServerWorker,
  runCodexStreaming,
  selectExecutionChannel,
  shutdownActiveAppServers,
} from '../scripts/worker-runtime.mjs';
import { captureScopeDigestSnapshot, commitHardlinkOverlay, createHardlinkOverlay, executeWorkerPool, hasScopeSnapshotChanged } from '../scripts/dag-scheduler.mjs';
import { MAX_JUDGE_CALLS, judgeBudgetId, extractJudgeBlockers, parseCliArgs, resolveConcurrencyConfig, resolveKernelLockEndpoint, splitJudgeReviewerSections } from '../scripts/harness-lib.mjs';

const execFileAsync = promisify(execFile);
const WORKER = path.join(KIT_ROOT, 'scripts', 'codex-worker.mjs');
const HANDOFF = path.join(KIT_ROOT, 'scripts', 'handoff.mjs');

function isolateWorkerRuntime(context, root) {
  const previousHome = process.env.GEMPIE_HOME;
  process.env.GEMPIE_HOME = path.join(root, 'control');
  context.after(() => {
    if (previousHome === undefined) delete process.env.GEMPIE_HOME;
    else process.env.GEMPIE_HOME = previousHome;
    rmTempDir(root);
  });
}

test('禁止配置与请求 http 通道，resolveConcurrencyConfig 与 selectExecutionChannel 严格报错', (context) => {
  const root = makeTempDir('mhk-no-http-');
  const codexHome = path.join(root, 'codex');
  context.after(() => rmTempDir(root));
  writeFile(path.join(codexHome, 'config.toml'), '[shell_environment_policy.set]\nGEMPIE_CHANNEL = "http"\n');
  assert.throws(() => resolveConcurrencyConfig({ codexHome }), { workflowCode: 'INVALID_CHANNEL' });
  assert.throws(() => resolveConcurrencyConfig({ cliChannel: 'http', codexHome }), { workflowCode: 'INVALID_CHANNEL' });
  assert.throws(() => selectExecutionChannel({ channel: 'http' }), { workflowCode: 'INVALID_CHANNEL' });
  assert.throws(() => selectExecutionChannel({ channel: 'unknown' }), { workflowCode: 'INVALID_CHANNEL' });
});

test('WebSocket 不可用时 auto 选择 exec，显式 app-server 返回明确错误', () => {
  const previous = globalThis.WebSocket;
  try {
    globalThis.WebSocket = undefined;
    assert.equal(selectExecutionChannel({ channel: 'auto' }), 'exec');
    assert.throws(() => selectExecutionChannel({ channel: 'app-server' }), { workflowCode: 'WEBSOCKET_UNAVAILABLE' });
  } finally {
    if (previous === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previous;
  }
});

test('仅绑定模型的只读角色从 Magpie 恢复正文，并保持只读', (context) => {
  const root = makeTempDir('gempie-preset-');
  context.after(() => rmTempDir(root));
  const env = { GEMPIE_HOME: path.join(root, 'control'), CODEX_HOME: path.join(root, 'codex'), MAGPIE_LIBRARY_JSON: path.join(root, 'library.json') };
  const name = 'code-reviewer';
  const model = 'auto/gpt-6.2-sol';
  writeFile(env.MAGPIE_LIBRARY_JSON, JSON.stringify({ subagents: [{ name, model, prompt: '独立审查正文' }] }));
  writeFile(path.join(env.CODEX_HOME, 'agents', `${name}.toml`), `model = "${model}"`);
  const spec = path.join(root, 'spec.md');
  writeFile(spec, '## Scope\n- `a.js`');
  const result = runNode(WORKER, ['run', '--agent', name, '--work-dir', root, '--spec-file', spec, '--dry-run'], { env });
  assert.equal(result.status, 0, result.stdout);
  const worker = JSON.parse(result.stdout).workers[0];
  assert.equal(worker.agent_preset.developer_instructions, '独立审查正文');
  assert.equal(worker.logical_sandbox, 'read-only');
});

test('命令行通道将角色正文与原始规格一起传入标准输入', (context) => {
  const root = makeTempDir('mhk-role-');
  context.after(() => rmTempDir(root));
  const codexHome = path.join(root, 'codex');
  const spec = path.join(root, 'spec.md');
  writeFile(spec, '原始规格');
  writeFile(path.join(codexHome, 'agents/file-searcher.toml'), 'model = "luna"\ndeveloper_instructions = "探查角色正文"\n');
  const mockBin = createMockCodexBin(root, `
    import fs from 'node:fs';
    fs.writeFileSync('received.txt', fs.readFileSync(0));
  `);
  const result = runNode(WORKER, ['research', '--work-dir', root, '--spec-file', spec, '--raw-spec',
    '--agent', 'file-searcher', '--channel', 'exec', '--codex-bin', mockBin], { env: { GEMPIE_HOME: path.join(root, 'control'), CODEX_HOME: codexHome } });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(fs.readFileSync(path.join(root, 'received.txt'), 'utf8'), '探查角色正文\n\n原始规格');
  const automatic = runNode(WORKER, ['research', '--work-dir', root, '--spec-file', spec,
    '--channel', 'exec', '--codex-bin', mockBin], { env: { GEMPIE_HOME: path.join(root, 'control'), CODEX_HOME: codexHome } });
  assert.equal(automatic.status, 0, automatic.stdout);
  assert.match(fs.readFileSync(path.join(root, 'received.txt'), 'utf8'), /^探查角色正文\n\n\[工作目录: [\s\S]*原始规格$/);
});

function buildInlineWsAppServerScript({ probeFile = '', recordFile = '', replyText = 'ok', exitAfterTurn = true } = {}) {
  return `
    const http = require('node:http');
    const crypto = require('node:crypto');
    const fs = require('node:fs');
    const probeFile = ${JSON.stringify(probeFile)};
    const recordFile = ${JSON.stringify(recordFile)};
    const replyText = ${JSON.stringify(replyText)};
    const exitAfterTurn = ${JSON.stringify(exitAfterTurn)};
    if (probeFile) fs.appendFileSync(probeFile, '1\\n');
    const sendText = (socket, obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    const server = http.createServer();
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
      let buf = Buffer.alloc(0);
      let threadStart = null;
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = Boolean(buf[1] & 0x80);
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) return;
          const raw = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
          if (masked) {
            const mask = buf.subarray(offset, offset + 4);
            for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3];
          }
          buf = buf.subarray(offset + maskLen + len);
          if (opcode === 0x08) { socket.end(); return; }
          if (opcode !== 0x01) continue;
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.method === 'initialize') {
            sendText(socket, { jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'thread/start') {
            threadStart = msg.params;
            sendText(socket, { jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-test-1' } } });
          } else if (msg.method === 'turn/start') {
            if (recordFile) fs.appendFileSync(recordFile, JSON.stringify({ threadStart, turnStart: msg.params }) + '\\n');
            sendText(socket, { jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
            sendText(socket, { jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-test-1', turn: { id: 'turn-1' } } });
            sendText(socket, { jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-test-1', item: { id: 'msg-1', type: 'agentMessage', text: replyText } } });
            sendText(socket, { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-test-1', turn: { id: 'turn-1', status: 'completed', items: [] } } });
            if (exitAfterTurn) setTimeout(() => process.exit(0), 50).unref();
          }
        }
      });
    });
    server.listen(Number(new URL(process.argv.at(-1)).port), '127.0.0.1');
    setTimeout(() => process.exit(0), 5000).unref();
  `;
}

test('应用服务器通道通过原生 WebSocket 传入角色正文与 ephemeral', (context) => {
  const root = makeTempDir('mhk-app-role-');
  context.after(() => rmTempDir(root));
  const codexHome = path.join(root, 'codex');
  writeFile(path.join(codexHome, 'agents/file-searcher.toml'), 'model = "luna"\n');
  writeFile(path.join(codexHome, 'agents/file-searcher.md'), '---\nmodel: luna\n---\n探查角色正文');
  writeFile(path.join(root, 'spec.md'), '探查规格');
  const recordFile = path.join(root, 'received.jsonl');
  writeFile(path.join(root, 'app-server'), buildInlineWsAppServerScript({ recordFile, replyText: 'app-role-ok' }));
  writeFile(path.join(root, 'exec'), 'process.exit(99);');
  const result = runNode(WORKER, ['research', '--work-dir', root, '--spec-file', 'spec.md',
    '--channel', 'app-server', '--codex-bin', process.execPath], {
    cwd: root, env: { GEMPIE_HOME: path.join(root, 'control'), CODEX_HOME: codexHome },
  });
  assert.equal(result.status, 0, result.stdout);
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8').trim());
  assert.equal(record.threadStart.developerInstructions, '探查角色正文');
  assert.equal(record.threadStart.ephemeral, true);
  assert.equal(record.threadStart.approvalPolicy, 'never');
  assert.equal(record.turnStart.effort, 'max');
  assert.match(record.turnStart.input[0].text, /探查规格/);
});

test('隔离副本直接原地写入不影响工作区，回写检测并发变更', (context) => {
  const root = makeTempDir('mhk-copy-');
  const target = path.join(root, 'file.js');
  writeFile(target, 'original');
  const overlay = createHardlinkOverlay(root, ['file.js']);
  context.after(() => {
    overlay.cleanup();
    rmTempDir(root);
  });
  fs.writeFileSync(path.join(overlay.overlayDir, 'file.js'), 'staged');
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  fs.writeFileSync(target, 'concurrent');
  assert.throws(() => commitHardlinkOverlay(root, overlay, ['file.js']), /OVERLAY_CAS_CONFLICT/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent');
});

test('codex-worker: Luna 模型强制锁定 max 思考强度与 --dry-run 契约', () => {
  const root = makeTempDir('mhk-wc-');
  const home = path.join(root, 'harness');
  const codexHome = path.join(root, 'codex');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.2-sol"\nmodel_reasoning_effort = "medium"\n');
    writeFile(path.join(codexHome, 'agents', 'file-searcher.toml'), 'model = "auto/gpt-6.1-terra"\n');
    writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
    writeFile(path.join(ws, 'spec.md'), '# Spec\n\n## Scope\n- `a.js`\n');

    const res = runNode(WORKER, [
      'research', '--work-dir', ws, '--spec-file', path.join(ws, 'spec.md'),
      '--model', 'auto/gpt-6-luna', '--reasoning-effort', 'medium', '--dry-run',
    ], { env: { GEMPIE_HOME: home, CODEX_HOME: codexHome } });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const data = JSON.parse(res.stdout);
    assert.equal(data.workers[0].effective_effort, 'max');
    assert.equal(data.workers[0].luna_forced_max, true);
  } finally {
    rmTempDir(root);
  }
});

test('codex-worker: mock CLI 看门狗超时退出码 124 与空跑记录遥测', () => {
  const root = makeTempDir('mhk-wexec-');
  const home = path.join(root, 'harness');
  const codexHome = path.join(root, 'codex');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.2-sol"\n');
    writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
    writeFile(path.join(ws, 'spec.md'), '# Spec\n\n## Scope\n- `a.js`\n');
    const mockBin = createMockCodexBin(root, 'setTimeout(() => process.exit(0), 5000);\n');

    const res = runNode(WORKER, [
      'run', '--work-dir', ws, '--spec-file', path.join(ws, 'spec.md'),
      '--channel', 'exec', '--codex-bin', mockBin, '--timeout', '1', '--quiet',
    ], { env: { GEMPIE_HOME: home, CODEX_HOME: codexHome } });
    assert.equal(res.status, 124);
  } finally {
    rmTempDir(root);
  }
});

test('pre-judge-check: 异步并发语法与硬编码密钥拦截', async () => {
  const root = makeTempDir('mhk-pjc-');
  try {
    writeFile(path.join(root, 'bad.mjs'), `const k = "sk-${'a'.repeat(25)}";\n`);
    writeFile(path.join(root, 'broken.mjs'), 'const x = ;\n');
    const res = await runPreJudgeChecksAsync({
      workspace: root,
      requireVerifyLog: false,
      inspectSnapshot: {
        scope_violations: [],
        changes_since_baseline: { added: ['bad.mjs', 'broken.mjs'], modified: [], deleted: [], leaked_harness_files: [] },
      },
    });
    assert.equal(res.ok, false);
    const codes = new Set(res.blocking_issues.map((i) => i.code));
    assert.ok(codes.has('HARDCODED_SECRET'));
    assert.ok(codes.has('SYNTAX_ERROR'));
  } finally {
    rmTempDir(root);
  }
});

test('故障注入：无 go.mod 时 gofmt 非零退出仍阻断预检', (context) => {
  const root = makeTempDir('mhk-gofmt-');
  context.after(() => rmTempDir(root));
  writeFile(path.join(root, 'broken.go'), 'package main\nfunc broken(\n');
  const bin = path.join(root, process.platform === 'win32' ? 'gofmt.exe' : 'gofmt');
  fs.copyFileSync(process.execPath, bin);
  const child = runNode('--input-type=module', ['-e', `
    import { runPreJudgeChecksAsync } from './scripts/pre-judge-check.mjs';
    process.env.PATH = process.argv[1];
    const result = await runPreJudgeChecksAsync({
      workspace: process.argv[1], requireVerifyLog: false,
      inspectSnapshot: { added_files: ['broken.go'] },
    });
    console.log(JSON.stringify(result));
  `, root]);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.ok, false);
  assert.match(result.blocking_issues.find(issue => issue.code === 'GOFMT_FAILED')?.message, /gofmt 检查失败: .+/);
});

test('预取在读取前检查剩余字节和文件数量', (context) => {
  const root = makeTempDir('mhk-budget-');
  context.after(() => rmTempDir(root));
  writeFile(path.join(root, 'first.js'), '123');
  writeFile(path.join(root, 'second.js'), '456');
  const reads = context.mock.method(fs, 'readFileSync');
  for (const options of [{ maxTotalBytes: 5 }, { maxFiles: 1 }]) {
    assert.equal(buildScopePrefetchContext(root, ['first.js', 'second.js'], options), '');
  }
  assert.deepEqual(reads.mock.calls.map(call => path.basename(call.arguments[0])), ['first.js', 'first.js']);
});

test('Scope 预取跳过敏感文件，避免把 .env 原文注入 Worker Prompt', (context) => {
  const root = makeTempDir('mhk-prefetch-sensitive-');
  context.after(() => rmTempDir(root));
  writeFile(path.join(root, '.env'), 'API_KEY=super-secret\n');
  writeFile(path.join(root, 'safe.js'), 'export const value = 1;\n');
  const prefetched = buildScopePrefetchContext(root, ['.env', 'safe.js']);
  assert.doesNotMatch(prefetched, /super-secret|\.env/);
  assert.match(prefetched, /path="safe\.js" status="existing"/);
});

test('CLI 布尔参数的显式 false 解析为 false，不触发真值误判', () => {
  const { flags } = parseCliArgs(['node', 'codex-worker', 'gate', '--no-verify=false', '--auto-archive=true'], {
    booleanFlags: new Set(['no-verify', 'auto-archive']),
  });
  assert.equal(flags['no-verify'], false);
  assert.equal(flags['auto-archive'], true);
});

test('Scope 上下文预取在安全边界内内联源码并在并行干跑注入，分级超时按角色生效', (context) => {
  const root = makeTempDir('mhk-prefetch-');
  const outside = makeTempDir('mhk-outside-');
  const controlDir = path.join(root, 'control');
  const codexHome = path.join(root, 'codex');
  context.after(() => {
    rmTempDir(root);
    rmTempDir(outside);
  });

  writeFile(path.join(root, 'target.js'), 'export const v = 1;\n');
  writeFile(path.join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
  writeFile(path.join(root, 'huge.js'), 'x'.repeat(50 * 1024));
  writeFile(path.join(outside, 'secret.txt'), 'top-secret');
  let symlinkCreated = false;
  try { fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'), 'file'); symlinkCreated = true; } catch {}

  const prefetched = buildScopePrefetchContext(root, ['target.js', 'newfile.js']);
  assert.match(prefetched, /<scope_files>/);
  assert.match(prefetched, /path="target\.js" status="existing"/);
  assert.match(prefetched, /path="newfile\.js" status="new"/);
  assert.equal(buildScopePrefetchContext(root, ['bin.dat']), '');
  assert.equal(buildScopePrefetchContext(root, ['huge.js']), '');
  const bigLines = Array.from({ length: 1200 }, (_, i) => `export const lineValue${i + 1} = "${'x'.repeat(40)}";`).join('\n');
  writeFile(path.join(root, 'big-anchored.js'), bigLines);
  const excerpted = buildScopePrefetchContext(root, ['big-anchored.js'], { specText: '修改 `lineValue600`（L600）处的取值。' });
  assert.match(excerpted, /status="excerpt"/);
  assert.match(excerpted, /lines="\d+-\d+\/1200"/);
  assert.match(excerpted, /600: export const lineValue600/);
  assert.ok(Buffer.byteLength(excerpted, 'utf8') <= 50 * 1024);
  assert.equal(buildScopePrefetchContext(root, ['big-anchored.js'], { specText: '修改不存在的符号 `NoSuchThingXYZ`' }), '');
  assert.equal(buildScopePrefetchContext(root, ['*.js']), '');
  assert.equal(buildScopePrefetchContext(root, ['../secret.txt']), '');
  if (symlinkCreated) assert.equal(buildScopePrefetchContext(root, ['link.txt']), '');

  writeFile(path.join(codexHome, 'agents', 'fast-coder.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'dev-worker.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'file-searcher.toml'), 'model = "auto/gpt-6.1-terra"\n');
  writeFile(path.join(codexHome, 'agents', 'code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  const spec = path.join(root, 'spec.md');
  writeFile(spec, '## Scope\n- `target.js`\n\n修改常量为 42\n');
  const env = { GEMPIE_HOME: controlDir, CODEX_HOME: codexHome };

  const dry = JSON.parse(runNode(WORKER, ['parallel', '--work-dir', root, '--agent', 'fast-coder', '--spec-file', spec, '--dry-run'], { env }).stdout);
  assert.match(dry.workers[0].prompt_input, /<scope_files>[\s\S]*export const v = 1;/);
  assert.equal(dry.workers[0].timeout_sec, 360);

  const devDry = JSON.parse(runNode(WORKER, ['parallel', '--work-dir', root, '--agent', 'dev-worker', '--spec-file', spec, '--dry-run'], { env }).stdout);
  assert.equal(devDry.workers[0].timeout_sec, 600);

  const resDry = JSON.parse(runNode(WORKER, ['research', '--work-dir', root, '--spec-file', spec, '--dry-run'], { env }).stdout);
  assert.equal(resDry.workers[0].timeout_sec, 240);
  assert.doesNotMatch(resDry.workers[0].prompt_input, /<scope_files>/);

  const overrideDry = JSON.parse(runNode(WORKER, ['parallel', '--work-dir', root, '--agent', 'fast-coder', '--spec-file', spec, '--timeout', '120', '--dry-run'], { env }).stdout);
  assert.equal(overrideDry.workers[0].timeout_sec, 120);

  assert.equal(resolveWorkerTimeoutSec({ agentName: 'file-searcher' }), 240);
  assert.equal(resolveWorkerTimeoutSec({ agentName: 'code-reviewer', fastJudge: true }), 240);
  assert.equal(resolveWorkerTimeoutSec({ agentName: 'fast-coder' }), 360);
  assert.equal(resolveWorkerTimeoutSec({ agentName: 'dev-worker' }), 600);
  assert.equal(resolveWorkerTimeoutSec({ agentName: 'code-reviewer', fastJudge: false }), 600);
  assert.equal(resolveWorkerTimeoutSec({ explicitTimeoutSec: 45, agentName: 'fast-coder' }), 45);
});

test('selectExecutionChannel 全部收敛为原生 Codex 通道，buildCodexArgs 隔离 --remote 参数', (context) => {
  const root = makeTempDir('mhk-chan-');
  context.after(() => rmTempDir(root));

  assert.equal(selectExecutionChannel({ channel: 'auto' }), 'app-server');
  assert.equal(selectExecutionChannel({ channel: 'auto', codexInfo: { is_override: false } }), 'app-server');
  assert.equal(selectExecutionChannel({ channel: 'auto', codexInfo: { is_override: true } }), 'exec');
  assert.equal(selectExecutionChannel({ channel: 'app-server', codexInfo: { is_override: true } }), 'app-server');
  assert.equal(selectExecutionChannel({ channel: 'exec' }), 'exec');
  assert.throws(() => selectExecutionChannel({ channel: 'http' }), { workflowCode: 'INVALID_CHANNEL' });

  const remoteArgs = buildCodexArgs({
    workDir: root,
    sandbox: 'workspace-write',
    requireGit: false,
    model: 'auto/gpt-6.3-astra',
    effortForCli: 'medium',
    subagentEffortForCli: 'medium',
    enableSubagentLimits: true,
    serviceTierForCli: 'priority',
    ephemeral: true,
    summaryFile: path.join(root, 's.md'),
    remoteWsUrl: 'ws://127.0.0.1:43210',
    ignoreUserConfig: true,
  });
  assert.ok(remoteArgs.includes('--remote'));
  assert.ok(!remoteArgs.includes('--cd'));
  assert.ok(!remoteArgs.includes('--sandbox'));
  assert.ok(!remoteArgs.includes('--ephemeral'));
  assert.ok(!remoteArgs.includes('--skip-git-repo-check'));
  assert.ok(!remoteArgs.includes('--ignore-user-config'));
  assert.ok(!remoteArgs.some((a) => /service_tier|agents\.max_depth/.test(a)));

  const localArgs = buildCodexArgs({
    workDir: root,
    sandbox: 'workspace-write',
    requireGit: true,
    model: 'auto/gpt-6.3-astra',
    effortForCli: 'medium',
    summaryFile: path.join(root, 's.md'),
  });
  assert.ok(localArgs.includes('--cd'));
  assert.ok(localArgs.includes('--sandbox'));
  assert.ok(localArgs.includes('--ephemeral'));
  assert.ok(!localArgs.includes('--skip-git-repo-check'));
  const skippedGitArgs = buildCodexArgs({
    workDir: root,
    sandbox: 'workspace-write',
    requireGit: false,
    summaryFile: path.join(root, 's.md'),
  });
  assert.ok(skippedGitArgs.includes('--skip-git-repo-check'));
});

test('executeWorkerPool 缺少 codexBin 显式报错，且 app-server 失败时优雅降级 exec 并隔离遥测', async (context) => {
  const root = makeTempDir('mhk-cli-fallback-');
  const target = path.join(root, 'target.js');
  const controlDir = path.join(root, 'control');
  const prodTelemetry = path.join(os.homedir(), '.gempie', 'runtime', 'logs', 'telemetry.jsonl');
  const prodBefore = fs.existsSync(prodTelemetry) ? crypto.createHash('sha256').update(fs.readFileSync(prodTelemetry)).digest('hex') : null;
  const prevGempieHome = process.env.GEMPIE_HOME;
  process.env.GEMPIE_HOME = controlDir;
  writeFile(target, 'before\n');

  const cliMarker = path.join(root, 'cli-runs.txt');
  const appMarker = path.join(root, 'app-runs.txt');
  const mockBin = createMockCodexBin(root, `
    import fs from 'node:fs';
    import path from 'node:path';
    if (process.argv.includes('app-server')) {
      fs.appendFileSync(${JSON.stringify(appMarker)}, '1\\n');
      process.exit(1);
    }
    fs.appendFileSync(${JSON.stringify(cliMarker)}, '1\\n');
    const outIdx = process.argv.indexOf('--output-last-message');
    const summaryPath = outIdx >= 0 ? process.argv[outIdx + 1] : '';
    fs.writeFileSync(path.join(process.cwd(), 'target.js'), 'after-cli-fallback\\n');
    if (summaryPath) fs.writeFileSync(summaryPath, 'fallback ok');
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fallback ok' } }));
  `);
  context.after(() => {
    if (prevGempieHome === undefined) delete process.env.GEMPIE_HOME;
    else process.env.GEMPIE_HOME = prevGempieHome;
    rmTempDir(root);
  });

  const baseWorker = {
    id: 'W1',
    label: 'W1',
    deps: [],
    agent_preset: { name: 'fast-coder', developer_instructions: '修复' },
    effective_model: 'auto/gpt-6.3-astra',
    model_for_cli: 'auto/gpt-6.3-astra',
    effective_effort: 'medium',
    effective_subagent_effort: 'medium',
    service_tier: '',
    logical_sandbox: 'workspace-write',
    sandbox: 'workspace-write',
    scope_entries: ['target.js'],
    prompt_input: '修改 target.js',
    spec_file: path.join(root, 'spec.md'),
    attempt_summary_file: path.join(root, 'summary.md'),
    attempt_run_log_file: path.join(root, 'run.log'),
    require_git: false,
    ephemeral: true,
    no_subagents: true,
    channel: 'auto',
  };

  await assert.rejects(
    () => executeWorkerPool({ workers: [baseWorker], workDir: root, codexBin: null, quiet: true }),
    { workflowCode: 'CODEX_BINARY_NOT_FOUND' }
  );

  const out = await executeWorkerPool({
    workers: [baseWorker],
    workDir: root,
    maxConcurrent: 2,
    channel: 'auto',
    codexBin: { bin: mockBin, is_override: false },
    codexHome: path.join(root, '.codex'),
    quiet: true,
  });

  assert.equal(fs.readFileSync(appMarker, 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(fs.readFileSync(cliMarker, 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(out.results[0].exit_code, 0);
  assert.equal(out.results[0].channel, 'exec');
  assert.equal(fs.readFileSync(target, 'utf8'), 'after-cli-fallback\n');
  assert.equal(fs.existsSync(path.join(controlDir, 'runtime', 'logs', 'telemetry.jsonl')), true);
  const prodAfter = fs.existsSync(prodTelemetry) ? crypto.createHash('sha256').update(fs.readFileSync(prodTelemetry)).digest('hex') : null;
  assert.equal(prodAfter, prodBefore);
});

test('auto 模式下只读角色直连原生 app-server 守护池并在握手失败时降级 CLI', async (context) => {
  const root = makeTempDir('mhk-ro-native-');
  const controlDir = path.join(root, 'control');
  const prevGempieHome = process.env.GEMPIE_HOME;
  process.env.GEMPIE_HOME = controlDir;
  const execMarker = path.join(root, 'exec-ro-runs.txt');
  const appMarker = path.join(root, 'app-ro-runs.txt');
  const mockBin = createMockCodexBin(root, `
    import fs from 'node:fs';
    const isApp = process.argv.includes('app-server');
    fs.appendFileSync(isApp ? ${JSON.stringify(appMarker)} : ${JSON.stringify(execMarker)}, '1\\n');
    if (isApp) process.exit(1);
    const outIdx = process.argv.indexOf('--output-last-message');
    if (outIdx >= 0) fs.writeFileSync(process.argv[outIdx + 1], 'cli-ro-ok');
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'cli-ro-ok' } }));
  `);
  context.after(() => {
    if (prevGempieHome === undefined) delete process.env.GEMPIE_HOME;
    else process.env.GEMPIE_HOME = prevGempieHome;
    rmTempDir(root);
  });

  const makeWorker = (channel) => ({
    id: 'R1', label: 'R1', deps: [],
    agent_preset: { name: 'file-searcher', developer_instructions: '探查' },
    effective_model: 'auto/gpt-6.1-terra', model_for_cli: 'auto/gpt-6.1-terra',
    effective_effort: 'medium', effective_subagent_effort: 'medium', service_tier: '',
    logical_sandbox: 'read-only', sandbox: 'read-only', scope_entries: [],
    prompt_input: '探查', spec_file: path.join(root, 'spec.md'),
    attempt_summary_file: path.join(root, 'summary.md'), attempt_run_log_file: path.join(root, 'run.log'),
    require_git: false, ephemeral: true, no_subagents: true, channel,
  });

  const autoOut = await executeWorkerPool({
    workers: [makeWorker('auto')],
    workDir: root, maxConcurrent: 1, channel: 'auto',
    codexBin: { bin: mockBin, is_override: false }, codexHome: path.join(root, '.codex'),
    quiet: true, actionName: 'research',
  });
  assert.equal(autoOut.results[0].exit_code, 0);
  assert.equal(autoOut.results[0].channel, 'exec');
  assert.equal(fs.readFileSync(appMarker, 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(fs.readFileSync(execMarker, 'utf8').trim().split(/\r?\n/).length, 1);

  const appRoot = makeTempDir('mhk-ro-app-');
  const appProbeMarker = path.join(appRoot, 'probe.txt');
  const appExecMarker = path.join(appRoot, 'exec.txt');
  writeFile(path.join(appRoot, 'app-server'), buildInlineWsAppServerScript({
    probeFile: appProbeMarker,
    recordFile: appExecMarker,
    replyText: 'app-server-ro-ok',
  }));
  writeFile(path.join(appRoot, 'exec'), 'process.exit(99);');
  const appOut = await executeWorkerPool({
    workers: [{ ...makeWorker('auto'), attempt_summary_file: path.join(appRoot, 's.md'), attempt_run_log_file: path.join(appRoot, 'r.log') }],
    workDir: appRoot, maxConcurrent: 1, channel: 'auto',
    codexBin: { bin: process.execPath, is_override: false }, codexHome: path.join(root, '.codex'),
    quiet: true, actionName: 'research',
  });
  try {
    assert.equal(appOut.results[0].exit_code, 0);
    assert.equal(appOut.results[0].channel, 'app-server');
    assert.equal(fs.readFileSync(appProbeMarker, 'utf8').trim().split(/\r?\n/).length, 1);
    assert.equal(fs.readFileSync(appExecMarker, 'utf8').trim().split(/\r?\n/).length, 1);
    assert.equal(JSON.parse(fs.readFileSync(appExecMarker, 'utf8').trim()).threadStart.ephemeral, true);
    assert.equal(fs.readFileSync(path.join(appRoot, 's.md'), 'utf8'), 'app-server-ro-ok');
  } finally {
    rmTempDir(appRoot);
  }
});

test('流式执行收到信号终止且退出码为空时返回失败', async (context) => {
  const root = makeTempDir('gempie-signal-');
  context.after(() => rmTempDir(root));
  // Windows 下子进程被 kill 通常返回非零退出码而非 null，通过局部 spawnFn 注入信号终止的 close(null, 'SIGTERM') 故障边界。
  const spawnWithNullSignalClose = (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    const origEmit = child.emit.bind(child);
    child.emit = (event, ...evArgs) => (event === 'close' ? origEmit(event, null, 'SIGTERM') : origEmit(event, ...evArgs));
    return child;
  };
  const result = await runCodexStreaming(process.execPath, ['-e', 'process.exit(0)'], {
    cwd: root, input: '', runLogFile: path.join(root, 'worker.log'), spawnFn: spawnWithNullSignalClose,
  });
  assert.equal(result.exit_code, 1);
  assert.equal(result.timed_out, false);
  assert.equal(result.stalled, false);
});

test('buildChildEnvWithManagedBin 自动注入 GOCACHE，runCodexStreaming 区分通道并合并并行工具耗时', async (context) => {
  const root = makeTempDir('mhk-env-stream-');
  context.after(() => rmTempDir(root));
  const injected = buildChildEnvWithManagedBin({ PATH: process.env.PATH || '' }, path.join(root, 'control'));
  assert.ok(injected.GOCACHE);
  const preserved = buildChildEnvWithManagedBin({ GOCACHE: 'D:\\custom-gocache' }, path.join(root, 'control'));
  assert.equal(preserved.GOCACHE, 'D:\\custom-gocache');

  const ticks = [0, 0, 60, 100, 260, 300, 440, 440];
  let tickIdx = 0;
  const mockBin = createMockCodexBin(root, `
    const emit = (obj) => console.log(JSON.stringify(obj));
    emit({ type: 'turn.started' });
    emit({ type: 'item.started', item: { id: 't1', type: 'command_execution' } });
    emit({ type: 'item.started', item: { id: 't2', type: 'command_execution' } });
    emit({ type: 'item.completed', item: { id: 't1', type: 'command_execution', command: 'go test ./...', exit_code: 0 } });
    emit({ type: 'item.completed', item: { id: 't2', type: 'command_execution', command: 'Get-Content app.js' } });
    emit({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 100 } });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
  `);
  const appRes = await runCodexStreaming(mockBin, [], {
    cwd: root, input: '<<<FILE_START path="app.js" status="existing">>>', runLogFile: path.join(root, 'stream-app.log'), quiet: true, channel: 'app-server',
    timeoutSec: 0, stallTimeoutSec: 0, ttftTimeoutSec: 0, nowFn: () => ticks[Math.min(tickIdx++, ticks.length - 1)],
  });
  assert.equal(appRes.exit_code, 0);
  assert.equal(appRes.channel, 'app-server');
  assert.equal(appRes.duration_ms, 440);
  assert.equal(appRes.diagnostics.tool_duration_ms, 240);
  assert.equal(appRes.diagnostics.verification_commands, 1);
  assert.equal(appRes.diagnostics.full_reads_after_test, 1);
  assert.equal(appRes.diagnostics.duplicate_full_reads, 1);
  assert.equal(appRes.telemetry.rate_duration_ms, 200);
  assert.equal(appRes.telemetry.output_tokens_per_sec, 500);
  const execRes = await runCodexStreaming(mockBin, [], {
    cwd: root, input: 'hi', runLogFile: path.join(root, 'stream-exec.log'), quiet: true, channel: 'exec',
  });
  assert.equal(execRes.channel, 'exec');
});

test('exec 通道识别 stderr 429，单次通知限流并返回 75', async (context) => {
  const root = makeTempDir('mhk-exec-quota-');
  context.after(() => rmTempDir(root));
  const mockBin = createMockCodexBin(root, `
    process.stderr.write('429 Too many requests\\n');
    process.exit(0);
  `);
  let notifications = 0;
  const result = await runCodexStreaming(mockBin, [], {
    cwd: root,
    input: '',
    runLogFile: path.join(root, 'quota.log'),
    quiet: true,
    onRateLimit: () => { notifications++; },
  });
  assert.equal(result.exit_code, 75);
  assert.equal(result.rate_limit_notified, true);
  assert.equal(notifications, 1);
});

test('exec 通道成功完成后 stderr 的 429 重试提示不应改判为限流失败', async (context) => {
  const root = makeTempDir('mhk-exec-quota-success-');
  context.after(() => rmTempDir(root));
  const mockBin = createMockCodexBin(root, `
    process.stderr.write('stream warning: 429 Too many requests; retrying ' + String.fromCharCode(10));
    console.log(JSON.stringify({ type: 'turn.started' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '完成' } }));
    console.log(JSON.stringify({ type: 'turn.completed', status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } }));
    process.exit(0);
  `);
  let notifications = 0;
  const result = await runCodexStreaming(mockBin, [], {
    cwd: root,
    input: '',
    runLogFile: path.join(root, 'quota-success.log'),
    quiet: true,
    onRateLimit: () => { notifications++; },
  });
  assert.equal(result.exit_code, 0);
  assert.equal(result.rate_limit_notified, false);
  assert.equal(notifications, 0);
});

test('exec 通道只有明确成功完成事件时才忽略 stderr 429', async (context) => {
  const root = makeTempDir('mhk-exec-quota-events-');
  context.after(() => rmTempDir(root));
  for (const [label, event] of [
    ['thread-started', { type: 'thread.started' }],
    ['turn-failed', { type: 'turn.failed', error: { code: 429 } }],
    ['turn-completed-failed', { type: 'turn.completed', status: 'failed' }],
  ]) {
    const mockBin = createMockCodexBin(root, `
      process.stderr.write('429 Too many requests\\n');
      console.log(JSON.stringify(${JSON.stringify(event)}));
      process.exit(0);
    `);
    const result = await runCodexStreaming(mockBin, [], {
      cwd: root, input: '', runLogFile: path.join(root, `${label}.log`), quiet: true,
    });
    assert.equal(result.exit_code, 75, label);
    assert.equal(result.rate_limit_notified, true, label);
  }
});

test('gate 运行验证前写入本轮 inspect 快照，供 run-verify 自动收窄 changed-files', () => {
  const root = makeTempDir('mhk-verify-inspect-');
  try {
    const controlDir = path.join(root, 'control');
    const ws = path.join(root, 'ws');
    const env = { GEMPIE_HOME: controlDir };
    writeFile(path.join(ws, 'app.js'), 'export const value = 1;\n');
    writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'verify-inspect', scripts: { test: 'node -e "process.exit(0)"' } }));
    const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--scope', 'app.js'], { env }).stdout);
    runNode(HANDOFF, ['status', '--task', init.task_id, '--phase', 'EXEC'], { env });
    writeFile(path.join(ws, 'app.js'), 'export const value = 2;\n');
    const gate = runNode(WORKER, ['gate', '--task', init.task_id, '--no-judge'], { env });
    assert.equal(gate.status, 0, gate.stdout || gate.stderr);
    const state = JSON.parse(fs.readFileSync(init.state_path, 'utf8'));
    const inspectPath = path.join(controlDir, 'runtime', 'logs', `${init.task_id}-attempt-${state.attempt}-inspect.json`);
    assert.equal(fs.existsSync(inspectPath), true);
    const inspect = JSON.parse(fs.readFileSync(inspectPath, 'utf8'));
    assert.ok(inspect.changes_since_baseline.modified.includes('app.js'));
  } finally {
    rmTempDir(root);
  }
});

test('precheck 缺少验证日志时给出可执行的 --task 命令，不再提示不存在的 --out', () => {
  const root = makeTempDir('mhk-precheck-hint-');
  try {
    const ws = path.join(root, 'ws');
    const env = { GEMPIE_HOME: path.join(root, 'control') };
    writeFile(path.join(ws, 'app.js'), 'export const value = 1;\n');
    const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--scope', 'app.js'], { env }).stdout);
    runNode(HANDOFF, ['status', '--task', init.task_id, '--phase', 'EXEC'], { env });
    const precheck = runNode(WORKER, ['precheck', '--task', init.task_id], { env });
    assert.equal(precheck.status, 2);
    const output = JSON.parse(precheck.stdout);
    const issue = output.blocking_issues.find((item) => item.code === 'MISSING_VERIFY_LOG');
    assert.ok(issue);
    assert.match(issue.hint, new RegExp(`--task ["']?${init.task_id}`));
    assert.doesNotMatch(issue.hint, /--out/);
  } finally {
    rmTempDir(root);
  }
});

test('exec 通道的无效 stderr 不刷新停滞时钟，且 watchdog 使用注入时钟', async (context) => {
  const root = makeTempDir('mhk-exec-stall-');
  context.after(() => rmTempDir(root));
  const mockBin = createMockCodexBin(root, `
    setInterval(() => process.stderr.write('unrelated noise\\n'), 20);
  `);
  let clock = 0;
  const result = await runCodexStreaming(mockBin, [], {
    cwd: root,
    input: '',
    runLogFile: path.join(root, 'stall.log'),
    quiet: true,
    timeoutSec: 0,
    stallTimeoutSec: 0.1,
    ttftTimeoutSec: 0.1,
    nowFn: () => { clock += 1000; return clock; },
  });
  assert.equal(result.exit_code, 126);
  assert.equal(result.stalled, true);
});

test('Slim Codex 配置实际转为 app-server/exec 的配置覆盖参数并传递 CODEX_HOME', async (context) => {
  const root = makeTempDir('mhk-slim-config-');
  isolateWorkerRuntime(context, root);
  const codexHome = path.join(root, 'codex');
  writeFile(path.join(codexHome, 'config.toml'), 'model_catalog_json = "catalog.json"\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:1234/v1"\n');
  const slimPath = ensureSlimCodexConfig(codexHome);
  const configArgs = collectSlimCodexArgs(slimPath);
  assert.ok(configArgs.includes('-c'));
  assert.ok(configArgs.some((value) => value.includes('model_providers.magpie.base_url')));
  assert.ok(configArgs.includes('analytics.enabled=false'));
  assert.ok(configArgs.includes('model_providers.magpie.requires_openai_auth=true'));
  assert.ok(!configArgs.includes('analytics.enabled="false"'));
  assert.ok(!configArgs.includes('model_providers.magpie.requires_openai_auth="true"'));
  const badBoolPath = path.join(root, 'bad-bool.toml');
  writeFile(badBoolPath, '[model_providers.magpie]\nrequires_openai_auth = "yes"\n');
  assert.throws(() => collectSlimCodexArgs(badBoolPath), /requires_openai_auth/);
  assert.equal(buildChildEnvWithManagedBin({ PATH: process.env.PATH || '' }, path.join(root, 'control')).CODEX_HOME, undefined);
  const childEnv = { ...process.env, CODEX_HOME: codexHome };
  assert.equal(buildChildEnvWithManagedBin(childEnv, path.join(root, 'control')).CODEX_HOME, codexHome);
  const args = buildCodexArgs({ workDir: root, sandbox: 'read-only', summaryFile: path.join(root, 'summary.md'), configArgs });
  const expectedCatalog = path.resolve(codexHome, 'catalog.json');
  assert.ok(args.includes(`model_catalog_json=${JSON.stringify(expectedCatalog)}`));
  const absCatalog = path.resolve(root, 'abs-catalog.json');
  const absCodexHome = path.join(root, 'codex-abs');
  writeFile(path.join(absCodexHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(absCatalog)}\n`);
  const absConfigArgs = collectSlimCodexArgs(ensureSlimCodexConfig(absCodexHome));
  assert.ok(absConfigArgs.includes(`model_catalog_json=${JSON.stringify(absCatalog)}`));
  const envMarker = path.join(root, 'codex-home.txt');
  const mockBin = createMockCodexBin(root, `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(envMarker)}, process.env.CODEX_HOME || '');
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
  `);
  const envResult = await runCodexStreaming(mockBin, [], {
    cwd: root,
    input: '',
    runLogFile: path.join(root, 'env.log'),
    quiet: true,
    codexHome,
  });
  assert.equal(envResult.exit_code, 0);
  assert.equal(fs.readFileSync(envMarker, 'utf8'), codexHome);
});

test('环境提示仅在非 raw-spec 注入，gate 派发异构裁判并校验缺失预设，stats 保留 output_tps', async (context) => {
  const root = makeTempDir('mhk-gate-stats-');
  const controlDir = path.join(root, 'control');
  const codexHome = path.join(root, '.codex');
  const ws = path.join(root, 'ws');
  let replyMode = 'pass';
  const capturedInputs = [];
  let hits = 0;
  const { codexBin } = await createMockAppServerCodexBin(context, root, ({ turnStart }) => {
    hits++;
    const text = turnStart?.input?.[0]?.text || '';
    capturedInputs.push(text);
    if (replyMode === 'incomplete') {
      return { text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5' };
    }
    if (replyMode === 'bad') {
      return { text: '独立裁判结论: IMPL_FIX\n需求贴合与 Scope 纯净度: 6/5' };
    }
    if (replyMode === 'arch') {
      return { text: '独立裁判结论: ARCH_MISMATCH\n需求贴合与 Scope 纯净度: 3/5\n边界与异常完备性: 4/5\n架构契约一致性: 3/5\n可运行证据完整度: 4/5' };
    }
    return { text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5\n边界与异常完备性: 5/5\n架构契约一致性: 5/5\n可运行证据完整度: 5/5' };
  });
  context.after(() => rmTempDir(root));
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'file-searcher.toml'), 'model = "auto/gpt-6.1-terra"\n');
  writeFile(path.join(codexHome, 'agents', 'code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(path.join(ws, 'view.tsx'), 'export const View = () => null;\n');
  const spec = path.join(ws, 'spec.md');
  writeFile(spec, '## Scope\n- `a.js`\n');
  writeFile(path.join(controlDir, 'runtime', 'logs', 'telemetry.jsonl'), JSON.stringify({
    timestamp: new Date().toISOString(),
    task_id: 't1', model: 'auto/gpt-6.2-sol', exit_code: 0, duration_ms: 1000, rate_duration_ms: 1000,
    usage: { uncached_input_tokens: 100, cached_input_tokens: 0, output_tokens: 50 },
  }) + '\n');

  const env = { GEMPIE_HOME: controlDir, CODEX_HOME: codexHome, CODEX_BIN: codexBin };
  const writeValidVerify = (taskId) => {
    const inspect = JSON.parse(runNode(HANDOFF, ['inspect', '--task', taskId], { env }).stdout);
    writeFile(inspect.task.verify_log_path, [
      `Attempt-ID: ${inspect.task.execution_token}`,
      `Workspace-SHA256: ${inspect.workspace_revision}`,
      '[VerifyGate] Contract: test',
      '--- [Test] node --test ---',
      'ExitCode: 0',
    ].join('\n'));
  };
  const initRes = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '测试默认裁判', '--scope', 'a.js'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', initRes.task_id, '--phase', 'EXEC'], { env });
  writeValidVerify(initRes.task_id);
  const { stdout: gateStdout } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', initRes.task_id, '--spec-file', spec, '--no-verify', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  const gateRes = JSON.parse(gateStdout);
  assert.equal(gateRes.ok, true, JSON.stringify(gateRes));
  assert.equal(gateRes.judge.total_workers, 1);
  assert.equal(gateRes.judge.results[0].model, 'auto/gpt-6.2-sol');
  assert.equal(gateRes.judge.results[0].spec_file, spec);

  const mixedInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '混合裁判路由', '--scope', 'a.js,view.tsx'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', mixedInit.task_id, '--phase', 'EXEC'], { env });
  writeValidVerify(mixedInit.task_id);
  const spec2 = path.join(root, 'spec2.md');
  writeFile(spec2, '## Scope\n- `view.tsx`\n');
  const { stdout: mixedOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--specs', `${spec},${spec2}`, '--no-verify', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  const mixedRes = JSON.parse(mixedOut);
  assert.equal(mixedRes.ok, true, JSON.stringify(mixedRes));
  assert.equal(mixedRes.judge.total_workers, 2);
  assert.deepEqual(mixedRes.judge.results.map((r) => r.subagent).sort(), ['code-reviewer', 'code-reviewer']);
  assert.deepEqual([...new Set(mixedRes.judge.results.map((r) => r.spec_file))].sort(), [spec, spec2].sort());

  const prevJudgePath = path.join(controlDir, 'runtime', 'logs', `${mixedInit.task_id}-attempt-0-prev-judge.md`);
  writeFile(prevJudgePath, [
    `[裁判角色: code-reviewer | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: BLOCKER_S1',
    '[/裁判节点]',
    `[裁判角色: code-reviewer | 规格: ${spec2}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: BLOCKER_S2',
    '[/裁判节点]',
  ].join('\n'));
  capturedInputs.length = 0;
  replyMode = 'incomplete';
  const { stdout: badIncOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--specs', `${spec},${spec2}`, '--no-verify', '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(badIncOut).judge.code, 'JUDGE_INCOMPLETE_VERDICT');
  replyMode = 'pass';
  capturedInputs.length = 0;
  const { stdout: twoSpecOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--specs', `${spec},${spec2}`, '--no-verify', '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  const twoSpecRes = JSON.parse(twoSpecOut);
  assert.equal(twoSpecRes.ok, true, JSON.stringify(twoSpecRes));
  assert.equal(twoSpecRes.judge.total_workers, 2);
  assert.ok(capturedInputs.some((t) => /BLOCKER_S1/.test(t) && !/BLOCKER_S2/.test(t)));
  assert.ok(capturedInputs.some((t) => /BLOCKER_S2/.test(t) && !/BLOCKER_S1/.test(t)));

  capturedInputs.length = 0;
  const { stdout: singleSpecOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--spec-file', spec2, '--no-verify', '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  const singleSpecRes = JSON.parse(singleSpecOut);
  assert.equal(singleSpecRes.ok, true);
  assert.equal(singleSpecRes.judge.total_workers, 1);
  assert.equal(singleSpecRes.judge.results[0].spec_file, spec2);
  assert.match(capturedInputs[0], /BLOCKER_S2/);
  assert.match(capturedInputs[0], /\[终端只读裁剪/);

  const spec3 = path.join(root, 'spec3.md');
  writeFile(spec3, '## Scope\n- `a.js`\n');
  const { stdout: zeroMatchOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--spec-file', spec3, '--no-verify', '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(zeroMatchOut).judge.code, 'NO_MATCHING_FAILED_REVIEWERS');

  const noReportInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '首次缺项不落盘', '--scope', 'a.js'], { env }).stdout);
  const noReportState = runNode(HANDOFF, ['status', '--task', noReportInit.task_id, '--phase', 'EXEC'], { env });
  writeValidVerify(noReportInit.task_id);
  const firstJudgePath = JSON.parse(noReportState.stdout).judge_report_path;
  replyMode = 'bad';
  const { stdout: badFirstOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', noReportInit.task_id, '--spec-file', spec, '--no-verify', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(badFirstOut).judge.code, 'JUDGE_FAILED');
  assert.equal(fs.existsSync(firstJudgePath), false);

  const preservedBytes = Buffer.from([
    `Workspace-SHA256: ${'a'.repeat(64)}`,
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: BLOCKER_DEFAULT',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'), 'utf8');
  fs.mkdirSync(path.dirname(firstJudgePath), { recursive: true });
  fs.writeFileSync(firstJudgePath, preservedBytes);
  let badPreserveErr = null;
  await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', noReportInit.task_id, '--spec-file', spec, '--no-verify', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => { badPreserveErr = e; });
  assert.equal(badPreserveErr?.code, 3);
  assert.equal(JSON.parse(badPreserveErr.stdout).judge.code, 'JUDGE_FAILED');
  assert.equal(Buffer.compare(fs.readFileSync(firstJudgePath), preservedBytes), 0);

  const fallbackInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '残缺当前报告回退历史', '--scope', 'a.js'], { env }).stdout);
  const fallbackState = JSON.parse(runNode(HANDOFF, ['status', '--task', fallbackInit.task_id, '--phase', 'EXEC'], { env }).stdout);
  writeValidVerify(fallbackInit.task_id);
  writeFile(path.join(controlDir, 'runtime', 'logs', `${fallbackInit.task_id}-attempt-0-complete-judge.md`), [
    `Workspace-SHA256: ${'b'.repeat(64)}`,
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: FALLBACK_COMPLETE_BLOCKER',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  writeFile(fallbackState.judge_report_path, [
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '[/裁判节点]',
    `[裁判角色: default | 规格: ${spec2}]`,
    '独立裁判结论: PASS',
    '[/裁判节点]',
  ].join('\n'));

  replyMode = 'pass';
  capturedInputs.length = 0;
  const { stdout: defOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', fallbackInit.task_id, '--spec-file', spec, '--no-auto-preset', '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  assert.equal(JSON.parse(defOut).ok, true);
  assert.match(capturedInputs.at(-1), /FALLBACK_COMPLETE_BLOCKER/);

  const ambigInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '歧义无标记历史', '--scope', 'a.js'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', ambigInit.task_id, '--phase', 'EXEC'], { env });
  writeValidVerify(ambigInit.task_id);
  writeFile(path.join(controlDir, 'runtime', 'logs', `${ambigInit.task_id}-attempt-0-untagged-judge.md`), [
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
  ].join('\n'));
  const hitsBeforeAmbig = hits;
  const { stdout: ambigOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', ambigInit.task_id, '--specs', `${spec},${spec2}`, '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => e);
  const dupExactInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '重复精确裁判历史', '--scope', 'a.js'], { env }).stdout);
  const dupExactState = JSON.parse(runNode(HANDOFF, ['status', '--task', dupExactInit.task_id, '--phase', 'EXEC'], { env }).stdout);
  writeValidVerify(dupExactInit.task_id);
  writeFile(dupExactState.judge_report_path, [
    `Workspace-SHA256: ${'c'.repeat(64)}`,
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '[/裁判节点]',
    `[裁判角色: DEFAULT | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 2/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  const { stdout: dupExactOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', dupExactInit.task_id, '--spec-file', spec, '--no-auto-preset', '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(dupExactOut).code, 'AMBIGUOUS_JUDGE_HISTORY');
  assert.equal(hits, hitsBeforeAmbig);

  const exactPassInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '精确PASS不回退无规格失败', '--scope', 'a.js'], { env }).stdout);
  const exactPassState = JSON.parse(runNode(HANDOFF, ['status', '--task', exactPassInit.task_id, '--phase', 'EXEC'], { env }).stdout);
  writeValidVerify(exactPassInit.task_id);
  writeFile(exactPassState.judge_report_path, [
    `Workspace-SHA256: ${'d'.repeat(64)}`,
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: PASS',
    '需求贴合与 Scope 纯净度: 5/5',
    '边界与异常完备性: 5/5',
    '架构契约一致性: 5/5',
    '可运行证据完整度: 5/5',
    '[/裁判节点]',
    '[裁判角色: default]',
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  const { stdout: exactPassOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', exactPassInit.task_id, '--spec-file', spec, '--no-auto-preset', '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(exactPassOut).code, 'NO_MATCHING_FAILED_REVIEWERS');
  assert.equal(hits, hitsBeforeAmbig);
  assert.equal(JSON.parse(ambigOut).code, 'AMBIGUOUS_JUDGE_HISTORY');
  assert.equal(hits, hitsBeforeAmbig);

  const untaggedLegacySec = splitJudgeReviewerSections([
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  assert.equal(untaggedLegacySec.valid, true);
  assert.equal(untaggedLegacySec.hasTags, false);

  const inconsistentTaggedSec = splitJudgeReviewerSections([
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: PASS',
    '需求贴合与 Scope 纯净度: 5/5',
    '边界与异常完备性: 5/5',
    '架构契约一致性: 5/5',
    '可运行证据完整度: 5/5',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  assert.equal(inconsistentTaggedSec.valid, false);

  const bodyMetadataSec = splitJudgeReviewerSections([
    'Attempt-ID: top-level-attempt',
    'Workspace-SHA256: top-level-workspace',
    '[裁判角色: default]',
    'Attempt-ID: 正文中的引用必须保留',
    '独立裁判结论: PASS',
    '需求贴合与 Scope 纯净度: 5/5',
    '边界与异常完备性: 5/5',
    '架构契约一致性: 5/5',
    '可运行证据完整度: 5/5',
    '[/裁判节点]',
    '独立裁判结论: PASS',
  ].join('\n'));
  assert.equal(bodyMetadataSec.valid, true);
  assert.match(bodyMetadataSec.sections[0].body, /正文中的引用必须保留/);

  const mixedRoleInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '混合大小写与首尾空白角色增量复审', '--scope', 'a.js'], { env }).stdout);
  const mixedRoleState = JSON.parse(runNode(HANDOFF, ['status', '--task', mixedRoleInit.task_id, '--phase', 'EXEC'], { env }).stdout);
  writeValidVerify(mixedRoleInit.task_id);
  writeFile(mixedRoleState.judge_report_path, [
    `Workspace-SHA256: ${'e'.repeat(64)}`,
    `[裁判角色: code-reviewer | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: BLOCKER_MIXED_CASE_WHITESPACE',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  capturedInputs.length = 0;
  replyMode = 'pass';
  const hitsBeforeMixed = hits;
  const { stdout: mixedRoleOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', mixedRoleInit.task_id, '--agent', '  Code-Reviewer  ', '--spec-file', spec, '--only-failed-dimensions', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  assert.equal(JSON.parse(mixedRoleOut).ok, true);
  assert.equal(hits - hitsBeforeMixed, 1);
  assert.match(capturedInputs[0], /BLOCKER_MIXED_CASE_WHITESPACE/);

  const archInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '非通过标签一致性与冲突拒绝', '--scope', 'a.js'], { env }).stdout);
  const archState = JSON.parse(runNode(HANDOFF, ['status', '--task', archInit.task_id, '--phase', 'EXEC'], { env }).stdout);
  writeValidVerify(archInit.task_id);
  replyMode = 'arch';
  let archErr = null;
  await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', archInit.task_id, '--spec-file', spec, '--no-auto-preset', '--channel', 'app-server'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  ).catch((e) => { archErr = e; });
  assert.equal(archErr?.code, 3);
  assert.equal(JSON.parse(archErr.stdout).code, 'JUDGE_FAILED');
  assert.match(fs.readFileSync(archState.judge_report_path, 'utf8'), /独立裁判结论:\s*ARCH_MISMATCH\s*$/);
  const archInspect = JSON.parse(runNode(HANDOFF, ['inspect', '--task', archInit.task_id, '--role', 'accept'], { env }).stdout);
  assert.equal(archInspect.acceptance_gate.judge.valid, false);
  assert.equal(archInspect.acceptance_gate.judge.decision, 'ARCH_MISMATCH');

  const archValidSec = splitJudgeReviewerSections([
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: ARCH_MISMATCH',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 3/5',
    '可运行证据完整度: 4/5',
    '[/裁判节点]',
    '独立裁判结论: ARCH_MISMATCH',
  ].join('\n'));
  assert.equal(archValidSec.valid, true);
  assert.equal(archValidSec.allNodesPass, false);
  assert.equal(archValidSec.decision, 'ARCH_MISMATCH');

  const archConflictSec = splitJudgeReviewerSections([
    `[裁判角色: default | 规格: ${spec}]`,
    '独立裁判结论: ARCH_MISMATCH',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 3/5',
    '可运行证据完整度: 4/5',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  assert.equal(archConflictSec.valid, false);

  writeFile(path.join(codexHome, 'agents', 'code-reviewer.toml'), '# missing model\n');
  writeFile(path.join(codexHome, 'agents', 'code-reviewer.md'), '---\nmodel: auto/gpt-6.2-sol\n---\n');
  const missingPresetRes = JSON.parse(runNode(WORKER, ['gate', '--task', initRes.task_id, '--spec-file', spec, '--no-verify'], { env }).stdout);
  assert.equal(missingPresetRes.ok, false);
  assert.equal(missingPresetRes.code, 'JUDGE_PRESET_UNAVAILABLE');

  const statsRes = JSON.parse(runNode(WORKER, ['stats', '--task', 't1', '--json-only'], { env }).stdout);
  assert.equal(statsRes.models[0].output_tps, 50);

  const mockBin = createMockCodexBin(root, `
    import fs from 'node:fs';
    fs.writeFileSync('prompt.txt', fs.readFileSync(0));
  `);
  const r1 = runNode(WORKER, ['research', '--work-dir', ws, '--spec-file', spec, '--channel', 'exec', '--codex-bin', mockBin], { env });
  assert.equal(r1.status, 0, r1.stdout);
  assert.match(fs.readFileSync(path.join(ws, 'prompt.txt'), 'utf8'), /当前工作区无 \.git/);
  const r2 = runNode(WORKER, ['research', '--work-dir', ws, '--spec-file', spec, '--raw-spec', '--channel', 'exec', '--codex-bin', mockBin], { env });
  assert.equal(r2.status, 0, r2.stdout);
  assert.equal(fs.readFileSync(path.join(ws, 'prompt.txt'), 'utf8'), '## Scope\n- `a.js`\n');
});

test('裁判禁读外部 SKILL.md，连续 IMPL_FIX 限制、并发互斥与跨轮写回保护', async (context) => {
  const root = makeTempDir('mhk-judge-limit-');
  const codexHome = path.join(root, '.codex');
  const ws = path.join(root, 'ws');
  const spec = path.join(ws, 'spec.md');
  const inputs = [];
  let decision;
  let hold;
  const { codexBin } = await createMockAppServerCodexBin(context, root, async ({ turnStart }) => {
    inputs.push(turnStart?.input?.[0]?.text || '');
    const verdict = decision;
    if (hold) {
      const { arrived, release } = hold;
      hold = undefined;
      arrived.resolve();
      await release.promise;
    }
    return {
      text: verdict === 'INCOMPLETE' ? '独立裁判结论: IMPL_FIX\n需求贴合与 Scope 纯净度: 3/5' : [
        `独立裁判结论: ${verdict}`,
        `需求贴合与 Scope 纯净度: ${verdict === 'IMPL_FIX' ? 3 : 4}/5`,
        '边界与异常完备性: 4/5',
        `架构契约一致性: ${verdict === 'ARCH_MISMATCH' ? 3 : 4}/5`,
        `可运行证据完整度: ${verdict === 'EVIDENCE_ONLY' ? 3 : 4}/5`,
      ].join('\n'),
    };
  });
  context.after(() => rmTempDir(root));
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(spec, '## Scope\n- `a.js`\n');
  const env = {
    GEMPIE_HOME: path.join(root, 'control'),
    CODEX_HOME: codexHome,
    CODEX_BIN: codexBin,
  };
  const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', '裁判收敛测试', '--scope', 'a.js'], { env });
  assert.equal(init.status, 0, init.stdout);
  const { task_id, state_path } = JSON.parse(init.stdout);
  const readState = () => JSON.parse(fs.readFileSync(state_path, 'utf8'));
  const setPhase = (phase, ...flags) => {
    const result = runNode(HANDOFF, ['status', '--task', task_id, '--phase', phase, ...flags], { env });
    assert.equal(result.status, 0, result.stdout);
    const st = readState();
    if (phase === 'EXEC') {
      const inspect = JSON.parse(runNode(HANDOFF, ['inspect', '--task', task_id], { env }).stdout);
      writeFile(inspect.task.verify_log_path, [
        `Attempt-ID: ${inspect.task.execution_token}`,
        `Workspace-SHA256: ${inspect.workspace_revision}`,
        '[VerifyGate] Contract: test',
        '--- [Test] node --test ---',
        'ExitCode: 0',
      ].join('\n'));
    }
    return st;
  };
  const gate = async (verdict, exitCode, hits, ...flags) => {
    decision = verdict;
    const result = await execFileAsync(
      process.execPath,
      [WORKER, 'gate', '--task', task_id, '--spec-file', spec, '--no-verify', ...flags, '--channel', 'app-server'],
      { env: { ...process.env, ...env }, timeout: 15000 }
    ).catch((error) => error);
    assert.equal(result.code ?? 0, exitCode, result.stdout || result.stderr);
    assert.equal(inputs.length, hits, verdict);
    return JSON.parse(result.stdout);
  };
  const checkFailure = async (verdict, hits, count, ...flags) => {
    const { judge } = await gate(verdict, 3, hits, ...flags);
    assert.equal(judge.code, 'JUDGE_FAILED');
    assert.equal(judge.same_attempt_impl_fix_count, count, verdict);
    assert.equal(readState().same_attempt_impl_fix_count, count, verdict);
  };

  assert.equal(setPhase('EXEC').attempt, 1);
  await checkFailure('IMPL_FIX', 1, 1);
  const warning = '禁止读取 .codex/skills 或 .gemini 目录下的 SKILL.md';
  assert.ok(JSON.stringify(inputs[0]).includes(warning));
  await checkFailure('EVIDENCE_ONLY', 2, 0, '--raw-spec');
  assert.ok(JSON.stringify(inputs[1]).includes(warning));
  await checkFailure('IMPL_FIX', 3, 1);
  await checkFailure('ARCH_MISMATCH', 4, 0);
  await checkFailure('IMPL_FIX', 5, 1);
  const incomplete = await gate('INCOMPLETE', 3, 6);
  assert.equal(incomplete.judge.code, 'JUDGE_FAILED');
  assert.equal(readState().same_attempt_impl_fix_count, 1);
  await checkFailure('IMPL_FIX', 7, 2);
  const blocked = await gate('IMPL_FIX', 2, 7);
  assert.equal(blocked.judge.code, 'JUDGE_IMPL_FIX_LIMIT');
  assert.equal(blocked.judge.same_attempt_impl_fix_count, 2);
  assert.equal(readState().attempt, 1);

  const previous = readState();
  const next = setPhase('BLOCKED', '--attempt', '2');
  assert.equal(next.attempt, 2);
  assert.equal(next.same_attempt_impl_fix_count, 0);
  assert.ok(next.execution_token);
  assert.notEqual(next.execution_token, previous.execution_token);
  setPhase('EXEC');
  await checkFailure('IMPL_FIX', 8, 1);
  const passed = await gate('PASS', 0, 9);
  assert.equal(passed.ok, true);
  assert.equal(readState().same_attempt_impl_fix_count, 0);

  const withPendingGate = async (exitCode, during) => {
    const hits = inputs.length + 1;
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    hold = { arrived, release };
    const first = gate('IMPL_FIX', exitCode, hits);
    try {
      await Promise.race([arrived.promise, first.then(() => assert.fail('裁判请求未到达即退出'))]);
      await during(hits);
    } finally {
      release.resolve();
      await first;
    }
    return (await first).judge;
  };
  const firstJudge = await withPendingGate(3, async (hits) => {
    const concurrent = await gate('IMPL_FIX', 2, hits);
    assert.equal(concurrent.judge.code, 'JUDGE_IN_PROGRESS');
    assert.equal(concurrent.judge.exit_code, 2);
  });
  assert.equal(firstJudge.same_attempt_impl_fix_count, 1);
  const current = readState();
  let advanced;
  const stale = await withPendingGate(2, () => {
    advanced = setPhase('EXEC', '--inc-attempt');
    assert.equal(advanced.attempt, current.attempt + 1);
    assert.ok(advanced.execution_token);
    assert.notEqual(advanced.execution_token, current.execution_token);
    assert.equal(advanced.same_attempt_impl_fix_count, 0);
  });
  assert.equal(stale.code, 'JUDGE_REVISION_DRIFT');
  assert.equal(stale.exit_code, 2);
  const finalState = readState();
  assert.equal(finalState.attempt, advanced.attempt);
  assert.equal(finalState.execution_token, advanced.execution_token);
  assert.equal(finalState.same_attempt_impl_fix_count, 0);
});

async function createJudgeRace(context, verdict) {
  const root = makeTempDir('mhk-judge-race-');
  const controlDir = path.join(root, 'control');
  const logs = path.join(controlDir, 'runtime', 'logs');
  const codexHome = path.join(root, '.codex');
  const ws = path.join(root, 'ws');
  const spec = path.join(ws, 'spec.md');
  const arrived = Promise.withResolvers();
  const respond = Promise.withResolvers();
  let hits = 0;
  const { codexBin } = await createMockAppServerCodexBin(context, root, async () => {
    hits++;
    arrived.resolve();
    if (verdict === 'PASS') await new Promise((resolve) => setTimeout(resolve, 250));
    else await respond.promise;
    return {
      text: [
        `独立裁判结论: ${verdict}`,
        `需求贴合与 Scope 纯净度: ${verdict === 'PASS' ? 5 : 3}/5`,
        '边界与异常完备性: 5/5',
        '架构契约一致性: 5/5',
        '可运行证据完整度: 5/5',
      ].join('\n'),
    };
  });
  context.after(() => {
    respond.resolve();
    rmTempDir(root);
  });
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(spec, '## Scope\n- `a.js`\n');
  const env = {
    ...process.env, GEMPIE_HOME: controlDir, CODEX_HOME: codexHome,
    CODEX_BIN: codexBin,
  };
  const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', '裁判锁并发测试', '--scope', 'a.js'], { env });
  assert.equal(init.status, 0, init.stdout);
  const { task_id, state_path } = JSON.parse(init.stdout);
  const status = async (...flags) => {
    const result = await execFileAsync(process.execPath, [
      HANDOFF, 'status', '--task', task_id, '--phase', 'EXEC', ...flags,
    ], { env, timeout: 15000 });
    const parsed = JSON.parse(result.stdout);
    const inspect = JSON.parse(runNode(HANDOFF, ['inspect', '--task', task_id], { env }).stdout);
    writeFile(parsed.verify_log_path, [
      `Attempt-ID: ${inspect.task.execution_token}`,
      `Workspace-SHA256: ${inspect.workspace_revision}`,
      '[VerifyGate] Contract: test',
      '--- [Test] node --test ---',
      'ExitCode: 0',
    ].join('\n'));
    return parsed;
  };
  const initial = await status();
  assert.equal(initial.attempt, 1);
  const gate = async () => {
    const result = await execFileAsync(process.execPath, [
      WORKER, 'gate', '--task', task_id, '--spec-file', spec, '--no-verify', '--channel', 'app-server',
    ], { env, timeout: 15000 }).catch((error) => error);
    return { exitCode: result.code ?? 0, output: JSON.parse(result.stdout) };
  };
  const readState = () => JSON.parse(fs.readFileSync(state_path, 'utf8'));
  return { logs, task_id, gate, status, initial, readState, arrived, respond, hits: () => hits, env, ws, spec };
}

test('接力单并发争用最后一个裁判名额时仅允许一次派发', async (context) => {
  const root = makeTempDir('mhk-budget-race-');
  context.after(() => rmTempDir(root));
  const task = { task_id: 'parent', workspace_key: root };
  const budgetId = judgeBudgetId(task);
  const file = path.join(root, 'runtime', 'judge-budgets', budgetId + '.json');
  writeFile(file, JSON.stringify({ used: MAX_JUDGE_CALLS - 1 }));
  const reserve = async (item, count) => {
    const result = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
      import { reserveJudgeCalls } from './scripts/harness-lib.mjs';
      console.log(JSON.stringify(await reserveJudgeCalls(JSON.parse(process.argv[1]), Number(process.argv[2]))));
    `, JSON.stringify(item), String(count)], { cwd: KIT_ROOT, env: { ...process.env, GEMPIE_HOME: root } });
    return JSON.parse(result.stdout);
  };
  assert.equal((await reserve(task, 2)).code, 'JUDGE_BUDGET_EXHAUSTED');
  const results = await Promise.all([reserve(task, 1), reserve({ task_id: 'child', parent_task_id: 'parent', judge_budget_id: budgetId }, 1)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => result.code === 'JUDGE_BUDGET_EXHAUSTED').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(file)).used, MAX_JUDGE_CALLS);
});

test('裁判累计上限覆盖跨轮、显式接力与同名版本接力，损坏计数不得重置', async (context) => {
  const race = await createJudgeRace(context, 'PASS');
  const { env, ws, spec, task_id } = race;
  const file = path.join(env.GEMPIE_HOME, 'runtime', 'judge-budgets', judgeBudgetId(race.readState()) + '.json');
  const handoff = (...args) => {
    const child = runNode(HANDOFF, args, { env });
    assert.equal(child.status, 0, child.stdout);
    return JSON.parse(child.stdout);
  };
  const judge = (id, ...args) => runNode(WORKER, ['judge', '--task', id, '--spec-file', spec, '--agent', 'code-reviewer', ...args], { env });
  writeFile(file, '{broken');
  assert.equal(JSON.parse(judge(task_id).stdout).code, 'INVALID_JUDGE_BUDGET');
  writeFile(file, JSON.stringify({ used: MAX_JUDGE_CALLS - 1 }));
  assert.equal(judge(task_id, '--dry-run').status, 0);
  assert.equal((await race.gate()).exitCode, 0);
  assert.equal(JSON.parse(fs.readFileSync(file)).used, MAX_JUDGE_CALLS);
  await race.status('--inc-attempt');
  assert.equal((await race.gate()).output.judge.code, 'JUDGE_BUDGET_EXHAUSTED');
  const child = handoff('init', '--dir', ws, '--slug', 'audit', '--parent-task', task_id);
  assert.equal(child.parent_task_id, task_id);
  handoff('status', '--task', child.task_id, '--phase', 'BLOCKED');
  const next = handoff('init', '--dir', ws, '--slug', 'audit-v2', '--scope', 'a.js');
  assert.equal(next.parent_task_id, child.task_id);
  handoff('status', '--task', next.task_id, '--phase', 'EXEC');
  const nextInspect = handoff('inspect', '--task', next.task_id);
  writeFile(nextInspect.task.verify_log_path, [
    `Attempt-ID: ${nextInspect.task.execution_token}`,
    `Workspace-SHA256: ${nextInspect.workspace_revision}`,
    '[VerifyGate] Contract: test',
    '--- [Test] node --test ---',
    'ExitCode: 0',
  ].join('\n'));
  assert.equal(JSON.parse(judge(next.task_id).stdout).code, 'JUDGE_BUDGET_EXHAUSTED');
  assert.equal(race.hits(), 1);
  const other = handoff('init', '--dir', ws, '--slug', 'unrelated');
  assert.equal(other.parent_task_id, undefined);
  const invalid = runNode(HANDOFF, ['init', '--dir', env.CODEX_HOME, '--parent-task', task_id], { env });
  assert.equal(JSON.parse(invalid.stdout).code, 'INVALID_PARENT_TASK');
});

async function assertSingleJudgeDispatch({ logs, gate, hits }) {
  const results = await Promise.all([gate(), gate()]);
  assert.equal(hits(), 1);
  const [passed, blocked] = results.sort((left, right) => left.exitCode - right.exitCode);
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.output.ok, true);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.output.ok, false);
  assert.equal(blocked.output.judge.code, 'JUDGE_IN_PROGRESS');
  assert.deepEqual(fs.readdirSync(logs).filter((name) => /\.(lock|reclaim)(\.|$)/.test(name)), []);
}

test('内核管道锁使双进程并发裁判仅派发一次且无锁文件残留', async (context) => {
  await assertSingleJudgeDispatch(await createJudgeRace(context, 'PASS'));
});

test('内核状态锁串行化裁判提交与跨进程推进轮次并保留新令牌及清零计数', async (context) => {
  const { acquireKernelLock } = await import('../scripts/harness-lib.mjs');
  const { logs, task_id, gate, status, initial, readState, arrived, respond } = await createJudgeRace(context, 'IMPL_FIX');
  const stateLockPath = path.join(logs, `${task_id}.state.lock`);
  const previous = readState();
  const pending = gate();
  const premature = pending.then((result) => assert.fail(`裁判在状态锁释放前退出 ${JSON.stringify(result)}`));
  await Promise.race([arrived.promise, premature]);
  const stateLock = await acquireKernelLock(stateLockPath);
  let advancing;
  try {
    assert.ok(stateLock.acquired);
    respond.resolve();
    const prefix = `${path.basename(initial.judge_report_path)}.`;
    const hasReport = () => fs.readdirSync(logs).some((name) => name.startsWith(prefix) && name.endsWith('.tmp'));
    await Promise.race([new Promise((resolve) => setTimeout(resolve, 120)), premature]);
    for (let retry = 0; retry < 100 && !hasReport(); retry++) {
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 20)), premature]);
    }
    assert.ok(hasReport(), '持锁期间未观察到待提交的临时裁判报告');
    advancing = status('--inc-attempt');
    await Promise.race([
      new Promise((resolve) => setTimeout(resolve, 120)),
      premature,
      advancing.then(() => assert.fail('状态锁释放前已推进轮次')),
    ]);
  } finally {
    if (stateLock.acquired) await stateLock.release();
    respond.resolve();
    await pending;
  }
  const [{ exitCode, output }, statusOut] = await Promise.all([pending, advancing]);
  const state = readState();
  assert.equal(statusOut.attempt, 2);
  assert.equal(state.attempt, 2);
  assert.ok(state.execution_token);
  assert.notEqual(state.execution_token, previous.execution_token);
  assert.equal(statusOut.judge_report_path, path.join(logs, `${task_id}-attempt-2-${state.execution_token}-judge.md`));
  assert.equal(state.same_attempt_impl_fix_count, 0);
  if (fs.existsSync(initial.judge_report_path)) {
    assert.equal(exitCode, 3);
    assert.equal(output.judge.code, 'JUDGE_FAILED');
    assert.equal(output.judge.same_attempt_impl_fix_count, 1);
  } else {
    assert.equal(exitCode, 2);
    assert.equal(output.judge.code, 'JUDGE_REVISION_DRIFT');
  }
  assert.deepEqual(fs.readdirSync(path.dirname(logs), { recursive: true }).filter((name) => name.endsWith('.tmp')), []);
});

test('持锁进程被 SIGKILL 后内核释放裁判锁且双进程并发恢复仅派发一次', async (context) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const race = await createJudgeRace(context, 'PASS');
  const library = new URL('../scripts/harness-lib.mjs', import.meta.url);
  const holder = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { acquireKernelLock } from ${JSON.stringify(library.href)};
    const lock = await acquireKernelLock(process.argv[1]);
    if (!lock.acquired) throw new Error('未取得裁判锁');
    console.log('LOCKED');
    setInterval(() => {}, 1000);
  `, path.join(race.logs, `${race.task_id}.judge.lock`)], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 20000 });
  const exited = once(holder, 'exit');
  try {
    const [message] = await Promise.race([once(holder.stdout, 'data'), exited]);
    assert.equal(String(message).trim(), 'LOCKED');
    const blocked = await race.gate();
    assert.equal(blocked.exitCode, 2);
    assert.equal(blocked.output.judge.code, 'JUDGE_IN_PROGRESS');
    assert.equal(race.hits(), 0);
    assert.ok(holder.kill('SIGKILL'));
  } finally {
    if (!holder.killed) holder.kill('SIGKILL');
    await exited;
  }
  await assertSingleJudgeDispatch(race);
});

test('内核锁仅支持 Windows 命名管道', () => {
  assert.match(resolveKernelLockEndpoint('k', 'win32'), /^\\\\\.\\pipe\\gempie-lock-[0-9a-f]{32}$/);
  assert.throws(() => resolveKernelLockEndpoint('k', 'linux'), { code: 'UNSUPPORTED_LOCK_PLATFORM' });
  assert.throws(() => resolveKernelLockEndpoint('k', 'darwin'), { code: 'UNSUPPORTED_LOCK_PLATFORM' });
});

test('runAppServerWorker 停滞检测仅接受当前线程的进展', async (context) => {
  const root = makeTempDir('gempie-ws-stall-');
  context.after(() => rmTempDir(root));
  const delta = { method: 'item/agentMessage/delta', params: { threadId: 'active', delta: 'text' } };
  const scenarios = [
    ['silent', null],
    ['other-thread', { method: 'thread/started', params: { thread: { id: 'other' } } }],
    ['other-token', { method: delta.method, params: { threadId: 'other', delta: 'text' } }],
    ['global', { method: 'skills/changed', params: {} }],
    ['thread-settings', { method: 'thread/settings/updated', params: { threadId: 'active' } }],
    ['unmatched-rpc', { id: 999, result: {} }],
    ['after-token', { method: 'skills/changed', params: {} }],
    ['empty-delta', { method: delta.method, params: { threadId: 'active', delta: '' } }],
    ['empty-tool', { method: 'item/started', params: { threadId: 'active' } }],
    ['repeated-usage', { method: 'thread/tokenUsage/updated', params: { threadId: 'active', tokenUsage: { total: { inputTokens: 8 } } } }],
    ['increasing-usage', { method: 'thread/tokenUsage/updated', params: { threadId: 'active', tokenUsage: { total: { inputTokens: 8 } } } }],
    ['token-extends', null],
    ['delayed-rpc', null],
    ['active', delta],
  ];
  await Promise.all(scenarios.map(async ([name, notification]) => {
    let heartbeat, completion, response;
    const { wsUrl } = await startLocalWsRpcServer(context, (msg, send) => {
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'active' } } });
      if (msg.method !== 'turn/start') return;
      const reply = () => send({ id: msg.id, result: { turn: { id: 'turn' } } });
      if (name === 'delayed-rpc') response = setTimeout(reply, 1100);
      else reply();
      if (name === 'after-token' || name === 'token-extends') send(delta);
      if (notification) heartbeat = setInterval(() => {
        if (name === 'increasing-usage') notification.params.tokenUsage.total.inputTokens++;
        send(notification);
      }, 100);
      completion = setTimeout(() => send({
        method: 'turn/completed', params: { threadId: 'active', turn: { status: 'completed' } },
      }), 2400);
    });
    try {
      const result = await runAppServerWorker(wsUrl, {
        cwd: root, input: 'test', runLogFile: path.join(root, name + '.log'), quiet: true,
        timeoutSec: 6, ttftTimeoutSec: name === 'after-token' ? 4 : 1.2,
        stallTimeoutSec: name === 'after-token' || name === 'active' ? 0.8 : 4,
      });
      const shouldStall = !['active', 'delayed-rpc', 'token-extends', 'increasing-usage'].includes(name);
      assert.equal(result.exit_code, shouldStall ? 126 : 0, name);
      assert.equal(result.stalled, shouldStall, name);
      assert.equal(result.timed_out, false, name);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(response);
      clearTimeout(completion);
    }
  }));
});

test('runAppServerWorker 通过原生 WebSocket 传递 ephemeral 并消费事件与累计 token 用量', async (context) => {
  const root = makeTempDir('mhk-app-ws-');
  const summaryFile = path.join(root, 'summary.md');
  const runLogFile = path.join(root, 'run.log');
  context.after(() => rmTempDir(root));
  const seen = [];
  const { wsUrl } = await startLocalWsRpcServer(context, (msg, send) => {
    seen.push(msg);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-test' } } });
    } else if (msg.method === 'thread/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-ephemeral-1' } } });
    } else if (msg.method === 'turn/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
      send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-ephemeral-1', turn: { id: 'turn-1' } } });
      send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'thr-ephemeral-1', item: { id: 'cmd-1', type: 'commandExecution' } } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-ephemeral-1', item: { id: 'cmd-1', type: 'commandExecution' } } });
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr-ephemeral-1',
          tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 12, reasoningOutputTokens: 2 } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr-ephemeral-1',
          tokenUsage: { total: { inputTokens: 200, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 5 } },
        },
      });
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-ephemeral-1', item: { id: 'msg-1', type: 'agentMessage', text: 'WS_EPHEMERAL_DONE' } } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-ephemeral-1', turn: { id: 'turn-1', status: 'completed', items: [] } } });
    }
  });

  const res = await runAppServerWorker(wsUrl, {
    cwd: root,
    input: 'do work',
    instructions: 'be brief',
    model: 'auto/gpt-6-luna',
    effort: 'low',
    subagentEffort: 'medium',
    enableSubagentLimits: true,
    sandbox: 'workspace-write',
    ephemeral: true,
    summaryFile,
    runLogFile,
    quiet: true,
  });

  assert.equal(res.exit_code, 0);
  assert.equal(res.channel, 'app-server');
  assert.equal(res.session_id, 'thr-ephemeral-1');
  assert.equal(res.summary, 'WS_EPHEMERAL_DONE');
  assert.equal(res.tool_calls, 1);
  assert.equal(res.effort, 'max');
  assert.equal(res.telemetry.usage.input_tokens, 200);
  assert.equal(res.telemetry.usage.cached_input_tokens, 100);
  assert.equal(res.telemetry.usage.output_tokens, 30);
  assert.equal(fs.readFileSync(summaryFile, 'utf8'), 'WS_EPHEMERAL_DONE');

  assert.deepEqual(seen.map((m) => m.method), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  const threadStart = seen[2].params;
  assert.equal(threadStart.ephemeral, true);
  assert.equal(threadStart.approvalPolicy, 'never');
  assert.equal(threadStart.sandbox, 'workspace-write');
  assert.deepEqual(threadStart.config.notify, []);
  assert.equal(threadStart.config['agents.max_depth'], 1);
  assert.equal(seen[3].params.effort, 'max');
});

test('runAppServerWorker 处理 failed turn，且 executeWorkerPool 在无 app-server 时降级携带 --ephemeral', async (context) => {
  const root = makeTempDir('mhk-app-ws-fail-');
  const gempieHome = path.join(root, 'gempie');
  const srcCodexHome = path.join(root, 'src-codex');
  const summaryFile = path.join(root, 'summary.md');
  const prevGempieHome = process.env.GEMPIE_HOME;
  fs.mkdirSync(srcCodexHome, { recursive: true });
  process.env.GEMPIE_HOME = gempieHome;
  context.after(() => {
    if (prevGempieHome === undefined) delete process.env.GEMPIE_HOME;
    else process.env.GEMPIE_HOME = prevGempieHome;
    rmTempDir(root);
  });

  const { wsUrl } = await startLocalWsRpcServer(context, (msg, send) => {
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
    else if (msg.method === 'thread/start') send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-fail-1' } } });
    else if (msg.method === 'turn/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-fail-1', turn: { id: 'turn-1', status: 'failed', items: [], error: { message: 'boom_turn_failed' } } } });
    }
  });

  const failRes = await runAppServerWorker(wsUrl, {
    cwd: root,
    input: 'fail test',
    model: 'auto/gpt-6.3-astra',
    summaryFile,
    runLogFile: path.join(root, 'fail.log'),
    quiet: true,
  });
  assert.equal(failRes.exit_code, 1);
  assert.match(failRes.summary, /boom_turn_failed/);
  assert.equal(fs.existsSync(summaryFile), false);

  const mockBin = createMockCodexBin(root, [
    "if (process.argv.includes('app-server')) process.exit(1);",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(process.argv.slice(2)) } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));",
    '',
  ].join('\n'));
  const specFile = path.join(root, 'spec.md');
  writeFile(specFile, '降级测试\n');
  const poolRes = await executeWorkerPool({
    workers: [{
      id: 'W1',
      label: 'W1',
      agent_preset: { name: 'dev-worker', developer_instructions: '' },
      channel: 'app-server',
      spec_file: specFile,
      scope_entries: ['a.js'],
      logical_sandbox: 'workspace-write',
      sandbox: 'workspace-write',
      effective_model: 'auto/gpt-6.3-astra',
      model_for_cli: 'auto/gpt-6.3-astra',
      effective_effort: 'medium',
      effective_subagent_effort: 'medium',
      service_tier: '',
      no_subagents: true,
      require_git: false,
      ephemeral: true,
      attempt_summary_file: path.join(root, 'w1-summary.md'),
      attempt_run_log_file: path.join(root, 'w1-run.log'),
      prompt_input: 'fallback check',
    }],
    workDir: root,
    channel: 'app-server',
    codexBin: { bin: mockBin, is_override: false },
    codexHome: srcCodexHome,
    quiet: true,
  });
  assert.equal(poolRes.results.length, 1);
  assert.equal(poolRes.results[0].exit_code, 0);
  assert.equal(poolRes.results[0].channel, 'exec');
  const seenArgs = JSON.parse(poolRes.results[0].summary_preview);
  assert.ok(seenArgs.includes('--ephemeral'), `应包含 --ephemeral: ${seenArgs.join(' ')}`);
  assert.equal(seenArgs.includes('--remote'), false, `不应包含 --remote: ${seenArgs.join(' ')}`);
});

test('并发获取同一 App-server 端点只启动并复用一个实例', async (context) => {
  const root = makeTempDir('mhk-app-inflight-');
  context.after(() => {
    shutdownActiveAppServers();
    rmTempDir(root);
  });
  const { codexBin } = await createMockAppServerCodexBin(context, root, () => ({ text: 'ok' }));
  const codexHome = path.join(root, 'codex');
  const urls = await Promise.all([
    acquireAppServerEndpoint(codexBin, { cwd: root, sandbox: 'read-only', codexHome }),
    acquireAppServerEndpoint(codexBin, { cwd: root, sandbox: 'read-only', codexHome }),
  ]);
  assert.ok(urls[0]);
  assert.equal(urls[0], urls[1]);
});

test('codex-worker parallel 与 pipeline 默认开启 ephemeral，仅在 --persist-session 时关闭', (context) => {
  const root = makeTempDir('mhk-cli-eph-');
  const controlDir = path.join(root, 'control');
  const codexHome = path.join(root, 'codex');
  const ws = path.join(root, 'ws');
  const specFile = path.join(ws, 'spec.md');
  const recordFile = path.join(root, 'ws-record.jsonl');
  context.after(() => rmTempDir(root));

  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'dev-worker.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'fast-coder.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(specFile, '## Scope\n- `a.js`\n\n测试默认 ephemeral\n');
  writeFile(path.join(ws, 'app-server'), buildInlineWsAppServerScript({ recordFile, replyText: 'cli-eph-ok' }));
  writeFile(path.join(ws, 'exec'), 'process.exit(99);');

  const env = { GEMPIE_HOME: controlDir, CODEX_HOME: codexHome };
  const parallelRun = runNode(WORKER, [
    'parallel', '--work-dir', ws, '--agent', 'dev-worker', '--spec-file', specFile,
    '--channel', 'app-server', '--codex-bin', process.execPath, '--quiet',
  ], { cwd: root, env });
  assert.equal(parallelRun.status, 0, parallelRun.stdout);
  const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8').trim());
  assert.equal(rec.threadStart.ephemeral, true);

  const parallelPersist = runNode(WORKER, [
    'parallel', '--work-dir', ws, '--agent', 'dev-worker', '--spec-file', specFile,
    '--dry-run', '--persist-session',
  ], { cwd: root, env });
  assert.equal(parallelPersist.status, 0, parallelPersist.stdout);
  assert.equal(JSON.parse(parallelPersist.stdout).workers[0].ephemeral, false);

  const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', '默认 ephemeral 测试', '--scope', 'a.js'], { env });
  assert.equal(init.status, 0, init.stdout);
  const { task_id } = JSON.parse(init.stdout);

  const pipeDefault = runNode(WORKER, [
    'pipeline', '--task', task_id, '--spec-file', specFile, '--dry-run',
  ], { cwd: root, env });
  assert.equal(pipeDefault.status, 0, pipeDefault.stdout);
  assert.equal(JSON.parse(pipeDefault.stdout).workers[0].ephemeral, true);

  const pipePersist = runNode(WORKER, [
    'pipeline', '--task', task_id, '--spec-file', specFile, '--dry-run', '--persist-session',
  ], { cwd: root, env });
  assert.equal(pipePersist.status, 0, pipePersist.stdout);
  assert.equal(JSON.parse(pipePersist.stdout).workers[0].ephemeral, false);
});

test('collectCodexDisableArgs 禁用桌面 MCP/插件，buildCodexArgs 抑制审批与通知，shutdownActiveAppServers 回收端口', async (context) => {
  const net = await import('node:net');
  const root = makeTempDir('mhk-disable-mcp-');
  const codexHome = path.join(root, 'codex');
  context.after(() => {
    shutdownActiveAppServers();
    rmTempDir(root);
  });

  writeFile(path.join(codexHome, 'config.toml'), [
    '[mcp_servers.node_repl]',
    'command = "node"',
    '[mcp_servers.argo]',
    'command = "argo"',
    '[plugins."browser@openai-bundled"]',
    'enabled = true',
    '',
  ].join('\n'));

  const disableArgs = collectCodexDisableArgs(codexHome);
  assert.ok(disableArgs.includes('--disable'));
  assert.ok(disableArgs.includes('apps'));
  assert.ok(disableArgs.includes('notify=[]'));
  assert.ok(disableArgs.includes('mcp_servers={}'));
  assert.ok(disableArgs.includes('mcp_servers.argo.enabled=false'));
  assert.ok(disableArgs.includes('mcp_servers.node_repl.enabled=false'));
  assert.ok(disableArgs.includes('plugins."browser@openai-bundled".enabled=false'));

  const execArgs = buildCodexArgs({
    workDir: root,
    sandbox: 'read-only',
    model: 'auto/gpt-6.2-sol',
    effortForCli: 'medium',
    summaryFile: path.join(root, 's.md'),
  });
  assert.ok(execArgs.includes('approval_policy="never"'));
  assert.ok(execArgs.includes('notify=[]'));
  assert.ok(execArgs.includes('--disable'));
  assert.ok(execArgs.includes('apps'));

  writeFile(path.join(root, 'app-server'), buildInlineWsAppServerScript({ exitAfterTurn: false }));
  const wsUrl = await acquireAppServerEndpoint(process.execPath, { cwd: root, sandbox: 'read-only', codexHome });
  assert.match(wsUrl, /^ws:\/\/127\.0\.0\.1:\d+$/);
  const { port } = new URL(wsUrl);

  const canConnect = () => new Promise((resolve) => {
    const sock = net.connect(Number(port), '127.0.0.1', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
  });
  assert.equal(await canConnect(), true);
  shutdownActiveAppServers();
  let closed = false;
  for (let i = 0; i < 20; i++) {
    if (!(await canConnect())) { closed = true; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(closed, true);
});

test('extractJudgeBlockers 与 rework 命令自动生成阻塞修复规格，precheck 标记通用目录告警', async (context) => {
  const root = makeTempDir('mhk-rework-spec-');
  const controlDir = path.join(root, 'control');
  const codexHome = path.join(root, 'codex');
  const ws = path.join(root, 'ws');
  const captured = [];
  const { codexBin } = await createMockAppServerCodexBin(context, root, ({ threadStart, turnStart }) => {
    captured.push({ instructions: threadStart?.developerInstructions || '', input: turnStart?.input?.[0]?.text || '' });
    return { text: 'rework fixed' };
  });
  context.after(() => rmTempDir(root));

  const blockers = extractJudgeBlockers([
    '### 独立裁判结论：IMPL_FIX',
    '#### 阻塞问题与修复指令',
    '1. [a.js:12] 缺少空值校验 -> 增加参数判空',
    '- [b.js:5] 重复导出 -> 删除冗余导出',
    '#### 非阻塞观察',
    '- 备注项不应被提取',
  ].join('\n'));
  assert.deepEqual(blockers, ['[a.js:12] 缺少空值校验 -> 增加参数判空', '[b.js:5] 重复导出 -> 删除冗余导出']);

  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'fast-coder.toml'), 'model = "auto/gpt-6.3-astra"\ndeveloper_instructions = "角色正文 fast-coder"\n');
  writeFile(path.join(codexHome, 'agents', 'dev-worker.toml'), 'model = "auto/gpt-6.3-astra"\ndeveloper_instructions = "角色正文 dev-worker"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  const planFile = path.join(root, 'plan.md');
  writeFile(planFile, '# Full Plan\n## Scope\n- `a.js`\n');
  const env = { GEMPIE_HOME: controlDir, CODEX_HOME: codexHome, CODEX_BIN: codexBin };
  const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--plan-file', planFile, '--scope', 'a.js'], { env }).stdout);
  const st = JSON.parse(runNode(HANDOFF, ['status', '--task', init.task_id, '--phase', 'FIX_REQUIRED'], { env }).stdout);
  writeFile(st.judge_report_path, [
    '独立裁判结论: IMPL_FIX',
    '#### 阻塞问题与修复指令',
    '1. [a.js:1] 修复 BLOCKER_TOKEN',
  ].join('\n'));
  const reworkDry = JSON.parse(runNode(WORKER, ['rework', '--task', init.task_id, '--dry-run'], { env }).stdout);
  assert.equal(reworkDry.workers[0].agent_preset.name, 'fast-coder');
  assert.match(reworkDry.workers[0].prompt_input, /BLOCKER_TOKEN/);

  writeFile(path.join(ws, 'utils', 'helper.js'), 'export const h = 1;\n');
  const preRes = await runPreJudgeChecksAsync({
    workspace: ws,
    requireVerifyLog: false,
    inspectSnapshot: {
      in_scope: ['a.js', 'utils/helper.js'],
      added_files: ['utils/helper.js'],
      modified_files: ['a.js'],
    },
  });
  assert.equal(preRes.ok, true);
  assert.ok(preRes.advisory_issues.some((i) => i.code === 'GENERIC_DIR_ADVISED' && i.file === 'utils/helper.js'));
});

for (const { name, error } of [
  {
    name: 'runAppServerWorker 将 turn/start 直接返回的 RPC 额度错误归类为 75 并通知限流',
    error: { message: 'Your workspace is out of credits', code: -32000 },
  },
  {
    name: 'runAppServerWorker 在 turn/start 返回 denied 时根据 codexErrorInfo 归类为 75 并通知限流',
    error: { code: -32000, message: 'denied', data: { codexErrorInfo: 'usageLimitExceeded' } },
  },
  {
    name: 'runAppServerWorker 在 turn/start 返回顶层 code:429 与 denied 时归类为 75 并通知限流',
    error: { code: 429, message: 'denied' },
  },
]) {
  test(name, async (context) => {
    await assertRpcQuotaRejection(context, error);
  });
}

async function assertRpcQuotaRejection(context, error) {
  const root = makeTempDir('mhk-rpc-quota-');
  context.after(() => rmTempDir(root));
  const { wsUrl } = await startLocalWsRpcServer(context, (msg, send) => {
    const reply = { jsonrpc: '2.0', id: msg.id };
    if (msg.method === 'initialize') send({ ...reply, result: {} });
    if (msg.method === 'thread/start') send({ ...reply, result: { thread: { id: 'thr-quota' } } });
    if (msg.method === 'turn/start') {
      send({ ...reply, error });
    }
  });

  let rateLimits = 0;
  const result = await runAppServerWorker(wsUrl, {
    cwd: root, input: '探查', model: 'auto/gpt-6.3-astra',
    summaryFile: path.join(root, 'summary.md'),
    runLogFile: path.join(root, 'run.log'),
    quiet: true,
    onRateLimit: () => { rateLimits++; },
  });
  assert.equal(result.exit_code, 75);
  assert.equal(rateLimits, 1);
  assert.match(result.summary, /\[CODEX_INFRA_QUOTA\]/);
}

for (const secondSuccess of [false, true]) {
  const outcome = secondSuccess ? '第二次重试成功返回 0' : '重试仍限流保留退出码 75';
  test(`executeWorkerPool 只读 app-server 遇 RPC 429 后限流退避并重试，${outcome}`, async (context) => {
    const root = makeTempDir('mhk-ro-quota-');
    const prevGempieHome = process.env.GEMPIE_HOME;
    process.env.GEMPIE_HOME = path.join(root, 'control');
    let turns = 0;
    const { codexBin } = await createMockAppServerCodexBin(context, root, () => {
      turns++;
      if (turns === 1 || !secondSuccess) {
        return { rpcError: { code: 429, message: 'Too many requests', data: { codexErrorInfo: 'usageLimitExceeded' } } };
      }
      return { text: 'app-server-retry-ok' };
    });
    context.after(() => {
      if (prevGempieHome === undefined) delete process.env.GEMPIE_HOME;
      else process.env.GEMPIE_HOME = prevGempieHome;
      rmTempDir(root);
    });
    const { results, backoff_events } = await executeWorkerPool({
      workers: [{
        id: 'R1', label: 'R1', deps: [], channel: 'app-server',
        agent_preset: { name: 'file-searcher', developer_instructions: '探查' },
        effective_model: 'auto/gpt-6.1-terra', model_for_cli: 'auto/gpt-6.1-terra',
        effective_effort: 'medium', effective_subagent_effort: 'medium', service_tier: '',
        logical_sandbox: 'read-only', sandbox: 'read-only', scope_entries: [],
        prompt_input: '探查', spec_file: path.join(root, 'spec.md'),
        attempt_summary_file: path.join(root, 'summary.md'),
        attempt_run_log_file: path.join(root, 'run.log'),
        require_git: false, ephemeral: true, no_subagents: true,
      }],
      workDir: root, maxConcurrent: 1, channel: 'app-server',
      quotaRetryDelayMs: 10,
      codexBin: { bin: codexBin, is_override: false }, codexHome: path.join(root, '.codex'),
      quiet: true, actionName: 'research',
    });
    assert.equal(turns, 2);
    assert.ok(backoff_events >= 1);
    assert.equal(results[0].channel, 'app-server');
    assert.equal(results[0].exit_code, secondSuccess ? 0 : 75);
    if (!secondSuccess) assert.match(results[0].summary_preview, /\[CODEX_INFRA_QUOTA\]/);
    else assert.equal(results[0].summary_preview, 'app-server-retry-ok');
  });
}

test('resolveNativeCodexClient 解析 Magpie client-shapes 并过滤路由与裁剪头，支持默认回退', (context) => {
  const root = makeTempDir('gempie-client-shape-');
  const prevMagpieDataDir = process.env.MAGPIE_DATA_DIR;
  delete process.env.MAGPIE_DATA_DIR;
  context.after(() => {
    if (prevMagpieDataDir === undefined) delete process.env.MAGPIE_DATA_DIR;
    else process.env.MAGPIE_DATA_DIR = prevMagpieDataDir;
    rmTempDir(root);
  });

  const empty = resolveNativeCodexClient({ magpieDataDir: root, codexVersion: 'codex-cli 0.179.2-alpha.1' });
  assert.equal(empty.source, 'codex-default');
  assert.deepEqual(empty.clientInfo, { name: 'codex_cli_rs', version: '0.179.2-alpha.1' });
  assert.equal(empty.httpHeaders.Originator, 'codex_cli_rs');
  assert.equal(empty.httpHeaders.Version, '0.179.2-alpha.1');
  assert.match(empty.httpHeaders['User-Agent'], /^codex_cli_rs\/0\.179\.2-alpha\.1 /);

  writeFile(path.join(root, 'client-shapes.json'), JSON.stringify({
    codex: {
      originator: ['Codex Desktop'],
      'user-agent': ['Codex Desktop/0.178.0-alpha.5 (Windows 10.0.26100; x86_64)'],
      version: ['0.178.0-alpha.5'],
      'X-Codex-Routing-Hint': ['model=auto/gpt-6.3-astra'],
      'X-Codex-Exclude': ['tools,usage.attribution'],
      'X-Codex-Exclude-Stream-Fields': ['delta.sequence_number'],
      'X-Codex-Beta-Features': ['remote_compaction_v2'],
    },
  }));
  const loaded = resolveNativeCodexClient({ magpieDataDir: root, codexVersion: 'codex-cli 0.179.2-alpha.1' });
  assert.equal(loaded.source, 'magpie-client-shapes');
  assert.deepEqual(loaded.clientInfo, { name: 'Codex Desktop', version: '0.178.0-alpha.5' });
  assert.deepEqual(loaded.httpHeaders, {
    Originator: 'Codex Desktop',
    'User-Agent': 'Codex Desktop/0.178.0-alpha.5 (Windows 10.0.26100; x86_64)',
    Version: '0.178.0-alpha.5',
  });
  assert.equal('X-Codex-Routing-Hint' in loaded.httpHeaders, false);
  assert.equal('X-Codex-Exclude' in loaded.httpHeaders, false);
});

test('runAppServerWorker 发送来自 Magpie client-shapes 的原生 Codex 标识', async (context) => {
  const root = makeTempDir('gempie-native-wire-');
  const prevMagpieDataDir = process.env.MAGPIE_DATA_DIR;
  delete process.env.MAGPIE_DATA_DIR;
  writeFile(path.join(root, 'client-shapes.json'), JSON.stringify({
    codex: {
      Originator: ['Codex Desktop'],
      'User-Agent': ['Codex Desktop/0.178.0-alpha.5 (Windows 10.0.26100; x86_64)'],
      Version: ['0.178.0-alpha.5'],
      'X-Codex-Routing-Hint': ['model=auto/gpt-6.3-astra'],
      'X-Codex-Exclude': ['tools'],
    },
  }));

  const seenWs = [];
  const { wsUrl } = await startLocalWsRpcServer(context, (msg, send) => {
    seenWs.push(msg);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-test' } } });
    } else if (msg.method === 'thread/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-native-1' } } });
    } else if (msg.method === 'turn/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-native-1', item: { id: 'm1', type: 'agentMessage', text: 'NATIVE_WS_OK' } } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-native-1', turn: { id: 'turn-1', status: 'completed', items: [] } } });
    }
  });

  context.after(() => {
    if (prevMagpieDataDir === undefined) delete process.env.MAGPIE_DATA_DIR;
    else process.env.MAGPIE_DATA_DIR = prevMagpieDataDir;
    rmTempDir(root);
  });

  const wsRes = await runAppServerWorker(wsUrl, {
    cwd: root,
    input: 'ping',
    model: 'auto/gpt-6.3-astra',
    sandbox: 'read-only',
    runLogFile: path.join(root, 'ws.log'),
    quiet: true,
    magpieDataDir: root,
  });
  assert.equal(wsRes.exit_code, 0);
  const initCall = seenWs.find((m) => m.method === 'initialize');
  assert.deepEqual(initCall.params.clientInfo, { name: 'Codex Desktop', version: '0.178.0-alpha.5' });
  assert.notEqual(initCall.params.clientInfo.name, 'gempie');
});

async function createPipelineRework(context) {
  const root = makeTempDir('mhk-pipeline-rework-');
  const workspace = path.join(root, 'workspace');
  const spec = path.join(root, 'spec.md');
  const reviews = [];
  let revision = 0;
  const { codexBin } = await createMockAppServerCodexBin(context, root, ({ threadStart, turnStart }) => {
    const isJudge = threadStart?.sandbox === 'read-only';
    if (isJudge) {
      reviews.push(turnStart?.input?.[0]?.text || '');
      const first = reviews.length === 1;
      return {
        text: [
          first ? '独立裁判结论: IMPL_FIX' : '独立裁判结论: PASS',
          first ? '需求贴合与 Scope 纯净度: 3/5' : '需求贴合与 Scope 纯净度: 5/5',
          '边界与异常完备性: 5/5',
          '架构契约一致性: 5/5',
          '可运行证据完整度: 5/5',
          first ? '阻塞项: PIPELINE_FIRST_BLOCKER' : '',
        ].join('\n'),
      };
    }
    writeFile(path.join(workspace, 'a.js'), `const a = ${++revision};\n`);
    return { text: `write rev ${revision}` };
  });
  context.after(() => rmTempDir(root));
  const env = {
    ...process.env, USERPROFILE: root, HOME: root, LOCALAPPDATA: path.join(root, 'local'),
    GEMPIE_HOME: path.join(root, 'control'), MAGPIE_DATA_DIR: path.join(root, 'data'),
    CODEX_HOME: path.join(root, 'codex'), CODEX_BIN: codexBin,
  };
  for (const agent of ['fast-coder', 'dev-worker', 'code-reviewer']) {
    writeFile(path.join(env.CODEX_HOME, 'agents', `${agent}.toml`), 'model = "auto/gpt-6.2-sol"\n');
  }
  writeFile(path.join(workspace, 'a.js'), 'const a = 0;\n');
  writeFile(spec, '## Scope\n- `a.js`\n');
  writeFile(path.join(workspace, '.gempie-verify.json'), JSON.stringify({
    serial: [{ name: 'check', cmd: process.execPath, args: ['--check', 'a.js'] }],
  }));
  const init = runNode(HANDOFF, ['init', '--dir', workspace, '--scope', 'a.js'], { env });
  assert.equal(init.status, 0, init.stdout);
  const { task_id, state_path, plan_path } = JSON.parse(init.stdout);
  const state = () => JSON.parse(fs.readFileSync(state_path, 'utf8'));
  const run = async (command, exitCode, ...flags) => {
    const result = await execFileAsync(process.execPath, [
      WORKER, command, '--task', task_id, '--channel', 'app-server', ...flags,
    ], { env, timeout: 15000 }).catch((error) => error);
    assert.equal(result.code ?? 0, exitCode, result.stdout || result.stderr || result.message);
    return JSON.parse(result.stdout);
  };
  const pipeline = (exitCode, ...flags) => run('pipeline', exitCode, '--spec-file', spec, ...flags);
  const first = await pipeline(3);
  assert.equal(first.stage, 'judge_failed');
  const { judge_report_path } = first.judge;
  assert.equal(state().attempt, 1);
  assert.equal(reviews.length, 1);
  assert.doesNotMatch(reviews[0], /\[增量复审模式/);
  const report = fs.readFileSync(judge_report_path, 'utf8');
  assert.ok(report.includes(`[裁判角色: code-reviewer | 规格: ${plan_path}]`));
  assert.match(report, /独立裁判结论: IMPL_FIX/);
  const rerun = async (...flags) => {
    const result = await pipeline(0, ...flags);
    assert.equal(result.ok, true);
    assert.equal(state().attempt, 2);
    assert.deepEqual(result.judge.results.map((item) => item.subagent), ['code-reviewer']);
    assert.equal(reviews.length, 2);
    return reviews[1];
  };
  return { run, rerun, reviews, report, reportPath: judge_report_path };
}

test('pipeline 返工第二轮自动向 code-reviewer 提供上轮阻塞项', async (context) => {
  const { rerun } = await createPipelineRework(context);
  const input = await rerun();
  assert.match(input, /\[增量复审模式[\s\S]*阻塞项: PIPELINE_FIRST_BLOCKER/);
});

test('pipeline 返工显式关闭增量复审时执行全量评审', async (context) => {
  const { rerun } = await createPipelineRework(context);
  assert.doesNotMatch(await rerun('--only-failed-dimensions=false'), /\[增量复审模式|PIPELINE_FIRST_BLOCKER/);
});

test('pipeline 返工遇到旧角色时显式增量报错，自动复审回退全量', async (context) => {
  const { run, rerun, reviews, report, reportPath } = await createPipelineRework(context);
  writeFile(reportPath, report.replace('[裁判角色: code-reviewer |', '[裁判角色: contract-checker |'));
  const explicit = await run('judge', 2, '--agent', 'code-reviewer', '--only-failed-dimensions');
  assert.equal(explicit.code, 'NO_MATCHING_FAILED_REVIEWERS');
  assert.equal(reviews.length, 1);
  assert.doesNotMatch(await rerun(), /\[增量复审模式|PIPELINE_FIRST_BLOCKER/);
});

test('resolveModelCatalogPath 与 loadCatalogModelSlugs 遵循 config.toml model_catalog_json', (context) => {
  const root = makeTempDir('mhk-catalog-resolve-');
  const codexHome = path.join(root, '.codex');
  const extCatalog = path.join(root, 'external-models.json');
  context.after(() => rmTempDir(root));
  writeFile(path.join(codexHome, 'magpie-models.json'), JSON.stringify({ models: [{ slug: 'auto/gpt-6.3-astra' }, { slug: 'auto/gpt-6.2-sol' }] }));
  writeFile(path.join(codexHome, 'config.toml'), 'model_catalog_json = "magpie-models.json"\n');
  assert.equal(resolveModelCatalogPath(codexHome), path.join(codexHome, 'magpie-models.json'));
  const slugs = loadCatalogModelSlugs(codexHome);
  assert.ok(slugs.has('auto/gpt-6.3-astra'));
  assert.ok(slugs.has('auto/gpt-6.2-sol'));

  writeFile(extCatalog, JSON.stringify([{ id: 'auto/gpt-6.1-terra' }]));
  writeFile(path.join(codexHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(extCatalog)}\n`);
  assert.equal(resolveModelCatalogPath(codexHome), extCatalog);
  assert.deepEqual([...loadCatalogModelSlugs(codexHome)], ['auto/gpt-6.1-terra']);

  fs.unlinkSync(path.join(codexHome, 'config.toml'));
  assert.equal(resolveModelCatalogPath(codexHome), path.join(codexHome, 'magpie-desktop-models.json'));
});

test('probeToolchain 与 formatToolchainHint 在 Go 工具链缺失时输出统一提示', (context) => {
  const root = makeTempDir('mhk-toolchain-');
  const emptyBin = path.join(root, 'empty-bin');
  const controlRoot = path.join(root, 'control');
  context.after(() => rmTempDir(root));
  fs.mkdirSync(emptyBin, { recursive: true });
  writeFile(path.join(root, 'go.mod'), 'module example.com/demo\n');
  const info = probeToolchain({ workDir: root, env: { PATH: emptyBin }, noCache: true, controlRoot });
  assert.deepEqual(info.missing, ['go', 'gofmt']);
  const hint = formatToolchainHint(info);
  assert.match(hint, /\[本机工具链\]/);
  assert.match(hint, /go: unavailable/);
  assert.match(hint, /gofmt: unavailable/);
  assert.match(hint, /禁止跨磁盘搜索缺失的编译器/);

  const okBin = path.join(root, 'go-bin');
  const ext = process.platform === 'win32' ? '.cmd' : '';
  writeFile(path.join(okBin, `go${ext}`), '');
  writeFile(path.join(okBin, `gofmt${ext}`), '');
  const okInfo = probeToolchain({ workDir: root, env: { PATH: okBin }, noCache: true, controlRoot });
  assert.deepEqual(okInfo.missing, []);
  assert.equal(formatToolchainHint(okInfo), '');
});

test('resolveWorkerStallTimeoutSec 按角色分层且支持 turbo 与显式覆盖', () => {
  assert.equal(resolveWorkerStallTimeoutSec({ agentName: 'file-searcher' }), 120);
  assert.equal(resolveWorkerStallTimeoutSec({ agentName: 'fast-coder' }), 120);
  assert.equal(resolveWorkerStallTimeoutSec({ agentName: 'code-reviewer' }), 150);
  assert.equal(resolveWorkerStallTimeoutSec({ agentName: 'dev-worker' }), 180);
  assert.equal(resolveWorkerStallTimeoutSec({ agentName: 'dev-worker', turbo: true }), 75);
  assert.equal(resolveWorkerStallTimeoutSec({ agentName: 'dev-worker', explicitStallTimeoutSec: 0 }), 0);
  assert.equal(resolveWorkerStallTimeoutSec({ agentName: 'fast-coder', explicitStallTimeoutSec: 210 }), 210);
});

test('命令行帮助和参数缺失在派发前返回', () => {
  const help = JSON.parse(runNode(WORKER, ['--help']).stdout);
  assert.ok(help.options['--stall-timeout <sec>']);
  for (const key of ['--spec', '--dir', '--spec-file']) {
    const result = runNode(WORKER, ['research', key]);
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stdout).code, 'MISSING_FLAG_VALUE');
  }
});

test('快照读取中断时保留未知状态', async context => {
  const root = makeTempDir('mhk-interrupted-');
  context.after(() => rmTempDir(root));
  writeFile(path.join(root, 'a.js'), '1');
  const before = await captureScopeDigestSnapshot(root, ['a.js']);
  // 故障注入，模拟文件在读取期间失去访问权限。
  context.mock.method(fs, 'createReadStream', async function* () {
    yield Buffer.from('1');
    throw new Error('read interrupted');
  });
  const after = await captureScopeDigestSnapshot(root, ['a.js']);
  assert.equal(hasScopeSnapshotChanged(before, after), null);
});

test('captureScopeDigestSnapshot 与 hasScopeSnapshotChanged 覆盖增删改、无改与通配符未知', async (context) => {
  const root = makeTempDir('mhk-scope-snap-');
  context.after(() => rmTempDir(root));
  writeFile(path.join(root, 'a.js'), 'export const a = 1;\n');
  const large = path.join(root, 'large.bin');
  const descriptor = fs.openSync(large, 'w');
  fs.ftruncateSync(descriptor, 64 * 1024 * 1024);
  fs.closeSync(descriptor);
  let heartbeat = false;
  setImmediate(() => { heartbeat = true; });
  const largeSnapshot = await captureScopeDigestSnapshot(root, ['large.bin']);
  assert.equal(heartbeat, true);
  const { createHash } = await import('node:crypto');
  const expected = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 64; i++) expected.update(chunk);
  assert.equal(largeSnapshot.entries.get('large.bin'), 'file:' + expected.digest('hex'));
  assert.equal((await captureScopeDigestSnapshot(root, ['.', '../external'])).complete, false);
  const snap0 = await captureScopeDigestSnapshot(root, ['a.js', 'b.js']);
  assert.equal(snap0.complete, true);
  assert.equal(hasScopeSnapshotChanged(snap0, await captureScopeDigestSnapshot(root, ['a.js', 'b.js'])), false);

  writeFile(path.join(root, 'a.js'), 'export const a = 2;\n');
  assert.equal(hasScopeSnapshotChanged(snap0, await captureScopeDigestSnapshot(root, ['a.js', 'b.js'])), true);

  const snap1 = await captureScopeDigestSnapshot(root, ['a.js', 'b.js']);
  writeFile(path.join(root, 'b.js'), 'export const b = 1;\n');
  assert.equal(hasScopeSnapshotChanged(snap1, await captureScopeDigestSnapshot(root, ['a.js', 'b.js'])), true);

  const snap2 = await captureScopeDigestSnapshot(root, ['a.js', 'b.js']);
  fs.unlinkSync(path.join(root, 'b.js'));
  assert.equal(hasScopeSnapshotChanged(snap2, await captureScopeDigestSnapshot(root, ['a.js', 'b.js'])), true);

  const globSnap = await captureScopeDigestSnapshot(root, ['src/*.js']);
  assert.equal(globSnap.complete, false);
  assert.equal(hasScopeSnapshotChanged(globSnap, await captureScopeDigestSnapshot(root, ['src/*.js'])), null);
});

test('executeWorkerPool 在 agentMessage 完成后等待退出确认，避免误报 APP_SERVER_STALLED', async (context) => {
  const root = makeTempDir('mhk-stall-fallback-');
  const ws = path.join(root, 'ws');
  const codexHome = path.join(root, '.codex');
  isolateWorkerRuntime(context, root);
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  const target = path.join(ws, 'app.js');
  writeFile(target, 'export const v = 1;\n');
  const spec = path.join(root, 'spec.md');
  writeFile(spec, '## Scope\n- `app.js`\n');
  const modeFile = path.join(root, 'mode.txt');
  writeFile(modeFile, 'stall-with-write');

  const hybridBin = createMockCodexBin(root, `
    import crypto from 'node:crypto';
    import fs from 'node:fs';
    import http from 'node:http';
    const listenIdx = process.argv.indexOf('--listen');
    if (!process.argv.includes('app-server') || listenIdx < 0) {
      process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr-exec' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'exec fallback ok' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
      process.exit(0);
    }
    const port = Number(new URL(process.argv[listenIdx + 1]).port);
    const sendText = (socket, obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    const srv = http.createServer();
    srv.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: ' + accept, '\\r\\n'].join('\\r\\n'));
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = Boolean(buf[1] & 0x80);
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) return;
          const raw = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
          if (masked) { const mask = buf.subarray(offset, offset + 4); for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3]; }
          buf = buf.subarray(offset + maskLen + len);
          if (opcode === 0x08) { socket.end(); return; }
          if (opcode !== 0x01) continue;
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.method === 'initialize') { sendText(socket, { jsonrpc: '2.0', id: msg.id, result: {} }); continue; }
          if (msg.method === 'thread/start') { sendText(socket, { jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } }); continue; }
          if (msg.method === 'turn/start') {
            const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
            sendText(socket, { jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
            sendText(socket, { jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-1' } } });
            sendText(socket, { jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr-1', item: { id: 'm1', type: 'agentMessage', text: '准备写入' } } });
            if (mode === 'stall-with-write') {
              fs.writeFileSync(${JSON.stringify(target)}, 'export const v = 2;\\n', 'utf8');
            }
          }
        }
      });
    });
    srv.listen(port, '127.0.0.1');
    process.on('SIGTERM', () => srv.close(() => process.exit(0)));
  `);
  const baseWorker = (id) => ({
    id, label: id, spec_file: spec, scope_entries: ['app.js'],
    agent_preset: { name: 'dev-worker', model: 'auto/gpt-6.3-astra', developer_instructions: '' },
    effective_model: 'auto/gpt-6.3-astra', model_for_cli: 'auto/gpt-6.3-astra',
    effective_effort: 'medium', effective_subagent_effort: 'medium', service_tier: '',
    sandbox: 'workspace-write', logical_sandbox: 'workspace-write', require_git: false,
    ephemeral: true, no_subagents: true, prompt_input: 'edit app.js',
    attempt_summary_file: path.join(root, `${id}-summary.md`),
    attempt_run_log_file: path.join(root, `${id}-run.log`),
  });

  const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--scope', 'app.js']).stdout);
  const running = executeWorkerPool({
    task: { task_id: init.task_id },
    workers: [baseWorker('W1')],
    workDir: ws,
    channel: 'auto',
    codexBin: { bin: hybridBin, version: '0.178.0', is_override: false },
    codexHome,
    stallTimeoutSec: 0.2,
    ttftTimeoutSec: 5,
    quiet: true,
    actionName: 'parallel',
  });
  const activity = () => JSON.parse(runNode(HANDOFF, ['doctor', '--json']).stdout).active.tasks[0].worker_active;
  while (!fs.existsSync(path.join(root, 'W1-run.log'))) {
    if (await Promise.race([running, new Promise(resolve => setTimeout(() => resolve(null), 25))])) break;
  }
  const active = activity();
  const out1 = await running;
  assert.equal(active, true);
  assert.equal(activity(), false);
  assert.equal(out1.results[0].exit_code, 126);
  assert.equal(out1.results[0].has_file_change, true);
  assert.equal(out1.results[0].file_change_status, 'changed');
  assert.equal(out1.results[0].file_change_source, 'scope-snapshot');
  assert.equal(out1.results[0].retries_stall, 0);
  assert.equal(out1.results[0].last_event_method, 'item/completed');
  assert.equal(out1.results[0].last_item_type, 'agentMessage');
  assert.equal(out1.results[0].first_token_seen, true);
  assert.ok(out1.results[0].silence_ms > 0);
  assert.equal(out1.results[0].termination_reason, 'APP_SERVER_STALLED');

  writeFile(modeFile, 'stall-without-write');
  const execRes = await executeWorkerPool({
    workers: [baseWorker('W2')],
    workDir: ws,
    channel: 'auto',
    codexBin: { bin: hybridBin, version: '0.178.0', is_override: false },
    codexHome,
    stallTimeoutSec: 0.2,
    ttftTimeoutSec: 5,
    quiet: true,
    actionName: 'parallel',
  });
  assert.equal(execRes.results[0].exit_code, 0);
  assert.equal(execRes.results[0].channel, 'exec');
  assert.equal(execRes.results[0].retries_stall, 1);
  assert.equal(execRes.results[0].fallback_channel, 'exec');
  assert.equal(execRes.results[0].termination_reason, 'COMPLETED');
  const noScope = await executeWorkerPool({
    workers: [{ ...baseWorker('W3'), scope_entries: [] }],
    workDir: ws, channel: 'auto', codexHome, quiet: true,
    codexBin: { bin: hybridBin, version: '0.178.0', is_override: false },
    stallTimeoutSec: 0.2, ttftTimeoutSec: 5, actionName: 'parallel',
  });
  assert.equal(noScope.results[0].file_change_status, 'unknown');
  assert.equal(noScope.results[0].retries_stall, 0);
  const stats = runNode(WORKER, ['stats', '--json-only']);
  assert.equal(JSON.parse(stats.stdout).total_calls, 4);
  assert.equal(execRes.results[0].file_change_status, 'unchanged');
  assert.equal(execRes.results[0].file_change_source, 'verified-none');
  assert.match(execRes.results[0].summary_preview, /exec fallback ok/);
});

test('runLockedJudge 在派发前拦截 Scope 越界、缺失验证证据与验证失败且不消耗配额', async (context) => {
  const root = makeTempDir('mhk-judge-preflight-');
  const controlDir = path.join(root, 'control');
  const codexHome = path.join(root, '.codex');
  const ws = path.join(root, 'ws');
  const spec = path.join(ws, 'spec.md');
  let hits = 0;
  const { codexBin } = await createMockAppServerCodexBin(context, root, () => {
    hits++;
    return { text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5\n边界与异常完备性: 5/5\n架构契约一致性: 5/5\n可运行证据完整度: 5/5' };
  });
  context.after(() => rmTempDir(root));
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(spec, '## Scope\n- `a.js`\n');
  const env = { GEMPIE_HOME: controlDir, CODEX_HOME: codexHome, CODEX_BIN: codexBin };
  const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '裁判前置预检测试', '--scope', 'a.js'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', init.task_id, '--phase', 'EXEC'], { env });

  const missing = runNode(WORKER, ['judge', '--task', init.task_id, '--spec-file', spec, '--channel', 'app-server'], { env });
  assert.equal(missing.status, 2, missing.stdout);
  assert.equal(JSON.parse(missing.stdout).code, 'VERIFY_EVIDENCE_MISSING');
  assert.equal(hits, 0);

  const inspect = JSON.parse(runNode(HANDOFF, ['inspect', '--task', init.task_id], { env }).stdout);
  assert.equal(inspect.task.phase, 'EXEC');
  writeFile(inspect.task.verify_log_path, [
    'Attempt-ID: ' + inspect.task.execution_token,
    'Workspace-SHA256: ' + '0'.repeat(64),
    '[VerifyGate] Contract: test', '--- [Test] node --test ---', 'ExitCode: 0',
  ].join('\n'));
  const stale = runNode(WORKER, ['judge', '--task', init.task_id, '--spec-file', spec], { env });
  assert.equal(JSON.parse(stale.stdout).verify_status, 'stale');
  assert.equal(JSON.parse(stale.stdout).preflight_phase, 'EXEC');
  writeFile(inspect.task.verify_log_path, [
    'Attempt-ID: ' + inspect.task.execution_token,
    'Workspace-SHA256: ' + inspect.workspace_revision,
    '[VerifyGate] Contract: test',
    '--- [Test] node --test ---',
    'ExitCode: 1',
  ].join('\n'));
  const failed = runNode(WORKER, ['judge', '--task', init.task_id, '--spec-file', spec, '--channel', 'app-server'], { env });
  assert.equal(failed.status, 2, failed.stdout);
  assert.equal(JSON.parse(failed.stdout).code, 'VERIFY_FAILED');
  assert.equal(JSON.parse(fs.readFileSync(inspect.task.state_path, 'utf8')).phase, 'FIX_REQUIRED');
  assert.equal(hits, 0);

  writeFile(inspect.task.verify_log_path, [
    `Attempt-ID: ${inspect.task.execution_token}`,
    `Workspace-SHA256: ${inspect.workspace_revision}`,
    '[VerifyGate] Contract: test',
    '--- [Test] node --test ---',
    'ExitCode: 0',
  ].join('\n'));
  writeFile(path.join(ws, 'extra.js'), 'export const extra = 1;\n');
  const drift = runNode(WORKER, ['judge', '--task', init.task_id, '--spec-file', spec, '--channel', 'app-server'], { env });
  assert.equal(drift.status, 2, drift.stdout);
  const driftOut = JSON.parse(drift.stdout);
  assert.equal(driftOut.code, 'SCOPE_DRIFT_BEFORE_JUDGE');
  assert.ok(driftOut.scope_violations.includes('extra.js'));
  assert.equal(driftOut.preflight_phase, 'FIX_REQUIRED');
  assert.equal(hits, 0);
  const budgetFile = path.join(controlDir, 'runtime', 'judge-budgets', judgeBudgetId(inspect.task) + '.json');
  assert.equal(fs.existsSync(budgetFile), false);
});

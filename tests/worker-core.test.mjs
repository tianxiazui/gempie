import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { KIT_ROOT, createMockCodexBin, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { runPreJudgeChecksAsync } from '../scripts/pre-judge-check.mjs';
import { HTTP_WRITE_RESPONSE_FORMAT, acquireAppServerEndpoint, buildCodexArgs, buildChildEnvWithManagedBin, collectCodexDisableArgs, runAppServerWorker, runCodexStreaming, runDirectHttpWorker, selectExecutionChannel, shutdownActiveAppServers } from '../scripts/worker-runtime.mjs';
import { commitHardlinkOverlay, createHardlinkOverlay, executeWorkerPool } from '../scripts/dag-scheduler.mjs';
import { resolveKernelLockEndpoint, splitJudgeReviewerSections } from '../scripts/harness-lib.mjs';

const execFileAsync = promisify(execFile);
const WORKER = path.join(KIT_ROOT, 'scripts', 'codex-worker.mjs');
const HANDOFF = path.join(KIT_ROOT, 'scripts', 'handoff.mjs');

test('HTTP 拒绝失败、未完成、空响应、工具耗尽和无效补丁，角色跨轮保留', async (context) => {
  const root = makeTempDir('mhk-http-');
  const target = path.join(root, 'target.js');
  const summaryFile = path.join(root, 'summary.md');
  writeFile(target, 'original');
  const requests = [];
  const replies = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.end(JSON.stringify(replies.shift()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.close();
    rmTempDir(root);
  });
  const run = (...responses) => {
    replies.push(...responses);
    return runDirectHttpWorker({
      gatewayUrl: `http://127.0.0.1:${server.address().port}`, model: 'luna', effort: 'max',
      input: '本地测试', instructions: '角色正文', workDir: root, summaryFile,
      runLogFile: path.join(root, 'run.log'), maxTurns: 2, allowedScope: ['target.js'],
      sandbox: responses[0]?.output ? 'read-only' : 'workspace-write',
    });
  };
  const patch = (content) => JSON.stringify({ edits: [{ path: 'target.js', content }] });
  const completed = { status: 'completed', output_text: patch('updated') };
  const tools = { status: 'completed', id: 'previous', output: [
    { type: 'function_call', name: 'list_files', arguments: '{}', call_id: 'call' },
  ] };
  for (const response of [
    { ...completed, status: 'failed' }, { ...completed, status: 'incomplete' },
    { ...completed, error: { message: '失败' } }, { output_text: patch('updated') },
    ...['', '  ', 'ok', '{"edits":[]}', '{"edits":[{}]}', '```json\n{\n```', patch('original')]
      .map((output_text) => ({ status: 'completed', output_text })),
  ]) {
    const result = await run(response);
    assert.notEqual(result.exit_code, 0, JSON.stringify(response));
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');
    assert.equal(fs.existsSync(summaryFile), false);
  }
  await context.test('多个独立 JSON 代码块拒绝写入', async () => {
    const blocks = ['first', 'second'].map((content) => '```json\n' + patch(content) + '\n```');
    const result = await run({ ...completed, output_text: blocks.join('\n') });
    assert.notEqual(result.exit_code, 0);
    assert.match(result.summary, /HTTP 补丁包含多个 JSON 代码块/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');

    const withPrefixedFence = ['```js\nconst a = 1;\n```', '```json\n' + patch('prefixed') + '\n```'].join('\n');
    const prefixedRes = await run({ ...completed, output_text: withPrefixedFence });
    assert.notEqual(prefixedRes.exit_code, 0);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original');

    for (const trailingFence of ['  ```json\n' + patch('indented') + '\n  ```', '~~~json\n' + patch('tilde') + '\n~~~']) {
      const mixed = ['```json\n' + patch('first') + '\n```', trailingFence].join('\n');
      const mixedRes = await run({ ...completed, output_text: mixed });
      assert.notEqual(mixedRes.exit_code, 0);
      assert.equal(fs.readFileSync(target, 'utf8'), 'original');
    }
  });
  assert.notEqual((await run({ status: 'completed', output: [] })).exit_code, 0);
  const exhausted = await run(tools, tools);
  assert.notEqual(exhausted.exit_code, 0);
  assert.match(exhausted.summary, /轮次耗尽/);
  assert.equal(fs.existsSync(summaryFile), false);
  assert.equal((await run(tools, { status: 'completed', output_text: '已完成' })).exit_code, 0);
  assert.equal(requests.at(-1).previous_response_id, 'previous');
  assert.equal(requests.at(-1).instructions, '角色正文');
  assert.equal((await run(completed)).exit_code, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'updated');
  await context.test('完整写入包含 Markdown 代码块的文本', async () => {
    for (const fence of ['```', '````']) {
      const content = '```js\nconst x = 1;\n```\n' + fence.length;
      const output_text = [fence + 'json', patch(content), fence].join('\r\n');
      const result = await run({ ...completed, output_text });
      assert.equal(result.exit_code, 0, result.summary);
      assert.equal(fs.readFileSync(target, 'utf8'), content);
    }
  });
});

test('仅绑定模型的只读角色从 Magpie 恢复正文，并保持只读', (context) => {
  const root = makeTempDir('gempie-preset-');
  context.after(() => rmTempDir(root));
  const env = { GEMPIE_HOME: path.join(root, 'control'), CODEX_HOME: path.join(root, 'codex'), MAGPIE_LIBRARY_JSON: path.join(root, 'library.json') };
  const name = 'backend-code-reviewer';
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

test('HTTP 可写节点自动注入 Scope 原文并在单轮内完成落盘', async (context) => {
  const root = makeTempDir('mhk-http-write-');
  const target = path.join(root, 'target.js');
  const summaryFile = path.join(root, 'summary.md');
  writeFile(target, 'export const v = 1;\n');

  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({
      id: 'resp_1',
      status: 'completed',
      output_text: JSON.stringify({ edits: [{ path: 'target.js', content: 'export const v = 42;\n' }] }),
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.close();
    rmTempDir(root);
  });

  const res = await runDirectHttpWorker({
    gatewayUrl: `http://127.0.0.1:${server.address().port}`,
    model: 'auto/gpt-6.3-astra',
    effort: 'medium',
    input: '更新 target.js',
    instructions: '角色指令',
    workDir: root,
    summaryFile,
    runLogFile: path.join(root, 'run.log'),
    sandbox: 'workspace-write',
    allowedScope: ['target.js'],
    maxTurns: 4,
  });
  assert.equal(res.exit_code, 0, res.summary);
  assert.equal(requests.length, 1);
  assert.match(requests[0].input, /<scope_files>/);
  assert.match(requests[0].input, /export const v = 1;/);
  assert.match(requests[0].input, /sha256="[a-f0-9]{64}"/);
  assert.equal(requests[0].tools, undefined);
  assert.equal(fs.readFileSync(target, 'utf8'), 'export const v = 42;\n');
});

test('selectExecutionChannel 按 Scope 规模智能分流，buildCodexArgs 隔离 --remote 参数', (context) => {
  const root = makeTempDir('mhk-chan-');
  context.after(() => rmTempDir(root));
  writeFile(path.join(root, 'small.js'), 'const a = 1;\n');
  writeFile(path.join(root, 'b.js'), 'const b = 2;\n');
  writeFile(path.join(root, 'c.js'), 'const c = 3;\n');
  writeFile(path.join(root, 'huge.js'), 'x'.repeat(50 * 1024));

  assert.equal(selectExecutionChannel({ channel: 'auto', sandbox: 'workspace-write', agentName: 'fast-coder', workDir: root, scopeEntries: ['small.js'] }), 'http');
  assert.equal(selectExecutionChannel({ channel: 'auto', sandbox: 'workspace-write', agentName: 'fast-coder', workDir: root, scopeEntries: [] }), 'app-server');
  assert.equal(selectExecutionChannel({ channel: 'auto', sandbox: 'workspace-write', agentName: 'fast-coder', workDir: root, scopeEntries: ['src/*.js'] }), 'app-server');
  assert.equal(selectExecutionChannel({ channel: 'auto', sandbox: 'workspace-write', agentName: 'fast-coder', workDir: root, scopeEntries: ['small.js', 'b.js', 'c.js'] }), 'app-server');
  assert.equal(selectExecutionChannel({ channel: 'auto', sandbox: 'workspace-write', agentName: 'fast-coder', workDir: root, scopeEntries: ['huge.js'] }), 'app-server');
  assert.equal(selectExecutionChannel({ channel: 'http', sandbox: 'workspace-write', agentName: 'fast-coder', workDir: root, scopeEntries: ['huge.js'] }), 'http');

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
    model: 'auto/gpt-6.3-astra',
    effortForCli: 'medium',
    summaryFile: path.join(root, 's.md'),
  });
  assert.ok(localArgs.includes('--cd'));
  assert.ok(localArgs.includes('--sandbox'));
  assert.ok(localArgs.includes('--ephemeral'));
});

test('executeWorkerPool 在 auto 模式下可写 HTTP 补丁无效时自动兜底 CLI 且隔离遥测', async (context) => {
  const root = makeTempDir('mhk-http-fallback-');
  const target = path.join(root, 'target.js');
  const controlDir = path.join(root, 'control');
  const prodTelemetry = path.join(os.homedir(), '.gempie', 'runtime', 'logs', 'telemetry.jsonl');
  const prodBefore = fs.existsSync(prodTelemetry) ? crypto.createHash('sha256').update(fs.readFileSync(prodTelemetry)).digest('hex') : null;
  const prevGempieHome = process.env.GEMPIE_HOME;
  process.env.GEMPIE_HOME = controlDir;
  writeFile(target, 'before\n');

  let httpCalls = 0;
  const server = http.createServer((_req, res) => {
    httpCalls++;
    res.end(JSON.stringify({ status: 'completed', output_text: 'not valid json patch' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const cliMarker = path.join(root, 'cli-runs.txt');
  const mockBin = createMockCodexBin(root, `
    import fs from 'node:fs';
    import path from 'node:path';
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
    server.close();
    rmTempDir(root);
  });

  const out = await executeWorkerPool({
    workers: [{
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
    }],
    workDir: root,
    maxConcurrent: 2,
    channel: 'auto',
    gatewayUrl: `http://127.0.0.1:${server.address().port}`,
    codexBin: { bin: mockBin, is_override: false },
    codexHome: path.join(root, '.codex'),
    quiet: true,
  });

  assert.equal(httpCalls, 1);
  assert.equal(fs.readFileSync(cliMarker, 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(out.results[0].exit_code, 0);
  assert.equal(out.results[0].channel, 'exec');
  assert.equal(fs.readFileSync(target, 'utf8'), 'after-cli-fallback\n');
  assert.equal(fs.existsSync(path.join(controlDir, 'runtime', 'logs', 'telemetry.jsonl')), true);
  const prodAfter = fs.existsSync(prodTelemetry) ? crypto.createHash('sha256').update(fs.readFileSync(prodTelemetry)).digest('hex') : null;
  assert.equal(prodAfter, prodBefore);
});

test('只读 HTTP 默认 16 轮与收敛提示、read_range 400 行上限及路径越界防护', async (context) => {
  const root = makeTempDir('mhk-ro-http-');
  const outside = makeTempDir('mhk-outside-');
  const longLines = Array.from({ length: 500 }, (_, i) => `line-${i + 1}`).join('\n');
  writeFile(path.join(root, 'big.txt'), longLines);
  writeFile(path.join(outside, 'secret.txt'), 'top-secret');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'), 'file');
    symlinkCreated = true;
  } catch {}

  let turn = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    turn++;
    if (turn === 1) {
      res.end(JSON.stringify({
        id: 'r1', status: 'completed',
        output: [{ type: 'function_call', name: 'read_range', call_id: 'c1', arguments: JSON.stringify({ path: 'big.txt', start_line: 1, end_line: 500 }) }],
      }));
      return;
    }
    if (turn === 2 && symlinkCreated) {
      res.end(JSON.stringify({
        id: 'r2', status: 'completed',
        output: [{ type: 'function_call', name: 'read_range', call_id: 'c2', arguments: JSON.stringify({ path: 'link.txt', start_line: 1, end_line: 10 }) }],
      }));
      return;
    }
    if (turn < 16) {
      res.end(JSON.stringify({
        id: `r${turn}`, status: 'completed',
        output: [{ type: 'function_call', name: 'list_files', call_id: `c${turn}`, arguments: '{}' }],
      }));
      return;
    }
    res.end(JSON.stringify({ id: `r${turn}`, status: 'completed', output_text: '只读收敛完成' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.close();
    rmTempDir(root);
    rmTempDir(outside);
  });

  const res = await runDirectHttpWorker({
    gatewayUrl: `http://127.0.0.1:${server.address().port}`,
    model: 'auto/gpt-6.2-sol',
    effort: 'medium',
    input: '检查大文件',
    workDir: root,
    summaryFile: path.join(root, 'summary.md'),
    runLogFile: path.join(root, 'run.log'),
    sandbox: 'read-only',
  });
  assert.equal(res.exit_code, 0, res.summary);
  assert.equal(requests.length, 16);
  const firstRead = JSON.parse(requests[1].input[0].output);
  assert.equal(firstRead.end_line, 400);
  if (symlinkCreated) {
    const linkRead = JSON.parse(requests[2].input[0].output);
    assert.match(linkRead.error, /路径越界/);
  }
  assert.ok(requests[15].input.some((item) => item.role === 'user' && /剩余最后 1 轮/.test(item.content)));
});

test('auto 模式下只读 HTTP 异常（含网络拒绝、超时、轮次耗尽）仅降级 CLI 一次，显式 http 不降级', async (context) => {
  const root = makeTempDir('mhk-ro-fallback-');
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
  const closedServer = http.createServer();
  await new Promise((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
  const deadPort = closedServer.address().port;
  await new Promise((resolve) => closedServer.close(resolve));
  const exhaustServer = http.createServer((_req, res) => {
    res.end(JSON.stringify({ id: 'ex', status: 'completed', output: [{ type: 'function_call', name: 'list_files', call_id: 'c1', arguments: '{}' }] }));
  });
  await new Promise((resolve) => exhaustServer.listen(0, '127.0.0.1', resolve));
  const slowServer = http.createServer((_req, _res) => {});
  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    if (prevGempieHome === undefined) delete process.env.GEMPIE_HOME;
    else process.env.GEMPIE_HOME = prevGempieHome;
    exhaustServer.closeAllConnections?.();
    slowServer.closeAllConnections?.();
    exhaustServer.close();
    slowServer.close();
    rmTempDir(root);
  });

  const makeWorker = (channel) => ({
    id: 'R1', label: 'R1', deps: [],
    agent_preset: { name: 'file-searcher', developer_instructions: '探查' },
    effective_model: 'auto/gpt-6.3-astra', model_for_cli: 'auto/gpt-6.3-astra',
    effective_effort: 'medium', effective_subagent_effort: 'medium', service_tier: '',
    logical_sandbox: 'read-only', sandbox: 'read-only', scope_entries: [],
    prompt_input: '探查', spec_file: path.join(root, 'spec.md'),
    attempt_summary_file: path.join(root, 'summary.md'), attempt_run_log_file: path.join(root, 'run.log'),
    require_git: false, ephemeral: true, no_subagents: true, channel,
  });

  const countExecRuns = () => fs.existsSync(execMarker) ? fs.readFileSync(execMarker, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0;
  const countAppRuns = () => fs.existsSync(appMarker) ? fs.readFileSync(appMarker, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0;

  const autoOut = await executeWorkerPool({
    workers: [makeWorker('auto')],
    workDir: root, maxConcurrent: 1, channel: 'auto',
    gatewayUrl: `http://127.0.0.1:${deadPort}`,
    codexBin: { bin: mockBin, is_override: false }, codexHome: path.join(root, '.codex'),
    quiet: true, actionName: 'research',
  });
  assert.equal(autoOut.results[0].exit_code, 0);
  assert.equal(autoOut.results[0].channel, 'exec');
  assert.equal(countExecRuns(), 1);
  assert.equal(countAppRuns(), 0);

  const exhaustOut = await executeWorkerPool({
    workers: [makeWorker('auto')],
    workDir: root, maxConcurrent: 1, channel: 'auto',
    gatewayUrl: `http://127.0.0.1:${exhaustServer.address().port}`,
    codexBin: { bin: mockBin, is_override: false }, codexHome: path.join(root, '.codex'),
    quiet: true, actionName: 'research',
  });
  assert.equal(exhaustOut.results[0].exit_code, 0);
  assert.equal(exhaustOut.results[0].channel, 'exec');
  assert.equal(countExecRuns(), 2);
  assert.equal(countAppRuns(), 0);

  const timeoutOut = await executeWorkerPool({
    workers: [makeWorker('auto')],
    workDir: root, maxConcurrent: 1, channel: 'auto',
    gatewayUrl: `http://127.0.0.1:${slowServer.address().port}`,
    codexBin: { bin: mockBin, is_override: false }, codexHome: path.join(root, '.codex'),
    timeoutSec: 0.05, quiet: true, actionName: 'research',
  });
  assert.equal(timeoutOut.results[0].exit_code, 0);
  assert.equal(timeoutOut.results[0].channel, 'exec');
  assert.equal(countExecRuns(), 3);
  assert.equal(countAppRuns(), 0);

  const httpOut = await executeWorkerPool({
    workers: [makeWorker('http')],
    workDir: root, maxConcurrent: 1, channel: 'http',
    gatewayUrl: `http://127.0.0.1:${deadPort}`,
    codexBin: { bin: mockBin, is_override: false }, codexHome: path.join(root, '.codex'),
    quiet: true, actionName: 'research',
  });
  assert.notEqual(httpOut.results[0].exit_code, 0);
  assert.equal(httpOut.results[0].channel, 'http');
  assert.equal(countExecRuns(), 3);
  assert.equal(countAppRuns(), 0);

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
    gatewayUrl: `http://127.0.0.1:${deadPort}`,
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
    emit({ type: 'item.completed', item: { id: 't1', type: 'command_execution' } });
    emit({ type: 'item.completed', item: { id: 't2', type: 'command_execution' } });
    emit({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 100 } });
    emit({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
  `);
  const appRes = await runCodexStreaming(mockBin, [], {
    cwd: root, input: 'hi', runLogFile: path.join(root, 'stream-app.log'), quiet: true, channel: 'app-server',
    timeoutSec: 0, stallTimeoutSec: 0, ttftTimeoutSec: 0, nowFn: () => ticks[Math.min(tickIdx++, ticks.length - 1)],
  });
  assert.equal(appRes.exit_code, 0);
  assert.equal(appRes.channel, 'app-server');
  assert.equal(appRes.duration_ms, 440);
  assert.equal(appRes.telemetry.rate_duration_ms, 200);
  assert.equal(appRes.telemetry.output_tokens_per_sec, 500);
  const execRes = await runCodexStreaming(mockBin, [], {
    cwd: root, input: 'hi', runLogFile: path.join(root, 'stream-exec.log'), quiet: true, channel: 'exec',
  });
  assert.equal(execRes.channel, 'exec');
});

test('环境提示仅在非 raw-spec 注入，gate 派发异构裁判并校验缺失预设，stats 保留 output_tps', async (context) => {
  const root = makeTempDir('mhk-gate-stats-');
  const controlDir = path.join(root, 'control');
  const codexHome = path.join(root, '.codex');
  const ws = path.join(root, 'ws');
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify({
      status: 'completed',
      output_text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5\n边界与异常完备性: 5/5\n架构契约一致性: 5/5\n可运行证据完整度: 5/5',
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.closeAllConnections?.();
    server.close();
    rmTempDir(root);
  });
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'file-searcher.toml'), 'model = "auto/gpt-6.1-terra"\n');
  writeFile(path.join(codexHome, 'agents', 'backend-code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(codexHome, 'agents', 'frontend-code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(path.join(ws, 'view.tsx'), 'export const View = () => null;\n');
  const spec = path.join(ws, 'spec.md');
  writeFile(spec, '## Scope\n- `a.js`\n');
  writeFile(path.join(controlDir, 'runtime', 'logs', 'telemetry.jsonl'), JSON.stringify({
    timestamp: new Date().toISOString(),
    task_id: 't1', model: 'auto/gpt-6.2-sol', exit_code: 0, duration_ms: 1000, rate_duration_ms: 1000,
    usage: { uncached_input_tokens: 100, cached_input_tokens: 0, output_tokens: 50 },
  }) + '\n');

  const env = { GEMPIE_HOME: controlDir, CODEX_HOME: codexHome, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${server.address().port}` };
  const initRes = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '测试默认裁判', '--scope', 'a.js'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', initRes.task_id, '--phase', 'EXEC'], { env });
  const { stdout: gateStdout } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', initRes.task_id, '--spec-file', spec, '--no-verify', '--channel', 'http'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  const gateRes = JSON.parse(gateStdout);
  assert.equal(gateRes.ok, true, JSON.stringify(gateRes));
  assert.equal(gateRes.judge.total_workers, 1);
  assert.equal(gateRes.judge.results[0].model, 'auto/gpt-6.2-sol');
  assert.equal(gateRes.judge.results[0].spec_file, spec);

  const mixedInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '混合裁判路由', '--scope', 'a.js,view.tsx'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', mixedInit.task_id, '--phase', 'EXEC'], { env });
  const spec2 = path.join(ws, 'spec2.md');
  writeFile(spec2, '## Scope\n- `view.tsx`\n');
  const { stdout: mixedOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--specs', `${spec},${spec2}`, '--no-verify', '--channel', 'http'],
    { env: { ...process.env, ...env }, timeout: 15000 }
  );
  const mixedRes = JSON.parse(mixedOut);
  assert.equal(mixedRes.ok, true, JSON.stringify(mixedRes));
  assert.equal(mixedRes.judge.total_workers, 4);
  assert.deepEqual(mixedRes.judge.results.map((r) => r.subagent).sort(), ['backend-code-reviewer', 'backend-code-reviewer', 'frontend-code-reviewer', 'frontend-code-reviewer']);
  assert.deepEqual([...new Set(mixedRes.judge.results.map((r) => r.spec_file))].sort(), [spec, spec2].sort());

  const prevJudgePath = path.join(controlDir, 'runtime', 'logs', `${mixedInit.task_id}-attempt-0-prev-judge.md`);
  writeFile(prevJudgePath, [
    `[裁判角色: backend-code-reviewer | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: BLOCKER_S1',
    '[/裁判节点]',
    `[裁判角色: backend-code-reviewer | 规格: ${spec2}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: BLOCKER_S2',
    '[/裁判节点]',
  ].join('\n'));
  const capturedInputs = [];
  let mode = 'incomplete';
  const server2 = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    capturedInputs.push(JSON.parse(body).input);
    if (mode === 'incomplete') {
      res.end(JSON.stringify({ status: 'completed', output_text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5' }));
      return;
    }
    res.end(JSON.stringify({
      status: 'completed',
      output_text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5\n边界与异常完备性: 5/5\n架构契约一致性: 5/5\n可运行证据完整度: 5/5',
    }));
  });
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  context.after(() => { server2.closeAllConnections?.(); server2.close(); });
  const env2 = { ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${server2.address().port}` };
  const { stdout: badIncOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--specs', `${spec},${spec2}`, '--no-verify', '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env2 }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(badIncOut).judge.code, 'JUDGE_INCOMPLETE_VERDICT');
  mode = 'pass';
  capturedInputs.length = 0;
  const { stdout: twoSpecOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--specs', `${spec},${spec2}`, '--no-verify', '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env2 }, timeout: 15000 }
  );
  const twoSpecRes = JSON.parse(twoSpecOut);
  assert.equal(twoSpecRes.ok, true, JSON.stringify(twoSpecRes));
  assert.equal(twoSpecRes.judge.total_workers, 2);
  assert.ok(capturedInputs.some((t) => /BLOCKER_S1/.test(t) && !/BLOCKER_S2/.test(t)));
  assert.ok(capturedInputs.some((t) => /BLOCKER_S2/.test(t) && !/BLOCKER_S1/.test(t)));

  capturedInputs.length = 0;
  const { stdout: singleSpecOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--spec-file', spec2, '--no-verify', '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env2 }, timeout: 15000 }
  );
  server2.closeAllConnections?.();
  server2.close();
  const singleSpecRes = JSON.parse(singleSpecOut);
  assert.equal(singleSpecRes.ok, true);
  assert.equal(singleSpecRes.judge.total_workers, 1);
  assert.equal(singleSpecRes.judge.results[0].spec_file, spec2);
  assert.match(capturedInputs[0], /BLOCKER_S2/);

  const spec3 = path.join(ws, 'spec3.md');
  writeFile(spec3, '## Scope\n- `a.js`\n');
  const { stdout: zeroMatchOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', mixedInit.task_id, '--spec-file', spec3, '--no-verify', '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env2 }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(zeroMatchOut).judge.code, 'NO_MATCHING_FAILED_REVIEWERS');

  const noReportInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '首次缺项不落盘', '--scope', 'a.js'], { env }).stdout);
  const noReportState = runNode(HANDOFF, ['status', '--task', noReportInit.task_id, '--phase', 'EXEC'], { env });
  const firstJudgePath = JSON.parse(noReportState.stdout).judge_report_path;
  const serverBad = http.createServer((_req, res) => {
    res.end(JSON.stringify({ status: 'completed', output_text: '独立裁判结论: IMPL_FIX\n需求贴合与 Scope 纯净度: 6/5' }));
  });
  await new Promise((resolve) => serverBad.listen(0, '127.0.0.1', resolve));
  context.after(() => { serverBad.closeAllConnections?.(); serverBad.close(); });
  const { stdout: badFirstOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'gate', '--task', noReportInit.task_id, '--spec-file', spec, '--no-verify', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverBad.address().port}` }, timeout: 15000 }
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
    [WORKER, 'gate', '--task', noReportInit.task_id, '--spec-file', spec, '--no-verify', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverBad.address().port}` }, timeout: 15000 }
  ).catch((e) => { badPreserveErr = e; });
  serverBad.closeAllConnections?.();
  serverBad.close();
  assert.equal(badPreserveErr?.code, 3);
  assert.equal(JSON.parse(badPreserveErr.stdout).judge.code, 'JUDGE_FAILED');
  assert.equal(Buffer.compare(fs.readFileSync(firstJudgePath), preservedBytes), 0);

  const fallbackInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '残缺当前报告回退历史', '--scope', 'a.js'], { env }).stdout);
  const fallbackState = JSON.parse(runNode(HANDOFF, ['status', '--task', fallbackInit.task_id, '--phase', 'EXEC'], { env }).stdout);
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

  let serverHits = 0;
  let defaultSeenInput = '';
  const serverDefault = http.createServer(async (req, res) => {
    serverHits++;
    let body = '';
    for await (const chunk of req) body += chunk;
    defaultSeenInput = JSON.parse(body).input;
    res.end(JSON.stringify({
      status: 'completed',
      output_text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5\n边界与异常完备性: 5/5\n架构契约一致性: 5/5\n可运行证据完整度: 5/5',
    }));
  });
  await new Promise((resolve) => serverDefault.listen(0, '127.0.0.1', resolve));
  context.after(() => { serverDefault.closeAllConnections?.(); serverDefault.close(); });
  const { stdout: defOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', fallbackInit.task_id, '--spec-file', spec, '--no-auto-preset', '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverDefault.address().port}` }, timeout: 15000 }
  );
  assert.equal(JSON.parse(defOut).ok, true);
  assert.match(defaultSeenInput, /FALLBACK_COMPLETE_BLOCKER/);

  const ambigInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '歧义无标记历史', '--scope', 'a.js'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', ambigInit.task_id, '--phase', 'EXEC'], { env });
  writeFile(path.join(controlDir, 'runtime', 'logs', `${ambigInit.task_id}-attempt-0-untagged-judge.md`), [
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
  ].join('\n'));
  const hitsBeforeAmbig = serverHits;
  const { stdout: ambigOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', ambigInit.task_id, '--specs', `${spec},${spec2}`, '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverDefault.address().port}` }, timeout: 15000 }
  ).catch((e) => e);
  const dupExactInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '重复精确裁判历史', '--scope', 'a.js'], { env }).stdout);
  const dupExactState = JSON.parse(runNode(HANDOFF, ['status', '--task', dupExactInit.task_id, '--phase', 'EXEC'], { env }).stdout);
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
    [WORKER, 'judge', '--task', dupExactInit.task_id, '--spec-file', spec, '--no-auto-preset', '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverDefault.address().port}` }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(dupExactOut).code, 'AMBIGUOUS_JUDGE_HISTORY');
  assert.equal(serverHits, hitsBeforeAmbig);

  const exactPassInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '精确PASS不回退无规格失败', '--scope', 'a.js'], { env }).stdout);
  const exactPassState = JSON.parse(runNode(HANDOFF, ['status', '--task', exactPassInit.task_id, '--phase', 'EXEC'], { env }).stdout);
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
    [WORKER, 'judge', '--task', exactPassInit.task_id, '--spec-file', spec, '--no-auto-preset', '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverDefault.address().port}` }, timeout: 15000 }
  ).catch((e) => e);
  assert.equal(JSON.parse(exactPassOut).code, 'NO_MATCHING_FAILED_REVIEWERS');
  assert.equal(serverHits, hitsBeforeAmbig);

  serverDefault.closeAllConnections?.();
  serverDefault.close();
  assert.equal(JSON.parse(ambigOut).code, 'AMBIGUOUS_JUDGE_HISTORY');
  assert.equal(serverHits, hitsBeforeAmbig);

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

  const mixedRoleInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '混合大小写与首尾空白角色增量复审', '--scope', 'a.js'], { env }).stdout);
  const mixedRoleState = JSON.parse(runNode(HANDOFF, ['status', '--task', mixedRoleInit.task_id, '--phase', 'EXEC'], { env }).stdout);
  writeFile(mixedRoleState.judge_report_path, [
    `Workspace-SHA256: ${'e'.repeat(64)}`,
    `[裁判角色: backend-code-reviewer | 规格: ${spec}]`,
    '独立裁判结论: IMPL_FIX',
    '需求贴合与 Scope 纯净度: 3/5',
    '边界与异常完备性: 4/5',
    '架构契约一致性: 4/5',
    '可运行证据完整度: 4/5',
    '阻塞项: BLOCKER_MIXED_CASE_WHITESPACE',
    '[/裁判节点]',
    '独立裁判结论: IMPL_FIX',
  ].join('\n'));
  let mixedRoleHits = 0;
  let mixedRoleSeenInput = '';
  const serverMixedRole = http.createServer(async (req, res) => {
    mixedRoleHits++;
    let body = '';
    for await (const chunk of req) body += chunk;
    mixedRoleSeenInput = JSON.parse(body).input;
    res.end(JSON.stringify({
      status: 'completed',
      output_text: '独立裁判结论: PASS\n需求贴合与 Scope 纯净度: 5/5\n边界与异常完备性: 5/5\n架构契约一致性: 5/5\n可运行证据完整度: 5/5',
    }));
  });
  await new Promise((resolve) => serverMixedRole.listen(0, '127.0.0.1', resolve));
  context.after(() => { serverMixedRole.closeAllConnections?.(); serverMixedRole.close(); });
  const { stdout: mixedRoleOut } = await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', mixedRoleInit.task_id, '--agent', '  Backend-Code-Reviewer  ', '--spec-file', spec, '--only-failed-dimensions', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverMixedRole.address().port}` }, timeout: 15000 }
  );
  assert.equal(JSON.parse(mixedRoleOut).ok, true);
  assert.equal(mixedRoleHits, 1);
  assert.match(mixedRoleSeenInput, /BLOCKER_MIXED_CASE_WHITESPACE/);
  serverMixedRole.closeAllConnections?.();
  serverMixedRole.close();

  const archInit = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '非通过标签一致性与冲突拒绝', '--scope', 'a.js'], { env }).stdout);
  const archState = JSON.parse(runNode(HANDOFF, ['status', '--task', archInit.task_id, '--phase', 'EXEC'], { env }).stdout);
  const serverArch = http.createServer((_req, res) => {
    res.end(JSON.stringify({
      status: 'completed',
      output_text: '独立裁判结论: ARCH_MISMATCH\n需求贴合与 Scope 纯净度: 3/5\n边界与异常完备性: 4/5\n架构契约一致性: 3/5\n可运行证据完整度: 4/5',
    }));
  });
  await new Promise((resolve) => serverArch.listen(0, '127.0.0.1', resolve));
  context.after(() => { serverArch.closeAllConnections?.(); serverArch.close(); });
  let archErr = null;
  await execFileAsync(
    process.execPath,
    [WORKER, 'judge', '--task', archInit.task_id, '--spec-file', spec, '--no-auto-preset', '--channel', 'http'],
    { env: { ...process.env, ...env, GEMPIE_GATEWAY_URL: `http://127.0.0.1:${serverArch.address().port}` }, timeout: 15000 }
  ).catch((e) => { archErr = e; });
  serverArch.closeAllConnections?.();
  serverArch.close();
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

  writeFile(path.join(codexHome, 'agents', 'backend-code-reviewer.toml'), '# missing model\n');
  writeFile(path.join(codexHome, 'agents', 'backend-code-reviewer.md'), '---\nmodel: auto/gpt-6.2-sol\n---\n');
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
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    inputs.push(JSON.parse(body).input);
    const verdict = decision;
    if (hold) {
      const { arrived, release } = hold;
      hold = undefined;
      arrived.resolve();
      await release.promise;
    }
    response.end(JSON.stringify({
      status: 'completed',
      output_text: verdict === 'INCOMPLETE' ? '独立裁判结论: IMPL_FIX\n需求贴合与 Scope 纯净度: 3/5' : [
        `独立裁判结论: ${verdict}`,
        `需求贴合与 Scope 纯净度: ${verdict === 'IMPL_FIX' ? 3 : 4}/5`,
        '边界与异常完备性: 4/5',
        `架构契约一致性: ${verdict === 'ARCH_MISMATCH' ? 3 : 4}/5`,
        `可运行证据完整度: ${verdict === 'EVIDENCE_ONLY' ? 3 : 4}/5`,
      ].join('\n'),
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.closeAllConnections?.();
    server.close();
    rmTempDir(root);
  });
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'backend-code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(spec, '## Scope\n- `a.js`\n');
  const env = {
    GEMPIE_HOME: path.join(root, 'control'),
    CODEX_HOME: codexHome,
    GEMPIE_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', '裁判收敛测试', '--scope', 'a.js'], { env });
  assert.equal(init.status, 0, init.stdout);
  const { task_id, state_path } = JSON.parse(init.stdout);
  const readState = () => JSON.parse(fs.readFileSync(state_path, 'utf8'));
  const setPhase = (phase, ...flags) => {
    const result = runNode(HANDOFF, ['status', '--task', task_id, '--phase', phase, ...flags], { env });
    assert.equal(result.status, 0, result.stdout);
    return readState();
  };
  const gate = async (verdict, exitCode, hits, ...flags) => {
    decision = verdict;
    const result = await execFileAsync(
      process.execPath,
      [WORKER, 'gate', '--task', task_id, '--spec-file', spec, '--no-verify', ...flags, '--channel', 'http'],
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
  const server = http.createServer(async (request, response) => {
    request.resume();
    hits++;
    arrived.resolve();
    if (verdict === 'PASS') await new Promise((resolve) => setTimeout(resolve, 250));
    else await respond.promise;
    response.end(JSON.stringify({
      status: 'completed',
      output_text: [
        `独立裁判结论: ${verdict}`,
        `需求贴合与 Scope 纯净度: ${verdict === 'PASS' ? 5 : 3}/5`,
        '边界与异常完备性: 5/5',
        '架构契约一致性: 5/5',
        '可运行证据完整度: 5/5',
      ].join('\n'),
    }));
  });
  context.after(() => {
    respond.resolve();
    server.closeAllConnections();
    server.close();
    rmTempDir(root);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'backend-code-reviewer.toml'), 'model = "auto/gpt-6.2-sol"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(spec, '## Scope\n- `a.js`\n');
  const env = {
    ...process.env, GEMPIE_HOME: controlDir, CODEX_HOME: codexHome,
    GEMPIE_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', '裁判锁并发测试', '--scope', 'a.js'], { env });
  assert.equal(init.status, 0, init.stdout);
  const { task_id, state_path } = JSON.parse(init.stdout);
  const status = async (...flags) => {
    const result = await execFileAsync(process.execPath, [
      HANDOFF, 'status', '--task', task_id, '--phase', 'EXEC', ...flags,
    ], { env, timeout: 15000 });
    return JSON.parse(result.stdout);
  };
  const initial = await status();
  assert.equal(initial.attempt, 1);
  const gate = async () => {
    const result = await execFileAsync(process.execPath, [
      WORKER, 'gate', '--task', task_id, '--spec-file', spec, '--no-verify', '--channel', 'http',
    ], { env, timeout: 15000 }).catch((error) => error);
    return { exitCode: result.code ?? 0, output: JSON.parse(result.stdout) };
  };
  const readState = () => JSON.parse(fs.readFileSync(state_path, 'utf8'));
  return { logs, task_id, gate, status, initial, readState, arrived, respond, hits: () => hits };
}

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

async function startLocalWsRpcServer(context, handler) {
  const server = http.createServer();
  const sockets = new Set();
  const sendText = (socket, obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
    socket.write(Buffer.concat([header, payload]));
  };
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'));
    let buf = Buffer.alloc(0);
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
        handler(JSON.parse(raw.toString('utf8')), (obj) => sendText(socket, obj));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return `ws://127.0.0.1:${server.address().port}`;
}

test('runAppServerWorker 通过原生 WebSocket 传递 ephemeral 并消费事件与累计 token 用量', async (context) => {
  const root = makeTempDir('mhk-app-ws-');
  const summaryFile = path.join(root, 'summary.md');
  const runLogFile = path.join(root, 'run.log');
  context.after(() => rmTempDir(root));
  const seen = [];
  const wsUrl = await startLocalWsRpcServer(context, (msg, send) => {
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

  const wsUrl = await startLocalWsRpcServer(context, (msg, send) => {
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
      agent_preset: { name: 'backend-dev', developer_instructions: '' },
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

test('codex-worker parallel 与 pipeline 默认开启 ephemeral，仅在 --persist-session 时关闭', (context) => {
  const root = makeTempDir('mhk-cli-eph-');
  const controlDir = path.join(root, 'control');
  const codexHome = path.join(root, 'codex');
  const ws = path.join(root, 'ws');
  const specFile = path.join(ws, 'spec.md');
  const recordFile = path.join(root, 'ws-record.jsonl');
  context.after(() => rmTempDir(root));

  writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'backend-dev.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(codexHome, 'agents', 'fast-coder.toml'), 'model = "auto/gpt-6.3-astra"\n');
  writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
  writeFile(specFile, '## Scope\n- `a.js`\n\n测试默认 ephemeral\n');
  writeFile(path.join(ws, 'app-server'), buildInlineWsAppServerScript({ recordFile, replyText: 'cli-eph-ok' }));
  writeFile(path.join(ws, 'exec'), 'process.exit(99);');

  const env = { GEMPIE_HOME: controlDir, CODEX_HOME: codexHome };
  const parallelRun = runNode(WORKER, [
    'parallel', '--work-dir', ws, '--agent', 'backend-dev', '--spec-file', specFile,
    '--channel', 'app-server', '--codex-bin', process.execPath, '--quiet',
  ], { cwd: root, env });
  assert.equal(parallelRun.status, 0, parallelRun.stdout);
  const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8').trim());
  assert.equal(rec.threadStart.ephemeral, true);

  const parallelPersist = runNode(WORKER, [
    'parallel', '--work-dir', ws, '--agent', 'backend-dev', '--spec-file', specFile,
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

test('runDirectHttpWorker 写通道注入 text.format、支持 expected_sha256:null 与合法 noop，拒绝非 noop 空 edits', async (context) => {
  const root = makeTempDir('mhk-http-schema-');
  const target = path.join(root, 'target.js');
  writeFile(target, 'initial\n');

  const seenBodies = [];
  const replies = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seenBodies.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'completed', output_text: replies.shift() }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.close();
    rmTempDir(root);
  });

  const runWrite = (replyObj, summaryName) => {
    replies.push(JSON.stringify(replyObj));
    return runDirectHttpWorker({
      gatewayUrl: `http://127.0.0.1:${server.address().port}`,
      model: 'auto/gpt-6.3-astra',
      effort: 'low',
      input: 'update',
      instructions: 'be brief',
      workDir: root,
      summaryFile: path.join(root, summaryName),
      runLogFile: path.join(root, 'http.log'),
      sandbox: 'workspace-write',
      allowedScope: ['target.js'],
    });
  };

  const editRes = await runWrite({
    edits: [{ path: 'target.js', content: 'updated\n', expected_sha256: null }],
    noop: false,
    reason: null,
  }, 's1.md');
  assert.equal(editRes.exit_code, 0);
  assert.deepEqual(seenBodies[0].text?.format, HTTP_WRITE_RESPONSE_FORMAT);
  assert.equal(fs.readFileSync(target, 'utf8'), 'updated\n');

  const noopRes = await runWrite({
    edits: [],
    noop: true,
    reason: 'already_satisfied',
  }, 's2.md');
  assert.equal(noopRes.exit_code, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'updated\n');
  assert.ok(fs.existsSync(path.join(root, 's2.md')));

  const badRes = await runWrite({
    edits: [],
    noop: false,
    reason: null,
  }, 's3.md');
  assert.equal(badRes.exit_code, 2);
  assert.match(badRes.summary, /缺少非空 edits 数组/);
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
  const wsUrl = await startLocalWsRpcServer(context, (msg, send) => {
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

for (const cliExitCode of [75, 0]) {
  const outcome = cliExitCode === 75 ? '保留额度分类与退出码 75' : '成功时返回 0';
  test(`executeWorkerPool 只读 auto 遇 HTTP 429 后回退 CLI，${outcome}`, async (context) => {
    const root = makeTempDir('mhk-ro-quota-');
    const prevGempieHome = process.env.GEMPIE_HOME;
    process.env.GEMPIE_HOME = path.join(root, 'control');
    let httpRequests = 0;
    const server = http.createServer((req, res) => {
      httpRequests++;
      req.resume();
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.01' });
      res.end(JSON.stringify({ error: { message: 'Too many requests' } }));
    });
    context.after(() => {
      server.close();
      server.closeAllConnections();
      if (prevGempieHome === undefined) delete process.env.GEMPIE_HOME;
      else process.env.GEMPIE_HOME = prevGempieHome;
      rmTempDir(root);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const mockBin = createMockCodexBin(root, `
      if (process.argv.includes('app-server')) process.exit(1);
      const text = ${cliExitCode} === 75 ? '[CODEX_INFRA_QUOTA] Your workspace is out of credits' : 'cli-ok';
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
      process.exitCode = ${cliExitCode};
    `);
    const { results } = await executeWorkerPool({
      workers: [{
        id: 'R1', label: 'R1', deps: [], channel: 'auto',
        agent_preset: { name: 'file-searcher', developer_instructions: '探查' },
        effective_model: 'auto/gpt-6.3-astra', model_for_cli: 'auto/gpt-6.3-astra',
        effective_effort: 'medium', effective_subagent_effort: 'medium', service_tier: '',
        logical_sandbox: 'read-only', sandbox: 'read-only', scope_entries: [],
        prompt_input: '探查', spec_file: path.join(root, 'spec.md'),
        attempt_summary_file: path.join(root, 'summary.md'),
        attempt_run_log_file: path.join(root, 'run.log'),
        require_git: false, ephemeral: true, no_subagents: true,
      }],
      workDir: root, maxConcurrent: 1, channel: 'auto',
      gatewayUrl: `http://127.0.0.1:${server.address().port}`,
      codexBin: { bin: mockBin, is_override: false }, codexHome: path.join(root, '.codex'),
      quiet: true, actionName: 'research',
    });
    assert.ok(httpRequests > 0);
    assert.equal(results[0].channel, 'exec');
    assert.equal(results[0].exit_code, cliExitCode);
    if (cliExitCode === 75) assert.match(results[0].summary_preview, /\[CODEX_INFRA_QUOTA\]/);
    else assert.equal(results[0].summary_preview, 'cli-ok');
  });
}

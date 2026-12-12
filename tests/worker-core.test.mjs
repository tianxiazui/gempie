import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { KIT_ROOT, createMockCodexBin, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { runPreJudgeChecksAsync } from '../scripts/pre-judge-check.mjs';
import { buildCodexArgs, runDirectHttpWorker, selectExecutionChannel } from '../scripts/worker-runtime.mjs';
import { commitHardlinkOverlay, createHardlinkOverlay, executeWorkerPool } from '../scripts/dag-scheduler.mjs';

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

test('应用服务器通道通过远程执行传入角色正文', (context) => {
  const root = makeTempDir('mhk-app-role-');
  context.after(() => rmTempDir(root));
  const codexHome = path.join(root, 'codex');
  writeFile(path.join(codexHome, 'agents/file-searcher.toml'), 'model = "luna"\n');
  writeFile(path.join(codexHome, 'agents/file-searcher.md'), '---\nmodel: luna\n---\n探查角色正文');
  writeFile(path.join(root, 'spec.md'), '探查规格');
  writeFile(path.join(root, 'app-server'), `
    const server = require('node:net').createServer(socket => { socket.end(); server.close(); });
    server.listen(Number(new URL(process.argv.at(-1)).port), '127.0.0.1');
    setTimeout(() => process.exit(1), 5000).unref();
  `);
  writeFile(path.join(root, 'exec'), `
    const fs = require('node:fs');
    if (!process.argv.includes('--remote')) process.exit(2);
    fs.writeFileSync('received.txt', fs.readFileSync(0));
  `);
  const result = runNode(WORKER, ['research', '--work-dir', root, '--spec-file', 'spec.md',
    '--channel', 'app-server', '--codex-bin', process.execPath], {
    cwd: root, env: { GEMPIE_HOME: path.join(root, 'control'), CODEX_HOME: codexHome },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(fs.readFileSync(path.join(root, 'received.txt'), 'utf8'), /^探查角色正文\n\n[\s\S]*探查规格$/);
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

test('executeWorkerPool 在 auto 模式下可写 HTTP 补丁无效时自动兜底 CLI', async (context) => {
  const root = makeTempDir('mhk-http-fallback-');
  const target = path.join(root, 'target.js');
  writeFile(target, 'before\n');

  const server = http.createServer((_req, res) => {
    res.end(JSON.stringify({ status: 'completed', output_text: 'not valid json patch' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const mockBin = createMockCodexBin(root, `
    import fs from 'node:fs';
    import path from 'node:path';
    const outIdx = process.argv.indexOf('--output-last-message');
    const summaryPath = outIdx >= 0 ? process.argv[outIdx + 1] : '';
    fs.writeFileSync(path.join(process.cwd(), 'target.js'), 'after-cli-fallback\\n');
    if (summaryPath) fs.writeFileSync(summaryPath, 'fallback ok');
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fallback ok' } }));
  `);
  context.after(() => {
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
    codexBin: { bin: mockBin, is_override: true },
    codexHome: path.join(root, '.codex'),
    quiet: true,
  });

  assert.equal(out.results[0].exit_code, 0);
  assert.equal(out.results[0].channel, 'exec');
  assert.equal(fs.readFileSync(target, 'utf8'), 'after-cli-fallback\n');
});

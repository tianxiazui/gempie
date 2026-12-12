import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { AimdConcurrencyLimiter, PathLeaseTable } from '../scripts/dag-scheduler.mjs';
import { applyStructuredEdits } from '../scripts/worker-runtime.mjs';

const execute = promisify(execFile);
const approved = [
  '独立裁判结论: PASS',
  '需求贴合与 Scope 纯净度: 5/5',
  '边界与异常完备性: 5/5',
  '架构契约一致性: 5/5',
  '可运行证据完整度: 5/5',
].join('\n');

async function fixture(context, validation = 'process.exit(0)') {
  const root = makeTempDir('mhk-flow-');
  const workspace = path.join(root, 'workspace');
  const calls = [];
  const counters = { active: 0, peak: 0, decision: approved };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const judge = Boolean(payload.tools);
    const title = body.match(/# (Alpha|Beta)\\n/);
    calls.push(judge ? 'judge' : title?.[1] || 'fix');
    counters.peak = Math.max(counters.peak, ++counters.active);
    await new Promise((resolve) => setTimeout(resolve, 50));
    counters.active--;
    if (counters.failAlpha && title?.[1] === 'Alpha') {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '模拟前置节点失败' } }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ id: 'local', output: [{ type: 'message', content: [
      { type: 'output_text', text: judge ? counters.decision : 'ok' },
    ] }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    server.close();
    rmTempDir(root);
  });
  const env = {
    ...process.env, USERPROFILE: root, HOME: root, LOCALAPPDATA: path.join(root, 'local'),
    GEMPIE_HOME: path.join(root, 'control'), MAGPIE_DATA_DIR: path.join(root, 'data'),
    GEMPIE_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
    CODEX_HOME: path.join(root, '.codex'), CODEX_BIN: process.execPath,
  };
  for (const agent of ['fast-coder', 'auto-fixer', 'contract-checker', 'backend-code-reviewer']) {
    writeFile(path.join(env.CODEX_HOME, 'agents', `${agent}.toml`), 'model = "auto/gpt-6.2-sol"\n');
  }
  const checks = path.join(root, 'checks');
  writeFile(path.join(workspace, '.gempie-verify.json'), JSON.stringify({ serial: [{
    name: 'check', cmd: process.execPath,
    args: ['-e', `const fs=require('fs'),log=${JSON.stringify(checks)};fs.appendFileSync(log,'x');${validation}`],
  }] }));
  const specs = ['Alpha', 'Beta'].map((name) => {
    const spec = path.join(root, `${name}.md`);
    writeFile(path.join(workspace, `${name}.js`), '// initial\n');
    writeFile(spec, `# ${name}\n## Scope\n- \`${name}.js\`\n`);
    return spec;
  });
  const dag = path.join(root, 'dag.json');
  writeFile(dag, JSON.stringify({ batches: specs.map((spec) => ({ specs: [spec] })) }));
  const handoff = path.join(KIT_ROOT, 'scripts/handoff.mjs');
  const init = JSON.parse(runNode(handoff, ['init', '--dir', workspace, '--scope', 'Alpha.js,Beta.js'], { env }).stdout);
  assert.ok(init.ok);
  const run = async (command, ...args) => {
    const result = await execute(process.execPath, [
      path.join(KIT_ROOT, 'scripts/codex-worker.mjs'), command, '--task', init.task_id, '--channel', 'http', ...args,
    ], { env, timeout: 15000 }).catch((error) => error);
    assert.ok(result.stdout, result.stderr || result.message);
    const data = JSON.parse(result.stdout);
    assert.equal(result.code ?? 0, data.exit_code ?? (data.ok ? 0 : 2), result.stdout);
    return data;
  };
  const state = () => JSON.parse(fs.readFileSync(init.state_path));
  return { root, workspace, calls, checks, dag, specs, run, state, counters };
}

test('预演不执行，工作区错配、无效 DAG 与 Scope 冲突均提前拦截', async (context) => {
  const { root, calls, checks, dag, specs, run, state } = await fixture(context);
  const initial = state();
  assert.equal((await run('pipeline', '--dag', dag, '--dry-run')).action, 'pipeline-dry-run');
  assert.equal((await run('gate', '--auto-archive', '--dry-run')).action, 'gate-dry-run');
  for (const entry of ['parallel', 'pipeline', 'gate', 'run']) {
    assert.equal((await run(entry, '--work-dir', root, '--dry-run')).code, 'WORKSPACE_MISMATCH');
  }
  assert.equal((await run('pipeline', '--dag', `${dag}.missing`)).code, 'INVALID_DAG_FILE');
  for (const deps of [['unknown'], ['self']]) {
    writeFile(dag, JSON.stringify({ nodes: [{ id: 'self', spec: specs[0], deps }] }));
    assert.equal((await run('pipeline', '--dag', dag)).code, 'INVALID_DAG_FILE');
  }
  for (const [first, second, conflict] of [
    ['src/widgets', 'src/widgets/*.js', true],
    ['src/comp*.js', 'src/component*.js', true],
    ['src/*.css', 'src/*.js', false],
  ]) {
    writeFile(specs[0], `## Scope\n- \`${first}\``);
    writeFile(specs[1], `## Scope\n- \`${second}\``);
    for (const action of ['parallel', 'pipeline']) {
      const result = await run(action, '--specs', specs.join(','), '--dry-run');
      assert.equal(result.ok, !conflict);
      if (conflict) assert.equal(result.code, 'SCOPE_OVERLAP');
    }
  }
  writeFile(dag, JSON.stringify({ batches: [{ specs: [specs[0]] }, { specs: [specs[1], specs[1]] }] }));
  assert.equal((await run('pipeline', '--dag', dag)).code, 'SCOPE_OVERLAP');
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(checks), false);
  assert.deepEqual(state(), initial);
});

test('六批施工共用一轮，裁判拒绝后重新评审并归档', async (context) => {
  const { calls, counters, specs, dag, run, state } = await fixture(context);
  writeFile(dag, JSON.stringify({ batches: Array.from({ length: 6 }, (_, index) => ({ specs: [specs[index % 2]] })) }));
  counters.decision = '独立裁判结论: IMPL_FIX';
  const denied = await run('pipeline', '--dag', dag, '--auto-archive');
  assert.equal(denied.code, 'JUDGE_FAILED', JSON.stringify(denied));
  assert.deepEqual(calls, ['Alpha', 'Beta', 'Alpha', 'Beta', 'Alpha', 'Beta', 'judge']);
  assert.equal(counters.peak, 1);
  assert.equal(state().attempt, 1);
  assert.equal((await run('gate', '--no-judge', '--auto-archive')).code, 'ARCHIVE_GATE_BLOCKED');
  counters.decision = approved;
  const accepted = await run('gate', '--auto-archive');
  assert.equal(accepted.archive?.phase, 'ACCEPTED', JSON.stringify(accepted));
  assert.ok(fs.existsSync(accepted.archive.archived_baseline));
});

test('显式 DAG 的前置任务失败时跳过下游节点和验收', async (context) => {
  const { run, dag, specs, calls, checks, counters } = await fixture(context);
  writeFile(dag, JSON.stringify({ nodes: [
    { id: 'second', spec: specs[1], deps: ['first'] },
    { id: 'first', spec: specs[0] },
  ] }));
  counters.failAlpha = true;
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.stage, 'parallel');
  assert.equal(result.results[0].skipped, true);
  assert.deepEqual(calls, ['Alpha']);
  assert.equal(fs.existsSync(checks), false);
});

test('L0 默认零派发，诊断不同允许继续，第三次验证通过后裁判归档', async (context) => {
  const failure = `const count=fs.statSync(log).size;if(count<4){console.error(count===3?'日期错误':'账户错误');process.exit(1)}`;
  const { run, calls, dag } = await fixture(context, failure);
  assert.equal((await run('pipeline', '--tier', 'L0')).fix_rounds, 0);
  assert.deepEqual(calls, []);
  const accepted = await run('pipeline', '--dag', dag, '--auto-archive');
  assert.equal(accepted.fix_rounds, 2, JSON.stringify(accepted));
  assert.equal(accepted.archive?.phase, 'ACCEPTED');
  assert.deepEqual(calls, ['Alpha', 'Beta', 'fix', 'fix', 'judge']);
});

test('跳过裁判时自动归档失败必须传播', async (context) => {
  const { run, dag } = await fixture(context);
  const result = await run('pipeline', '--dag', dag, '--judge-tier', 'skip', '--auto-archive');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ARCHIVE_GATE_BLOCKED');
  assert.ok(result.blockers.includes('JUDGE_EVIDENCE_INVALID'));
});

test('重复诊断在一次修复后熔断，任务进入阻塞阶段', async (context) => {
  const { run, dag, calls, state } = await fixture(context, "console.error('固定错误');process.exit(1)");
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.circuit_broken, true);
  assert.equal(result.fix_rounds, 1);
  assert.deepEqual(calls, ['Alpha', 'Beta', 'fix']);
  assert.equal(state().phase, 'BLOCKED');
});

test('并发窗口保留唤醒名额，排队读锁完整释放', async () => {
  const limiter = new AimdConcurrencyLimiter(2);
  await Promise.all(Array.from({ length: 12 }, () => limiter.run(() => new Promise((done) => setTimeout(done, 10)))));
  assert.equal(limiter.peakInFlight, 2);
  const table = new PathLeaseTable();
  const release = await table.acquire(['src/a.js'], 'write');
  const queued = table.acquire(['src/*.js'], 'read');
  assert.equal(table.waiters.length, 1);
  release();
  (await queued)();
  assert.equal(table.readers.size, 0);
  (await table.acquire(['src/a.js'], 'write'))();
});

test('多文件补丁在预检冲突或提交中断时保留所有原件', (context) => {
  const root = makeTempDir('mhk-patch-');
  context.after(() => rmTempDir(root));
  const edits = ['first.js', 'second.js'].map((name) => {
    writeFile(path.join(root, name), 'original');
    return { path: name, content: 'updated' };
  });
  assert.throws(() => applyStructuredEdits(root, [edits[0], { ...edits[1], expected_sha256: 'stale' }]), /CAS_CONFLICT/);
  const rename = fs.renameSync;
  const fault = context.mock.method(fs, 'renameSync', (source, target) => {
    if (target === path.join(root, 'second.js')) throw new Error('注入提交故障');
    return rename(source, target);
  });
  assert.throws(() => applyStructuredEdits(root, edits, ['*.js']), /注入提交故障/);
  fault.mock.restore();
  assert.deepEqual(fs.readdirSync(root).sort(), ['first.js', 'second.js']);
  for (const edit of edits) assert.equal(fs.readFileSync(path.join(root, edit.path), 'utf8'), 'original');
  assert.deepEqual(applyStructuredEdits(root, edits, ['*.js']), ['first.js', 'second.js']);
});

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
import { parseJudgeEvidenceText } from '../scripts/harness-lib.mjs';

const execute = promisify(execFile);
const approved = [
  '独立裁判结论: PASS',
  '需求贴合与 Scope 纯净度: 5/5',
  '边界与异常完备性: 5/5',
  '架构契约一致性: 5/5',
  '可运行证据完整度: 5/5',
].join('\n');

async function fixture(context, validation = 'process.exit(0)', scope) {
  const root = makeTempDir('mhk-flow-');
  const workspace = path.join(root, 'workspace');
  const extension = validation === null ? 'txt' : 'js';
  const names = ['Alpha', 'Beta'];
  const calls = [];
  const counters = { active: 0, peak: 0, decision: approved, requests: [] };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    counters.requests.push(payload);
    const judge = Boolean(payload.tools);
    const title = body.match(/# (Alpha|Beta|Gamma|Delta)\\n/);
    calls.push(judge ? 'judge' : title?.[1] || 'fix');
    counters.peak = Math.max(counters.peak, ++counters.active);
    if (title?.[1] === 'Alpha') counters.onAlpha?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    counters.active--;
    if (counters.failFix && !judge && !title) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '模拟自动修复失败' } }));
      return;
    }
    if (counters.failAlpha && title?.[1] === 'Alpha') {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '模拟前置节点失败' } }));
      return;
    }
    if (counters.quotaBeta && title?.[1] === 'Beta') {
      response.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0.01' });
      response.end(JSON.stringify({ error: { message: '模拟额度耗尽' } }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    const edits = [{ path: `${title?.[1] || 'Alpha'}.${extension}`, content: `// 修改 ${calls.length}\n` }];
    response.end(JSON.stringify({ id: 'local', status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: judge ? counters.decision : `\`\`\`json\n${JSON.stringify({ edits })}\n\`\`\`` },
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
  for (const agent of ['fast-coder', 'auto-fixer', 'contract-checker', 'backend-code-reviewer', 'frontend-code-reviewer']) {
    writeFile(path.join(env.CODEX_HOME, 'agents', `${agent}.toml`), `model = "auto/gpt-6.2-sol"\ndeveloper_instructions = "角色正文 ${agent}"\n`);
  }
  const checks = path.join(root, 'checks');
  if (validation !== null) {
    const serial = typeof validation === 'function' ? validation(root) : [{
      name: 'check', cmd: process.execPath,
      args: ['-e', `const fs=require('fs'),log=${JSON.stringify(checks)};fs.appendFileSync(log,'x');${validation}`],
    }];
    writeFile(path.join(workspace, '.gempie-verify.json'), JSON.stringify({ serial }));
  }
  scope ??= names.map(name => `${name}.${extension}`).join(',');
  const specs = names.map((name) => {
    const spec = path.join(root, `${name}.md`);
    writeFile(path.join(workspace, `${name}.${extension}`), '// initial\n');
    writeFile(spec, `# ${name}\n## Scope\n- \`${name}.${extension}\`\n`);
    return spec;
  });
  const dag = path.join(root, 'dag.json');
  writeFile(dag, JSON.stringify({ batches: specs.map((spec) => ({ specs: [spec] })) }));
  const handoff = path.join(KIT_ROOT, 'scripts/handoff.mjs');
  const init = JSON.parse(runNode(handoff, ['init', '--dir', workspace, '--scope', scope], { env }).stdout);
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
  return { root, workspace, calls, checks, dag, specs, run, state, counters, env };
}

test('混合范围的完整评审同时使用前后端角色，两个报告均参与验收', async (context) => {
  const { counters, run, dag } = await fixture(context, undefined, 'Alpha.js,Beta.js,view.tsx');
  const result = await run('pipeline', '--dag', dag, '--tier', 'L2', '--auto-archive');
  assert.equal(result.archive?.phase, 'ACCEPTED', JSON.stringify(result));
  assert.equal(result.judge.total_workers, 2);
  assert.deepEqual(counters.requests.filter((request) => request.tools).map((request) => request.instructions).sort(),
    ['角色正文 backend-code-reviewer', '角色正文 frontend-code-reviewer']);
});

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

test('粗切片在派发前阻断，显式放行仍报告预警', async (context) => {
  const { specs, run, state, calls } = await fixture(context);
  const initial = state();
  for (const action of ['pipeline', 'parallel']) {
    for (const spec of ['## Scope\n- `a.js`\n- `b.js`\n- `c.js`', '## Scope\n- `a.js`\n' + '文'.repeat(1024)]) {
      writeFile(specs[0], spec);
      const args = ['--spec-file', specs[0], '--dry-run'];
      const denied = await run(action, ...args);
      assert.equal(denied.code, 'SLICE_TOO_COARSE');
      assert.equal(denied.slice_warnings.length, 1);
      const allowed = await run(action, ...args, '--allow-coarse-slice');
      assert.equal(allowed.ok, true);
      assert.deepEqual(allowed.slice_warnings, denied.slice_warnings);
    }
    writeFile(specs[0], '## Scope\n- `Alpha.js`\n- `Alpha.test.js`');
    const warning = await run(action, '--spec-file', specs[0], '--dry-run');
    assert.equal(warning.ok, true);
    assert.equal(warning.slice_warnings[0].too_coarse, false);
  }
  assert.deepEqual(state(), initial);
  assert.deepEqual(calls, []);
});

test('Luna 按批限制并发，显式并发参数优先', async (context) => {
  const { root, specs, run, counters, dag } = await fixture(context);
  for (const name of ['Gamma', 'Delta']) {
    const file = path.join(root, `${name}.md`);
    writeFile(file, `# ${name}\n## Scope\n- \`${name}.js\``);
    specs.push(file);
  }
  const args = ['--model', 'auto/gpt-6-luna', '--specs', specs.slice(0, 3).join(',')];
  assert.equal((await run('pipeline', ...args, '--dry-run')).max_concurrent, 2);
  assert.equal((await run('pipeline', ...args, '--dry-run', '--max-concurrent', '3')).max_concurrent, 3);
  assert.equal((await run('pipeline', '--model', '6luna', '--specs', specs.join(','), '--dry-run')).max_concurrent, 3);
  writeFile(dag, JSON.stringify({ batches: [{ specs: specs.slice(0, 3) }, { specs: specs.slice(1) }] }));
  assert.equal((await run('pipeline', '--model', 'luna', '--dag', dag, '--dry-run')).max_concurrent, 2);
  assert.equal((await run('parallel', ...args)).ok, true);
  assert.equal(counters.peak, 2);
});

test('六批施工共用一轮，裁判拒绝后重新评审并归档', async (context) => {
  const { root, calls, counters, specs, dag, run, state } = await fixture(context);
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
  assert.match(counters.requests[0].instructions, /角色正文 fast-coder/);
  assert.match(counters.requests[6].instructions, /角色正文 contract-checker/);
  const rows = fs.readFileSync(path.join(root, 'control/runtime/logs/telemetry.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.filter((row) => row.action === 'judge').map((row) => [row.exit_code, row.judge_passed]), [[0, false], [0, true]]);
  assert.ok(rows.filter((row) => row.action === 'parallel').every((row) => !Object.hasOwn(row, 'judge_passed')));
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

test('裁判遥测与验收使用相同的完整结论及四维评分规则', async (context) => {
  const { root, run, counters, dag } = await fixture(context);
  assert.equal((await run('pipeline', '--dag', dag, '--judge-tier', 'skip')).ok, true);
  const reports = [
    approved.replace('5/5', '3/5'),
    approved.replace('5/5', '6/5'),
    `${approved}\n独立裁判结论: ARCH_MISMATCH`,
    `${approved}\n边界与异常完备性: 2/5`,
    '独立裁判结论: PASS',
    approved.replaceAll('5/5', '4/5'),
  ];
  const expected = reports.map((text) => parseJudgeEvidenceText(text).validCore);
  assert.deepEqual(expected, [false, false, false, false, false, true]);
  for (const [index, report] of reports.entries()) {
    counters.decision = report;
    const result = await run('judge');
    assert.equal(result.ok, expected[index]);
    assert.equal(result.results[0].judge_passed, expected[index]);
  }
  const rows = fs.readFileSync(path.join(root, 'control/runtime/logs/telemetry.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.filter((row) => row.action === 'judge').map((row) => row.judge_passed), expected);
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

test('缺少验证计划时跳过自动修复并以 NO_VERIFY_PLAN 阻塞', async (context) => {
  const { run, dag, calls, state } = await fixture(context, null);
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.ok, false);
  assert.equal(result.blocked_reason, 'NO_VERIFY_PLAN', JSON.stringify(result));
  assert.deepEqual(calls, ['Alpha', 'Beta']);
  assert.equal(state().phase, 'BLOCKED');
});

test('全部验证工具缺失且无其他阻塞问题时跳过自动修复并以 MISSING_TOOLCHAIN 阻塞', async (context) => {
  const { run, dag, calls, state } = await fixture(context, root => ['lint', 'test'].map(name => ({
    name, cmd: path.join(root, `missing-${name}.exe`), args: [],
  })));
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.ok, false);
  assert.equal(result.blocked_reason, 'MISSING_TOOLCHAIN', JSON.stringify(result));
  assert.deepEqual(calls, ['Alpha', 'Beta']);
  assert.equal(state().phase, 'BLOCKED');
});

test('自动修复非零退出时返回 auto_fix_failed 并将任务落盘为 BLOCKED', async (context) => {
  const { run, dag, calls, counters, state } = await fixture(context, "console.error('待修复错误');process.exit(1)");
  counters.failFix = true;
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'auto_fix_failed', JSON.stringify(result));
  assert.deepEqual(calls, ['Alpha', 'Beta', 'fix']);
  assert.equal(state().phase, 'BLOCKED');
});

test('并行施工节点非零退出时返回 parallel 并将任务落盘为 BLOCKED', async (context) => {
  const { run, dag, calls, counters, checks, state } = await fixture(context);
  counters.failAlpha = true;
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'parallel', JSON.stringify(result));
  assert.deepEqual(calls, ['Alpha']);
  assert.equal(fs.existsSync(checks), false);
  assert.equal(state().phase, 'BLOCKED');
});

test('越界文件达到十一份时跳过自动修复并以 BULK_OUT_OF_SCOPE 阻塞', async (context) => {
  const { workspace, run, dag, calls, state } = await fixture(context);
  for (let index = 0; index < 11; index++) {
    writeFile(path.join(workspace, `outside-${index}.js`), '// out of scope\n');
  }
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.ok, false);
  assert.equal(result.blocked_reason, 'BULK_OUT_OF_SCOPE', JSON.stringify(result));
  assert.deepEqual(calls, ['Alpha', 'Beta']);
  assert.equal(state().phase, 'BLOCKED');
});

test('并发窗口保留唤醒名额，排队读锁完整释放', async () => {
  const limiter = new AimdConcurrencyLimiter(2);
  await Promise.all(Array.from({ length: 12 }, () => limiter.run(() => new Promise((done) => setTimeout(done, 10)))));
  assert.equal(limiter.peakInFlight, 2);
  const table = new PathLeaseTable();
  const release = await table.acquire(['src/a.js'], 'write');
  const queued = table.acquire(['src/a.js'], 'read');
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

test('并行切片额度耗尽时保留已完成节点并以 USAGE_LIMIT_EXCEEDED 阻塞', async (context) => {
  const { run, dag, specs, counters, state } = await fixture(context);
  writeFile(dag, JSON.stringify({ nodes: [
    { id: 'Alpha', spec: specs[0], deps: [] },
    { id: 'Beta', spec: specs[1], deps: [] },
  ] }));
  counters.quotaBeta = true;
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'parallel', JSON.stringify(result));
  assert.equal(result.blocked_reason, 'USAGE_LIMIT_EXCEEDED', JSON.stringify(result));
  assert.equal(result.exit_code, 75);
  assert.ok(result.completed_workers.includes('W1'));
  assert.ok(result.quota_failed_workers.includes('W2'));
  const blocked = state();
  assert.equal(blocked.phase, 'BLOCKED');
  assert.equal(blocked.infra_failures, 1);
  assert.match(blocked.last_infra_error, /USAGE_LIMIT_EXCEEDED/);
});

test('并行执行期间切换轮次后，旧轮次的 429 响应无法阻塞新轮次', async (context) => {
  const { run, dag, specs, counters, state, env, calls } = await fixture(context);
  writeFile(dag, JSON.stringify({ nodes: [
    { id: 'Alpha', spec: specs[0], deps: [] },
    { id: 'Beta', spec: specs[1], deps: [] },
  ] }));
  counters.quotaBeta = true;
  let previous, current, status;
  counters.onAlpha = () => {
    previous = state();
    status = runNode(path.join(KIT_ROOT, 'scripts/handoff.mjs'), [
      'status', '--task', previous.task_id, '--phase', 'EXEC', '--inc-attempt',
    ], { env });
    current = state();
  };

  const result = await run('pipeline', '--dag', dag);
  assert.ok(calls.includes('Beta'));
  assert.equal(status.status, 0, status.stderr);
  assert.equal(current.attempt, previous.attempt + 1);
  assert.ok(current.execution_token);
  assert.notEqual(current.execution_token, previous.execution_token);
  assert.equal(result.code, 'STALE_TASK_ATTEMPT', JSON.stringify(result));
  assert.equal(result.exit_code, 2);
  const latest = state();
  assert.equal(latest.phase, 'EXEC');
  assert.equal(latest.execution_token, current.execution_token);
  assert.equal(latest.infra_failures, current.infra_failures);
});

test('阻塞预检通过后、加锁前切换轮次，流水线捕获锁内令牌冲突', async (context) => {
  const { state, env } = await fixture(context);
  const taskId = state().task_id;
  const child = runNode('--input-type=module', ['-', taskId], { env, input: `
    import fs from 'node:fs';
    import net from 'node:net';
    import path from 'node:path';
    import { execFileSync } from 'node:child_process';
    import { runPipelineCore } from './scripts/dag-scheduler.mjs';
    import { getHarnessPaths, resolveKernelLockEndpoint, resolveTaskCore } from './scripts/harness-lib.mjs';

    const id = process.argv[2];
    const advance = () => execFileSync(process.execPath, [
      'scripts/handoff.mjs', 'status', '--task', id, '--phase', 'EXEC', '--inc-attempt',
    ]);
    advance();
    const { task } = resolveTaskCore({ task: id });
    const readState = () => JSON.parse(fs.readFileSync(task.state_path));
    fs.writeFileSync(task.state_path, JSON.stringify({ ...readState(), infra_failures: 0 }));
    const endpoint = resolveKernelLockEndpoint(path.join(getHarnessPaths().LOGS_DIR, id + '.state.lock'));
    let current;
    const result = await runPipelineCore({
      task, tier: 'L0', concurrencyCfg: { max_concurrent: 1 },
      runVerifyFn() {
        // 在状态锁绑定前同步推进轮次，避免依赖进程调度时序。
        const listen = net.Server.prototype.listen;
        net.Server.prototype.listen = function (...args) {
          if (args[0]?.path === endpoint) {
            net.Server.prototype.listen = listen;
            advance();
            current = readState();
          }
          return listen.apply(this, args);
        };
        return { exit_code: 1, code: 'NO_VERIFY_PLAN' };
      },
    });
    console.log(JSON.stringify({ result, previous: task.execution_token, current }));
  ` });
  assert.equal(child.status, 0, child.stderr);
  const { result, previous, current } = JSON.parse(child.stdout);
  assert.ok(current, '应在尝试获取状态锁时推进轮次');
  assert.ok(current.execution_token);
  assert.notEqual(current.execution_token, previous);
  assert.equal(current.phase, 'EXEC');
  assert.equal(current.infra_failures, 0);
  assert.equal(result.code, 'STALE_TASK_ATTEMPT');
  assert.equal(result.exit_code, 2);
  const latest = state();
  assert.equal(latest.execution_token, current.execution_token);
  assert.equal(latest.phase, 'EXEC');
  assert.equal(latest.infra_failures, 0);
});

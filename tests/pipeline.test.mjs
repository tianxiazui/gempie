import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { KIT_ROOT, createMockAppServerCodexBin, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { AimdConcurrencyLimiter, PathLeaseTable } from '../scripts/dag-scheduler.mjs';
import { MAX_JUDGE_CALLS, judgeBudgetId, parseJudgeEvidenceText } from '../scripts/harness-lib.mjs';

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
  const { codexBin } = await createMockAppServerCodexBin(context, root, async ({ threadStart, turnStart }) => {
    const rawInput = turnStart?.input?.[0]?.text || '';
    const judge = threadStart?.sandbox === 'read-only';
    const title = rawInput.match(/# (Alpha|Beta|Gamma|Delta)\n/);
    const workerTag = judge ? 'judge' : title?.[1] || 'fix';
    counters.requests.push({
      instructions: threadStart?.developerInstructions || '',
      reasoning: { effort: turnStart?.effort || '' },
      input: rawInput,
      sandbox: threadStart?.sandbox || '',
      isJudge: judge,
    });
    calls.push(workerTag);
    counters.peak = Math.max(counters.peak, ++counters.active);
    if (title?.[1] === 'Alpha') counters.onAlpha?.();
    if (judge && counters.onJudge) await counters.onJudge();
    await new Promise((resolve) => setTimeout(resolve, 50));
    counters.active--;
    if (counters.failFix && !judge && !title) {
      return { turnError: { message: '模拟自动修复失败' } };
    }
    if (counters.failAlpha && title?.[1] === 'Alpha') {
      return { turnError: { message: '模拟前置节点失败' } };
    }
    if (counters.quotaBeta && title?.[1] === 'Beta') {
      return { rpcError: { code: 429, message: '模拟额度耗尽', data: { codexErrorInfo: 'usageLimitExceeded' } } };
    }
    if (!judge) {
      const targetName = `${title?.[1] || 'Alpha'}.${extension}`;
      writeFile(path.join(workspace, targetName), `// 修改 ${calls.length}\n`);
      return { text: `updated ${targetName}` };
    }
    return { text: counters.decision };
  });
  context.after(() => rmTempDir(root));
  const env = {
    ...process.env, USERPROFILE: root, HOME: root, LOCALAPPDATA: path.join(root, 'local'),
    GEMPIE_HOME: path.join(root, 'control'), MAGPIE_DATA_DIR: path.join(root, 'data'),
    CODEX_HOME: path.join(root, '.codex'), CODEX_BIN: codexBin,
  };
  for (const agent of ['file-searcher', 'fast-coder', 'dev-worker', 'code-reviewer']) {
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
      path.join(KIT_ROOT, 'scripts/codex-worker.mjs'), command, '--task', init.task_id, '--channel', 'app-server', ...args,
    ], { env, timeout: 15000 }).catch((error) => error);
    assert.ok(result.stdout, result.stderr || result.message);
    const data = JSON.parse(result.stdout);
    assert.equal(result.code ?? 0, data.exit_code ?? (data.ok ? 0 : 2), result.stdout);
    return data;
  };
  const state = () => JSON.parse(fs.readFileSync(init.state_path));
  return { root, workspace, calls, checks, dag, specs, run, state, counters, env, codexBin };
}

test('混合范围的完整评审统一使用 code-reviewer 并采用 high 思考强度', async (context) => {
  const { counters, run, dag } = await fixture(context, undefined, 'Alpha.js,Beta.js,view.tsx');
  const result = await run('pipeline', '--dag', dag, '--tier', 'L2', '--auto-archive');
  assert.equal(result.archive?.phase, 'ACCEPTED', JSON.stringify(result));
  assert.equal(result.judge.total_workers, 1);
  const judgeRequests = counters.requests.filter((request) => request.isJudge);
  assert.deepEqual(judgeRequests.map((request) => request.instructions), ['角色正文 code-reviewer']);
  assert.equal(judgeRequests[0].reasoning?.effort, 'high');
  assert.match(JSON.stringify(judgeRequests[0].input), /本次评审模式：L2 深度评审/);
});

test('DAG 归一化后的 Scope 注入 Worker Prompt，覆盖规格中的旧 Scope', async (context) => {
  const { run, specs, root } = await fixture(context);
  const dag = path.join(root, 'scope-override-dag.json');
  writeFile(dag, JSON.stringify({ nodes: [{ id: 'scope-override', spec: specs[0], scope: ['Beta.js'] }] }));
  const result = await run('pipeline', '--dag', dag, '--dry-run');
  const prompt = result.workers[0].prompt_input;
  assert.match(prompt, /\[最终执行 Scope\][\s\S]*Beta\.js[\s\S]*\[\/最终执行 Scope\]/);
  assert.doesNotMatch(prompt, /\[最终执行 Scope\][\s\S]*Alpha\.js/);
});

test('流水线裁判额度耗尽后阻塞任务且不启动裁判', async (context) => {
  const { env, state, run, calls, specs } = await fixture(context);
  const file = path.join(env.GEMPIE_HOME, 'runtime', 'judge-budgets', judgeBudgetId(state()) + '.json');
  writeFile(file, JSON.stringify({ used: MAX_JUDGE_CALLS }));
  const result = await run('pipeline', '--specs', specs[0]);
  assert.equal(result.code, 'JUDGE_BUDGET_EXHAUSTED', JSON.stringify(result));
  assert.equal(state().phase, 'BLOCKED');
  assert.ok(!calls.includes('judge'));
});

test('统一评审角色接收显式指定的快审模式', async (context) => {
  const { counters, run, dag } = await fixture(context);
  const result = await run('pipeline', '--dag', dag, '--tier', 'L2', '--judge-tier', 'fast');
  assert.equal(result.ok, true, JSON.stringify(result));
  const judge = counters.requests.find((request) => request.isJudge);
  assert.match(JSON.stringify(judge.input), /本次评审模式：L1 快审/);
  assert.match(judge.input, /终端只读裁剪/);
  assert.equal(judge.reasoning.effort, 'medium');
});

test('依赖节点按最终 Scope 预取上游刚写入的源码', async (context) => {
  const { counters, run, dag, specs } = await fixture(context);
  writeFile(specs[1], '# Alpha\n## Scope\n- `Beta.js`\n');
  writeFile(dag, JSON.stringify({ nodes: [
    { id: 'first', spec: specs[0] },
    { id: 'second', spec: specs[1], deps: ['first'], scope: ['Alpha.js'] },
  ] }));
  const result = await run('pipeline', '--dag', dag, '--judge-tier', 'skip');
  assert.equal(result.ok, true, JSON.stringify(result));
  const [first, second] = counters.requests;
  assert.match(first.input, /initial/);
  assert.match(second.input, /path="Alpha\.js"[\s\S]*修改 1/);
  assert.doesNotMatch(second.input, /initial|path="Beta\.js"/);
});

test('快审遇到超出行数上限的差异时要求定向补查', async (context) => {
  const { counters, run, specs, workspace } = await fixture(context);
  counters.onAlpha = () => writeFile(path.join(workspace, 'Beta.js'), '// change\n'.repeat(150));
  const result = await run('pipeline', '--specs', specs[0], '--judge-tier', 'fast');
  assert.equal(result.ok, true, JSON.stringify(result));
  const judge = counters.requests.find(request => request.isJudge);
  assert.match(judge.input, /省略 \d+ 行/);
  assert.match(judge.input, /必须定向核对省略的变更/);
  assert.doesNotMatch(judge.input, /终端只读裁剪/);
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
    writeFile(specs[0], '## Scope\n- `a.js`\n- `a.test.js`');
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
  assert.equal(state().phase, 'FIX_REQUIRED');
  assert.equal(state().attempt, 1);
  counters.decision = approved;
  const accepted = await run('gate', '--auto-archive');
  assert.equal(accepted.archive?.phase, 'ACCEPTED', JSON.stringify(accepted));
  assert.equal(JSON.parse(fs.readFileSync(accepted.archive.archived_state, 'utf8')).attempt, 2);
  assert.ok(fs.existsSync(accepted.archive.archived_baseline));
  assert.match(counters.requests[0].instructions, /角色正文 fast-coder/);
  assert.match(counters.requests[6].instructions, /角色正文 code-reviewer/);
  assert.equal(counters.requests[6].reasoning?.effort, 'medium');
  const rows = fs.readFileSync(path.join(root, 'control/runtime/logs/telemetry.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.filter((row) => row.action === 'judge').map((row) => [row.exit_code, row.judge_passed]), [[0, false], [0, true]]);
  assert.ok(rows.filter((row) => row.action === 'parallel').every((row) => !Object.hasOwn(row, 'judge_passed')));
});

test('pipeline beginAttempt 携带期望阶段，竞态打回不会被重新推进为 EXEC', async (context) => {
  const { root, state, specs, env } = await fixture(context);
  const child = runNode('--input-type=module', [], {
    cwd: KIT_ROOT,
    env,
    input: `
      import { execFileSync } from 'node:child_process';
      import fs from 'node:fs';
      import { runPipelineCore } from './scripts/dag-scheduler.mjs';
      import { resolveTaskCore } from './scripts/harness-lib.mjs';
      const id = ${JSON.stringify(state().task_id)};
      const { task } = resolveTaskCore({ task: id });
      try {
        await runPipelineCore({
          task,
          tier: 'L2',
          dag: { nodes: [{ id: 'race', spec: ${JSON.stringify(specs[0])}, scope: ['Alpha.js'] }] },
          concurrencyCfg: { max_concurrent: 1, channel: 'exec' },
          resolveWorkerFn: ({ specFile, scope_entries }) => {
            execFileSync(process.execPath, ['scripts/handoff.mjs', 'reject', '--task', id, '--reason', '并发打回'], { env: process.env });
            return { id: 'race', label: 'W1', agent_preset: { name: 'fast-coder' }, spec_file: specFile, scope_entries, logical_sandbox: 'workspace-write', sandbox: 'workspace-write', deps: [], prompt_input: 'race', model_for_cli: 'auto/gpt-6.3-astra', effective_model: 'auto/gpt-6.3-astra', effective_effort: 'medium', effective_subagent_effort: 'medium' };
          },
          runVerifyFn: () => ({ ok: true, exit_code: 0 }),
          judgeTier: 'skip',
        });
      } catch (error) {
        console.log(JSON.stringify({ workflowCode: error.workflowCode, phase: JSON.parse(fs.readFileSync(task.state_path, 'utf8')).phase }));
      }
    `,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const result = JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(result.workflowCode, 'STALE_TASK_ATTEMPT');
  assert.equal(result.phase, 'FIX_REQUIRED');
  assert.equal(state().phase, 'FIX_REQUIRED');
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
  assert.equal(table.waiters.length, 0);
  (await table.acquire(['src/a.js'], 'write'))();
});

test('dev-worker 受限于 4 文件与 8 KiB 切片阈值，precheck 静态拦截跳过冗余验证并触发自愈', async (context) => {
  const { root, workspace, calls, checks, specs, run, counters } = await fixture(context);
  const devSpec = path.join(root, 'dev-coarse.md');
  writeFile(devSpec, '## Scope\n- `a.js`\n- `b.js`\n- `c.js`\n- `d.js`\n- `e.js`\n');
  const denied = await run('pipeline', '--specs', `dev-worker:${devSpec}`, '--dry-run');
  assert.equal(denied.code, 'SLICE_TOO_COARSE');
  assert.equal(denied.slice_warnings[0].agent, 'dev-worker');
  const allowed = await run('pipeline', '--specs', `dev-worker:${devSpec}`, '--dry-run', '--allow-coarse-slice');
  assert.equal(allowed.ok, true);

  // 第 1 次写入注入 syntax error，第 2 次自愈修正；首轮应在 precheck 直接拦截而不跑 verify checks
  writeFile(specs[0], '# Alpha\n## Scope\n- `Alpha.js`\n');
  let phaseWrite = 0;
  const { codexBin: syntaxBin } = await createMockAppServerCodexBin(context, path.join(root, 'syntax-mock'), async ({ threadStart }) => {
    if (threadStart?.sandbox === 'read-only') return { text: approved };
    phaseWrite++;
    writeFile(path.join(workspace, 'Alpha.js'), phaseWrite === 1 ? 'const broken = (;\n' : 'const fixed = 1;\n');
    return { text: `write ${phaseWrite}` };
  });
  const res = await run('pipeline', '--specs', specs[0], '--codex-bin', syntaxBin, '--auto-archive');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.fix_rounds, 1);
  assert.equal(fs.readFileSync(checks, 'utf8'), 'x');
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

test('首轮裁判拒绝 IMPL_FIX 时任务进入 FIX_REQUIRED', async (context) => {
  const { run, dag, counters, state } = await fixture(context);
  counters.decision = '独立裁判结论: IMPL_FIX';
  const result = await run('pipeline', '--dag', dag);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'JUDGE_FAILED', JSON.stringify(result));
  const latest = state();
  assert.equal(latest.attempt, 1);
  assert.equal(latest.phase, 'FIX_REQUIRED');
});

function runRejectedJudge({ state, env }, attempt, drift = false) {
  const child = runNode('--input-type=module', ['-', state().task_id, String(attempt), String(drift)], { env, input: `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { runPipelineCore } from './scripts/dag-scheduler.mjs';
    import { resolveTaskCore } from './scripts/harness-lib.mjs';

    const [id, attempt, drift] = process.argv.slice(2);
    const advance = () => execFileSync(process.execPath, [
      'scripts/handoff.mjs', 'status', '--task', id, '--phase', 'EXEC', '--inc-attempt',
    ]);
    for (let round = 0; round < Number(attempt); round++) advance();
    const { task } = resolveTaskCore({ task: id });
    const readState = () => JSON.parse(fs.readFileSync(task.state_path));
    let previous, current;
    const result = await runPipelineCore({
      task, tier: 'L0', judgeTier: 'fast', concurrencyCfg: { max_concurrent: 1 },
      runVerifyFn: () => ({ ok: true, exit_code: 0 }),
      runJudgeFn() {
        previous = readState();
        if (drift === 'true') {
          advance();
          current = readState();
          return { ok: false, code: 'JUDGE_REVISION_DRIFT', exit_code: 2 };
        }
        return { ok: false, code: 'JUDGE_FAILED', exit_code: 2,
          results: [{ judge_passed: false, output: '独立裁判结论: IMPL_FIX' }] };
      },
    });
    console.log(JSON.stringify({ result, previous, current }));
  ` });
  assert.equal(child.status, 0, child.stderr);
  const data = JSON.parse(child.stdout);
  assert.ok(data.previous, '应执行 runJudgeFn');
  assert.equal(data.previous.attempt, attempt);
  assert.equal(data.previous.phase, 'EXEC');
  return data;
}

test('第五轮达到 MAX_TASK_ATTEMPTS 后裁判仍拒绝，judge_failed 将任务收口为 BLOCKED', async (context) => {
  const flow = await fixture(context);
  const { result } = runRejectedJudge(flow, 5);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'judge_failed', JSON.stringify(result));
  const latest = flow.state();
  assert.equal(latest.attempt, 5);
  assert.equal(latest.phase, 'BLOCKED');
});

test('裁判返回 JUDGE_REVISION_DRIFT 时保留新轮次的阶段和执行令牌', async (context) => {
  const flow = await fixture(context);
  const { result, previous, current } = runRejectedJudge(flow, 1, true);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(current, '应在裁判返回前推进轮次');
  assert.equal(current.attempt, previous.attempt + 1);
  assert.equal(current.phase, 'EXEC');
  assert.ok(current.execution_token);
  assert.notEqual(current.execution_token, previous.execution_token);
  const latest = flow.state();
  assert.equal(latest.attempt, current.attempt);
  assert.equal(latest.phase, current.phase);
  assert.equal(latest.execution_token, current.execution_token);
});

test('同一任务并发裁判返回 JUDGE_IN_PROGRESS 时保持 EXEC，获锁裁判正常归档', async (context) => {
  const { run, dag, counters, state, calls, env } = await fixture(context);
  let notifyJudge, releaseJudge;
  const judgeStarted = new Promise((resolve) => { notifyJudge = resolve; });
  const judgeReleased = new Promise((resolve) => { releaseJudge = resolve; });
  counters.onJudge = () => {
    delete counters.onJudge;
    notifyJudge();
    return judgeReleased;
  };

  const pipeline = run('pipeline', '--dag', dag, '--auto-archive');
  let accepted;
  try {
    await Promise.race([
      judgeStarted,
      pipeline.then((result) => assert.fail(`流水线在裁判请求前结束 ${JSON.stringify(result)}`)),
    ]);
    const live = state();
    assert.equal(live.phase, 'EXEC');
    const child = await execute(process.execPath, ['--input-type=module', '-e', `
      import { execFile } from 'node:child_process';
      import { promisify } from 'node:util';
      import { runPipelineCore } from './scripts/dag-scheduler.mjs';
      import { resolveTaskCore } from './scripts/harness-lib.mjs';

      const execAsync = promisify(execFile);
      const { task } = resolveTaskCore({ task: ${JSON.stringify(live.task_id)} });
      const result = await runPipelineCore({
        task, tier: 'L0', judgeTier: 'fast', concurrencyCfg: { max_concurrent: 1 },
        runVerifyFn: () => ({ ok: true, exit_code: 0 }),
        async runJudgeFn(current) {
          const err = await execAsync(process.execPath, [
            'scripts/codex-worker.mjs', 'judge', '--task', current.task_id, '--channel', 'app-server',
          ]).catch((e) => e);
          return JSON.parse(err.stdout);
        },
      });
      console.log(JSON.stringify(result));
    `], { env, cwd: KIT_ROOT, timeout: 15000 });
    const concurrent = JSON.parse(child.stdout);
    assert.equal(concurrent.ok, false, JSON.stringify(concurrent));
    assert.equal(concurrent.stage, 'judge_failed', JSON.stringify(concurrent));
    assert.equal(concurrent.code, 'JUDGE_IN_PROGRESS', JSON.stringify(concurrent));
    assert.equal(concurrent.exit_code, 2);
    assert.equal(state().phase, 'EXEC');
    assert.equal(counters.active, 1);
  } finally {
    releaseJudge();
    accepted = await pipeline;
  }

  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.archive?.phase, 'ACCEPTED', JSON.stringify(accepted));
  assert.equal(calls.filter((call) => call === 'judge').length, 1);
  const archived = JSON.parse(fs.readFileSync(accepted.archive.archived_state, 'utf8'));
  assert.equal(archived.phase, 'ACCEPTED');
  assert.ok(fs.existsSync(accepted.archive.archived_baseline));
});

test('粗拆文件裁决为 reject 或 ask 时阻断流水线派发，adopt/adapt/代码块引用正常放行', async (context) => {
  const { run, dag, root, calls } = await fixture(context);
  const rejectPlan = path.join(root, 'coarse-reject.md');
  fs.writeFileSync(rejectPlan, '# 一级粗拆\n\n- **Verdict:** reject（实测基线未达门槛）\n\n## 依据\n已证伪。\n', 'utf8');
  const rejected = await run('pipeline', '--dag', dag, '--coarse-plan', rejectPlan, '--dry-run');
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.code, 'COARSE_PLAN_NOT_ADOPTED');
  assert.equal(rejected.verdict, 'reject');

  const askPlan = path.join(root, 'coarse-ask.md');
  fs.writeFileSync(askPlan, '# 一级粗拆\n裁决：ask\n需要人工拍板风险偏好。\n', 'utf8');
  const asked = await run('pipeline', '--dag', dag, '--coarse-plan', askPlan, '--dry-run');
  assert.equal(asked.ok, false, JSON.stringify(asked));
  assert.equal(asked.code, 'COARSE_PLAN_NOT_ADOPTED');
  assert.equal(asked.verdict, 'ask');

  const adaptPlan = path.join(root, 'coarse-adapt.md');
  fs.writeFileSync(adaptPlan, '# 一级粗拆\nVerdict: adapt\n调整边界后进入施工。\n', 'utf8');
  const adapted = await run('pipeline', '--dag', dag, '--coarse-plan', adaptPlan, '--dry-run');
  assert.equal(adapted.ok, true, JSON.stringify(adapted));

  const fencedPlan = path.join(root, 'coarse-fenced.md');
  fs.writeFileSync(fencedPlan, '# 一级粗拆\n```md\nVerdict: reject\n```\n常规任务未设置顶部裁决。\n', 'utf8');
  const fenced = await run('pipeline', '--dag', dag, '--coarse-plan', fencedPlan, '--dry-run');
  assert.equal(fenced.ok, true, JSON.stringify(fenced));
  assert.equal(calls.length, 0);
});

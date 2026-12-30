import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { extractScopeEntries } from '../scripts/handoff.mjs';
import { formatVerifyLogDigest } from '../scripts/harness-lib.mjs';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';

const HANDOFF = path.join(KIT_ROOT, 'scripts', 'handoff.mjs');
const RUN_VERIFY = path.join(KIT_ROOT, 'scripts', 'run-verify.mjs');

test('handoff: init -> status(EXEC) -> verify -> judge -> archive 全链路与 diff 多 hunk / baseline 清理', () => {
  const root = makeTempDir('mhk-handoff-');
  const home = path.join(root, 'harness');
  const ws = path.join(root, 'ws');
  try {
    const lines = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`);
    writeFile(path.join(ws, 'app.js'), `${lines.join('\n')}\n`);
    writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }));

    const env = { GEMPIE_HOME: home };
    const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', 'test', '--scope', 'app.js'], { env });
    assert.equal(init.status, 0, init.stderr);
    const initData = JSON.parse(init.stdout);
    const taskId = initData.task_id;
    const doctor = runNode(HANDOFF, ['doctor', '--task', taskId, '--json'], { env });
    assert.equal(doctor.status, 0, doctor.stderr);
    const active = JSON.parse(doctor.stdout).active;
    assert.equal(active.phases.PLAN, 1);
    assert.equal(active.tasks[0].can_archive, false);
    assert.equal(active.tasks[0].worker_active, false);

    const execRes = runNode(HANDOFF, ['status', '--task', taskId, '--phase', 'EXEC'], { env });
    assert.equal(execRes.status, 0, execRes.stderr);
    const execData = JSON.parse(execRes.stdout);

    const blocked = runNode(HANDOFF, ['archive', '--task', taskId], { env });
    assert.equal(blocked.status, 2);

    lines[4] = 'line-5-edited';
    lines[194] = 'line-195-edited';
    writeFile(path.join(ws, 'app.js'), `${lines.join('\n')}\n`);

    const verifyRes = runNode(RUN_VERIFY, ['--task', taskId], { env });
    assert.equal(verifyRes.status, 0, `${verifyRes.stdout}\n${verifyRes.stderr}`);

    const inspectRes = runNode(HANDOFF, ['inspect', '--task', taskId], { env });
    assert.equal(inspectRes.status, 0);
    const inspectData = JSON.parse(inspectRes.stdout);
    const rev = inspectData.workspace_revision;

    writeFile(execData.judge_report_path, [
      `Attempt-ID: ${execData.execution_token}`,
      `Workspace-SHA256: ${rev}`,
      '独立裁判结论: PASS',
      '- 需求贴合与 Scope 纯净度: 5/5',
      '- 边界与异常完备性: 5/5',
      '- 架构契约一致性: 5/5',
      '- 可运行证据完整度: 5/5',
    ].join('\n'));

    const packRes = runNode(HANDOFF, ['review-pack', '--task', taskId, '--json'], { env });
    assert.equal(packRes.status, 0);
    const packData = JSON.parse(packRes.stdout);
    const packText = fs.readFileSync(packData.review_pack_path, 'utf8');
    assert.match(packText, /line-5-edited/);
    assert.match(packText, /line-195-edited/);

    const archRes = runNode(HANDOFF, ['archive', '--task', taskId], { env });
    assert.equal(archRes.status, 0, archRes.stderr);
    const archData = JSON.parse(archRes.stdout);
    assert.equal(archData.phase, 'ACCEPTED');
    assert.equal(archData.cleaned_baseline, false);
    assert.equal(fs.existsSync(initData.baseline_path), false);
    assert.equal(fs.existsSync(archData.archived_baseline), true);
  } finally {
    rmTempDir(root);
  }
});

test('handoff: 归档重新读取锁内状态，打回后的任务不能被旧快照覆盖', () => {
  const root = makeTempDir('mhk-handoff-archive-race-');
  try {
    const home = path.join(root, 'harness');
    const ws = path.join(root, 'ws');
    writeFile(path.join(ws, 'app.js'), 'const value = 1;\n');
    writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'archive-race', scripts: { test: 'node -e "process.exit(0)"' } }));
    const env = { GEMPIE_HOME: home };
    const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--scope', 'app.js'], { env }).stdout);
    const execState = JSON.parse(runNode(HANDOFF, ['status', '--task', init.task_id, '--phase', 'EXEC'], { env }).stdout);
    const verify = runNode(RUN_VERIFY, ['--task', init.task_id], { env });
    assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);
    const inspect = JSON.parse(runNode(HANDOFF, ['inspect', '--task', init.task_id], { env }).stdout);
    writeFile(execState.judge_report_path, [
      `Attempt-ID: ${execState.execution_token}`,
      `Workspace-SHA256: ${inspect.workspace_revision}`,
      '独立裁判结论: PASS',
      '- 需求贴合与 Scope 纯净度: 5/5',
      '- 边界与异常完备性: 5/5',
      '- 架构契约一致性: 5/5',
      '- 可运行证据完整度: 5/5',
    ].join('\n'));
    const rejected = runNode(HANDOFF, ['reject', '--task', init.task_id, '--reason', '补充实现'], { env });
    assert.equal(rejected.status, 0, rejected.stdout || rejected.stderr);
    const archived = runNode(HANDOFF, ['archive', '--task', init.task_id], { env });
    assert.equal(archived.status, 2);
    assert.equal(JSON.parse(archived.stdout).code, 'ARCHIVE_GATE_BLOCKED');
    const state = JSON.parse(fs.readFileSync(init.state_path, 'utf8'));
    assert.equal(state.phase, 'FIX_REQUIRED');
    assert.equal(fs.existsSync(init.state_path), true);
  } finally {
    rmTempDir(root);
  }
});

test('handoff: reject 按 --route 保存证据类打回，并拒绝无效路由', () => {
  const root = makeTempDir('mhk-handoff-route-');
  try {
    const ws = path.join(root, 'ws');
    const env = { GEMPIE_HOME: path.join(root, 'harness') };
    writeFile(path.join(ws, 'app.js'), 'const value = 1;\n');
    const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws], { env }).stdout);
    const rejected = runNode(HANDOFF, ['reject', '--task', init.task_id, '--route', 'EVIDENCE_ONLY', '--reason', '补充验证日志'], { env });
    assert.equal(rejected.status, 0, rejected.stdout || rejected.stderr);
    assert.equal(JSON.parse(rejected.stdout).route_decision, 'EVIDENCE_ONLY');
    const invalid = runNode(HANDOFF, ['reject', '--task', init.task_id, '--route', 'UNKNOWN', '--reason', '无效路由'], { env });
    assert.equal(invalid.status, 1);
    assert.equal(JSON.parse(invalid.stdout).code, 'INVALID_ROUTE');
  } finally {
    rmTempDir(root);
  }
});

test('handoff: 归档更新索引时保留其他活动工作区映射', () => {
  const root = makeTempDir('mhk-handoff-index-');
  try {
    const home = path.join(root, 'harness');
    const wsA = path.join(root, 'ws-a');
    const wsB = path.join(root, 'ws-b');
    const env = { GEMPIE_HOME: home };
    for (const ws of [wsA, wsB]) {
      writeFile(path.join(ws, 'app.js'), 'const value = 1;\n');
      writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: path.basename(ws), scripts: { test: 'node -e "process.exit(0)"' } }));
    }
    const taskA = JSON.parse(runNode(HANDOFF, ['init', '--dir', wsA, '--scope', 'app.js'], { env }).stdout);
    const execA = JSON.parse(runNode(HANDOFF, ['status', '--task', taskA.task_id, '--phase', 'EXEC'], { env }).stdout);
    assert.equal(runNode(RUN_VERIFY, ['--task', taskA.task_id], { env }).status, 0);
    const inspectA = JSON.parse(runNode(HANDOFF, ['inspect', '--task', taskA.task_id], { env }).stdout);
    writeFile(execA.judge_report_path, [
      `Attempt-ID: ${execA.execution_token}`,
      `Workspace-SHA256: ${inspectA.workspace_revision}`,
      '独立裁判结论: PASS',
      '- 需求贴合与 Scope 纯净度: 5/5',
      '- 边界与异常完备性: 5/5',
      '- 架构契约一致性: 5/5',
      '- 可运行证据完整度: 5/5',
    ].join('\n'));
    const taskB = JSON.parse(runNode(HANDOFF, ['init', '--dir', wsB, '--scope', 'app.js'], { env }).stdout);
    const archived = runNode(HANDOFF, ['archive', '--task', taskA.task_id], { env });
    assert.equal(archived.status, 0, archived.stdout || archived.stderr);
    const indexPath = path.join(home, 'runtime', 'plans', 'handoff-index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.equal(index.byWorkspace[taskB.workspace_key], taskB.task_id);
    assert.equal(index.latestTaskId, taskB.task_id);
  } finally {
    rmTempDir(root);
  }
});

test('handoff: Zero-Git 快照自动忽略工具链和缓存目录', () => {
  const root = makeTempDir('mhk-snapshot-');
  const home = path.join(root, 'harness');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(ws, 'keep.js'), 'export default 1;\n');
    writeFile(path.join(ws, '.gocache', 'ignored.txt'), 'gocache-only-content');
    writeFile(path.join(ws, '.gomodcache', 'ignored.txt'), 'gomodcache-only-content');
    writeFile(path.join(ws, '.tools', 'go', 'bin', 'go.exe'), 'toolchain-only-content');

    const result = runNode(HANDOFF, ['init', '--dir', ws, '--title', 'snapshot'], {
      env: { GEMPIE_HOME: home },
    });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    const snapshot = fs.readFileSync(data.baseline_path, 'utf8');
    assert.match(snapshot, /keep\.js/);
    assert.doesNotMatch(snapshot, /\.gocache|\.gomodcache|\.tools|gocache-only-content|gomodcache-only-content|toolchain-only-content/);
  } finally {
    rmTempDir(root);
  }
});

test('handoff: Scope 条目折叠工作区绝对路径并按平台大小写去重', () => {
  const root = makeTempDir('mhk-scope-');
  const home = path.join(root, 'harness');
  const ws = path.join(root, 'ws');
  try {
    const absoluteA = path.join(ws, 'a.js');
    const alternateA = path.join(ws, process.platform === 'win32' ? 'A.js' : 'b.js');
    const extracted = extractScopeEntries(`## Scope\n- ${absoluteA}\n- a.js\n- ${alternateA}\n`, ws);
    const expected = process.platform === 'win32' ? ['a.js'] : ['a.js', 'b.js'];
    assert.deepEqual(extracted, expected);

    writeFile(path.join(ws, 'a.js'), 'export default 1;\n');
    writeFile(path.join(ws, 'b.js'), 'export default 2;\n');
    const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', 'scope', '--scope', absoluteA], {
      env: { GEMPIE_HOME: home },
    });
    assert.equal(init.status, 0, init.stderr);
    const initData = JSON.parse(init.stdout);
    const add = runNode(HANDOFF, ['scope-add', '--task', initData.task_id, '--scope', `${alternateA},${path.join(ws, 'b.js')}`], {
      env: { GEMPIE_HOME: home },
    });
    assert.equal(add.status, 0, add.stderr || add.stdout);
    assert.deepEqual(JSON.parse(add.stdout).added, ['b.js']);

    const plan = fs.readFileSync(initData.plan_path, 'utf8');
    const scope = plan.split('## Scope\n')[1].split('\n## ')[0].trim();
    assert.equal(scope, '- `a.js`\n- `b.js`');
    assert.doesNotMatch(scope, new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    writeFile(path.join(ws, 'scripts', 'x.js'), 'export const x = 1;\n');
    const importedPlan = path.join(root, 'imported.md');
    writeFile(importedPlan, `# 导入\n## Scope\n- ${path.join(ws, 'scripts')}\n- scripts\n`);
    const initImported = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--plan-file', importedPlan, '--scope', `${path.join(ws, 'scripts')},a.js`], { env: { GEMPIE_HOME: home } }).stdout);
    const importedText = fs.readFileSync(initImported.plan_path, 'utf8');
    assert.equal(importedText.split('## Scope\n')[1].split('\n## ')[0].trim(), '- `scripts`\n- `a.js`');
    assert.deepEqual(JSON.parse(fs.readFileSync(initImported.state_path, 'utf8')).scope, ['scripts', 'a.js']);
    assert.deepEqual(JSON.parse(runNode(HANDOFF, ['inspect', '--task', initImported.task_id], { env: { GEMPIE_HOME: home } }).stdout).effective_scope, ['scripts', 'a.js']);

    const badScope = runNode(HANDOFF, ['init', '--dir', ws, '--plan-file', importedPlan, '--scope', '../outside'], { env: { GEMPIE_HOME: home } });
    assert.equal(badScope.status, 2);
    const emptyStrScope = runNode(HANDOFF, ['init', '--dir', ws, '--plan-file', importedPlan, '--scope='], { env: { GEMPIE_HOME: home } });
    assert.equal(emptyStrScope.status, 2);
    const missingValScope = runNode(HANDOFF, ['init', '--dir', ws, '--plan-file', importedPlan, '--scope'], { env: { GEMPIE_HOME: home } });
    assert.equal(missingValScope.status, 2);
    const badStatusScope = runNode(HANDOFF, ['status', '--task', initImported.task_id, '--scope='], { env: { GEMPIE_HOME: home } });
    assert.equal(badStatusScope.status, 2);
    const stateBeforeFail = fs.readFileSync(initImported.state_path);
    const planBeforeFail = fs.readFileSync(initImported.plan_path);
    const badModeAndScope = runNode(HANDOFF, ['status', '--task', initImported.task_id, '--scope', path.join(ws, 'a.js'), '--mode', 'invalid-mode'], { env: { GEMPIE_HOME: home } });
    assert.notEqual(badModeAndScope.status, 0);
    assert.equal(Buffer.compare(fs.readFileSync(initImported.state_path), stateBeforeFail), 0);
    assert.equal(Buffer.compare(fs.readFileSync(initImported.plan_path), planBeforeFail), 0);
    const okStatusScope = runNode(HANDOFF, ['status', '--task', initImported.task_id, '--scope', path.join(ws, 'b.js')], { env: { GEMPIE_HOME: home } });
    assert.equal(okStatusScope.status, 0);
    const inspected = JSON.parse(runNode(HANDOFF, ['inspect', '--task', initImported.task_id], { env: { GEMPIE_HOME: home } }).stdout);
    assert.deepEqual(inspected.effective_scope, ['b.js']);
    assert.deepEqual(JSON.parse(fs.readFileSync(initImported.state_path, 'utf8')).scope, ['b.js']);
    assert.equal(fs.readFileSync(initImported.plan_path, 'utf8').split('## Scope\n')[1].split('\n## ')[0].trim(), '- `b.js`');
    assert.equal(runNode(HANDOFF, ['scope-add', '--task', initImported.task_id, '--scope', path.join(ws, 'a.js')], { env: { GEMPIE_HOME: home } }).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(initImported.state_path, 'utf8')).scope, ['b.js', 'a.js']);
    assert.deepEqual(JSON.parse(runNode(HANDOFF, ['inspect', '--task', initImported.task_id], { env: { GEMPIE_HOME: home } }).stdout).effective_scope, ['b.js', 'a.js']);
    assert.equal(fs.readFileSync(initImported.plan_path, 'utf8').split('## Scope\n')[1].split('\n## ')[0].trim(), '- `b.js`\n- `a.js`');
  } finally {
    rmTempDir(root);
  }
});

test('handoff: init --title 写入计划目标标题', () => {
  const root = makeTempDir('mhk-title-');
  const home = path.join(root, 'harness');
  const ws = path.join(root, 'ws');
  try {
    fs.mkdirSync(ws);
    const result = runNode(HANDOFF, ['init', '--dir', ws, '--title', '具体标题'], {
      env: { GEMPIE_HOME: home },
    });
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    const plan = fs.readFileSync(data.plan_path, 'utf8');
    assert.match(plan, /## 目标[\s\S]*- 具体标题/);
    assert.doesNotMatch(plan, /## 目标[\s\S]*- 待补充/);
  } finally {
    rmTempDir(root);
  }
});

test('handoff: init 归档同工作区 BLOCKED 旧任务并清理 dag 与 slices', () => {
  const root = makeTempDir('mhk-init-superseded-');
  const home = path.join(root, 'harness');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(ws, 'app.js'), 'export default 1;\n');
    const env = { GEMPIE_HOME: home };
    const initOld = runNode(HANDOFF, ['init', '--dir', ws, '--title', 'old', '--slug', 'old'], { env });
    assert.equal(initOld.status, 0, initOld.stderr);
    const old = JSON.parse(initOld.stdout);
    const state = JSON.parse(fs.readFileSync(old.state_path, 'utf8'));
    writeFile(old.state_path, JSON.stringify({ ...state, phase: 'BLOCKED' }));

    const active = path.dirname(old.plan_path);
    const archive = path.join(path.dirname(active), 'archive');
    const dag = path.join(active, `${old.task_id}.dag.json`);
    const extraDag = path.join(active, `${old.task_id}-extra.dag.json`);
    const slices = path.join(active, `${old.task_id}-slices`);
    writeFile(dag, '{}');
    writeFile(extraDag, '{}');
    writeFile(path.join(slices, 'a.md'), '# Slice A\n');
    assert.equal(fs.existsSync(old.plan_path), true);

    const initNew = runNode(HANDOFF, ['init', '--dir', ws, '--title', 'new', '--slug', 'new'], { env });
    assert.equal(initNew.status, 0, `${initNew.stdout}\n${initNew.stderr}`);
    assert.notEqual(JSON.parse(initNew.stdout).task_id, old.task_id);

    const archivedState = JSON.parse(fs.readFileSync(path.join(archive, `${old.task_id}.state.json`), 'utf8'));
    assert.equal(archivedState.task_id, old.task_id);
    assert.equal(archivedState.phase, 'SUPERSEDED');
    assert.equal(fs.existsSync(path.join(archive, `${old.task_id}.md`)), true);
    for (const file of [old.plan_path, old.state_path, dag, extraDag, slices]) {
      assert.equal(fs.existsSync(file), false, file);
    }
  } finally {
    rmTempDir(root);
  }
});

test('handoff: verify.log 分段摘要保留步骤边界与测试摘要', () => {
  const shortLog = 'short verify log\n';
  assert.equal(formatVerifyLogDigest(shortLog), shortLog);
  assert.equal(formatVerifyLogDigest('   \n  '), '   \n  ');

  const plainLog = 'plain '.repeat(1000);
  const plainDigest = formatVerifyLogDigest(plainLog);
  assert.ok(plainDigest.length <= 4000);
  assert.ok(plainDigest.endsWith(plainLog.slice(-Math.min(plainLog.length, 3900))));

  const root = makeTempDir('mhk-verify-digest-');
  const home = path.join(root, 'harness');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'digest', scripts: { test: 'node -e "process.exit(0)"' } }));
    const env = { GEMPIE_HOME: home };
    const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', 'digest'], { env });
    assert.equal(init.status, 0, init.stderr);
    const task = JSON.parse(init.stdout);
    const noisyJson = Array.from({ length: 400 }, (_, i) => JSON.stringify({ index: i, payload: 'redundant-json-payload-0123456789' })).join('\n');
    const verifyLog = [
      '--- [PlanVerify] Step 1: typecheck ---',
      'Command: npm.cmd run typecheck',
      'ExitCode: 0',
      '--- [PlanVerify] Step 2: check-harness-version ---',
      noisyJson,
      'ExitCode: 0',
      '--- [PlanVerify] Step 3: build ---',
      'Command: npm.cmd run build',
      'ExitCode: 0',
      '--- [PlanVerify] Step 4: test ---',
      '# tests 103',
      '# pass 103',
      '# fail 0',
      'ExitCode: 0',
    ].join('\n');
    assert.ok(verifyLog.length > 12000);
    writeFile(task.verify_log_path, verifyLog);

    const packRes = runNode(HANDOFF, ['review-pack', '--task', task.task_id, '--json'], { env });
    assert.equal(packRes.status, 0, packRes.stderr);
    const pack = JSON.parse(packRes.stdout);
    const packText = fs.readFileSync(pack.review_pack_path, 'utf8');
    const inspectRes = runNode(HANDOFF, ['inspect', '--task', task.task_id], { env });
    assert.equal(inspectRes.status, 0, inspectRes.stderr);
    const inspect = JSON.parse(inspectRes.stdout);
    const inspectTail = inspect.verify_log.tail;
    for (const text of [
      '--- [PlanVerify] Step 1: typecheck ---',
      '--- [PlanVerify] Step 2: check-harness-version ---',
      '--- [PlanVerify] Step 3: build ---',
      '--- [PlanVerify] Step 4: test ---',
      'ExitCode: 0',
      '# tests 103',
      '# pass 103',
      '# fail 0',
    ]) {
      assert.match(packText, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(inspectTail, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.match(packText, /省略/);
    assert.match(inspectTail, /省略/);
  } finally {
    rmTempDir(root);
  }
});

test('handoff: 长日志折叠逐用例成功行并保留各步骤退出码和中间统计', () => {
  const headers = ['typecheck', 'test', 'arch-contracts'].map((name, index) =>
    `--- [PlanVerify] Step ${index + 1}: ${name} ---`);
  const cases = Array.from({ length: 200 }, (_, index) => index + 1);
  const stats = ['ℹ tests 200', 'ℹ pass 200', 'ℹ fail 0'];
  const log = [
    headers[0], 'ExitCode: 0',
    headers[1],
    ...cases.flatMap(number => [`ok ${number} - case ${number}`, `✔ case ${number}`]),
    ...stats,
    ...Array.from({ length: 20 }, (_, index) => `ordinary output line ${index}`),
    'ExitCode: 0',
    headers[2], 'ARCH_CONTRACTS_OK', 'ExitCode: 0',
  ].join('\n');
  assert.ok(log.length > 6000);
  const digest = formatVerifyLogDigest(log);
  assert.match(digest, /省略/);
  const rows = digest.split(/\r?\n/);
  assert.ok(rows.filter(line => /^ok \d+ - case /.test(line)).length < cases.length);
  assert.ok(rows.filter(line => /^✔ case /.test(line)).length < cases.length);
  assert.deepEqual(rows.filter(line => /^(--- \[PlanVerify\]|ExitCode:|ℹ |ARCH_CONTRACTS_OK)/.test(line)), [
    headers[0], 'ExitCode: 0',
    headers[1], ...stats, 'ExitCode: 0',
    headers[2], 'ARCH_CONTRACTS_OK', 'ExitCode: 0',
  ]);
});

function prepareArchive(taskId, env) {
  const execA = runNode(HANDOFF, ['status', '--task', taskId, '--phase', 'EXEC'], { env });
  assert.equal(execA.status, 0, execA.stderr);
  const execData = JSON.parse(execA.stdout);
  const verify = runNode(RUN_VERIFY, ['--task', taskId], { env });
  assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);
  const inspected = JSON.parse(runNode(HANDOFF, ['inspect', '--task', taskId], { env }).stdout);
  writeFile(execData.judge_report_path, [
    `Attempt-ID: ${execData.execution_token}`,
    `Workspace-SHA256: ${inspected.workspace_revision}`,
    '独立裁判结论: PASS',
    '- 需求贴合与 Scope 纯净度: 5/5',
    '- 边界与异常完备性: 5/5',
    '- 架构契约一致性: 5/5',
    '- 可运行证据完整度: 5/5',
  ].join('\n'));
}

test('handoff: archive 清理同任务 dag、slices 与 plans 衍生件并保留无关任务', () => {
  const root = makeTempDir('mhk-archive-artifacts-');
  const home = path.join(root, 'harness');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'archive', scripts: { test: 'node -e "process.exit(0)"' } }));
    const env = { GEMPIE_HOME: home };
    const initA = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', 'A', '--slug', 'archive', '--scope', 'package.json'], { env }).stdout);
    const initB = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', 'B', '--slug', 'archive'], { env }).stdout);
    prepareArchive(initA.task_id, env);

    const active = path.dirname(initA.plan_path);
    const archivedDags = [];
    for (const [suffix, stamp] of [['archived', ''], ['ts', '.20261213-120000']]) {
      const taskId = `${initA.task_id}-${suffix}`;
      writeFile(path.join(path.dirname(active), 'archive', `${taskId}${stamp}.state.json`),
        JSON.stringify({ task_id: taskId, phase: 'ACCEPTED' }));
      archivedDags.push(path.join(active, `${taskId}.dag.json`));
    }
    const taskAActiveDag = path.join(active, `${initA.task_id}.dag.json`);
    const taskAFixwave = path.join(active, `${initA.task_id}-fixwave.dag.json`);
    const taskASlices = path.join(active, `${initA.task_id}-slices`, 's1.md');
    const taskBActiveDag = path.join(active, `${initB.task_id}.dag.json`);
    const taskBSlices = path.join(active, `${initB.task_id}-slices`, 's1.md');
    const taskAPlanDag = path.join(path.dirname(active), initA.task_id, 'dag.json');
    const taskBPlanDag = path.join(path.dirname(active), initB.task_id, 'dag.json');
    for (const file of [taskAActiveDag, taskAFixwave, taskASlices, taskBActiveDag, taskBSlices, taskAPlanDag, taskBPlanDag, ...archivedDags]) {
      writeFile(file, file);
    }

    const archive = runNode(HANDOFF, ['archive', '--task', initA.task_id], { env });
    assert.equal(archive.status, 0, `${archive.stdout}\n${archive.stderr}`);
    const data = JSON.parse(archive.stdout);
    assert.equal(data.phase, 'ACCEPTED');
    assert.equal(data.cleaned_baseline, false);
    assert.ok(data.cleaned_artifacts.length > 0);
    for (const file of [taskAActiveDag, taskAFixwave, taskASlices, taskAPlanDag]) {
      assert.ok(data.cleaned_artifacts.some((item) => item.includes(file) || item.includes(path.relative(home, file))));
      assert.equal(fs.existsSync(file), false);
    }
    for (const file of [taskBActiveDag, taskBSlices, taskBPlanDag, ...archivedDags]) {
      assert.equal(fs.existsSync(file), true);
      assert.equal(fs.readFileSync(file, 'utf8'), file);
    }
  } finally {
    rmTempDir(root);
  }
});

test('handoff: Windows 归档部分清理失败后可用原任务编号重试', { skip: process.platform !== 'win32' }, async () => {
  const root = makeTempDir('mhk-archive-retry-');
  const env = { GEMPIE_HOME: path.join(root, 'harness') };
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'retry', scripts: { test: 'node -e "process.exit(0)"' } }));
    const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', 'retry', '--scope', 'package.json'], { env });
    assert.equal(init.status, 0, init.stderr);
    const task = JSON.parse(init.stdout);
    prepareArchive(task.task_id, env);
    const active = path.dirname(task.plan_path);
    const slices = path.join(active, `${task.task_id}-slices`);
    const locked = path.join(slices, 'locked');
    const partial = path.join(locked, 'slice.md');
    const dag = path.join(active, `${task.task_id}.dag.json`);
    const planDir = path.join(path.dirname(active), task.task_id);
    for (const file of [partial, dag, path.join(planDir, 'dag.json')]) writeFile(file, file);

    const args = ['archive', '--task', task.task_id];
    const holder = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd: locked, windowsHide: true });
    await once(holder, 'spawn');
    try {
      const failed = runNode(HANDOFF, args, { env });
      assert.ok(failed.status > 0, `${failed.stdout}\n${failed.stderr}`);
      assert.equal(fs.existsSync(partial), false);
      for (const file of [locked, task.plan_path, task.state_path]) assert.equal(fs.existsSync(file), true, file);
      const resolved = runNode(HANDOFF, ['resolve', '--task', task.task_id], { env });
      assert.equal(resolved.status, 0, resolved.stderr);
      assert.equal(JSON.parse(resolved.stdout).task.task_id, task.task_id);
    } finally {
      const closed = once(holder, 'close');
      holder.stdin.end();
      await closed;
    }
    const retry = runNode(HANDOFF, args, { env });
    assert.equal(retry.status, 0, `${retry.stdout}\n${retry.stderr}`);
    assert.equal(JSON.parse(retry.stdout).phase, 'ACCEPTED');
    for (const file of [dag, slices, planDir, task.plan_path, task.state_path]) {
      assert.equal(fs.existsSync(file), false, file);
    }
  } finally {
    rmTempDir(root);
  }
});

test('handoff: --help、help 子命令与 MISSING_DIR 提示清晰完整', () => {
  for (const arg of ['--help', 'help']) {
    const res = runNode(HANDOFF, [arg]);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.action, 'help');
    assert.match(data.commands.init, /--dir/);
    assert.ok(data.commands['review-pack']);
  }
  const missing = runNode(HANDOFF, ['init', '--workspace', '.']);
  assert.notEqual(missing.status, 0);
  const err = JSON.parse(missing.stdout);
  assert.equal(err.code, 'MISSING_DIR');
  assert.match(err.message, /--dir/);
  assert.match(err.message, /--workspace/);
});

function createHandoffWorkspace(t) {
  const root = makeTempDir('mhk-handoff-');
  t.after(() => rmTempDir(root));
  const ws = path.join(root, 'ws');
  const env = { GEMPIE_HOME: path.join(root, 'harness') };
  const app = path.join(ws, 'app.js');
  writeFile(app, 'const value = 1;\n');

  function handoff(...args) {
    const result = runNode(HANDOFF, args, { env });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout);
  }

  return { ws, app, handoff };
}

test('handoff: 第十三个文件超出预览范围时标记差异不完整', (context) => {
  const { ws, handoff } = createHandoffWorkspace(context);
  const files = Array.from({ length: 13 }, (_, index) => `new-${index}.js`);
  const task = handoff('init', '--dir', ws, '--scope', files.join(','));
  for (const file of files.slice(0, 12)) writeFile(path.join(ws, file), '// new\n');
  const pack = () => handoff('review-pack', '--task', task.task_id, '--json');
  assert.equal(pack().diff_complete, true);
  writeFile(path.join(ws, files[12]), '// extra\n');
  assert.equal(pack().diff_complete, false);
});

test('handoff: 空范围初始化后通过 scope-add 加入的文件在 review-pack 中显示真实差异', (t) => {
  const { ws, app, handoff } = createHandoffWorkspace(t);
  const task = handoff('init', '--dir', ws, '--title', '追加范围');
  assert.deepEqual(JSON.parse(fs.readFileSync(task.state_path, 'utf8')).scope, []);
  const added = handoff('scope-add', '--task', task.task_id, '--add', 'app.js');
  assert.deepEqual(added.added, ['app.js']);

  writeFile(app, 'const value = 2;\n');
  const pack = handoff('review-pack', '--task', task.task_id, '--json');
  const text = fs.readFileSync(pack.review_pack_path, 'utf8');
  assert.doesNotMatch(text, /缺少原文或文件超过预览上限/);
  assert.match(text, /^-const value = 1;$/m);
  assert.match(text, /^\+const value = 2;$/m);
});

test('handoff: 基线缺少 review_text 时 review-pack 回退到 git diff', (t) => {
  const { ws, app, handoff } = createHandoffWorkspace(t);
  const git = (...args) => execFileSync('git', args, { cwd: ws });
  git('init', '--quiet');
  git('add', 'app.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--no-gpg-sign', '-m', '基线');

  const task = handoff('init', '--dir', ws, '--title', '读取版本差异', '--scope', 'app.js');
  const baseline = JSON.parse(fs.readFileSync(task.baseline_path, 'utf8'));
  assert.equal(baseline.files['app.js'].review_text, 'const value = 1;\n');
  delete baseline.files['app.js'].review_text;
  writeFile(task.baseline_path, JSON.stringify(baseline));

  writeFile(app, 'const value = 3;\n');
  const pack = handoff('review-pack', '--task', task.task_id, '--json');
  const text = fs.readFileSync(pack.review_pack_path, 'utf8');
  assert.match(text, /^-const value = 1;$/m);
  assert.match(text, /^\+const value = 3;$/m);
});

test('handoff: status BLOCKED 持久化 infra-error 和基础设施失败次数', (t) => {
  const { ws, handoff } = createHandoffWorkspace(t);
  const task = handoff('init', '--dir', ws, '--title', '基础设施错误', '--scope', 'app.js');
  const error = 'USAGE_LIMIT_EXCEEDED: W101';
  handoff('status', '--task', task.task_id, '--phase', 'BLOCKED', '--infra-error', error);
  const state = JSON.parse(fs.readFileSync(task.state_path, 'utf8'));
  assert.equal(state.infra_failures, 1);
  assert.equal(state.last_infra_error, error);
});

test('handoff: 空范围基线排除 .env 原文并保留 app.js 原文', (t) => {
  const { ws, handoff } = createHandoffWorkspace(t);
  writeFile(path.join(ws, '.env'), 'API_KEY=secret\n');
  const task = handoff('init', '--dir', ws, '--title', '敏感文件过滤');
  assert.deepEqual(JSON.parse(fs.readFileSync(task.state_path, 'utf8')).scope, []);
  const { files } = JSON.parse(fs.readFileSync(task.baseline_path, 'utf8'));
  assert.equal(Object.hasOwn(files['.env'], 'review_text'), false);
  assert.equal(files['app.js'].review_text, 'const value = 1;\n');
});

function createGitBaseline(t, { dirty = false } = {}) {
  const { ws, handoff } = createHandoffWorkspace(t);
  const file = path.join(ws, 'a.js');
  const git = (...args) => execFileSync('git', args, { cwd: ws });
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  writeFile(file, 'const value = 1;\n');
  git('add', 'a.js');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--no-gpg-sign', '-m', '提交原文');
  if (dirty) writeFile(file, 'const value = 2;\n');
  const task = handoff('init', '--dir', ws, '--title', '校验任务基线', '--scope', 'a.js');

  function reviewWithoutText() {
    const baseline = JSON.parse(fs.readFileSync(task.baseline_path, 'utf8'));
    const entry = baseline.files['a.js'];
    assert.equal(entry.review_text, dirty ? 'const value = 2;\n' : 'const value = 1;\n');
    delete entry.review_text;
    writeFile(task.baseline_path, JSON.stringify(baseline));
    const pack = handoff('review-pack', '--task', task.task_id, '--json');
    return fs.readFileSync(pack.review_pack_path, 'utf8');
  }

  return { file, git, reviewWithoutText };
}

test('handoff: 修改全部暂存后使用匹配任务基线的 HEAD 原文生成差异', (t) => {
  const { file, git, reviewWithoutText } = createGitBaseline(t);
  writeFile(file, 'const value = 3;\n');
  git('add', 'a.js');
  const text = reviewWithoutText();
  assert.match(text, /^-const value = 1;$/m);
  assert.match(text, /^\+const value = 3;$/m);
});

test('handoff: HEAD 和暂存区均与任务基线不匹配时排除任务前修改', (t) => {
  const { file, reviewWithoutText } = createGitBaseline(t, { dirty: true });
  writeFile(file, 'const value = 3;\n');
  const text = reviewWithoutText();
  assert.match(text, /无法确认与任务基线一致的原文/);
  assert.doesNotMatch(text, /^-const value = 1;$/m);
});

test('handoff: updateTaskStatus 拒绝错误的 expected-token', (t) => {
  const root = makeTempDir('mhk-handoff-token-');
  t.after(() => rmTempDir(root));
  const ws = path.join(root, 'ws');
  const env = { GEMPIE_HOME: path.join(root, 'harness') };
  writeFile(path.join(ws, 'app.js'), 'const value = 1;\n');
  const init = runNode(HANDOFF, ['init', '--dir', ws, '--title', '轮次校验'], { env });
  assert.equal(init.status, 0, init.stdout || init.stderr);
  const task = JSON.parse(init.stdout);
  const args = ['status', '--task', task.task_id, '--phase'];
  const started = runNode(HANDOFF, [...args, 'EXEC'], { env });
  assert.equal(started.status, 0, started.stdout || started.stderr);
  const before = fs.readFileSync(task.state_path, 'utf8');
  const result = runNode(HANDOFF, [...args, 'BLOCKED', '--expected-token', 'wrong-token'], { env });
  assert.equal(JSON.parse(result.stdout).code, 'STALE_TASK_ATTEMPT', result.stdout);
  assert.notEqual(result.status, 0);
  assert.equal(result.status, 2);
  assert.equal(fs.readFileSync(task.state_path, 'utf8'), before);

  const direct = runNode('--input-type=module', [], {
    env: { ...env, TEST_TASK_ID: task.task_id },
    input: `
      import assert from 'node:assert/strict';
      import { updateTaskStatus } from './scripts/handoff.mjs';
      const flags = { task: process.env.TEST_TASK_ID, phase: 'BLOCKED', 'expected-token': 'wrong-token' };
      await assert.rejects(updateTaskStatus(flags), { workflowCode: 'STALE_TASK_ATTEMPT' });
      console.log('已捕获令牌错误');
    `,
  });
  assert.equal(direct.status, 0, direct.stderr || direct.stdout);
  assert.equal(direct.stdout.trim(), '已捕获令牌错误');
  assert.equal(fs.readFileSync(task.state_path, 'utf8'), before);
});

test('handoff: reject 使用锁内最新轮次决定 FIX_REQUIRED 或 BLOCKED', (t) => {
  const root = makeTempDir('mhk-handoff-reject-');
  t.after(() => rmTempDir(root));
  const ws = path.join(root, 'ws');
  const env = { GEMPIE_HOME: path.join(root, 'harness') };
  writeFile(path.join(ws, 'app.js'), 'const value = 1;\n');
  const init = JSON.parse(runNode(HANDOFF, ['init', '--dir', ws, '--title', '打回轮次'], { env }).stdout);
  runNode(HANDOFF, ['status', '--task', init.task_id, '--phase', 'EXEC'], { env });
  const state = JSON.parse(fs.readFileSync(init.state_path, 'utf8'));
  fs.writeFileSync(init.state_path, JSON.stringify({ ...state, attempt: 5 }));
  const rejected = runNode(HANDOFF, ['reject', '--task', init.task_id, '--reason', '需要补充回归测试'], { env });
  assert.equal(rejected.status, 0, rejected.stderr || rejected.stdout);
  assert.equal(JSON.parse(rejected.stdout).phase, 'BLOCKED');
});

test('handoff: review-pack 屏蔽已跟踪和新增的敏感文件并保留普通文件差异', (t) => {
  const { ws, app, handoff } = createHandoffWorkspace(t);
  const tracked = path.join(ws, '.env');
  fs.renameSync(app, tracked);
  writeFile(tracked, 'API_KEY=fixture-before\n');
  const git = (...args) => execFileSync('git', args, { cwd: ws });
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  git('add', '--force', '.env');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--no-gpg-sign', '-m', '敏感文件基线');

  const task = handoff('init', '--dir', ws, '--title', '审查包敏感路径保护');
  writeFile(tracked, 'API_KEY=fixture-after\n');
  writeFile(path.join(ws, '.env.local'), 'API_KEY=fixture-local\n');
  writeFile(app, 'const value = 2;\n');
  handoff('scope-add', '--task', task.task_id, '--add', '.env,.env.local,app.js');
  const pack = handoff('review-pack', '--task', task.task_id, '--json');
  const text = fs.readFileSync(pack.review_pack_path, 'utf8');
  assert.doesNotMatch(text, /fixture-(?:before|after|local)/);
  const sections = text.split(/^#{2,3} /m);
  for (const file of ['.env', '.env.local']) {
    const entries = sections.filter(section => section.startsWith(`${file}\n`));
    assert.equal(entries.length, 1, file);
    assert.match(entries[0].slice(file.length).trim(), /^(?:（省略差异：敏感路径受保护）|敏感路径受保护)$/);
  }
  const appDiff = sections.find(section => section.startsWith('app.js\n'));
  assert.match(appDiff, /^```diff$/m);
  assert.match(appDiff, /^\+const value = 2;$/m);
});

function setHandoffTaskState(task, phase, attempt, minutesAgo) {
  const state = JSON.parse(fs.readFileSync(task.state_path, 'utf8'));
  const updated_at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  writeFile(task.state_path, JSON.stringify({ ...state, phase, attempt, updated_at }));
}

test('handoff: init 同时替代待修复、达到尝试上限和超时的旧单并清理衍生文件', (t) => {
  const { ws, handoff } = createHandoffWorkspace(t);
  const init = slug => handoff('init', '--dir', ws, '--slug', slug);
  const fix = init('fix');
  const limit = init('limit');
  const stale = init('stale');
  setHandoffTaskState(fix, 'FIX_REQUIRED', 1, 1);
  setHandoffTaskState(limit, 'EXEC', 5, 1);
  setHandoffTaskState(stale, 'EXEC', 1, 16);

  const tasks = [fix, limit, stale];
  const active = path.dirname(fix.plan_path);
  const archive = path.join(path.dirname(active), 'archive');
  for (const { task_id } of tasks) {
    writeFile(path.join(active, `${task_id}.dag.json`), '{}');
    writeFile(path.join(active, `${task_id}-slices`, 'a.md'), '# Slice A\n');
  }

  const next = init('next');
  assert.ok(Array.isArray(next.superseded_tasks), 'init 应返回 superseded_tasks 数组');
  for (const { task_id } of tasks) {
    assert.ok(next.superseded_tasks.includes(task_id), task_id);
    const archived = JSON.parse(fs.readFileSync(path.join(archive, `${task_id}.state.json`), 'utf8'));
    assert.equal(archived.task_id, task_id);
    assert.equal(archived.phase, 'SUPERSEDED');
    assert.equal(fs.existsSync(path.join(archive, `${task_id}.md`)), true, task_id);
    for (const suffix of ['.md', '.state.json', '.dag.json', '-slices']) {
      const file = path.join(active, task_id + suffix);
      assert.equal(fs.existsSync(file), false, file);
    }
  }
});

test('handoff: init 保留一分钟前更新且未达到尝试上限的活跃 EXEC 单', (t) => {
  const { ws, handoff } = createHandoffWorkspace(t);
  const task = handoff('init', '--dir', ws, '--slug', 'running');
  setHandoffTaskState(task, 'EXEC', 4, 1);

  handoff('init', '--dir', ws, '--slug', 'next');
  assert.equal(fs.existsSync(task.plan_path), true);
  const state = JSON.parse(fs.readFileSync(task.state_path, 'utf8'));
  assert.equal(state.task_id, task.task_id);
  assert.equal(state.phase, 'EXEC');
  assert.equal(state.attempt, 4);
});

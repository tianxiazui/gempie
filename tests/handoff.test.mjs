import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';

const HANDOFF = path.join(KIT_ROOT, 'scripts', 'handoff.mjs');
const RUN_VERIFY = path.join(KIT_ROOT, 'assets', 'skills', 'verify-gate', 'scripts', 'run-verify.mjs');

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

    // 进入 EXEC 轮次
    const execRes = runNode(HANDOFF, ['status', '--task', taskId, '--phase', 'EXEC'], { env });
    assert.equal(execRes.status, 0, execRes.stderr);
    const execData = JSON.parse(execRes.stdout);

    // 破坏式未验证归档必须被拦截
    const blocked = runNode(HANDOFF, ['archive', '--task', taskId], { env });
    assert.equal(blocked.status, 2);

    // 编辑首尾两处，验证 buildMultiHunkDiff
    lines[4] = 'line-5-edited';
    lines[194] = 'line-195-edited';
    writeFile(path.join(ws, 'app.js'), `${lines.join('\n')}\n`);

    const verifyRes = runNode(RUN_VERIFY, ['--task', taskId], { env });
    assert.equal(verifyRes.status, 0, `${verifyRes.stdout}\n${verifyRes.stderr}`);

    const inspectRes = runNode(HANDOFF, ['inspect', '--task', taskId], { env });
    assert.equal(inspectRes.status, 0);
    const inspectData = JSON.parse(inspectRes.stdout);
    const rev = inspectData.workspace_revision;

    // 写入合法裁判报告
    writeFile(execData.judge_report_path, [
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

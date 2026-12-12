import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { KIT_ROOT, makeTempDir, rmTempDir, writeFile } from './helpers/fixture.mjs';

const BEFORE_GUARD = path.join(KIT_ROOT, 'assets', 'hooks', 'before-tool-guard.js');
const SESSION_START = path.join(KIT_ROOT, 'assets', 'hooks', 'session-start.js');

function runHook(script, payload, { cwd = KIT_ROOT, env = {}, cli = true } = {}) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    const out = execFileSync(process.execPath, cli ? [script, '--cli'] : [script], {
      cwd,
      env: childEnv,
      timeout: 12000,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { code: 0, stdout: out, stderr: '' };
  } catch (err) {
    return { code: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('before-tool-guard: 拦截高危命令与删除测试断言', () => {
  for (const cmd of ['git push --force origin main', 'git reset --hard HEAD~1', 'rm -rf /', 'Remove-Item -Recurse -Force C:\\Users\\test\\', 'rm -rf tests/foo']) {
    const res = runHook(BEFORE_GUARD, { tool_name: 'run_command', tool_input: { CommandLine: cmd } });
    assert.equal(res.code, 2, `应当拦截: ${cmd}`);
  }
  const safeGitCommit = runHook(BEFORE_GUARD, { tool_name: 'run_command', tool_input: { CommandLine: 'git commit -m "avoid git push --force"' } });
  assert.equal(safeGitCommit.code, 0);
});

test('before-tool-guard: 强制锁定 gpt-6-luna / 6luna 思考强度为 max', () => {
  const blocked = runHook(BEFORE_GUARD, {
    tool_name: 'run_command',
    tool_input: { CommandLine: 'node codex-worker.mjs run --model auto/gpt-6-luna --reasoning-effort medium' },
  });
  assert.equal(blocked.code, 2);

  const allowed = runHook(BEFORE_GUARD, {
    tool_name: 'run_command',
    tool_input: { CommandLine: 'node codex-worker.mjs run --model auto/gpt-6-luna --reasoning-effort max' },
  });
  assert.equal(allowed.code, 0);
});

test('before-tool-guard: 拦截写操作新增 skip 或删除测试断言', () => {
  const skipCall = 'test.' + 'skip("a", () => {})';
  const skipRes = runHook(BEFORE_GUARD, {
    tool_name: 'edit_file',
    tool_input: { Path: 'tests/foo.test.mjs', Target: 'test("a", () => {})', Replacement: skipCall },
  });
  assert.equal(skipRes.code, 2);
});

test('session-start: JSON 注入和命令行均返回指定工作区及活动任务', () => {
  const tmp = makeTempDir('mhk-hook-ss-');
  try {
    const workspace = path.join(tmp, '工作区');
    writeFile(path.join(workspace, 'README.md'), 'hi\n');
    const plans = path.join(tmp, 'runtime', 'plans');
    const key = fs.realpathSync.native(workspace).replace(/\\/g, '/');
    const workspaceKey = process.platform === 'win32' ? key.toLowerCase() : key;
    writeFile(path.join(plans, 'handoff-index.json'), JSON.stringify({ byWorkspace: { [workspaceKey]: 'task-1' } }));
    writeFile(path.join(plans, 'active', 'task-1.state.json'), '{"phase":"EXEC"}');
    const options = { cwd: tmp, env: { GEMPIE_HOME: tmp } };
    const result = runHook(SESSION_START, { cwd: workspace }, { ...options, cli: false });
    assert.equal(result.code, 0, result.stderr);
    const { injectSteps } = JSON.parse(result.stdout);
    assert.equal(injectSteps.length, 1);
    const summary = injectSteps[0].systemMessage.systemMessage;
    assert.ok(summary.startsWith(`[Harness SessionStart] 工作目录: ${workspace} | Node: ${process.version}\n`));
    assert.match(summary, /任务单 task-1 \(phase=EXEC\)/);
    const cli = runHook(SESSION_START, { workspacePaths: [workspace] }, options);
    assert.equal(cli.code, 0, cli.stderr);
    assert.equal(cli.stdout, `${summary}\n`);
  } finally {
    rmTempDir(tmp);
  }
});

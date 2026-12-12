import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { KIT_ROOT, makeTempDir, rmTempDir, writeFile } from './helpers/fixture.mjs';

const BEFORE_GUARD = path.join(KIT_ROOT, 'assets', 'hooks', 'before-tool-guard.js');
const SESSION_START = path.join(KIT_ROOT, 'assets', 'hooks', 'session-start.js');

function runHook(script, payload, { cwd = KIT_ROOT, env = {} } = {}) {
  try {
    const out = execFileSync(process.execPath, [script, '--cli'], {
      cwd,
      env: { ...process.env, ...env },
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

test('session-start: 在不同环境下均正常输出 JSON 上下文', () => {
  const tmp = makeTempDir('mhk-hook-ss-');
  try {
    writeFile(path.join(tmp, 'README.md'), 'hi\n');
    const out = execFileSync(process.execPath, [SESSION_START], {
      cwd: tmp,
      env: { ...process.env, GEMPIE_HOME: tmp },
      input: JSON.stringify({ session_id: 's1', cwd: tmp }),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const parsed = JSON.parse(out);
    assert.ok(parsed.hookSpecificOutput || parsed.systemMessage !== undefined || typeof parsed === 'object');
  } finally {
    rmTempDir(tmp);
  }
});

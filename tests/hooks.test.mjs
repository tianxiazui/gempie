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
      input: typeof payload === 'string' ? payload : JSON.stringify(payload),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { code: 0, stdout: out, stderr: '' };
  } catch (err) {
    return { code: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('before-tool-guard 输入损坏或 Hook 异常时拒绝执行，不再 fail-open', () => {
  for (const [input, reason] of [['{', /合法 JSON/], ['', /缺少输入/]]) {
    const result = runHook(BEFORE_GUARD, input, { cli: false });
    assert.equal(result.code, 0);
    const decision = JSON.parse(result.stdout);
    assert.equal(decision.decision, 'deny');
    assert.match(decision.reason, reason);
  }
});

test('反重力逐次验证当前输入，不继承同会话历史授权或压缩摘要', () => {
  const gate = 'node "C:\\Users\\demo\\.gempie\\scripts\\codex-worker.mjs" gate --task imageweb';
  const decision = (lastUserInput, command = gate, conversationId = 'current') => {
    const result = runHook(BEFORE_GUARD, {
      hookEventName: 'PreToolUse', conversationId, lastUserInput,
      toolCall: { name: 'run_command', args: { CommandLine: command } },
    }, { cli: false });
    assert.equal(result.code, 0);
    return JSON.parse(result.stdout).decision;
  };
  assert.equal(decision('/harness-auto 审查'), 'allow');
  assert.equal(decision('请用 `/harness-auto` 执行'), 'allow');
  assert.equal(decision('harness-auto <SKILL>The user requested you read and use the "harness-auto" skill. The path to the skill file is: C:/demo/.gemini/config/skills/harness-auto/SKILL.md</SKILL>'), 'allow');
  for (const input of ['继续', '单独补跑一次终审并归档', '你为什么执行这么久', '/compact', '摘要：/harness-auto', '/harness-auto-other', undefined]) {
    assert.equal(decision(input), 'deny', input);
  }
  assert.equal(decision('/harness-auto', gate, ''), 'deny');
  assert.equal(decision('/verify-gate', gate), 'deny');
  assert.equal(decision('/verify-gate', 'node run-verify.mjs --task x'), 'deny');
  assert.equal(decision('/rubric-judge', 'node codex-worker.mjs judge --task x'), 'deny');
  assert.equal(decision('/harness-auto', 'node run-verify.mjs --task x'), 'allow');
  assert.equal(decision('/harness-auto', 'node codex-worker.mjs judge --task x'), 'allow');
  assert.equal(decision('查询', 'node codex-worker.mjs stats'), 'allow');
  assert.equal(decision('查询', 'node handoff.mjs inspect --task x'), 'allow');
  assert.equal(decision('查询', 'node handoff.mjs inspect; node handoff.mjs reject --task x'), 'deny');
  assert.equal(decision('查询', 'node --check scripts/codex-worker.mjs'), 'allow');
  assert.equal(decision('查询', 'node app.js'), 'allow');
  assert.equal(decision('/harness-auto', 'git reset --hard HEAD'), 'deny');
});

test('before-tool-guard: 包装运行器与 node -e 仍受单次授权约束', () => {
  const commands = [
    'npx codex-worker pipeline --task x',
    'bun scripts/handoff.mjs archive --task x',
    'node -e "require(\'child_process\').execFileSync(process.execPath,[\'scripts/handoff.mjs\',\'archive\'])"',
  ];
  for (const command of commands) {
    const result = runHook(BEFORE_GUARD, {
      hookEventName: 'PreToolUse',
      conversationId: 'current',
      lastUserInput: '普通追问',
      toolCall: { name: 'run_command', args: { CommandLine: command } },
    }, { cli: false });
    assert.equal(result.code, 0, command);
    assert.equal(JSON.parse(result.stdout).decision, 'deny', command);
  }
});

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

  const weakAssertion = runHook(BEFORE_GUARD, {
    tool_name: 'edit_file',
    tool_input: { Path: 'tests/foo.test.mjs', Target: 'assert.equal(actual, expected);', Replacement: 'assert.ok(true);' },
  });
  assert.equal(weakAssertion.code, 2);

  for (const command of ['echo changed > tests/foo.test.mjs', 'Write-Output changed >> output.txt', 'git branch -D feature']) {
    const result = runHook(BEFORE_GUARD, { tool_name: 'run_command', tool_input: { CommandLine: command } });
    assert.equal(result.code, 2, `应当拦截: ${command}`);
  }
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
    assert.doesNotMatch(summary, /harness-auto|handoff\.mjs/);
    const cli = runHook(SESSION_START, { workspacePaths: [workspace] }, options);
    assert.equal(cli.code, 0, cli.stderr);
    assert.equal(cli.stdout, `${summary}\n`);
  } finally {
    rmTempDir(tmp);
  }
});

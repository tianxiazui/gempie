import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

test('Codex 回报桥写入三段式消息并由 Gemini Hook 注入', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gempie-report-'));
  try {
    const env = { ...process.env, GEMPIE_HOME: root, CI: 'true', NO_COLOR: '1', PAGER: 'cat' };
    const script = path.resolve('scripts/harness-report.mjs');
    const hook = path.resolve('assets/hooks/codex-report-inbox.js');
    const command = `import { emitHarnessReport } from ${JSON.stringify(pathToFileURL(script).href)}; const r=emitHarnessReport({phase:'细拆完成',progress:'Codex 已生成二级切片',resultAndReason:'DAG 校验通过，结果与原因合并',handling:'开始执行 Worker',workspace:${JSON.stringify(root)}}); if(!r.written) process.exit(1);`;
    execFileSync(process.execPath, ['--input-type=module', '-e', command], { env, stdio: 'pipe' });
    const output = execFileSync(process.execPath, [hook], {
      env,
      input: JSON.stringify({ conversationId: 'report-test', lastUserInput: '/harness-auto 继续执行', cwd: root }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(output);
    assert.deepEqual(Object.keys(parsed).sort(), ['injectSteps', 'terminationBehavior']);
    assert.equal(parsed.terminationBehavior, '');
    const step = parsed.injectSteps?.[0]?.systemMessage || {};
    const message = step.systemMessage || '';
    const userMarkdown = step.metadata?.user_markdown || '';
    assert.match(message, /进展：Codex 已生成二级切片/);
    assert.match(message, /结果与原因：DAG 校验通过，结果与原因合并/);
    assert.match(message, /处理结果：开始执行 Worker/);
    assert.match(userMarkdown, /Codex 实时回报/);
    assert.match(userMarkdown, /进展：Codex 已生成二级切片/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini 回报 Hook 仅在显式技能会话读取，并拒绝负游标', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gempie-report-filter-'));
  try {
    const env = { ...process.env, GEMPIE_HOME: root, CI: 'true', NO_COLOR: '1', PAGER: 'cat' };
    const script = path.resolve('scripts/harness-report.mjs');
    const hook = path.resolve('assets/hooks/codex-report-inbox.js');
    const command = `import { emitHarnessReport } from ${JSON.stringify(pathToFileURL(script).href)}; emitHarnessReport({phase:'阶段',progress:'进展',resultAndReason:'结果与原因',handling:'处理',workspace:${JSON.stringify(root)}});`;
    execFileSync(process.execPath, ['--input-type=module', '-e', command], { env, stdio: 'pipe' });
    const plain = JSON.parse(execFileSync(process.execPath, [hook], {
      env, input: JSON.stringify({ conversationId: 'plain', lastUserInput: '普通对话' }), encoding: 'utf8',
    }));
    assert.deepEqual(plain, { injectSteps: [], terminationBehavior: '' });
    fs.mkdirSync(path.join(root, 'runtime', 'reports', 'live'), { recursive: true });
    fs.writeFileSync(path.join(root, 'runtime', 'reports', 'live', 'gemini-cursor.json'), JSON.stringify({ filtered: -4 }));
    const filtered = JSON.parse(execFileSync(process.execPath, [hook], {
      env, input: JSON.stringify({ conversationId: 'filtered', lastUserInput: '/harness-auto 继续', cwd: root }), encoding: 'utf8',
    }));
    assert.match(filtered.injectSteps[0].systemMessage.systemMessage, /进展：进展/);
    const quoted = JSON.parse(execFileSync(process.execPath, [hook], {
      env, input: JSON.stringify({ conversationId: 'quoted', lastUserInput: '引用 /harness-auto 文档', cwd: root }), encoding: 'utf8',
    }));
    assert.deepEqual(quoted, { injectSteps: [], terminationBehavior: '' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini 回报游标按会话、工作区和任务隔离，连续任务不会互相跳过', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gempie-report-task-cursor-'));
  try {
    const env = { ...process.env, GEMPIE_HOME: root, CI: 'true', NO_COLOR: '1', PAGER: 'cat' };
    const hook = path.resolve('assets/hooks/codex-report-inbox.js');
    const live = path.join(root, 'runtime', 'reports', 'live');
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, 'codex-events.jsonl'), [
      { task_id: 'task-a', workspace: root, message: 'REPORT_A' },
      { task_id: 'task-b', workspace: root, message: 'REPORT_B' },
    ].map((item) => JSON.stringify(item)).join('\n') + '\n');
    const invoke = (taskId) => JSON.parse(execFileSync(process.execPath, [hook], {
      env,
      input: JSON.stringify({ conversationId: 'same-conversation', taskId, cwd: root, lastUserInput: '/harness-auto 继续' }),
      encoding: 'utf8',
    }));
    const first = invoke('task-a');
    const second = invoke('task-b');
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /REPORT_A/);
    assert.match(second.injectSteps[0].systemMessage.systemMessage, /REPORT_B/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini Hook 按工作区过滤回报，并回收过期锁', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gempie-report-workspace-'));
  const workspaceA = path.join(root, 'workspace-a');
  const workspaceB = path.join(root, 'workspace-b');
  try {
    const env = { ...process.env, GEMPIE_HOME: root, CI: 'true', NO_COLOR: '1', PAGER: 'cat' };
    const script = path.resolve('scripts/harness-report.mjs');
    const hook = path.resolve('assets/hooks/codex-report-inbox.js');
    const command = `import { emitHarnessReport } from ${JSON.stringify(pathToFileURL(script).href)}; emitHarnessReport({phase:'A',progress:'工作区 A',resultAndReason:'原因 A',handling:'处理 A',workspace:${JSON.stringify(workspaceA)}}); emitHarnessReport({phase:'B',progress:'工作区 B',resultAndReason:'原因 B',handling:'处理 B',workspace:${JSON.stringify(workspaceB)}});`;
    execFileSync(process.execPath, ['--input-type=module', '-e', command], { env, stdio: 'pipe' });
    const live = path.join(root, 'runtime', 'reports', 'live');
    const lock = path.join(live, 'codex-events.jsonl.lock');
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const output = JSON.parse(execFileSync(process.execPath, [hook], {
      env,
      input: JSON.stringify({ conversationId: 'workspace-a', lastUserInput: '/harness-auto 继续', cwd: workspaceA }),
      encoding: 'utf8',
    }));
    const message = output.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(message, /工作区 A/);
    assert.doesNotMatch(message, /工作区 B/);
    assert.equal(fs.existsSync(lock), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini PreInvocation 多次调用按游标增量读取回报并支持 workspacePaths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gempie-report-preinvocation-'));
  try {
    const env = { ...process.env, GEMPIE_HOME: root, CI: 'true', NO_COLOR: '1', PAGER: 'cat' };
    const script = path.resolve('scripts/harness-report.mjs');
    const hook = path.resolve('assets/hooks/codex-report-inbox.js');
    const emit = (phase, progress) => {
      const command = 'import { emitHarnessReport } from ' + JSON.stringify(pathToFileURL(script).href) +
        '; const r=emitHarnessReport({phase:' + JSON.stringify(phase) + ',progress:' + JSON.stringify(progress) +
        ',resultAndReason:"原因",handling:"处理",workspace:' + JSON.stringify(root) + '}); if(!r.written) process.exit(1);';
      execFileSync(process.execPath, ['--input-type=module', '-e', command], { env, stdio: 'pipe' });
    };
    const invoke = (invocationNum) => JSON.parse(execFileSync(process.execPath, [hook], {
      env,
      input: JSON.stringify({
        conversationId: 'preinvocation-test',
        lastUserInput: '/harness-auto 继续执行',
        invocationNum,
        initialNumSteps: invocationNum,
        workspacePaths: [root],
      }),
      encoding: 'utf8',
    }));
    emit('第一阶段', '第一条回报');
    const first = invoke(0);
    const firstMessage = first.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(firstMessage, /第一条回报/);
    assert.doesNotMatch(firstMessage, /第二条回报/);

    const empty = invoke(1);
    assert.deepEqual(empty, { injectSteps: [], terminationBehavior: '' });

    emit('第二阶段', '第二条回报');
    const second = invoke(2);
    const secondMessage = second.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(secondMessage, /第二条回报/);
    assert.doesNotMatch(secondMessage, /第一条回报/);

    const repeated = invoke(3);
    assert.deepEqual(repeated, { injectSteps: [], terminationBehavior: '' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const controlRoot = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url));
const digestScript = path.join(controlRoot, 'scripts', 'audit-digest.mjs');

const tmpHarness = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-audit-ctrl-'));
const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-audit-brain-'));

try {
  // 1) 非 Harness 普通会话（即使含 SessionStart 系统消息中的 /harness-auto 字样也应跳过）
  const plainConv = path.join(tmpBrain, 'conv-plain-1', '.system_generated', 'logs');
  fs.mkdirSync(plainConv, { recursive: true });
  fs.writeFileSync(
    path.join(plainConv, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-29T01:00:00Z', content: '<USER_REQUEST>\n帮我写一首诗\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', created_at: '2026-11-29T01:00:01Z', content: '[Harness SessionStart] 主入口为 /harness-auto，严守 verify-gate' }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 2) 自审会话带 [HARNESS_DAILY_AUDIT] 标记（应跳过防自我回环）
  const selfAuditConv = path.join(tmpBrain, 'conv-self-audit', '.system_generated', 'logs');
  fs.mkdirSync(selfAuditConv, { recursive: true });
  fs.writeFileSync(
    path.join(selfAuditConv, 'transcript.jsonl'),
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-29T01:10:00Z', content: '[HARNESS_DAILY_AUDIT] harness-auto audit' }) + '\n',
    'utf8'
  );

  // 3) 真实调用 harness-auto 的会话（含越权读文件与报错摩擦信号）
  const harnessConv = path.join(tmpBrain, 'conv-harness-1', '.system_generated', 'logs');
  fs.mkdirSync(harnessConv, { recursive: true });
  fs.writeFileSync(
    path.join(harnessConv, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-29T01:20:00Z', content: '<USER_REQUEST>\n请用 /harness-auto 修复登录超时\n</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-29T01:21:00Z',
        model: 'gemini-4-hydrogen-high',
        tool_calls: [
          { name: 'read_file', args: { Path: 'D:\\repo\\src\\auth.ts' } },
          { name: 'run_command', args: { CommandLine: 'node handoff.mjs init --dir D:\\repo' } },
          { name: 'run_command', args: { CommandLine: 'node codex-worker.mjs parallel --task t1' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-11-29T01:25:00Z',
        content: 'Command exited with code 126\nCODEX_SANDBOX_STALL: 无输出增量',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        content: "Showing lines 1-20 of 20\nconst tags = ['STALE_TASK_ATTEMPT', 'JUDGE_EVIDENCE_INVALID'];",
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        content: '{"action":"inspect","task":{"phase":"EXEC"},"blockers":["VERIFY_EVIDENCE_INVALID","JUDGE_EVIDENCE_INVALID"]}\nCommand exited with code 2',
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const subagentConv = path.join(tmpBrain, 'conv-subagent', '.system_generated', 'logs');
  fs.mkdirSync(subagentConv, { recursive: true });
  fs.writeFileSync(
    path.join(subagentConv, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM_SDK',
        content: '[Message] task delivery sender=main-agent',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node handoff.mjs inspect --task t1' } }],
      }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'VERIFY_EVIDENCE_INVALID' }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 4) 模拟一条僵尸活动任务单（>24h）
  const activeDir = path.join(tmpHarness, 'runtime', 'plans', 'active');
  fs.mkdirSync(activeDir, { recursive: true });
  const staleIso = new Date(Date.now() - 30 * 3600 * 1000).toISOString();
  fs.writeFileSync(
    path.join(activeDir, 'demo-stale-task.state.json'),
    JSON.stringify({
      task_id: 'demo-stale-task',
      title: '测试超时返工单',
      workspace: 'D:\\repo',
      phase: 'FIX_REQUIRED',
      attempt: 3,
      rejection_reason: '缺回归测试',
      updated_at: staleIso,
    }),
    'utf8'
  );

  const windowStart = '2000-01-02T00:00:00.000Z';
  const logsDir = path.join(tmpHarness, 'runtime', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const cursorPath = path.join(tmpHarness, 'runtime', 'audit-cursor.json');
  const telemetryPath = path.join(logsDir, 'telemetry.jsonl');
  fs.writeFileSync(
    telemetryPath,
    [
      JSON.stringify({ timestamp: '2000-01-01T23:59:59.999Z', action: 'judge', exit_code: 0, judge_passed: true }),
      JSON.stringify({ timestamp: '2999-01-01T00:00:00.000Z', action: 'judge', judge_passed: true }),
      '{"timestamp":',
      JSON.stringify({ timestamp: 'invalid', action: 'judge', exit_code: 0 }),
      JSON.stringify({ timestamp: 0, action: 'judge', exit_code: 0 }),
      JSON.stringify({
        timestamp: windowStart, action: 'worker', model: 'model-a',
        usage: { input_tokens: 1_000_000, cached_input_tokens: 400_000, output_tokens: 135_000 },
      }),
      JSON.stringify({
        timestamp: '2000-01-02T00:01:00.000Z', action: 'judge', exit_code: 0, judge_passed: true, model: 'model-a',
        usage: { input_tokens: 9_000_000, uncached_input_tokens: 500_000, cached_input_tokens: 300_000, output_tokens: 25_000 },
      }),
      JSON.stringify({
        timestamp: '2000-01-02T00:02:00.000Z', action: 'judge', exit_code: 3, judge_passed: false,
        usage: { input_tokens: 300_000, cached_input_tokens: 500_000, output_tokens: -35_000 },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const env = { ...process.env, GEMPIE_HOME: tmpHarness };
  const runAt = (timestamp, mode) => JSON.parse(execFileSync(process.execPath, [
    '--import', `data:text/javascript,Date.now=()=>${Date.parse(timestamp)}`,
    digestScript, '--brain-dir', tmpBrain, mode,
  ], { encoding: 'utf8', env }));
  const beforeBoundary = runAt(windowStart, '--commit');
  assert.equal(beforeBoundary.telemetry_summary.record_count, 1);
  assert.equal(beforeBoundary.telemetry_summary.judge_calls, 1);
  const afterBoundary = runAt('2000-01-02T00:00:00.001Z', '--dry-run');
  assert.equal(afterBoundary.telemetry_summary.record_count, 1);
  assert.equal(afterBoundary.telemetry_summary.worker_calls, 1);
  fs.unlinkSync(cursorPath);
  for (const previousRunAt of [null, 'invalid']) {
    if (previousRunAt !== null) {
      fs.writeFileSync(cursorPath, JSON.stringify({ last_run_at: previousRunAt, conversations: {}, tasks: {} }), 'utf8');
    }
    const unboundedRun = JSON.parse(
      execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--dry-run'], { encoding: 'utf8', env })
    );
    const scenario = previousRunAt === null ? '首跑' : '无效游标';
    assert.equal(unboundedRun.window.previous_run_at, previousRunAt, scenario);
    assert.equal(unboundedRun.telemetry_summary.record_count, 4, scenario);
    assert.equal(unboundedRun.telemetry_summary.judge_calls, 3, scenario);
    assert.equal(unboundedRun.telemetry_summary.judge_pass_count, 2, scenario);
  }

  fs.writeFileSync(
    cursorPath,
    JSON.stringify({ last_run_at: windowStart, conversations: {}, tasks: {} }),
    'utf8'
  );
  const preparedEnv = { ...env, GEMPIE_HOME: path.join(tmpHarness, 'prepared') };
  const collect = (...args) => JSON.parse(execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, ...args], { encoding: 'utf8', env: preparedEnv }));
  const expectFailure = (pattern, ...args) => assert.throws(() => collect(...args), (error) => {
    assert.equal(error.status, 1);
    const failure = JSON.parse(error.stdout);
    assert.equal(failure.ok, false);
    assert.match(failure.message, pattern);
    return true;
  });
  for (const option of ['--max-sessions', '--max-sessions=', '--max-sessions=0', '--max-sessions=-1',
    '--max-sessions=1.5', '--max-sessions=2abc', '--max-sessions=1e2', '--max-sessions=9007199254740992']) {
    expectFailure(/--max-sessions/, option, '--commit');
  }
  assert.equal(fs.existsSync(path.join(preparedEnv.GEMPIE_HOME, 'runtime', 'audit-cursor.json')), false);
  const batch = collect('--prepare');
  assert.ok(batch.has_updates);
  expectFailure(/--ack/, '--commit');
  assert.equal(fs.existsSync(batch.cursor_path), false);
  assert.deepEqual(collect('--prepare'), batch);
  assert.throws(() => collect('--ack', batch.batch_id));
  fs.mkdirSync(path.dirname(batch.report_path), { recursive: true });
  fs.writeFileSync(batch.report_path, `<!-- audit-batch ${batch.batch_id} -->`);
  assert.throws(() => collect('--ack', batch.batch_id));
  assert.deepEqual(collect('--prepare'), batch);
  fs.writeFileSync(batch.report_path, `<!-- audit-batch ${batch.batch_id} -->\n报告正文`);
  assert.equal(collect('--ack', batch.batch_id).committed, true);
  assert.equal(collect('--ack', batch.batch_id).committed, true);
  assert.equal(collect('--prepare').has_updates, false);
  assert.equal(collect('--ack', batch.batch_id).committed, true);
  const firstRun = JSON.parse(
    execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--commit'], { encoding: 'utf8', env })
  );
  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.has_updates, true);
  assert.equal(firstRun.recommended_status, 'REVIEW_NEEDED');
  assert.equal(firstRun.committed, true);
  assert.equal(firstRun.summary_counts.matched_conversations, 1);
  assert.equal(firstRun.summary_counts.skipped_subagent_dirs, 1);
  assert.equal(firstRun.summary_counts.skipped_self_audit_dirs, 1);
  assert.equal(firstRun.summary_counts.changed_tasks, 1);
  assert.equal(firstRun.summary_counts.stale_active_tasks, 1);
  assert.equal(firstRun.matched_conversations[0].conversation_id, 'conv-harness-1');
  assert.equal(firstRun.matched_conversations[0].signals.codex_worker_calls, 1);
  assert.equal(firstRun.matched_conversations[0].signals.codex_infra_errors, 1);
  assert.equal(firstRun.matched_conversations[0].signals.main_agent_read_files, 1);
  assert.equal(firstRun.matched_conversations[0].signals.judge_or_gate_blocks, 0);
  assert.equal(firstRun.matched_conversations[0].signals.non_zero_commands, 2);
  assert.deepEqual(firstRun.matched_conversations[0].friction_snippets, [
    'Command exited with code 126',
    'CODEX_SANDBOX_STALL: 无输出增量',
    'Command exited with code 2',
  ]);
  assert.equal(firstRun.changed_tasks[0].task_id, 'demo-stale-task');
  assert.equal(firstRun.changed_tasks[0].attempt, 3);
  assert.deepEqual(firstRun.telemetry_summary, {
    record_count: 3,
    worker_calls: 1,
    judge_calls: 2,
    judge_pass_count: 1,
    judge_pass_rate_pct: 50,
    avg_attempts: 3,
    uncached_input_tokens: 1_100_000,
    cached_input_tokens: 1_200_000,
    output_tokens: 160_000,
    uncached_input_m: 1.1,
    cached_input_m: 1.2,
    output_m: 0.16,
    cache_hit_pct: 52.2,
    by_model: [
      { model: 'model-a', calls: 2, uncached_input_m: 1.1, cached_input_m: 0.7, output_m: 0.16, cache_hit_pct: 38.9 },
      { model: 'default', calls: 1, uncached_input_m: 0, cached_input_m: 0.5, output_m: 0, cache_hit_pct: 100 },
    ],
  });

  // 5) 无新增改动再次运行，应返回 NO_CHANGE 防空转
  const secondRun = JSON.parse(
    execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--commit'], { encoding: 'utf8', env })
  );
  assert.equal(secondRun.ok, true);
  assert.equal(secondRun.has_updates, false);
  assert.equal(secondRun.recommended_status, 'NO_CHANGE');
  assert.equal(secondRun.summary_counts.matched_conversations, 0);
  assert.equal(secondRun.summary_counts.changed_tasks, 0);
  assert.equal(secondRun.telemetry_summary.record_count, 0);

  fs.appendFileSync(
    telemetryPath,
    JSON.stringify({ timestamp: secondRun.window.current_run_at, action: 'worker' }) + '\n',
    'utf8'
  );
  const telemetryOnlyRun = JSON.parse(
    execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--dry-run'], { encoding: 'utf8', env })
  );
  assert.equal(telemetryOnlyRun.telemetry_summary.record_count, 1);
  assert.equal(telemetryOnlyRun.telemetry_summary.avg_attempts, null);
  assert.equal(telemetryOnlyRun.telemetry_summary.cache_hit_pct, null);
  assert.equal(telemetryOnlyRun.telemetry_summary.judge_pass_rate_pct, null);
  assert.equal(telemetryOnlyRun.has_updates, false);
  assert.equal(telemetryOnlyRun.recommended_status, 'NO_CHANGE');

  fs.appendFileSync(telemetryPath, [undefined, 'true', 1, false, true].map((judge_passed) =>
    JSON.stringify({ timestamp: secondRun.window.current_run_at, action: 'judge', exit_code: 0, judge_passed })
  ).join('\n') + '\n');
  const mixed = runAt('2100-01-01T00:00:00.000Z', '--dry-run').telemetry_summary;
  assert.equal(mixed.judge_calls, 5);
  assert.equal(mixed.judge_pass_count, 1);
  assert.equal(mixed.judge_pass_rate_pct, 20);

  const acceptanceConv = path.join(tmpBrain, 'conv-acceptance', '.system_generated', 'logs');
  fs.mkdirSync(acceptanceConv, { recursive: true });
  fs.writeFileSync(
    path.join(acceptanceConv, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '请用 /harness-auto 验收任务' }),
      JSON.stringify({
        type: 'GENERIC',
        content: '{"action":"inspect","phase":"READY_FOR_ACCEPT","error":"VERIFY_EVIDENCE_INVALID"}',
      }),
      JSON.stringify({
        type: 'GENERIC',
        content: '{"action":"archive","phase":"READY_FOR_ACCEPT","error":"ARCHIVE_GATE_BLOCKED"}',
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  const acceptanceRun = JSON.parse(
    execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--dry-run'], { encoding: 'utf8', env })
  );
  assert.equal(acceptanceRun.summary_counts.matched_conversations, 1);
  assert.equal(acceptanceRun.matched_conversations[0].conversation_id, 'conv-acceptance');
  assert.equal(acceptanceRun.matched_conversations[0].signals.judge_or_gate_blocks, 2);
  assert.match(acceptanceRun.matched_conversations[0].friction_snippets.join('\n'), /VERIFY_EVIDENCE_INVALID/);
  assert.match(acceptanceRun.matched_conversations[0].friction_snippets.join('\n'), /ARCHIVE_GATE_BLOCKED/);

  const execInspect = {
    action: 'inspect',
    task: { phase: 'EXEC' },
    note: '字符串中的花括号 } {、引号 " 和反斜杠 \\',
    blockers: ['VERIFY_EVIDENCE_INVALID', 'JUDGE_EVIDENCE_INVALID'],
  };
  const boundaryCases = [
    {
      id: 'file-header-with-exit',
      status: 'DONE',
      content: 'Showing lines 1-2 of 2\nCommand exited with code 1.',
      signals: { non_zero_commands: 1 },
    },
    {
      id: 'file-header-with-error-status',
      status: 'ERROR',
      content: 'Showing lines 1-2 of 2\nVERIFY_EVIDENCE_INVALID',
      signals: { judge_or_gate_blocks: 1 },
    },
    {
      id: 'file-header-with-guard-denial',
      status: 'DONE',
      content: 'Showing lines 1-2 of 2\n[BeforeTool Guard 拦截]',
      signals: { before_tool_denies: 1 },
    },
    {
      id: 'file-header-in-middle',
      content: '命令输出\nShowing lines 1-2 of 2\nVERIFY_EVIDENCE_INVALID',
      signals: { judge_or_gate_blocks: 1 },
    },
    {
      id: 'file-header-with-trailing-text',
      content: 'Showing lines 1-2 of 2 extra\nVERIFY_EVIDENCE_INVALID',
      signals: { judge_or_gate_blocks: 1 },
    },
    {
      id: 'file-header-with-timestamps',
      content: 'Created At: 01:00\r\nCompleted At: 01:01\r\nShowing lines 1-2 of 2\r\nVERIFY_EVIDENCE_INVALID',
      signals: {},
    },
    {
      id: 'single-line-inspect',
      content: `${JSON.stringify(execInspect)} VERIFY_EVIDENCE_INVALID Command exited with code 3.`,
      signals: { judge_or_gate_blocks: 1, non_zero_commands: 1 },
      snippets: ['VERIFY_EVIDENCE_INVALID Command exited with code 3.'],
    },
    {
      id: 'multiline-inspect',
      content: JSON.stringify({ ...execInspect, error: 'JUDGE_FAILED' }, null, 2),
      signals: { judge_or_gate_blocks: 1 },
      snippets: ['"error": "JUDGE_FAILED"'],
    },
    {
      id: 'mixed-json',
      content: [
        JSON.stringify(execInspect),
        '{"action":"inspect","task":{"phase":"READY_FOR_ACCEPT"},"blockers":["VERIFY_EVIDENCE_INVALID","JUDGE_EVIDENCE_INVALID"]}',
        '{"action":"archive","error":"ARCHIVE_GATE_BLOCKED"}',
      ].join('\n'),
      signals: { judge_or_gate_blocks: 3 },
      snippets: ['"blockers":["VERIFY_EVIDENCE_INVALID","JUDGE_EVIDENCE_INVALID"]', 'ARCHIVE_GATE_BLOCKED'],
    },
    {
      id: 'nested-inspect',
      content: '{"action":"archive","meta":{"action":"inspect","phase":"EXEC"},"blockers":["VERIFY_EVIDENCE_INVALID"]}',
      signals: { judge_or_gate_blocks: 1 },
    },
    {
      id: 'array-inspect',
      content: [
        '[{"action":"inspect","task":{"phase":"EXEC"},"error":"VERIFY_EVIDENCE_INVALID"}]',
        '[{"action":"inspect","task":{"phase":"EXEC"},"error":"JUDGE_EVIDENCE_INVALID"}]',
      ].join('\n'),
      signals: { judge_or_gate_blocks: 2 },
    },
    {
      id: 'nested-array-with-top-level-inspect',
      content: [
        JSON.stringify([['括号 ] [ } {、引号 " 和反斜杠 \\', execInspect]], null, 2),
        JSON.stringify(execInspect),
      ].join('\n'),
      signals: { judge_or_gate_blocks: 2 },
    },
    {
      id: 'non-json-bracket-prefixes',
      content: [
        `[INFO] ${JSON.stringify(execInspect)}`,
        `[foo\n${JSON.stringify(execInspect, null, 2)}`,
        `[INFO ${JSON.stringify(execInspect)}]`,
        'VERIFY_EVIDENCE_INVALID',
      ].join('\n'),
      signals: { judge_or_gate_blocks: 1 },
    },
    {
      id: 'phase-at-root',
      content: '{"action":"inspect","phase":"EXEC","error":"JUDGE_EVIDENCE_INVALID"}',
      signals: { judge_or_gate_blocks: 1 },
    },
    {
      id: 'invalid-json',
      content: '{"action":"inspect","task":{"phase":"EXEC"},"error":"JUDGE_EVIDENCE_INVALID",}',
      signals: { judge_or_gate_blocks: 1 },
    },
  ];
  for (const { id, status, content } of boundaryCases) {
    const logs = path.join(tmpBrain, id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(
      path.join(logs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: '请用 /harness-auto 审计边界' }),
        JSON.stringify({ type: 'GENERIC', status, content }),
      ].join('\n') + '\n',
      'utf8'
    );
  }
  const boundaryRun = JSON.parse(
    execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--dry-run'], { encoding: 'utf8', env })
  );
  assert.equal(boundaryRun.summary_counts.matched_conversations, boundaryCases.length + 1);
  for (const { id, signals, snippets = [] } of boundaryCases) {
    const conversation = boundaryRun.matched_conversations.find((entry) => entry.conversation_id === id);
    assert.ok(conversation, id);
    for (const signal of ['non_zero_commands', 'before_tool_denies', 'judge_or_gate_blocks']) {
      assert.equal(conversation.signals[signal], signals[signal] ?? 0, `${id}: ${signal}`);
    }
    for (const snippet of snippets) {
      assert.ok(conversation.friction_snippets.some((text) => text.includes(snippet)), `${id}: ${snippet}`);
    }
  }

  const escapedPathsId = 'conv-escaped-paths';
  const escapedPathsLogs = path.join(tmpBrain, escapedPathsId, '.system_generated', 'logs');
  const readTools = ['read_file', 'view_file'];
  const writeTools = ['edit_file', 'write_file', 'replace_file_content', 'write_to_file'];
  const filteredPaths = [
    String.raw`"C:\\Users\\demo/.gempie\runtime\\plans\\a.md"`,
    String.raw`"C:\\Users\\demo/.gemini\new\\a.md"`,
    String.raw`"C:\\Users\\demo/.gemini\test\\b.md"`,
  ];
  fs.mkdirSync(escapedPathsLogs, { recursive: true });
  fs.writeFileSync(
    path.join(escapedPathsLogs, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '请用 /harness-auto 修复路径统计' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'write_file', args: { Path: String.raw`  "C:\\Users\\demo\\.gempie\\runtime\\plans\\active\\a.md"  ` } },
          { name: 'write_file', args: { TargetFile: String.raw`"C:\\Users\\demo\\.gempie\\runtime\\logs\\task.log"` } },
          { name: 'read_file', args: { Path: String.raw`"C:\\Users\\demo\\.Gemini\\config\\skills\\harness-auto\\SKILL.md"` } },
          { name: 'read_file', args: { AbsolutePath: String.raw`"C:\Users\\demo\\.gempie//runtime\\logs\\task.log"` } },
          { name: 'edit_file', args: { Path: String.raw`F:\DemoApp\src\app.js` } },
          { name: 'read_file', args: { Path: String.raw`F:\DemoApp\src\app.js` } },
          ...[...readTools, ...writeTools].flatMap((name) =>
            filteredPaths.map((filePath) => ({ name, args: { Path: filePath } }))
          ),
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const similarPathsId = 'conv-similar-paths';
  const similarPathsLogs = path.join(tmpBrain, similarPathsId, '.system_generated', 'logs');
  const workspacePaths = [
    String.raw`F:\DemoApp\.gempie-runtime\a.js`,
    String.raw`F:\DemoApp\.gemini-backup\b.js`,
  ];
  fs.mkdirSync(similarPathsLogs, { recursive: true });
  fs.writeFileSync(
    path.join(similarPathsLogs, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '请用 /harness-auto 修复工作区文件' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          ...readTools.flatMap((name) =>
            workspacePaths.map((filePath) => ({ name, args: { AbsolutePath: filePath } }))
          ),
          ...writeTools.flatMap((name) =>
            workspacePaths.map((filePath) => ({ name, args: { TargetFile: filePath } }))
          ),
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const escapedPathsRun = JSON.parse(
    execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--dry-run'], { encoding: 'utf8', env })
  );
  const escapedPathsConversation = escapedPathsRun.matched_conversations.find((entry) => entry.conversation_id === escapedPathsId);
  assert.ok(escapedPathsConversation, escapedPathsId);
  assert.deepEqual(
    {
      main_agent_write_edits: escapedPathsConversation.signals.main_agent_write_edits,
      main_agent_read_files: escapedPathsConversation.signals.main_agent_read_files,
    },
    { main_agent_write_edits: 1, main_agent_read_files: 1 }
  );
  const similarPathsConversation = escapedPathsRun.matched_conversations.find((entry) => entry.conversation_id === similarPathsId);
  assert.ok(similarPathsConversation, similarPathsId);
  assert.equal(similarPathsConversation.signals.main_agent_read_files, 4);
  assert.equal(similarPathsConversation.signals.main_agent_write_edits, 8);

  // 6) 正文/工具输出提及 audit-digest.mjs 不应被误判为 self_audit；首条 USER_INPUT 含 <USER_REQUEST> 包装的 [HARNESS_DAILY_AUDIT] 应跳过
  const mentionsAuditConv = path.join(tmpBrain, 'conv-mentions-audit-script', '.system_generated', 'logs');
  fs.mkdirSync(mentionsAuditConv, { recursive: true });
  fs.writeFileSync(
    path.join(mentionsAuditConv, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/harness-auto 修复业务问题\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'GENERIC', content: 'C:\\Users\\demo\\.gempie\\scripts\\audit-digest.mjs\n[HARNESS_DAILY_AUDIT] 引用文本' }),
    ].join('\n') + '\n',
    'utf8'
  );

  const selfAuditXmlConv = path.join(tmpBrain, 'conv-self-audit-xml', '.system_generated', 'logs');
  fs.mkdirSync(selfAuditXmlConv, { recursive: true });
  fs.writeFileSync(
    path.join(selfAuditXmlConv, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n[HARNESS_DAILY_AUDIT] 每日巡检\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'GENERIC', content: 'run audit-digest.mjs' }),
    ].join('\n') + '\n',
    'utf8'
  );

  const selfAuditBoundaryRun = JSON.parse(
    execFileSync(process.execPath, [digestScript, '--brain-dir', tmpBrain, '--dry-run'], { encoding: 'utf8', env })
  );
  assert.ok(
    selfAuditBoundaryRun.matched_conversations.some((entry) => entry.conversation_id === 'conv-mentions-audit-script'),
    '提及 audit-digest.mjs 的普通 Harness 会话不应被误判为 self_audit'
  );
  assert.equal(
    selfAuditBoundaryRun.matched_conversations.some((entry) => entry.conversation_id === 'conv-self-audit-xml'),
    false,
    '首条 USER_INPUT 带 [HARNESS_DAILY_AUDIT] 的巡检会话应被跳过'
  );
  assert.ok(selfAuditBoundaryRun.summary_counts.skipped_self_audit_dirs >= 1);

  // 7) 跨天会话保留历史 Harness 标识，仅统计窗口内的步骤与摩擦信号。
  assert.equal(acceptanceRun.matched_conversations[0].window_step_count, 3, '缺少 created_at 的步骤应全部计入窗口');
  fs.writeFileSync(
    cursorPath,
    JSON.stringify({ last_run_at: '2026-12-14T13:00:30.000Z', conversations: {}, tasks: {} }),
    'utf8'
  );
  const windowId = 'conv-window-filter';
  const windowLogs = path.join(tmpBrain, windowId, '.system_generated', 'logs');
  fs.mkdirSync(windowLogs, { recursive: true });
  fs.writeFileSync(
    path.join(windowLogs, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-14T13:00:00Z', content: '/harness-auto 修复跨天任务' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-14T13:00:10Z',
        tool_calls: [
          { name: 'read_file', args: { Path: 'D:\\repo\\src\\auth.ts' } },
          { name: 'edit_file', args: { Path: 'D:\\repo\\src\\auth.ts' } },
        ],
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: '2026-12-14T13:00:29.999Z',
        content: '[BeforeTool Guard 拦截]\nCommand exited with code 1\nCODEX_TIMEOUT',
      }),
      JSON.stringify({ type: 'GENERIC', created_at: '2026-12-15T01:00:00Z', content: '[CODEX_INFRA_QUOTA]' }),
    ].join('\n') + '\n',
    'utf8'
  );
  const windowRun = runAt('2026-12-15T01:01:00Z', '--dry-run');
  const windowConv = windowRun.matched_conversations.find((entry) => entry.conversation_id === windowId);
  assert.ok(windowConv, windowId);
  assert.equal(windowConv.window_step_count, 1);
  assert.equal(windowConv.signals.before_tool_denies, 0);
  assert.equal(windowConv.signals.non_zero_commands, 0);
  assert.equal(windowConv.signals.main_agent_read_files, 0);
  assert.equal(windowConv.signals.main_agent_write_edits, 0);
  assert.equal(windowConv.signals.codex_infra_errors, 1);
  assert.deepEqual(windowConv.friction_snippets, ['[CODEX_INFRA_QUOTA]']);

  // 8) 首批提交推进全局游标后，待处理会话仍需按原窗口统计摩擦。
  const batchBrain = path.join(tmpBrain, 'batch');
  const batchStart = '2026-12-14T13:00:30.000Z';
  fs.writeFileSync(cursorPath, JSON.stringify({ last_run_at: batchStart, conversations: {}, tasks: {} }), 'utf8');
  for (const [id, createdAt] of [
    ['conv-batch-a', '2026-12-14T13:02:00Z'],
    ['conv-batch-b', '2026-12-14T13:01:00Z'],
  ]) {
    const logs = path.join(batchBrain, id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const transcript = path.join(logs, 'transcript.jsonl');
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'USER_INPUT', created_at: batchStart, content: '/harness-auto 分批审计' }),
      JSON.stringify({ type: 'GENERIC', created_at: createdAt, content: 'CODEX_TIMEOUT' }),
    ].join('\n') + '\n', 'utf8');
    const mtime = new Date(createdAt);
    fs.utimesSync(transcript, mtime, mtime);
  }
  const runBatch = (timestamp, mode) => JSON.parse(execFileSync(process.execPath, [
    '--import', `data:text/javascript,Date.now=()=>${Date.parse(timestamp)}`,
    digestScript, '--brain-dir', batchBrain, '--max-sessions', '1', mode,
  ], { encoding: 'utf8', env }));
  const firstBatch = runBatch('2026-12-14T13:03:00Z', '--commit');
  assert.equal(firstBatch.committed, true);
  assert.deepEqual(firstBatch.matched_conversations.map(entry => entry.conversation_id), ['conv-batch-a']);
  assert.equal(firstBatch.matched_conversations[0].signals.codex_infra_errors, 1);
  assert.equal(JSON.parse(fs.readFileSync(cursorPath, 'utf8')).last_run_at, '2026-12-14T13:03:00.000Z');

  for (const mode of ['--dry-run', '--commit']) {
    const secondBatch = runBatch('2026-12-14T13:04:00Z', mode);
    assert.deepEqual(secondBatch.matched_conversations.map(entry => entry.conversation_id), ['conv-batch-b']);
    assert.equal(secondBatch.matched_conversations[0].signals.codex_infra_errors, 1, mode);
  }
  assert.deepEqual(runBatch('2026-12-14T13:05:00Z', '--dry-run').matched_conversations, []);

  console.log('AUDIT_DIGEST_SMOKE_OK');
} finally {
  fs.rmSync(tmpHarness, { recursive: true, force: true });
  fs.rmSync(tmpBrain, { recursive: true, force: true });
}

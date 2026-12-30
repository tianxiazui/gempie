import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { detectVerifyPlan } from '../scripts/run-verify.mjs';

const runner = path.join(KIT_ROOT, 'scripts', 'run-verify.mjs');

function workspace(context) {
  const root = makeTempDir('gempie-verify-');
  context.after(() => rmTempDir(root));
  return root;
}

test('测试辅助函数默认隔离父进程的测试上下文', () => {
  const result = runNode('-p', ['Object.hasOwn(process.env, "NODE_TEST_CONTEXT")']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'false');
});

test('嵌套测试实际执行，失败传递至验证进程', (context) => {
  const root = workspace(context);
  writeFile(path.join(root, 'nested.test.mjs'), `
    import test from 'node:test';
    import fs from 'node:fs';
    test('nested', () => {
      fs.writeFileSync('ran', 'yes');
      throw new Error('nested-failure');
    });
  `);
  writeFile(path.join(root, '.gempie-verify.json'), JSON.stringify({
    parallel: [{ name: 'nested', cmd: process.execPath, args: ['--test', 'nested.test.mjs'] }],
  }));
  const result = runNode(runner, ['--dir', root], { env: { NODE_TEST_CONTEXT: 'child-v8' } });
  assert.equal(result.status, 1, result.stdout);
  assert.equal(fs.readFileSync(path.join(root, 'ran'), 'utf8'), 'yes');
  assert.match(JSON.parse(result.stdout).steps[0].diagnostic, /nested-failure/);
});

test('run-verify 限制单步输出大小并记录截断证据', (context) => {
  const root = workspace(context);
  writeFile(path.join(root, '.gempie-verify.json'), JSON.stringify({
    serial: [{ name: 'large-output', cmd: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(3 * 1024 * 1024))'] }],
  }));
  const log = path.join(root, 'verify.log');
  const result = runNode(runner, ['--dir', root, '--log', log]);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.steps[0].output_truncated, true);
  assert.match(fs.readFileSync(log, 'utf8'), /STEP_OUTPUT_TRUNCATED/);
});

test('覆盖模式优先报告实际执行的计划来源', (context) => {
  const root = workspace(context);
  const planPath = path.join(root, 'plan.md');
  writeFile(planPath, '## 验证\n- `exit 0`\n');
  writeFile(path.join(root, '.gempie-verify.json'), JSON.stringify({
    parallel: [{ name: 'configured', cmd: process.execPath, args: ['--version'] }],
  }));
  const plan = detectVerifyPlan(root, false, { planPath, planMode: 'override' });
  assert.equal(plan.contract_source, 'plan-override');
  assert.deepEqual(plan.parallel_checks, []);
  assert.deepEqual(plan.serial_steps.map(step => step.stage), ['PlanVerify']);
  assert.equal(detectVerifyPlan(root, false, { planPath }).contract_source, 'config(.gempie-verify.json)');
});

test('空包清单保留 PowerShell 验证，合并模式追加计划并传递失败', (context) => {
  const root = workspace(context);
  const planPath = path.join(root, 'plan.md');
  writeFile(path.join(root, 'package.json'), '{}');
  writeFile(path.join(root, 'verify.ps1'), 'exit 0');
  writeFile(planPath, '## 验证\n- `exit 7`\n');
  const fallback = detectVerifyPlan(root, false, { planPath, planMode: 'fallback' });
  assert.equal(fallback.contract_source, 'auto(PowerShell)');
  assert.deepEqual(fallback.serial_steps.map(step => step.stage), ['Verify']);
  const override = detectVerifyPlan(root, false, { planPath, planMode: 'override' });
  assert.deepEqual(override.serial_steps.map(step => step.stage), ['PlanVerify']);
  const merged = detectVerifyPlan(root, false, { planPath });
  assert.equal(merged.plan_merged_count, 1);
  assert.deepEqual(merged.serial_steps.map(step => step.stage), ['Verify', 'PlanVerify']);
  if (process.platform === 'win32') {
    const result = runNode(runner, ['--dir', root, '--plan', planPath]);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stdout).steps.map(step => step.exit_code), [0, 7]);
  }
});

test('损坏配置返回文件路径和原因，禁止回退至其他验证', (context) => {
  const root = workspace(context);
  writeFile(path.join(root, 'verify.ps1'), 'exit 0');
  for (const [name, content] of [
    ['package.json', '{'],
    ['package.json', 'null'],
    ['package.json', '{"scripts":[]}'],
    ['package.json', '{"scripts":{"test":true}}'],
    ['.gempie-verify.json', '{'],
  ]) {
    const file = path.join(root, name);
    writeFile(file, content);
    const result = runNode(runner, ['--dir', root, '--dry-run']);
    assert.notEqual(result.status, 0, content);
    const error = JSON.parse(result.stdout);
    assert.equal(error.ok, false);
    assert.ok(error.message.includes(`${file}: `), error.message);
  }
});

test('同步启动异常保留原始诊断', (context) => {
  const root = workspace(context);
  writeFile(path.join(root, '.gempie-verify.json'), JSON.stringify({
    serial: [{ name: 'invalid', cmd: process.execPath, args: ['bad\0arg'] }],
  }));
  const result = runNode(runner, ['--dir', root]);
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).steps[0].diagnostic, /null bytes/i);
});

test('全量与增量语法检查覆盖第 30 个文件之后的错误', (context) => {
  const root = workspace(context);
  const files = Array.from({ length: 31 }, (_, index) => `web/file-${100 + index}.js`);
  for (const file of files) writeFile(path.join(root, file), file === files.at(-1) ? 'const =' : '');
  for (const stack of ['JSCheck', 'WebJS']) {
    if (stack === 'WebJS') writeFile(path.join(root, 'go.mod'), 'module example');
    for (const changedFiles of [undefined, files]) {
      const plan = detectVerifyPlan(root, false, { changedFiles });
      const checks = plan.parallel_checks.filter(step => step.stage.startsWith('Syntax'));
      assert.equal(checks.length, files.length);
      assert.ok(checks.at(-1).args[1].endsWith('file-130.js'));
    }
  }
  const result = runNode(runner, ['--dir', root, '--changed-files', files.join(',')]);
  assert.equal(result.status, 1, result.stdout);
  assert.ok(JSON.parse(result.stdout).steps.some(step => step.command.endsWith('file-130.js') && step.exit_code === 1));
});

test('缺少 go 工具链时保留 Go 栈并跳过类型检查、测试和构建', (context) => {
  const root = workspace(context);
  writeFile(path.join(root, 'go.mod'), 'module example\n');
  const originalPath = process.env.PATH;
  let plan;
  try {
    process.env.PATH = root;
    plan = detectVerifyPlan(root, false);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
  assert.ok(plan.stacks.includes('Go'));
  for (const steps of [plan.parallel_checks, plan.serial_steps]) {
    assert.equal(steps.some(step => /^go(?:\.exe)?$/i.test(path.basename(step.cmd))), false);
  }
  for (const stage of ['Typecheck', 'Test', 'Build']) {
    const skipped = plan.skipped_steps.find(step => step.stage === stage);
    assert.ok(skipped, `缺少 ${stage} 跳过记录`);
    assert.equal(skipped.skip_reason, '未检测到 go 工具链');
  }
});

test('PATH 变化后重新探测 go 工具链', (context) => {
  const root = workspace(context);
  const toolDir = path.join(root, 'bin');
  writeFile(path.join(root, 'go.mod'), 'module example\n');
  writeFile(path.join(toolDir, process.platform === 'win32' ? 'go.cmd' : 'go'), '');
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = root;
    const missing = detectVerifyPlan(root, false);
    assert.ok(missing.skipped_steps.some(step => step.stage === 'Typecheck'));

    process.env.PATH = toolDir;
    const available = detectVerifyPlan(root, false);
    assert.equal(available.skipped_steps.some(step => step.stage === 'Typecheck'), false);
    assert.equal(available.parallel_checks.some(step => step.stage === 'Typecheck'), true);
    assert.equal(available.serial_steps.some(step => step.stage === 'Build'), true);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

for (const planMode of ['override', 'merge']) {
  test(`${planMode} 模式提取独立及列表反引号验证命令并忽略说明文字`, (context) => {
    const root = workspace(context);
    const planPath = path.join(root, 'plan.md');
    const commands = ['plain', 'dash', 'star'].map(name =>
      `node -e "require('node:fs').writeFileSync('${name}.txt', 'ok')"`);
    writeFile(planPath, [
      '## 验证命令',
      '以下命令用于验证当前工作区。',
      '`' + commands[0] + '`',
      '- `' + commands[1] + '`',
      '* `' + commands[2] + '`',
      '说明文字中的 `exit 9` 仅为示例。',
      '',
    ].join('\n'));
    const plan = detectVerifyPlan(root, false, { planPath, planMode });
    assert.deepEqual(plan.serial_steps.map(step => step.stage), [
      'PlanVerify', 'PlanVerify', 'PlanVerify',
    ]);
    const result = runNode(runner, ['--dir', root, '--plan', planPath, '--plan-mode', planMode]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).steps.map(step => step.exit_code), [0, 0, 0]);
    for (const name of ['plain', 'dash', 'star']) {
      assert.equal(fs.readFileSync(path.join(root, `${name}.txt`), 'utf8'), 'ok');
    }
  });
}

test('--full 强制忽略 changed-files 范围收窄，输出 full_mode: true', (context) => {
  const root = workspace(context);
  writeFile(path.join(root, 'go.mod'), 'module example\n');
  writeFile(path.join(root, 'pkg', 'a.go'), 'package pkg\n');
  const toolDir = path.join(root, 'bin');
  writeFile(path.join(toolDir, process.platform === 'win32' ? 'go.cmd' : 'go'), '');
  const prevPath = process.env.PATH;
  try {
    const out = runNode(runner, ['--dir', root, '--changed-files', 'pkg/a.go', '--full', '--dry-run'], {
      env: { PATH: `${toolDir}${path.delimiter}${prevPath || ''}` },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.full_mode, true);
    assert.equal(parsed.parallel_checks[0].incremental_go_packages, undefined);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

test('run-verify: 解析前导环境变量赋值并拒绝复杂表达式', async () => {
  const { parseLeadingEnvAssignments } = await import('../scripts/run-verify.mjs');
  const simple = parseLeadingEnvAssignments('CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build ./... ');
  assert.deepEqual(simple.env, { CGO_ENABLED: '0', GOOS: 'linux', GOARCH: 'amd64' });
  assert.equal(simple.command, 'go build ./...');
  const quoted = parseLeadingEnvAssignments(`FOO="a b" BAR='c d' node -e "console.log(1)"`);
  assert.deepEqual(quoted.env, { FOO: 'a b', BAR: 'c d' });
  assert.equal(quoted.command, 'node -e "console.log(1)"');
  assert.equal(parseLeadingEnvAssignments('DIR="C:\\temp\\go" go test').env.DIR, 'C:\\temp\\go');
  assert.throws(() => parseLeadingEnvAssignments('DIR="$HOME" go test'), /复杂 Shell 表达式/);
  const plain = parseLeadingEnvAssignments('go test ./...');
  assert.equal(plain.env, null);
  assert.equal(plain.command, 'go test ./...');
  assert.throws(() => parseLeadingEnvAssignments('FOO=a;rm go build'), /复杂 Shell 表达式/);
  assert.throws(() => parseLeadingEnvAssignments('FOO=1'), /缺少可执行命令/);
  assert.throws(() => parseLeadingEnvAssignments('FOO="unclosed go build'), /引号未闭合/);
});

test('run-verify: PlanVerify 前导环境变量在 Windows PowerShell 下注入子进程 env', (context) => {
  const root = makeTempDir('verify-env-prefix-');
  context.after(() => rmTempDir(root));
  const planPath = path.join(root, 'plan.md');
  writeFile(planPath, [
    '## 验证',
    '- `TEST_ENV_A=hello TEST_ENV_B="world 2" node -e "process.exit(process.env.TEST_ENV_A===\'hello\'&&process.env.TEST_ENV_B===\'world 2\'?0:9)"`',
  ].join('\n'));
  const res = runNode(runner, ['--dir', root, '--plan', planPath, '--plan-mode', 'override']);
  assert.equal(res.status, 0, res.stdout || res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.steps[0].exit_code, 0);
});

test('run-verify: Go 工具链缺失时返回 MISSING_TOOLCHAIN 而非 NO_VERIFY_PLAN', (context) => {
  const root = makeTempDir('verify-go-missing-');
  context.after(() => rmTempDir(root));
  writeFile(path.join(root, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n');
  const prevPath = process.env.PATH;
  const emptyBin = path.join(root, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  try {
    const res = runNode(runner, ['--dir', root], { env: { PATH: emptyBin } });
    assert.equal(res.status, 2, res.stdout || res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'MISSING_TOOLCHAIN');
    assert.deepEqual(parsed.missing_toolchains, ['go']);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

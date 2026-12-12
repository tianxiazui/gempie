import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { detectVerifyPlan } from '../assets/skills/verify-gate/scripts/run-verify.mjs';

const runner = path.join(KIT_ROOT, 'assets/skills/verify-gate/scripts/run-verify.mjs');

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

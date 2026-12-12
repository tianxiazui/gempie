import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { KIT_ROOT, makeTempDir, rmTempDir, writeFile } from './helpers/fixture.mjs';

function verificationFixture(context) {
  const root = makeTempDir('gempie-verify-');
  context.after(() => rmTempDir(root));
  const control = path.join(root, '自定义 control');
  const data = path.join(root, '独立 data');
  const codex = path.join(root, '.codex');
  const gemini = path.join(root, '.gemini', 'config');
  const scripts = path.join(control, 'scripts');
  for (const [source, target] of [['scripts', scripts], ['assets/instructions', path.join(control, 'assets', 'instructions')], ['assets/hooks', path.join(control, 'hooks')]]) {
    const directory = path.join(KIT_ROOT, source);
    fs.mkdirSync(target, { recursive: true });
    for (const file of fs.readdirSync(directory, { withFileTypes: true })) {
      if (file.isFile()) fs.copyFileSync(path.join(directory, file.name), path.join(target, file.name));
    }
  }
  fs.copyFileSync(path.join(KIT_ROOT, 'assets', 'skills', 'verify-gate', 'scripts', 'run-verify.mjs'), path.join(scripts, 'run-verify.mjs'));
  writeFile(path.join(control, 'backups', 'initial-snapshot', 'manifest.json'), '{}');
  for (const dir of [gemini, codex]) {
    for (const skill of ['verify-gate', 'rubric-judge', 'harness-auto', 'postmortem', 'doc-garden']) {
      writeFile(path.join(dir, 'skills', skill, 'SKILL.md'), skill);
    }
  }
  fs.copyFileSync(path.join(control, 'assets', 'instructions', 'global-instructions.md'), path.join(gemini, 'GEMINI.md'));
  fs.copyFileSync(path.join(control, 'assets', 'instructions', 'codex-instructions.md'), path.join(codex, 'AGENTS.md'));
  writeFile(path.join(codex, 'config.toml'), '[shell_environment_policy.set]\nGEMPIE_MAX_CONCURRENT = "10"\n');
  writeFile(path.join(data, 'library.json'), JSON.stringify({ env: [{ name: 'GEMPIE_MAX_CONCURRENT', value: '10' }] }));
  const command = (file) => ({ type: 'command', command: `node "${path.join(control, 'hooks', file)}"` });
  const hooks = {
    'harness-session-start': { enabled: true, SessionStart: [command('session-start.js')] },
    'harness-before-tool': { enabled: true, PreToolUse: [{ hooks: [command('before-tool-guard.js')] }] },
  };
  const hooksPath = path.join(gemini, 'hooks.json');
  writeFile(hooksPath, JSON.stringify(hooks));
  const agents = path.join(codex, 'agents');
  for (const file of fs.readdirSync(path.join(KIT_ROOT, 'assets', 'subagents')).filter((name) => name.endsWith('.md'))) {
    writeFile(path.join(agents, `${path.basename(file, '.md')}.toml`), 'model = "auto/gpt-6.2-sol"\n');
  }
  writeFile(path.join(codex, 'magpie-desktop-models.json'), '[{"slug":"auto/gpt-6.2-sol"}]');
  const marker = path.join(root, 'nested-result');
  writeFile(path.join(control, 'tests', 'nested.test.mjs'), `
    import test from 'node:test';
    import fs from 'node:fs';
    test('嵌套测试运行', () => fs.writeFileSync(${JSON.stringify(marker)}, process.env.MAGPIE_DATA_DIR));
  `);
  const dataCommand = path.join(root, 'data');
  writeFile(dataCommand, 'process.exit(9)');
  function verify(explicit = data) {
    const result = spawnSync(process.execPath, [path.join(scripts, 'verify.mjs')], {
      cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
      env: {
        ...process.env, NODE_TEST_CONTEXT: 'child-v8', USERPROFILE: root, HOME: root,
        LOCALAPPDATA: path.join(root, 'local'), GEMPIE_HOME: control, CODEX_HOME: codex,
        CODEX_BIN: process.execPath, MAGPIE_BIN: process.execPath, MAGPIE_DATA_DIR: explicit,
        MAGPIE_LIBRARY_JSON: '', MAGPIE_PROVIDERS_JSON: '',
      },
    });
    assert.ifError(result.error);
    return result;
  }
  return { verify, data, dataCommand, marker, hooksPath, hooks, agents };
}

test('显式目录优先于 Magpie 查询，嵌套测试执行，错误的 Hook 路径被拒绝', (context) => {
  const { verify, data, marker, hooks, hooksPath } = verificationFixture(context);
  const result = verify();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), data);
  hooks['harness-before-tool'].PreToolUse[0].hooks[0].command = 'node ".gempie/hooks/before-tool-guard.js"';
  writeFile(hooksPath, JSON.stringify(hooks));
  const stale = verify();
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /hooks\.json.*工具拦截/);
});

test('未指定数据目录时从 magpie data 读取 files 并传给嵌套测试', (context) => {
  const { verify, data, dataCommand, marker } = verificationFixture(context);
  writeFile(dataCommand, `console.log(${JSON.stringify(`other: ignored\r\nfiles: ${data}\r\n`)})`);
  const result = verify('');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), data);
});

test('Magpie 查询失败、缺失、空值、相对路径和重复 files 均终止验证', (context) => {
  const { verify, data, dataCommand, marker } = verificationFixture(context);
  for (const output of [null, `profiles: ${data}`, `files:\nother: ${data}`, 'files: relative', `files: ${data}\nfiles: ${data}`]) {
    writeFile(dataCommand, output === null ? 'process.exit(9)' : `console.log(${JSON.stringify(output)})`);
    const result = verify('');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /\[FAIL\] magpie data/);
    assert.equal(fs.existsSync(marker), false);
  }
});

test('额外健康预设无法替代指定名称、继承模型或未注册模型', (context) => {
  const { verify, agents } = verificationFixture(context);
  fs.renameSync(path.join(agents, 'fast-coder.toml'), path.join(agents, 'another.toml'));
  const missing = verify();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /\[FAIL\] codex-worker probe/);
  assert.match(missing.stderr, /\[FAIL\] 预设 fast-coder/);
  for (const model of ['', 'auto/not-registered']) {
    writeFile(path.join(agents, 'fast-coder.toml'), `model = "${model}"\n`);
    const result = verify();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[FAIL\] 预设 fast-coder/);
  }
});

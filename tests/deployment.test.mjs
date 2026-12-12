import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';

test('隔离部署在同步失败后允许重试，巡检依赖缺失时自检失败，还原保留原配置', (context) => {
  const root = makeTempDir('mhk-deploy-');
  context.after(() => rmTempDir(root));
  const control = path.join(root, '.gempie');
  const codex = path.join(root, '.codex');
  const env = {
    HOME: root, USERPROFILE: root, CODEX_HOME: codex, LOCALAPPDATA: path.join(root, 'local'),
    MAGPIE_DATA_DIR: path.join(root, '.config', 'magpie'), GEMPIE_HOME: control,
    MAGPIE_BIN: process.execPath,
  };
  const run = (name, ...args) => runNode(path.join(KIT_ROOT, 'scripts', `${name}.mjs`), args, { cwd: root, env });
  const config = path.join(codex, 'config.toml');
  const initial = 'model = "auto/gpt-6.2-sol"\r\n';
  writeFile(config, initial);
  writeFile(path.join(root, 'data'), "console.log('files: ' + process.env.MAGPIE_DATA_DIR)");
  writeFile(path.join(root, 'save'), 'process.exit(0)');
  const sync = path.join(root, 'library');
  writeFile(sync, 'process.exit(9)');
  const deploy = () => run('apply-config', '--mode', 'deploy', '--with-daily-sidecar');
  const failed = deploy();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /library sync/);
  writeFile(sync, 'process.exit(0)');
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = deploy();
    assert.equal(result.status, 0, result.stderr);
  }
  assert.match(fs.readFileSync(config, 'utf8'), /GEMPIE_MAX_CONCURRENT/);
  const verify = () => run('verify', '--sidecar-only');
  assert.equal(verify().status, 0);
  const digest = path.join(control, 'scripts', 'audit-digest.mjs');
  const prepared = runNode(digest, ['--prepare'], { cwd: root, env: { ...env, ANTIGRAVITY_BRAIN_DIR: path.join(root, 'brain') } });
  assert.equal(prepared.status, 0, prepared.stderr);
  fs.renameSync(digest, `${digest}.absent`);
  assert.notEqual(verify().status, 0);
  const restored = run('apply-config', '--mode', 'restore');
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.readFileSync(config, 'utf8'), initial);
});

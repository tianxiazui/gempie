import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';

function installation(context) {
  const root = makeTempDir('gempie-install-');
  context.after(() => rmTempDir(root));
  const file = (...names) => path.join(root, ...names);
  const env = {
    HOME: root, USERPROFILE: root, CODEX_HOME: file('.codex'), LOCALAPPDATA: file('local'),
    MAGPIE_DATA_DIR: file('data dir'), GEMPIE_HOME: file('control dir'), MAGPIE_BIN: process.execPath,
    GEMPIE_SKIP_RG: '1',
  };
  writeFile(file('library'), 'process.exit(0)');
  writeFile(file('save'), 'process.exit(0)');
  const run = (mode, ...args) => runNode(path.join(KIT_ROOT, 'scripts', 'apply-config.mjs'), ['--mode', mode, ...args], { cwd: root, env });
  const success = (mode) => {
    const result = run(mode);
    assert.equal(result.status, 0, result.stderr);
  };
  const snapshot = (...names) => file('control dir', 'backups', 'initial-snapshot', ...names);
  return { root, file, env, snapshot, run, success };
}

test('配置迁移保留 CRLF、其他节及引号键，恢复保留非受管文件', (context) => {
  const { file, success } = installation(context);
  const config = file('.codex', 'config.toml');
  const original = '[shell_environment_policy.set]\r\nMAGPIE_HARNESS_MAX_CONCURRENT = "8"\r\nNEXT = "x"\r\n[other]\r\nMAGPIE_HARNESS_MAX_CONCURRENT = "5"\r\n';
  writeFile(config, original);
  const custom = file('.codex', 'skills', 'custom', 'SKILL.md');
  const existing = file('control dir', 'hooks', 'session-start.js');
  writeFile(custom, 'before');
  writeFile(existing, 'original');
  success('deploy');
  const migrated = fs.readFileSync(config, 'utf8');
  assert.equal(migrated, '[shell_environment_policy.set]\r\nNEXT = "x"\r\nGEMPIE_MAX_CONCURRENT = "8"\r\n[other]\r\nMAGPIE_HARNESS_MAX_CONCURRENT = "5"\r\n');
  const quoted = migrated.replace('GEMPIE_MAX_CONCURRENT = "8"', '"GEMPIE_MAX_CONCURRENT" = "6"');
  writeFile(config, quoted);
  success('deploy');
  assert.equal(fs.readFileSync(config, 'utf8'), quoted);
  const personal = [custom, file('.codex', 'agents', 'custom.md'), file('control dir', 'scripts', 'mine.mjs'), file('control dir', 'hooks', 'mine.js'), file('data dir', 'library', 'subagents', 'personal.md')];
  for (const target of personal) writeFile(target, 'after');
  success('restore');
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'original');
  for (const target of personal) assert.equal(fs.readFileSync(target, 'utf8'), 'after');
  assert.equal(fs.existsSync(file('control dir', 'scripts', 'codex-worker.mjs')), false);
});

test('拒绝重复模式、配置锁冲突及错误的 Gemini Hook 配置', (context) => {
  const { file, run, snapshot } = installation(context);
  assert.match(run('deploy', '--mode=restore').stderr, /重复指定/);
  const hooks = file('.gemini', 'config', 'hooks.json');
  for (const content of ['{"custom":{},}', '[]', 'null']) {
    writeFile(hooks, content);
    assert.match(run('deploy').stderr, /hooks\.json/);
    assert.equal(fs.readFileSync(hooks, 'utf8'), content);
    assert.equal(fs.existsSync(snapshot()), false);
  }
  writeFile(file('control dir', 'config.lock'), 'locked');
  assert.match(run('backup').stderr, /已锁定/);
  assert.equal(fs.existsSync(snapshot()), false);
});

test('快照缺失、损坏、重复或归属错误时不改配置，外部同步失败时回滚', (context) => {
  const { file, run, success, snapshot } = installation(context);
  const config = file('.codex', 'config.toml');
  writeFile(config, 'model = "initial"\n');
  success('deploy');
  const manifest = snapshot('manifest.json');
  const original = fs.readFileSync(manifest, 'utf8');
  const readCurrent = () => [config, file('.gemini', 'config', 'GEMINI.md'), file('control dir', 'scripts', 'handoff.mjs')].map((name) => fs.readFileSync(name, 'utf8'));
  const deployed = readCurrent();
  for (const mutate of [
    (data) => { data.home = file('other'); },
    (data) => { data.items.pop(); },
    (data) => { data.items.push(data.items[0]); },
    (data) => { data.items[0].src = file('other'); },
  ]) {
    const data = JSON.parse(original);
    mutate(data);
    writeFile(manifest, JSON.stringify(data));
    assert.match(run('restore').stderr, /快照/);
    assert.deepEqual(readCurrent(), deployed);
  }
  writeFile(manifest, original);
  const backup = snapshot('codex', 'config.toml');
  fs.renameSync(backup, `${backup}.missing`);
  assert.match(run('restore').stderr, /备份文件缺失/);
  assert.deepEqual(readCurrent(), deployed);
  writeFile(backup, 'changed');
  assert.match(run('restore').stderr, /备份校验失败/);
  assert.deepEqual(readCurrent(), deployed);
  writeFile(backup, 'model = "initial"\n');
  writeFile(file('library'), 'process.exit(7)');
  assert.match(run('restore').stderr, /library sync/);
  assert.deepEqual(readCurrent(), deployed);
  writeFile(file('library'), 'process.exit(0)');
  success('restore');
  assert.equal(fs.readFileSync(config, 'utf8'), 'model = "initial"\n');
});

test('共享配置被编辑后还原在替换前中止，未启用的巡检配置保留', (context) => {
  const { file, run, success } = installation(context);
  success('deploy');
  const hooks = file('.gemini', 'config', 'hooks.json');
  const original = fs.readFileSync(hooks, 'utf8');
  const changed = JSON.stringify({ ...JSON.parse(original), personal: { enabled: true } });
  writeFile(hooks, changed);
  const sidecar = file('.gemini', 'config', 'sidecars', 'harness-daily-reform', 'sidecar.json');
  writeFile(sidecar, 'user');
  const result = run('restore');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /部署后发生变化/);
  assert.equal(fs.readFileSync(hooks, 'utf8'), changed);
  assert.ok(fs.existsSync(file('control dir', 'scripts', 'codex-worker.mjs')));
  writeFile(hooks, original);
  success('restore');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'user');
  success('restore');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'user');
  success('deploy');
  success('restore');
  assert.equal(fs.existsSync(hooks), false);
});

test('Claude 清理后新增的个人配置阻止整批还原，重复部署不重置冲突基线', (context) => {
  const { file, run, success } = installation(context);
  const settings = file('.claude', 'settings.json');
  const original = JSON.stringify({
    theme: 'light',
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "/home/user/.gempie/hooks/session-start.js"' }] }] },
  });
  writeFile(settings, original);
  success('deploy');
  const cleaned = fs.readFileSync(settings, 'utf8');
  assert.deepEqual(JSON.parse(cleaned), { theme: 'light' });
  const edited = JSON.stringify({ theme: 'dark' });
  writeFile(settings, edited);
  success('deploy');
  const result = run('restore');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /部署后发生变化[\s\S]*settings\.json/);
  assert.equal(fs.readFileSync(settings, 'utf8'), edited);
  assert.ok(fs.existsSync(file('control dir', 'scripts', 'codex-worker.mjs')));
  writeFile(settings, cleaned);
  success('restore');
  assert.equal(fs.readFileSync(settings, 'utf8'), original);
});

test('旧快照缺少代理目录时保留已恢复的技能和用户代理', (context) => {
  const { file, success, env, snapshot } = installation(context);
  const skills = file('.codex', 'skills');
  writeFile(snapshot('codex', 'skills', 'verify-gate', 'SKILL.md'), 'previous');
  writeFile(snapshot('manifest.json'), JSON.stringify({
    home: env.HOME, control_root: env.GEMPIE_HOME, magpie_dir: env.MAGPIE_DATA_DIR,
    items: [{ id: 'codex-skills-dir', src: skills, type: 'dir', backupRel: 'codex/skills', existed: true }],
  }));
  const agent = file('.codex', 'agents', 'fast-coder.md');
  writeFile(agent, 'custom');
  success('restore');
  assert.equal(fs.readFileSync(path.join(skills, 'verify-gate', 'SKILL.md'), 'utf8'), 'previous');
  assert.equal(fs.readFileSync(agent, 'utf8'), 'custom');
});

test('2026-11-23 无版本快照按平铺路径恢复首份原件，连续还原保留非受管项', (context) => {
  const { file, env, success, snapshot } = installation(context);
  const config = file('.codex', 'config.toml');
  const hooks = file('.codex', 'hooks.json');
  const gemini = file('.gemini', 'config', 'hooks.json');
  const settings = file('data dir', 'settings.json');
  const library = file('data dir', 'library');
  const retired = file('control dir', 'scripts', 'verify.mjs');
  writeFile(retired, 'old');
  writeFile(settings, 'personal');
  writeFile(snapshot('codex-config-toml'), 'model = "original"\n');
  writeFile(snapshot('codex-config'), 'model = "later"\n');
  writeFile(snapshot('codex-hooks-json'), '{"original":true}');
  writeFile(snapshot('magpie-settings-json'), 'old');
  writeFile(snapshot('magpie-library-dir', 'instructions', 'codex.md'), 'previous');
  writeFile(snapshot('manifest.json'), JSON.stringify({
    home: env.HOME, created_at: '2026-11-23T00:00:00Z',
    items: [
      { id: 'codex-config-toml', src: config, type: 'file', existed: true, backupRel: 'codex-config-toml' },
      { id: 'codex-config', src: config, type: 'file', existed: true, backupRel: 'codex-config' },
      { id: 'codex-hooks-json', src: hooks, type: 'file', existed: true, backupRel: 'codex-hooks-json' },
      { id: 'gemini-hooks-json', src: gemini, type: 'file', existed: false, backupRel: null },
      { id: 'magpie-settings-json', src: settings, type: 'file', existed: true, backupRel: 'magpie-settings-json' },
      { id: 'gemini-mcp-config', src: file('.gemini', 'mcp.json'), type: 'file', existed: false, backupRel: '' },
      { id: 'magpie-library-dir', src: library, type: 'dir', existed: true, backupRel: 'magpie-library-dir' },
    ],
  }));
  success('deploy');
  assert.equal(fs.existsSync(retired), false);
  assert.ok(fs.existsSync(snapshot('deployed.json')));
  assert.ok(fs.existsSync(gemini));
  for (let attempt = 0; attempt < 2; attempt++) {
    success('restore');
    assert.equal(fs.existsSync(snapshot('deployed.json')), false);
    assert.equal(fs.readFileSync(config, 'utf8'), 'model = "original"\n');
    assert.equal(fs.readFileSync(hooks, 'utf8'), '{"original":true}');
    assert.equal(fs.readFileSync(path.join(library, 'instructions', 'codex.md'), 'utf8'), 'previous');
    assert.equal(fs.existsSync(gemini), false);
    assert.equal(fs.readFileSync(settings, 'utf8'), 'personal');
  }
});

test('旧快照拒绝重复编号、错误归属、越界路径及与存在标记不符的备份', (context) => {
  const { file, env, snapshot, run } = installation(context);
  const first = { id: 'codex-config-toml', src: file('.codex', 'config.toml'), type: 'file', existed: false, backupRel: null };
  const second = { ...first, id: 'codex-config' };
  writeFile(snapshot('existing'), 'backup');
  for (const invalid of [
    first, { ...second, src: file('wrong') }, { ...second, id: 'unknown', src: path.dirname(env.HOME) },
    { ...second, backupRel: '../missing' }, { ...second, backupRel: snapshot('missing') },
    { ...second, backupRel: 'existing' }, { ...second, existed: true },
    { ...second, existed: true, backupRel: 'missing' },
    { ...second, existed: true, backupRel: '.', type: 'dir', id: 'codex-skills-dir', src: file('.codex', 'skills') },
  ]) {
    writeFile(snapshot('manifest.json'), JSON.stringify({ home: env.HOME, items: [first, invalid] }));
    const result = run('backup');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /快照|备份文件/);
  }
});

test('还原 Claude 受管技能目录可替换已有目录，v2 快照还原退役脚本', (context) => {
  const { file, success, snapshot } = installation(context);
  const retired = file('control dir', 'scripts', 'verify.mjs');
  writeFile(retired, 'previous');
  success('deploy');
  assert.equal(fs.existsSync(retired), false);
  const skill = file('.claude', 'skills', 'verify-gate', 'SKILL.md');
  writeFile(skill, 'current');
  writeFile(snapshot('claude-managed', 'skills', 'verify-gate', 'SKILL.md'), 'original');
  success('restore');
  assert.equal(fs.readFileSync(skill, 'utf8'), 'original');
  assert.equal(fs.readFileSync(retired, 'utf8'), 'previous');
});

test('部署拒绝并发值 151，迁移日志显示保留的上限值 150', (context) => {
  const { file, run } = installation(context);
  const config = file('.codex', 'config.toml');
  for (const key of ['GEMPIE_MAX_CONCURRENT', 'MAGPIE_HARNESS_MAX_CONCURRENT']) {
    const initial = `[shell_environment_policy.set]\n${key} = "151"\n`;
    writeFile(config, initial);
    const result = run('deploy');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /并发值无效/);
    assert.equal(fs.readFileSync(config, 'utf8'), initial);
  }
  writeFile(config, '[shell_environment_policy.set]\nMAGPIE_HARNESS_MAX_CONCURRENT = "8"\nGEMPIE_MAX_CONCURRENT = "150"\n');
  const result = run('deploy');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /GEMPIE_MAX_CONCURRENT=150/);
});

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

test('旧版 v2 快照缺少新增退役脚本条目时仍可完成部署与还原', (context) => {
  const { file, run, success, snapshot } = installation(context);
  const config = file('.codex', 'config.toml');
  writeFile(config, 'model = "before-v2"\n');
  success('deploy');
  const manifestPath = snapshot('manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.items = manifest.items.filter((item) => item.id !== 'scripts/verify.mjs');
  writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  success('deploy');
  success('restore');
  assert.equal(fs.readFileSync(config, 'utf8'), 'model = "before-v2"\n');

  const withoutHygiene = { ...manifest, items: manifest.items.filter((item) => item.id !== 'scripts/hygiene-pack.mjs') };
  writeFile(manifestPath, JSON.stringify(withoutHygiene, null, 2));
  assert.match(run('restore').stderr, /快照条目不完整/);

  manifest.items = manifest.items.filter((item) => item.id !== 'codex-config');
  writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  assert.match(run('restore').stderr, /快照条目不完整/);
});

test('部署阶段在无 rg 时告警降级仍成功完成配置部署与还原', (context) => {
  const { file, env, success } = installation(context);
  const deployEnv = {
    ...env,
    GEMPIE_SKIP_RG: '0',
    GEMPIE_SKIP_USER_PATH: '1',
    GEMPIE_RG_SKIP_LOCAL: '1',
    GEMPIE_NPM_REGISTRY: 'http://127.0.0.1:9',
    GEMPIE_RG_GITHUB_BASE: 'http://127.0.0.1:9',
    PATH: path.dirname(process.execPath),
    Path: path.dirname(process.execPath),
  };
  const deployRes = runNode(path.join(KIT_ROOT, 'scripts', 'apply-config.mjs'), ['--mode', 'deploy'], { cwd: file(), env: deployEnv });
  assert.equal(deployRes.status, 0, deployRes.stderr);
  assert.match(deployRes.stdout, /未能自动获取 ripgrep/);
  assert.equal(fs.existsSync(file('control dir', 'scripts', 'codex-worker.mjs')), true);
  success('restore');
});

test('已还原状态下二次部署中途失败后再还原仍回滚受管文件并保留用户巡检配置', (context) => {
  const { file, run, success } = installation(context);
  success('deploy');
  success('restore');
  const sidecar = file('.gemini', 'config', 'sidecars', 'harness-daily-reform', 'sidecar.json');
  writeFile(sidecar, 'user-custom-sidecar');

  writeFile(file('library'), 'process.exit(9)');
  const failedDeploy = run('deploy');
  assert.notEqual(failedDeploy.status, 0);
  assert.equal(fs.existsSync(file('control dir', 'scripts', 'codex-worker.mjs')), true);

  writeFile(file('library'), 'process.exit(0)');
  success('restore');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'user-custom-sidecar');
  assert.equal(fs.existsSync(file('control dir', 'scripts', 'codex-worker.mjs')), false);

  success('restore');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'user-custom-sidecar');
});

test('Claude 清理后删除的 settings.json 可正常恢复，损坏备份抛出统一校验错误', (context) => {
  const { file, run, success, snapshot } = installation(context);
  const settings = file('.claude', 'settings.json');
  const originalSettings = JSON.stringify({
    theme: 'light',
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "/home/user/.gempie/hooks/session-start.js"' }] }] },
  });
  writeFile(settings, originalSettings);
  success('deploy');

  fs.rmSync(settings, { force: true });
  success('restore');
  assert.equal(fs.readFileSync(settings, 'utf8'), originalSettings);

  success('deploy');
  writeFile(snapshot('claude-managed', 'settings.json'), '{bad-json');
  const corrupted = run('restore');
  assert.notEqual(corrupted.status, 0);
  assert.match(corrupted.stderr, /备份校验失败/);
});

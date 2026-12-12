import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { buildDailyReformSidecar, cleanupLegacyClaudeArtifacts, ensureCodexHooksMatcher, restoreMissingCodexAgentModels } from '../scripts/apply-config.mjs';
import { ensureTomlSectionKey, parseTomlTable } from '../scripts/harness-lib.mjs';

test('global-instructions 显式启用红线与 <=60 行约束', () => {
  const text = fs.readFileSync(path.join(KIT_ROOT, 'assets', 'instructions', 'global-instructions.md'), 'utf8').trimEnd();
  assert.ok(text.split(/\r?\n/).length <= 60);
  assert.match(text, /仅在[^\r\n]*显式调用[^\r\n]*时启用/);
  assert.match(text, /普通[^\r\n]*不自动触发/);
});

test('apply-config: ensureTomlSectionKey 幂等写入 GEMPIE_MAX_CONCURRENT 且不覆盖用户值', () => {
  const initCfg = 'model = "auto/gpt-6.2-sol"\n[shell_environment_policy.set]\nCI = "true"\n';
  const r1 = ensureTomlSectionKey(initCfg, 'shell_environment_policy.set', 'GEMPIE_MAX_CONCURRENT', '10', { overwrite: false });
  assert.equal(r1.updated, true);
  assert.equal(parseTomlTable(r1.text).getField('shell_environment_policy', 'set', 'GEMPIE_MAX_CONCURRENT'), '10');

  const userCfg = r1.text.replace('"10"', '"32"');
  const r2 = ensureTomlSectionKey(userCfg, 'shell_environment_policy.set', 'GEMPIE_MAX_CONCURRENT', '10', { overwrite: false });
  assert.equal(r2.updated, false);
  assert.equal(parseTomlTable(r2.text).getField('shell_environment_policy', 'set', 'GEMPIE_MAX_CONCURRENT'), '32');
});

test('apply-config: ensureCodexHooksMatcher 去重并补全 matcher', () => {
  const root = makeTempDir('mhk-hooks-dedupe-');
  try {
    const hooksPath = path.join(root, 'hooks.json');
    const guardCmd = `node "${path.join(root, 'hooks', 'before-tool-guard.js')}"`;
    writeFile(hooksPath, JSON.stringify({
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: guardCmd }] },
          { hooks: [{ type: 'command', command: guardCmd }] },
        ],
      },
    }));
    const changed = ensureCodexHooksMatcher(hooksPath, root);
    assert.equal(changed, true);
    const out = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.equal(out.hooks.PreToolUse.length, 1);
    assert.ok(out.hooks.PreToolUse[0].matcher);
  } finally {
    rmTempDir(root);
  }
});

test('apply-config: restoreMissingCodexAgentModels 修复缺失模型且 cleanupLegacyClaudeArtifacts 支持 CRLF', async () => {
  const root = makeTempDir('mhk-restore-');
  try {
    const agentsDir = path.join(root, 'agents');
    writeFile(path.join(agentsDir, 'fast-coder.toml'), 'sandbox_mode = "workspace-write"\n');
    const changed = await restoreMissingCodexAgentModels(agentsDir, [{ name: 'fast-coder', model: 'auto/gpt-6.2-sol', agents: ['codex'] }]);
    assert.equal(changed, true);
    assert.match(fs.readFileSync(path.join(agentsDir, 'fast-coder.toml'), 'utf8'), /model\s*=\s*'auto\/gpt-6\.2-sol'/);

    const claudeRules = path.join(root, '.claude', 'rules', 'harness-redlines.md');
    const tpl = fs.readFileSync(path.join(KIT_ROOT, 'assets', 'rules', 'redlines.md'), 'utf8').replace(/\r?\n/g, '\r\n');
    writeFile(claudeRules, tpl);
    await cleanupLegacyClaudeArtifacts(root, ['fast-coder'], path.join(root, 'bak'));
    assert.equal(fs.existsSync(claudeRules), false);
    assert.equal(fs.existsSync(path.join(root, 'bak', 'rules', 'harness-redlines.md')), true);

    const sidecar = buildDailyReformSidecar();
    assert.ok(sidecar && Array.isArray(sidecar.agent_permissions?.access_grants));
  } finally {
    rmTempDir(root);
  }
});

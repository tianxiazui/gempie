import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT_ROOT, createMockCodexBin, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import { runPreJudgeChecksAsync } from '../scripts/pre-judge-check.mjs';

const WORKER = path.join(KIT_ROOT, 'scripts', 'codex-worker.mjs');
const HANDOFF = path.join(KIT_ROOT, 'scripts', 'handoff.mjs');

test('codex-worker: Luna 模型强制锁定 max 思考强度与 --dry-run 契约', () => {
  const root = makeTempDir('mhk-wc-');
  const home = path.join(root, 'harness');
  const codexHome = path.join(root, 'codex');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.2-sol"\nmodel_reasoning_effort = "medium"\n');
    writeFile(path.join(codexHome, 'agents', 'file-searcher.toml'), 'model = "auto/gpt-6.1-terra"\n');
    writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
    writeFile(path.join(ws, 'spec.md'), '# Spec\n\n## Scope\n- `a.js`\n');

    const res = runNode(WORKER, [
      'research', '--work-dir', ws, '--spec-file', path.join(ws, 'spec.md'),
      '--model', 'auto/gpt-6-luna', '--reasoning-effort', 'medium', '--dry-run',
    ], { env: { GEMPIE_HOME: home, CODEX_HOME: codexHome } });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const data = JSON.parse(res.stdout);
    assert.equal(data.workers[0].effective_effort, 'max');
    assert.equal(data.workers[0].luna_forced_max, true);
  } finally {
    rmTempDir(root);
  }
});

test('codex-worker: mock CLI 看门狗超时退出码 124 与空跑记录遥测', () => {
  const root = makeTempDir('mhk-wexec-');
  const home = path.join(root, 'harness');
  const codexHome = path.join(root, 'codex');
  const ws = path.join(root, 'ws');
  try {
    writeFile(path.join(codexHome, 'config.toml'), 'model = "auto/gpt-6.2-sol"\n');
    writeFile(path.join(ws, 'a.js'), 'export const a = 1;\n');
    writeFile(path.join(ws, 'spec.md'), '# Spec\n\n## Scope\n- `a.js`\n');
    const mockBin = createMockCodexBin(root, 'setTimeout(() => process.exit(0), 5000);\n');

    const res = runNode(WORKER, [
      'run', '--work-dir', ws, '--spec-file', path.join(ws, 'spec.md'),
      '--channel', 'exec', '--codex-bin', mockBin, '--timeout', '1', '--quiet',
    ], { env: { GEMPIE_HOME: home, CODEX_HOME: codexHome } });
    assert.equal(res.status, 124);
  } finally {
    rmTempDir(root);
  }
});

test('pre-judge-check: 异步并发语法与硬编码密钥拦截', async () => {
  const root = makeTempDir('mhk-pjc-');
  try {
    writeFile(path.join(root, 'bad.mjs'), 'const k = "sk-1234567890abcdefghijklmno";\n');
    writeFile(path.join(root, 'broken.mjs'), 'const x = ;\n');
    const res = await runPreJudgeChecksAsync({
      workspace: root,
      requireVerifyLog: false,
      inspectSnapshot: {
        scope_violations: [],
        changes_since_baseline: { added: ['bad.mjs', 'broken.mjs'], modified: [], deleted: [], leaked_harness_files: [] },
      },
    });
    assert.equal(res.ok, false);
    const codes = new Set(res.blocking_issues.map((i) => i.code));
    assert.ok(codes.has('HARDCODED_SECRET'));
    assert.ok(codes.has('SYNTAX_ERROR'));
  } finally {
    rmTempDir(root);
  }
});

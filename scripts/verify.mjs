#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isExistingFile, readJsonSafe, readUtf8 } from './harness-lib.mjs';
import { buildDailyReformSidecar, validateDailySidecarGrants } from './apply-config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KIT_ROOT = path.resolve(__dirname, '..');
const HOME = path.resolve(process.env.USERPROFILE || os.homedir());
const CONTROL_ROOT = path.resolve(process.env.GEMPIE_HOME || path.join(HOME, '.gempie'));
const sidecarOnly = process.argv.includes('--sidecar-only');

let passed = 0;
let failed = 0;

function check(name, cond, detail = '') {
  if (cond) { console.log(`[PASS] ${name}`); passed++; }
  else { console.error(`[FAIL] ${name} ${detail}`); failed++; }
}

function testLunaMaxRule(text) {
  return String(text || '').split(/\r?\n/).some((l) => /\b(?:gpt-6-luna|6luna|luna)\b/.test(l) && /\bmax\b/.test(l) && /强制|必须|一律|只能|仅允许/.test(l));
}

function checkSidecar() {
  const sidecarPath = path.join(HOME, '.gemini', 'config', 'sidecars', 'harness-daily-reform', 'sidecar.json');
  if (!fs.existsSync(sidecarPath)) {
    check('每日巡检 sidecar.json 存在或已按需停用', true);
    return;
  }
  try {
    const obj = JSON.parse(readUtf8(sidecarPath));
    check('每日巡检 sidecar.json 存在且为合法 JSON', true);
    const grants = obj?.agent_permissions?.access_grants;
    const expected = buildDailyReformSidecar();
    const valid = obj?.enabled === false || (validateDailySidecarGrants(obj) &&
      expected.agent_permissions.access_grants.every((grant) => grants.includes(grant)));
    check('每日巡检 Sidecar 权限有效或已停用', valid);
    if (obj.enabled !== false) {
      const script = path.join(CONTROL_ROOT, 'scripts', 'audit-digest.mjs');
      const prompt = obj.args?.join('\n') || '';
      check('巡检采集器和报告确认命令就位', isExistingFile(script) &&
        prompt.includes(`node "${script}" --prepare`) && prompt.includes(`node "${script}" --ack <batch_id>`));
    }
  } catch (e) {
    check('每日巡检 sidecar.json 解析', false, e.message);
  }
}

if (sidecarOnly) {
  checkSidecar();
  process.exit(failed > 0 ? 1 : 0);
}

console.log('=== 1. 本机操控目录 (~/.gempie) 与脚本就位检查 ===');
for (const rel of [
  'backups/initial-snapshot/manifest.json',
  'scripts/harness-lib.mjs',
  'scripts/handoff.mjs',
  'scripts/worker-runtime.mjs',
  'scripts/dag-scheduler.mjs',
  'scripts/codex-worker.mjs',
  'scripts/pre-judge-check.mjs',
  'scripts/audit-digest.mjs',
  'scripts/run-verify.mjs',
  'hooks/session-start.js',
  'hooks/before-tool-guard.js',
]) {
  check(`操控目录 ${rel} 就位`, isExistingFile(path.join(CONTROL_ROOT, rel)));
}

console.log('\n=== 2. 配置、规则与 10 代理健康检查 ===');
const globalInstr = readUtf8(path.join(KIT_ROOT, 'assets', 'instructions', 'global-instructions.md')).trimEnd();
const globalLines = globalInstr ? globalInstr.split(/\r?\n/).length : 0;
check(`global-instructions.md 严守 <=60 行红线 (实际 ${globalLines} 行)`, globalLines <= 60);

const geminiMd = path.join(HOME, '.gemini', 'config', 'GEMINI.md');
const geminiText = isExistingFile(geminiMd) ? readUtf8(geminiMd) : '';
check('反重力 GEMINI.md 保留中文规则、显式启用与 Luna max 红线',
  /Simplified Chinese/.test(geminiText) && /显式调用/.test(geminiText) && /不自动触发/.test(geminiText) && testLunaMaxRule(geminiText));

const codexAgentsMd = path.join(HOME, '.codex', 'AGENTS.md');
const codexAgentsText = isExistingFile(codexAgentsMd) ? readUtf8(codexAgentsMd) : '';
check('Codex AGENTS.md 声明显式启用且同步调度播报契约',
  /显式调用/.test(codexAgentsText) && /不自动触发/.test(codexAgentsText) && /思考强度:/.test(codexAgentsText));

const codexCfgPath = path.join(HOME, '.codex', 'config.toml');
const codexCfgText = isExistingFile(codexCfgPath) ? readUtf8(codexCfgPath) : '';
check('Codex config.toml 已配置 GEMPIE_MAX_CONCURRENT 环境变量', /GEMPIE_MAX_CONCURRENT\s*=/.test(codexCfgText));

const magpieLibJson = readJsonSafe(path.join(HOME, '.config', 'magpie', 'library.json'), null);
check('Magpie library.json 环境变量包含 GEMPIE_MAX_CONCURRENT',
  Boolean(Array.isArray(magpieLibJson?.env) && magpieLibJson.env.some((e) => e?.name === 'GEMPIE_MAX_CONCURRENT')));

const hooksJsonPath = path.join(HOME, '.gemini', 'config', 'hooks.json');
check('反重力 hooks.json 合法且指向 ~/.gempie/hooks', Boolean(readJsonSafe(hooksJsonPath, null)) && /\.gempie[\\/]+hooks/.test(readUtf8(hooksJsonPath)));
checkSidecar();

for (const sk of ['verify-gate', 'rubric-judge', 'harness-auto', 'postmortem', 'doc-garden']) {
  check(`Skill [${sk}] 在双端就位`, isExistingFile(path.join(HOME, '.gemini', 'config', 'skills', sk, 'SKILL.md')) && isExistingFile(path.join(HOME, '.codex', 'skills', sk, 'SKILL.md')));
}

console.log('\n=== 3. codex-worker.mjs probe & agents 实时探测 ===');
try {
  const probeOut = JSON.parse(execFileSync(process.execPath, [path.join(CONTROL_ROOT, 'scripts', 'codex-worker.mjs'), 'probe'], { encoding: 'utf8', env: { ...process.env, GEMPIE_NO_PROBE_CACHE: '1' } }));
  check('codex-worker probe 成功探测 Codex CLI、10 预设及并发配置', Boolean(probeOut.ok && probeOut.codex_bin && probeOut.agent_presets?.total >= 10 && probeOut.concurrency_config?.max_concurrent >= 1));
} catch (e) { check('codex-worker probe', false, e.message); }

try {
  const agOut = JSON.parse(execFileSync(process.execPath, [path.join(CONTROL_ROOT, 'scripts', 'codex-worker.mjs'), 'agents'], { encoding: 'utf8', env: { ...process.env, GEMPIE_NO_PROBE_CACHE: '1' } }));
  check(`codex-worker agents 10/10 健康检查零告警 (ok=${agOut.ok_count}/${agOut.total})`, Boolean(agOut.ok && agOut.total >= 10 && agOut.warning_count === 0 && agOut.fallback_count === 0));
} catch (e) { check('codex-worker agents', false, e.message); }

console.log('\n=== 4. 并行执行 node --test 全量回归套件 ===');
const testFiles = fs.readdirSync(path.join(KIT_ROOT, 'tests')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(KIT_ROOT, 'tests', f));
const testExit = await new Promise((resolve) => {
  const child = spawn(process.execPath, ['--test', '--test-concurrency=12', ...testFiles], {
    cwd: KIT_ROOT,
    env: { ...process.env, HARNESS_CONTROL_ROOT: CONTROL_ROOT },
    stdio: 'inherit',
  });
  child.on('close', (code) => resolve(code ?? 1));
});
check(`Node 原生并行测试套件 (${testFiles.length} 个文件)`, testExit === 0);

console.log(`\n=== 验证汇总: 通过 ${passed} 项, 失败 ${failed} 项 ===`);
process.exit(failed > 0 ? 1 : 0);

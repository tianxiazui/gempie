#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findMagpieExe, isExistingFile, parseTomlTable, readJsonSafe, readUtf8 } from './harness-lib.mjs';
import { buildDailyReformSidecar, getMagpieDataDir, validateDailySidecarGrants } from './apply-config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KIT_ROOT = path.resolve(__dirname, '..');
const HOME = path.resolve(process.env.USERPROFILE || os.homedir());
const CONTROL_ROOT = path.resolve(process.env.GEMPIE_HOME?.trim() || path.join(HOME, '.gempie'));
const sidecarOnly = process.argv.includes('--sidecar-only');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 18 || (major === 18 && minor < 19)) {
  console.error(`要求 Node.js >= 18.19，当前版本为 ${process.version}`);
  process.exit(1);
}

const requiredPresets = [
  'file-searcher', 'system-architect', 'fast-coder', 'auto-fixer', 'backend-dev',
  'frontend-dev', 'contract-checker', 'backend-code-reviewer', 'frontend-code-reviewer', 'frontend-visual-reviewer',
];
delete process.env.NODE_TEST_CONTEXT;
const childEnv = { ...process.env, GEMPIE_HOME: CONTROL_ROOT };
const childOptions = { encoding: 'utf8', windowsHide: true, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] };

function workerReport(action) {
  return JSON.parse(execFileSync(process.execPath, [path.join(CONTROL_ROOT, 'scripts', 'codex-worker.mjs'), action], {
    ...childOptions, env: { ...childEnv, GEMPIE_NO_PROBE_CACHE: '1' }, timeout: 30000,
  }));
}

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

try {
  const magpie = process.env.MAGPIE_DATA_DIR?.trim() ? null : findMagpieExe();
  childEnv.MAGPIE_DATA_DIR = getMagpieDataDir(magpie);
} catch (error) {
  console.error(`[FAIL] magpie data 目录解析失败 ${error.message}`);
  process.exit(1);
}

console.log(`=== 1. 本机操控目录 (${CONTROL_ROOT}) 与脚本就位检查 ===`);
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
const concurrency = parseTomlTable(codexCfgText).getField('shell_environment_policy', 'set', 'GEMPIE_MAX_CONCURRENT');
check('Codex config.toml 已配置 GEMPIE_MAX_CONCURRENT 环境变量', /^[1-9]\d*$/.test(concurrency) && Number.isSafeInteger(Number(concurrency)));

const magpieLibJson = readJsonSafe(path.join(childEnv.MAGPIE_DATA_DIR, 'library.json'), null);
check('Magpie library.json 环境变量包含 GEMPIE_MAX_CONCURRENT',
  Boolean(Array.isArray(magpieLibJson?.env) && magpieLibJson.env.some((e) => e?.name === 'GEMPIE_MAX_CONCURRENT')));

const hooksJsonPath = path.join(HOME, '.gemini', 'config', 'hooks.json');
const hooks = readJsonSafe(hooksJsonPath, null);
const session = hooks?.['harness-session-start'];
const guard = hooks?.['harness-before-tool'];
const hookCommand = (file) => `node "${path.join(CONTROL_ROOT, 'hooks', file)}"`;
check('反重力 hooks.json 会话启动命令指向操控目录', session?.enabled === true &&
  session.SessionStart?.some((entry) => entry?.type === 'command' && entry.command === hookCommand('session-start.js')));
check('反重力 hooks.json 工具拦截命令指向操控目录', guard?.enabled === true &&
  guard.PreToolUse?.some((group) => group?.hooks?.some((entry) =>
    entry?.type === 'command' && entry.command === hookCommand('before-tool-guard.js'))));
checkSidecar();

for (const sk of ['verify-gate', 'rubric-judge', 'harness-auto', 'postmortem', 'doc-garden']) {
  check(`Skill [${sk}] 在双端就位`, isExistingFile(path.join(HOME, '.gemini', 'config', 'skills', sk, 'SKILL.md')) && isExistingFile(path.join(HOME, '.codex', 'skills', sk, 'SKILL.md')));
}

console.log('\n=== 3. codex-worker.mjs probe & agents 实时探测 ===');
try {
  const probeOut = workerReport('probe');
  const presets = probeOut.agent_presets;
  check('codex-worker probe 成功探测 Codex CLI、10 预设及并发配置',
    probeOut.ok && probeOut.codex_bin && probeOut.concurrency_config?.max_concurrent >= 1 &&
    Array.isArray(presets?.names) && presets.total === presets.names.length &&
    presets.healthy >= requiredPresets.length && requiredPresets.every((name) => presets.names.includes(name)));
  if (probeOut.ripgrep === true) {
    check(`ripgrep (rg) 可用 (${probeOut.ripgrep_bin})`, true);
  } else {
    console.warn('[WARN] 未检测到 ripgrep (rg)，子代理将自动降级使用 git grep / Select-String；可重新运行 deploy.ps1 自动获取');
  }
} catch (e) { check('codex-worker probe', false, e.message); }

try {
  const agOut = workerReport('agents');
  const agents = Array.isArray(agOut.agents) ? agOut.agents : [];
  const fromLibrary = agents.filter((agent) => agent?.ext === '.toml' &&
    agent.model_source === 'magpie-library' && agent.healthy === true);
  if (fromLibrary.length) {
    console.error(`[提示] ${fromLibrary.length} 个预设缺少 TOML 顶层 model。确认要用 Magpie 覆盖已有模型绑定后，可执行 node "${path.join(CONTROL_ROOT, 'scripts', 'codex-worker.mjs')}" agents --fix；如模型绑定已变更，同步后建议重跑 deploy.ps1 刷新部署记录`);
  }
  check(`codex-worker agents 零告警 (ok=${agOut.ok_count}/${agOut.total})`,
    agOut.ok && Array.isArray(agOut.agents) && agOut.total === agOut.agents.length &&
    agOut.ok_count >= requiredPresets.length && agOut.warning_count === 0 && agOut.fallback_count === 0);
  for (const name of requiredPresets) {
    const matches = agents.filter((agent) => agent?.name === name);
    const agent = matches[0];
    check(`预设 ${name} 已明确绑定健康模型`, matches.length === 1 && agent.healthy === true &&
      agent.ext === '.toml' && agent.model_source === 'toml' && typeof agent.model === 'string' &&
      agent.model.trim().length > 0 && Array.isArray(agent.warnings) && agent.warnings.length === 0,
      matches.length === 1 ? `模型来源=${agent.model_source}，文件=${agent.file} ${agent.warnings?.join('、') || ''}` : `匹配数量=${matches.length}`);
  }
} catch (e) { check('codex-worker agents', false, e.message); }

console.log('\n=== 4. 并行执行 node --test 全量回归套件 ===');
const testFiles = fs.readdirSync(path.join(KIT_ROOT, 'tests')).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(KIT_ROOT, 'tests', f));
try {
  if (!testFiles.length) throw new Error('未发现测试文件');
  execFileSync(process.execPath, ['--test', '--test-concurrency=12', ...testFiles], {
    ...childOptions,
    cwd: KIT_ROOT,
    env: { ...childEnv, HARNESS_CONTROL_ROOT: CONTROL_ROOT },
    stdio: 'inherit',
    timeout: 300000,
  });
  check(`Node 原生并行测试套件 (${testFiles.length} 个文件)`, true);
} catch (error) {
  check('Node 原生并行测试套件', false, error.message);
}

console.log(`\n=== 验证汇总: 通过 ${passed} 项, 失败 ${failed} 项 ===`);
process.exit(failed > 0 ? 1 : 0);

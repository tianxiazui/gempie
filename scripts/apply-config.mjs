#!/usr/bin/env node

import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CLAUDE_MODEL_RE,
  DEFAULT_MAX_CONCURRENT,
  MAX_ALLOWED_CONCURRENT,
  ensureCodexAgentTomlModelAsync,
  ensureTomlSectionKey,
  findMagpieExe,
  isExistingFile,
  parseCodexAgentToml,
  sha256Bytes,
  sha256Text as sha256,
} from './harness-lib.mjs';
import { ensureRipgrep } from './ripgrep-provisioner.mjs';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 18 || (major === 18 && minor < 19)) { console.error(`要求 Node.js >= 18.19，当前版本为 ${process.versions.node}`); process.exit(1); }

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const KIT_ROOT = path.resolve(__dirname, '..');
const HOME = path.resolve(process.env.USERPROFILE || os.homedir());
const CONTROL_ROOT = path.resolve(process.env.GEMPIE_HOME?.trim() || path.join(HOME, '.gempie'));
const DAILY_REFORM_SIDECAR = path.join('sidecars', 'harness-daily-reform', 'sidecar.json');
const SNAPSHOT_COPY_OPTIONS = { recursive: true, force: true, verbatimSymlinks: true };
const CONTROL_SCRIPTS = ['harness-lib.mjs', 'handoff.mjs', 'worker-runtime.mjs', 'dag-scheduler.mjs', 'codex-worker.mjs', 'pre-judge-check.mjs', 'audit-digest.mjs'];
const RETIRED_SCRIPTS = ['hygiene-pack.mjs', 'run-verify.ps1', 'verify.mjs'];
const RETIRED_SUBAGENTS = [
  'system-architect', 'auto-fixer', 'backend-dev', 'frontend-dev',
  'contract-checker', 'backend-code-reviewer', 'frontend-code-reviewer', 'frontend-visual-reviewer',
];
const OPTIONAL_NEW_SUBAGENTS = ['dev-worker', 'code-reviewer'];
const OPTIONAL_NEW_SUBAGENT_IDS = new Set(OPTIONAL_NEW_SUBAGENTS.flatMap((name) => [
  `magpie-library-dir/subagents/${name}.md`,
  `codex-agents-dir/${name}.md`,
  `codex-agents-dir/${name}.toml`,
]));
const CONTROL_HOOKS = ['session-start.js', 'before-tool-guard.js'];
const MAGPIE_OPTIONS = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, windowsHide: true };
const SKILL_NAMES = ['verify-gate', 'rubric-judge', 'harness-auto', 'postmortem', 'doc-garden'];

function parseArgs(argv) {
  if (argv.slice(2).filter((arg) => /^--mode(?:=|$)/.test(arg)).length > 1) throw new Error('禁止重复指定 --mode');
  const args = { mode: 'deploy', force: false, withDailySidecar: false, skipRg: false };
  for (let i = 2; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--mode') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--mode 必须提供有效值: backup | deploy | restore');
      args.mode = next; i++;
    } else if (token.startsWith('--mode=')) {
      const val = token.slice(7).trim();
      if (!val) throw new Error('--mode= 不能为空，仅支持 backup | deploy | restore');
      args.mode = val;
    } else if (token === '--force') args.force = true;
    else if (token === '--with-daily-sidecar') args.withDailySidecar = true;
    else if (token === '--skip-rg') args.skipRg = true;
    else throw new Error(`未知参数: ${token}，仅支持 --mode backup|deploy|restore、--force、--with-daily-sidecar、--skip-rg`);
  }
  return args;
}

export function getMagpieDataDir(magpieExe) {
  if (process.env.MAGPIE_DATA_DIR?.trim()) return path.resolve(process.env.MAGPIE_DATA_DIR.trim());
  if (magpieExe) {
    const output = execFileSync(magpieExe, ['data'], { ...MAGPIE_OPTIONS, timeout: 5000 });
    const files = output.split(/\r?\n/).filter((line) => /^files:/i.test(line.trim()));
    const dir = files[0]?.trim().slice('files:'.length).trim();
    if (files.length !== 1 || !dir || !path.isAbsolute(dir)) throw new Error('magpie data 必须返回唯一的 files: 绝对路径');
    return path.resolve(dir);
  }
  return path.join(HOME, '.config', 'magpie');
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonicalizeJson(value[k])]));
  }
  return value;
}

function normalizeLibraryForCompare(lib) {
  const normalized = canonicalizeJson(lib);
  for (const key of ['skills', 'subagents', 'commands', 'rules', 'hooks', 'env']) {
    if (Array.isArray(normalized?.[key])) normalized[key].sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')));
  }
  return normalized;
}

export function isLibrarySemanticallyEqual(prevLib, nextLib) {
  return JSON.stringify(normalizeLibraryForCompare(prevLib)) === JSON.stringify(normalizeLibraryForCompare(nextLib));
}

const ensureDir = (dir) => fsp.mkdir(dir, { recursive: true });
const readUtf8 = async (p) => (await fsp.readFile(p, 'utf8')).replace(/^\uFEFF/, '');
const writeUtf8 = async (p, c) => { await ensureDir(path.dirname(p)); await fsp.writeFile(p, c, 'utf8'); };
const pathExists = (p) => fsp.access(p).then(() => true, () => false);
const removePathIfPresent = async (p) => { if (!await fsp.lstat(p).catch(() => null)) return false; await fsp.rm(p, { recursive: true, force: true }); return true; };

export async function writeUtf8IfChanged(filePath, content) {
  const previous = await fsp.readFile(filePath).catch(() => null);
  const next = Buffer.from(content, 'utf8');
  if (previous?.equals(next)) return false;
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, next);
  return true;
}

export async function copyFileIfChanged(src, dest) {
  const source = await fsp.readFile(src);
  const previous = await fsp.readFile(dest).catch(() => null);
  if (previous?.equals(source)) return false;
  await ensureDir(path.dirname(dest));
  await fsp.writeFile(dest, source);
  return true;
}

export function buildDailyReformSidecar(options = {}) {
  const { kitRoot = KIT_ROOT } = options;
  return renderDailyReformSidecar(fs.readFileSync(path.join(path.resolve(kitRoot), 'assets', DAILY_REFORM_SIDECAR), 'utf8'), options);
}

function renderDailyReformSidecar(raw, { kitRoot = KIT_ROOT, controlRoot = CONTROL_ROOT, homeDir = HOME, brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain') } = {}) {
  const paths = { CONTROL_ROOT: path.resolve(controlRoot), BRAIN_DIR: path.resolve(brainDir), KIT_ROOT: path.resolve(kitRoot) };
  const sidecar = JSON.parse(raw);
  const render = (v) => v.replaceAll('\\', path.sep).replace(/\{\{(CONTROL_ROOT|BRAIN_DIR|KIT_ROOT)\}\}/g, (_, k) => paths[k]);
  sidecar.args = sidecar.args.map(render);
  sidecar.agent_permissions.access_grants = sidecar.agent_permissions.access_grants.map(render);
  return sidecar;
}

export async function cleanupLegacyClaudeArtifacts(homeDir = HOME, managedAgentNames = [], backupDir) {
  const claudeDir = path.resolve(homeDir, '.claude');
  if (!(await fsp.lstat(claudeDir).catch(() => null))?.isDirectory()) return;
  if (managedAgentNames.length === 0) {
    const subagentDir = path.join(KIT_ROOT, 'assets', 'subagents');
    const files = await fsp.readdir(subagentDir, { withFileTypes: true });
    managedAgentNames = await Promise.all(files.filter((f) => f.isFile() && f.name.endsWith('.md')).map(async ({ name }) => {
      const { meta } = parseFrontmatter(await readUtf8(path.join(subagentDir, name)));
      return meta.name || path.basename(name, '.md');
    }));
  }
  const backup = async (rel) => {
    if (!backupDir) return;
    const target = path.join(backupDir, rel);
    if (await fsp.lstat(target).catch(() => null)) return;
    await ensureDir(path.dirname(target));
    await fsp.cp(path.join(claudeDir, rel), target, { ...SNAPSHOT_COPY_OPTIONS, verbatimSymlinks: true });
  };
  const agentFiles = [...new Set(managedAgentNames)].filter((n) => typeof n === 'string' && n && !/[\\/:]/.test(n)).map((n) => `${n}.md`);
  await Promise.all(Object.entries({ rules: ['harness-redlines.md'], skills: SKILL_NAMES, agents: agentFiles }).map(async ([dir, names]) => {
    const targetDir = path.join(claudeDir, dir);
    if (!(await fsp.lstat(targetDir).catch(() => null))?.isDirectory()) return;
    await Promise.all(names.map(async (name) => {
      const file = path.join(targetDir, name);
      const entry = await fsp.lstat(file).catch(() => null);
      if (!entry) return;
      if (dir === 'skills') {
        if (!entry.isSymbolicLink()) return;
        const norm = (p) => { const r = path.resolve(String(p || '').replace(/^\\\\\?\\/, '')); return process.platform === 'win32' ? r.toLowerCase() : r; };
        const actual = path.resolve(targetDir, (await fsp.readlink(file)).replace(/^\\\\\?\\/, ''));
        if (norm(actual) !== norm(path.join(homeDir, '.config', 'magpie', 'library', 'skills', name))) return;
      } else {
        if (!entry.isFile()) return;
        const tpl = dir === 'rules' ? path.join(KIT_ROOT, 'assets', 'rules', 'redlines.md') : path.join(KIT_ROOT, 'assets', 'subagents', name);
        if (!await pathExists(tpl)) return;
        const normEol = (t) => t.replace(/\r\n/g, '\n');
        if (normEol(await readUtf8(file)) !== normEol(await readUtf8(tpl))) return;
      }
      await backup(path.join(dir, name));
      await removePathIfPresent(file);
    }));
  }));
  const settingsPath = path.join(claudeDir, 'settings.json');
  if (!(await fsp.lstat(settingsPath).catch(() => null))?.isFile()) return;
  let settings;
  try { settings = JSON.parse(await readUtf8(settingsPath)); } catch { return; }
  const cleaned = cleanedClaudeSettings(settings);
  if (cleaned === undefined) return;
  await backup('settings.json');
  await writeUtf8IfChanged(settingsPath, cleaned);
}

function cleanedClaudeSettings(settings) {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return;
  let changed = false;
  for (const [ev, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    let evMod = false;
    const kept = entries.filter((entry) => {
      if (!Array.isArray(entry?.hooks)) return true;
      const kh = entry.hooks.filter((h) => {
        if (h?.type !== 'command' || typeof h.command !== 'string') return true;
        const m = /^node\s+(?:"([^"]+)"|([^\s"]+))(?:\s+--cli)?$/i.exec(h.command.trim());
        return !m || !/[\\/](?:\.gempie|\.magpie-harness)[\\/]hooks[\\/](?:session-start|before-tool(?:-guard)?|after-tool-check)\.js$/i.test(m[1] || m[2]);
      });
      if (kh.length === entry.hooks.length) return true;
      evMod = true;
      if (!kh.length) return false;
      entry.hooks = kh;
      return true;
    });
    if (!evMod) continue;
    changed = true;
    if (!kept.length) delete hooks[ev]; else hooks[ev] = kept;
  }
  if (!changed) return;
  if (!Object.keys(hooks).length) delete settings.hooks;
  return JSON.stringify(settings, null, 2) + '\n';
}

async function replaceDirectory(source, target) {
  let changed = false;
  const targetEntry = await fsp.lstat(target).catch(() => null);
  if (!targetEntry?.isDirectory()) { if (targetEntry) await fsp.unlink(target); await ensureDir(target); changed = true; }
  const [srcEnts, tgtEnts] = await Promise.all([fsp.readdir(source, { withFileTypes: true }), fsp.readdir(target, { withFileTypes: true })]);
  const srcNames = new Set(srcEnts.map((e) => e.name));
  await Promise.all([
    ...tgtEnts.filter((e) => !srcNames.has(e.name)).map((e) => removePathIfPresent(path.join(target, e.name)).then((r) => { if (r) changed = true; })),
    ...srcEnts.map(async (e) => {
      const s = path.join(source, e.name), t = path.join(target, e.name);
      if (e.isDirectory()) { if (await replaceDirectory(s, t)) changed = true; }
      else if (e.isFile()) {
        if ((await fsp.lstat(t).catch(() => null))?.isDirectory()) { await removePathIfPresent(t); changed = true; }
        if (await copyFileIfChanged(s, t)) changed = true;
      }
    }),
  ]);
  return changed;
}

function parseFrontmatter(mdText) {
  const m = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: mdText.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      let val = line.slice(idx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      meta[line.slice(0, idx).trim()] = val;
    }
  }
  return { meta, body: m[2].trim() };
}

function snapshotTargets(magpieDir) {
  const targets = [
    { id: 'magpie-library-json', type: 'file', src: path.join(magpieDir, 'library.json'), backupRel: 'magpie/library.json' },
    { id: 'magpie-library-dir', type: 'dir', src: path.join(magpieDir, 'library'), backupRel: 'magpie/library' },
    { id: 'gemini-md', type: 'file', src: path.join(HOME, '.gemini', 'config', 'GEMINI.md'), backupRel: 'gemini/GEMINI.md' },
    { id: 'gemini-hooks', type: 'file', src: path.join(HOME, '.gemini', 'config', 'hooks.json'), backupRel: 'gemini/hooks.json' },
    { id: 'gemini-skills-dir', type: 'dir', src: path.join(HOME, '.gemini', 'config', 'skills'), backupRel: 'gemini/skills' },
    { id: 'gemini-sidecar-daily-reform', type: 'file', src: path.join(HOME, '.gemini', 'config', DAILY_REFORM_SIDECAR), backupRel: 'gemini/sidecars/harness-daily-reform/sidecar.json' },
    { id: 'codex-skills-dir', type: 'dir', src: path.join(HOME, '.codex', 'skills'), backupRel: 'codex/skills' },
    { id: 'codex-agents-dir', type: 'dir', src: path.join(HOME, '.codex', 'agents'), backupRel: 'codex/agents' },
    { id: 'codex-agents-md', type: 'file', src: path.join(HOME, '.codex', 'AGENTS.md'), backupRel: 'codex/AGENTS.md' },
    { id: 'codex-hooks', type: 'file', src: path.join(HOME, '.codex', 'hooks.json'), backupRel: 'codex/hooks.json' },
  ];
  targets.push({ id: 'codex-config', type: 'file', src: path.join(HOME, '.codex', 'config.toml'), backupRel: 'codex/config.toml' });
  const activeAgents = fs.readdirSync(path.join(KIT_ROOT, 'assets', 'subagents')).filter((name) => name.endsWith('.md'));
  const agents = [...new Set([...activeAgents, ...RETIRED_SUBAGENTS.map((name) => `${name}.md`)])].sort();
  const members = {
    'magpie-library-dir': ['instructions.md', 'instructions/codex.md', 'commands/postmortem.md', 'commands/doc-garden.md',
      ...agents.map((name) => `subagents/${name}`), ...SKILL_NAMES.map((name) => `skills/${name}`)],
    'gemini-skills-dir': SKILL_NAMES,
    'codex-skills-dir': SKILL_NAMES,
    'codex-agents-dir': agents.flatMap((name) => [name, name.replace(/\.md$/, '.toml')]),
  };
  const managed = targets.flatMap((target) => target.type === 'file' ? [target] : members[target.id].map((name) => ({
    id: `${target.id}/${name}`, type: SKILL_NAMES.includes(path.basename(name)) ? 'dir' : 'file',
    src: path.join(target.src, name), backupRel: `${target.backupRel}/${name}`, parentId: target.id,
  })));
  for (const name of [...CONTROL_SCRIPTS, ...RETIRED_SCRIPTS, 'run-verify.mjs', ...CONTROL_HOOKS]) {
    const rel = `${CONTROL_HOOKS.includes(name) ? 'hooks' : 'scripts'}/${name}`;
    managed.push({ id: rel, type: 'file', src: path.join(CONTROL_ROOT, rel), backupRel: `control/${rel}` });
  }
  return { managed, legacy: targets };
}

const snapshotRoot = path.join(CONTROL_ROOT, 'backups', 'initial-snapshot');
const deploymentRecord = path.join(snapshotRoot, 'deployed.json');
const restoredRecord = path.join(snapshotRoot, 'restored.json');
const statOptional = async (file) => fsp.lstat(file).catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

async function fingerprint(file, entry) {
  if (entry.isSymbolicLink()) return sha256(`link:${await fsp.readlink(file)}`);
  if (entry.isFile()) return sha256Bytes(await fsp.readFile(file));
  if (!entry.isDirectory()) throw new Error(`不支持的快照类型 ${file}`);
  const children = [];
  for (const name of (await fsp.readdir(file)).sort()) {
    const child = path.join(file, name);
    children.push([name, await fingerprint(child, await fsp.lstat(child))]);
  }
  return sha256(JSON.stringify(children));
}

async function currentDigest(file) {
  const entry = await statOptional(file);
  return entry ? fingerprint(file, entry) : null;
}

async function deploymentDigests(magpieDir, withDailySidecar, previous) {
  const record = {};
  for (const item of snapshotTargets(magpieDir).managed) {
    if (item.id === 'gemini-sidecar-daily-reform' && !withDailySidecar) {
      if (Object.hasOwn(previous, item.id)) record[item.id] = previous[item.id];
      continue;
    }
    record[item.id] = await currentDigest(item.src);
  }
  return record;
}

function isStrictChild(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function legacyBackupEntry(item) {
  if (!item.existed && (item.backupRel === null || item.backupRel === '')) return null;
  const rel = item.backupRel;
  if (typeof rel !== 'string' || !rel || path.win32.parse(rel).root || rel.split(/[\\/]/).includes('..')) {
    throw new Error(`快照备份路径无效 ${item.id}`);
  }
  const backup = path.resolve(snapshotRoot, rel);
  if (!isStrictChild(snapshotRoot, backup)) throw new Error(`快照备份路径无效 ${item.id}`);
  const entry = await statOptional(backup);
  if (Boolean(entry) !== item.existed || (entry && !(item.type === 'dir' ? entry.isDirectory() : entry.isFile()))) {
    throw new Error(`备份文件缺失或类型错误 ${backup}`);
  }
  if (entry && !isStrictChild(await fsp.realpath(snapshotRoot), await fsp.realpath(backup))) {
    throw new Error(`快照备份路径无效 ${item.id}`);
  }
  return entry;
}

async function validateLegacyItems(items, magpieDir, legacy, managed) {
  const aliases = new Map([
    ['gemini-hooks-json', 'gemini-hooks'],
    ['codex-hooks-json', 'codex-hooks'],
    ['codex-config-toml', 'codex-config'],
  ]);
  const targets = new Map(legacy.map((target) => [target.id, target]));
  const seen = new Set();
  const restored = new Set();
  const results = [];
  for (const item of items) {
    if (typeof item?.id !== 'string' || !item.id || seen.has(item.id) || typeof item.src !== 'string' ||
        !path.isAbsolute(item.src) || typeof item.existed !== 'boolean' || !['file', 'dir'].includes(item.type)) {
      throw new Error(`快照条目无效 ${item?.id}`);
    }
    seen.add(item.id);
    const target = targets.get(aliases.get(item.id) ?? item.id);
    if (target ? target.src !== item.src || target.type !== item.type :
      !isStrictChild(HOME, item.src) && !isStrictChild(magpieDir, item.src)) throw new Error(`快照条目无效 ${item.id}`);
    const entry = await legacyBackupEntry(item);
    if (!target || restored.has(target.id)) continue;
    restored.add(target.id);
    if (target.type === 'file') {
      results.push({ ...target, backupRel: item.backupRel, existed: item.existed });
      continue;
    }
    for (const member of managed.filter((candidate) => candidate.parentId === target.id)) {
      const subRel = path.relative(target.src, member.src).replace(/\\/g, '/');
      const backupRel = entry ? path.posix.join(item.backupRel.replace(/\\/g, '/'), subRel) : null;
      const source = backupRel && path.join(snapshotRoot, backupRel);
      const original = source && await statOptional(source);
      if (original) {
        if (!isStrictChild(await fsp.realpath(snapshotRoot), await fsp.realpath(path.dirname(source)))) throw new Error(`快照备份路径无效 ${member.id}`);
        await fingerprint(source, original);
      }
      if (!original && OPTIONAL_NEW_SUBAGENT_IDS.has(member.id)) continue;
      results.push({ ...member, backupRel, existed: Boolean(original) });
    }
  }
  console.warn('旧快照仅恢复已有清单中的受管项，未记录的目录保持原样');
  return results;
}

async function snapshotItem(target, directory) {
  const entry = await statOptional(target.src);
  const digest = entry ? await fingerprint(target.src, entry) : null;
  if (entry) {
    if (!entry.isSymbolicLink() && entry.isDirectory() !== (target.type === 'dir')) throw new Error(`配置类型错误 ${target.src}`);
    const dest = path.join(directory, target.backupRel);
    await ensureDir(path.dirname(dest));
    await fsp.cp(target.src, dest, SNAPSHOT_COPY_OPTIONS);
    if (await currentDigest(dest) !== digest) throw new Error(`备份校验失败 ${target.src}`);
  }
  return { ...target, existed: Boolean(entry), digest };
}

async function validateSnapshot(magpieDir, { upgrade = false } = {}) {
  const manifestPath = path.join(snapshotRoot, 'manifest.json');
  const manifest = JSON.parse(await readUtf8(manifestPath));
  const { managed, legacy } = snapshotTargets(magpieDir);
  const isLegacy = manifest.version === undefined;
  if ((!isLegacy && manifest.version !== 2) || manifest.home !== HOME ||
      ((!isLegacy || manifest.control_root !== undefined) && manifest.control_root !== CONTROL_ROOT) ||
      ((!isLegacy || manifest.magpie_dir !== undefined) && manifest.magpie_dir !== magpieDir) ||
      !Array.isArray(manifest.items) || !manifest.items.length) throw new Error('快照版本、目录归属或条目无效');
  const results = isLegacy ? await validateLegacyItems(manifest.items, magpieDir, legacy, managed) : [];
  const expected = new Map(managed.map((target) => [target.id, target]));
  if (isLegacy) {
    for (const id of expected.keys()) if (!OPTIONAL_NEW_SUBAGENT_IDS.has(id)) expected.delete(id);
    for (const item of results) if (item.existed) expected.delete(item.id);
  }
  const items = isLegacy ? (manifest.agentItems ??= []) : manifest.items;
  if (!Array.isArray(items)) throw new Error('快照代理条目无效');
  for (const item of items) {
    const target = expected.get(item.id);
    if (!target || target.src !== item.src || target.backupRel !== item.backupRel || target.type !== item.type ||
        typeof item.existed !== 'boolean') throw new Error(`快照条目无效 ${item.id}`);
    expected.delete(item.id);
    const backup = path.join(snapshotRoot, target.backupRel);
    const entry = await statOptional(backup);
    if (Boolean(entry) !== item.existed || (entry && !entry.isSymbolicLink() &&
        !(item.type === 'dir' ? entry.isDirectory() : entry.isFile()))) throw new Error(`备份文件缺失或类型错误 ${backup}`);
    if ((entry ? await fingerprint(backup, entry) : null) !== item.digest) throw new Error(`备份校验失败 ${backup}`);
    results.push({ ...target, existed: item.existed, digest: item.digest });
  }
  expected.delete('scripts/verify.mjs');
  if ([...expected.keys()].some(id => !OPTIONAL_NEW_SUBAGENT_IDS.has(id))) throw new Error('快照条目不完整');
  if (expected.size) {
    const deployed = await statOptional(deploymentRecord) ? JSON.parse(await readUtf8(deploymentRecord)) : {};
    const hasAgentEntries = items.some(item => OPTIONAL_NEW_SUBAGENT_IDS.has(item.id));
    for (const target of expected.values()) {
      if (hasAgentEntries) throw new Error(`快照条目不完整：${target.id}`);
      if (await statOptional(path.join(snapshotRoot, target.backupRel))) {
        throw new Error(`快照条目不完整，存在未登记的备份：${target.id}`);
      }
    }
    const initialCount = items.length;
    for (const target of expected.values()) {
      if (Object.hasOwn(deployed, target.id)) {
        results.push({ ...target, existed: false, digest: null });
      } else if (upgrade) {
        items.push(await snapshotItem(target, snapshotRoot));
      }
    }
    if (items.length !== initialCount) await atomicWrite(manifestPath, JSON.stringify(manifest, null, 2));
  }
  return results;
}

async function runBackup(magpieExe, magpieDir) {
  const snapDir = snapshotRoot;
  if (await statOptional(snapDir)) {
    await validateSnapshot(magpieDir, { upgrade: true });
    return snapDir;
  }
  await ensureDir(path.dirname(snapDir));
  const staging = await fsp.mkdtemp(`${snapDir}.`);
  try {
    const items = [];
    for (const target of snapshotTargets(magpieDir).managed) {
      items.push(await snapshotItem(target, staging));
    }
    await writeUtf8(path.join(staging, 'manifest.json'), JSON.stringify({ version: 2, created_at: new Date().toISOString(), home: HOME, control_root: CONTROL_ROOT, magpie_dir: magpieDir, items }, null, 2));
    await fsp.rename(staging, snapDir);
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true });
    throw error;
  }
  if (magpieExe) { try { execFileSync(magpieExe, ['save', 'pre-harness-backup'], MAGPIE_OPTIONS); } catch (error) { console.warn(`Magpie 预设备份失败 ${error.message}`); } }
  console.log(`[Backup] 已完成初始快照: ${snapDir}`);
  return snapDir;
}

function runMagpieSync(magpieExe, { preserveClaudeMd = false } = {}) {
  if (!magpieExe) throw new Error('未找到 Magpie 同步程序。');
  const claudeMdPath = path.join(HOME, '.claude', 'CLAUDE.md');
  const hadClaudeMd = preserveClaudeMd && fs.existsSync(claudeMdPath);
  const prevClaudeMd = hadClaudeMd ? fs.readFileSync(claudeMdPath) : null;
  let out = '';
  try { out = execFileSync(magpieExe, ['library', 'sync'], MAGPIE_OPTIONS); }
  catch (error) { throw new Error(`magpie library sync 执行失败: ${error.message}`, { cause: error }); }
  finally {
    if (preserveClaudeMd) {
      try {
        if (hadClaudeMd) { const cur = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath) : null; if (!cur || !cur.equals(prevClaudeMd)) fs.writeFileSync(claudeMdPath, prevClaudeMd); }
        else if (fs.existsSync(claudeMdPath)) fs.unlinkSync(claudeMdPath);
      } catch (error) { throw new Error('恢复 CLAUDE.md 失败', { cause: error }); }
    }
  }
  if (out.trim()) console.log(out.trim());
}

async function reconcileAppliedCodexSubagents(libJson, codexAgentsDir, subagentEntries) {
  const managedNames = subagentEntries.filter((e) => e?.name && (!Array.isArray(e.agents) || e.agents.includes('codex'))).map((e) => e.name);
  const managedSet = new Set([...managedNames, ...RETIRED_SUBAGENTS]);
  const diskRecords = (await Promise.all(managedNames.map(async (name) => {
    const tomlPath = path.join(codexAgentsDir, `${name}.toml`);
    const bytes = await fsp.readFile(tomlPath).catch(() => null);
    return bytes ? { name, path: tomlPath, hash: sha256Bytes(bytes) } : null;
  }))).filter(Boolean);
  const existingList = Array.isArray(libJson.applied?.codex?.subagents) ? libJson.applied.codex.subagents : [];
  if (!diskRecords.length && !existingList.length) return false;
  const nextList = [...existingList.filter((i) => i && !managedSet.has(i.name)), ...diskRecords].sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')));
  const sortCanon = (list) => list.map((i) => canonicalizeJson(i)).sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')));
  if (JSON.stringify(sortCanon(existingList)) === JSON.stringify(sortCanon(nextList))) return false;
  libJson.applied ??= {}; libJson.applied.codex ??= {}; libJson.applied.codex.subagents = nextList;
  return true;
}

async function mapAgentTomlFiles(files, update) {
  const keys = await Promise.all(files.map(async (f) => { const rp = await fsp.realpath(f).catch(() => f); return process.platform === 'win32' ? rp.toLowerCase() : rp; }));
  const pending = new Map();
  return Promise.all(files.map((f, idx) => { const p = (pending.get(keys[idx]) ?? Promise.resolve()).then(() => update(f, idx)); pending.set(keys[idx], p); return p; }));
}

export async function restoreMissingCodexAgentModels(agentsDir, subagents) {
  const entries = subagents.filter((s) => s?.name && s.model && !CLAUDE_MODEL_RE.test(String(s.model)) && (!Array.isArray(s.agents) || s.agents.includes('codex')));
  let changed = false;
  const msgs = await mapAgentTomlFiles(entries.map(({ name }) => path.join(agentsDir, `${name}.toml`)), async (tomlPath, idx) => {
    const { name, model } = entries[idx];
    try {
      const res = await ensureCodexAgentTomlModelAsync(tomlPath, model, { syncExisting: true });
      if (res.reason === 'skipped') return { warning: `Magpie 同步后缺少可用的子代理配置文件：${tomlPath}` };
      if (res.reason === 'model_key_conflict') return { warning: `[WARN] ${path.basename(tomlPath)} 的顶层 model 键冲突，跳过模型同步` };
      if (res.reason === 'updated_model') { changed = true; return { info: `[Deploy] 已同步 Codex 子代理 ${name} 的模型：${res.previousModel} -> ${res.model}` }; }
      if (res.updated) { changed = true; return { info: `[Deploy] 已补回 Codex 子代理模型绑定: ${name} -> ${res.model}` }; }
    } catch (e) { return { warning: `[WARN] ${path.basename(tomlPath)} 模型同步失败：${e.message}` }; }
  });
  for (const m of msgs) { if (m?.warning) throw new Error(m.warning); if (m?.info) console.log(m.info); }
  return changed;
}

async function inspectCodexAgentModels(agentsDir) {
  if (!await pathExists(agentsDir)) return;
  const files = (await fsp.readdir(agentsDir)).filter((f) => f.endsWith('.toml')).map((f) => path.join(agentsDir, f));
  const warnings = await mapAgentTomlFiles(files, async (tomlPath) => {
    const file = path.basename(tomlPath);
    try {
      const { modelConflict } = parseCodexAgentToml(await readUtf8(tomlPath));
      if (modelConflict) return `[WARN] ${file} 的顶层 model 键冲突，跳过模型检查`;
    } catch (e) { return `[WARN] ${file} 的 TOML 解析失败：${e.message}`; }
  });
  for (const w of warnings) if (w) console.warn(w);
}

const buildHookCommand = (rel) => `node "${path.join(CONTROL_ROOT, 'hooks', rel)}"`;

async function deployControlScripts() {
  const scriptsDir = path.join(CONTROL_ROOT, 'scripts');
  await ensureDir(scriptsDir);
  const runVerifySrc = path.join(KIT_ROOT, 'assets', 'skills', 'verify-gate', 'scripts', 'run-verify.mjs');
  await Promise.all([
    ...CONTROL_SCRIPTS.map((name) => copyFileIfChanged(path.join(KIT_ROOT, 'scripts', name), path.join(scriptsDir, name))),
    ...RETIRED_SCRIPTS.map((name) => removePathIfPresent(path.join(scriptsDir, name))),
    copyFileIfChanged(runVerifySrc, path.join(scriptsDir, 'run-verify.mjs')),
  ]);
}

async function ensureCodexShellEnvConcurrency(codexConfigPath) {
  const raw = await statOptional(codexConfigPath) ? await readUtf8(codexConfigPath) : '';
  let inSection = false;
  let legacyValue;
  const cleanedRaw = raw.split(/\r?\n/).filter((line) => {
    if (/^\s*\[/.test(line)) inSection = /^\s*\[shell_environment_policy\.set\]\s*(?:#.*)?$/.test(line);
    if (!inSection) return true;
    const assignment = line.match(/^\s*(["']?)((?:MAGPIE_HARNESS|GEMPIE)_MAX_CONCURRENT)\1\s*=(.*)$/);
    if (!assignment) return true;
    const value = assignment[3].match(/^\s*(["']?)([1-9]\d*)\1\s*(?:#.*)?$/);
    if (!value || !Number.isSafeInteger(Number(value[2])) || Number(value[2]) > MAX_ALLOWED_CONCURRENT) throw new Error(`并发值无效 ${assignment[2]}`);
    if (assignment[2] === 'GEMPIE_MAX_CONCURRENT') return true;
    legacyValue = value[2];
    return false;
  }).join(raw.includes('\r\n') ? '\r\n' : '\n');
  const fallbackVal = legacyValue ?? String(DEFAULT_MAX_CONCURRENT);
  const { text, updated, value } = ensureTomlSectionKey(cleanedRaw, 'shell_environment_policy.set', 'GEMPIE_MAX_CONCURRENT', fallbackVal, { overwrite: false });
  if (updated || cleanedRaw !== raw) {
    await atomicWrite(codexConfigPath, text);
    console.log(`[Deploy] 已写入 Codex 环境变量默认并发度 GEMPIE_MAX_CONCURRENT=${value}`);
  }
  return updated || cleanedRaw !== raw;
}

async function runDeploy(magpieExe, magpieDir, options = {}) {
  const hooksPath = path.join(HOME, '.gemini', 'config', 'hooks.json');
  await readGeminiHooks(hooksPath);
  const snapshotDir = await runBackup(magpieExe, magpieDir);
  const deployed = await statOptional(deploymentRecord) ? JSON.parse(await readUtf8(deploymentRecord)) : null;
  const before = deployed && await deploymentDigests(magpieDir, options.withDailySidecar, deployed);
  if (!deployed) {
    const previous = await statOptional(restoredRecord) ? JSON.parse(await readUtf8(restoredRecord)) : null;
    const pendingSidecar = previous?.status === 'deploying' && previous.managed_sidecar;
    await atomicWrite(restoredRecord, JSON.stringify({
      status: 'deploying',
      managed_sidecar: Boolean(pendingSidecar || options.withDailySidecar),
    }, null, 2));
  }
  try {
    await applyDeployment(magpieExe, magpieDir, options, snapshotDir);
  } catch (error) {
    if (before) {
      const partial = await deploymentDigests(magpieDir, options.withDailySidecar, deployed);
      for (const [id, digest] of Object.entries(partial)) {
        if (digest !== before[id]) deployed[id] = digest;
      }
      await atomicWrite(deploymentRecord, JSON.stringify(deployed, null, 2));
    }
    throw error;
  }
  const record = await deploymentDigests(magpieDir, options.withDailySidecar, deployed ?? {});
  await atomicWrite(deploymentRecord, JSON.stringify(record, null, 2));
  await fsp.rm(restoredRecord, { force: true });
  console.log(`[Deploy] 已同步本机操控目录: ${CONTROL_ROOT}`);
  console.log('[Deploy] Gempie (反重力 IDE ~/.gemini/config + Codex ~/.codex) 四层 Harness 部署完成！');
}

async function applyDeployment(magpieExe, magpieDir, options, snapshotDir) {
  const codexConfigPath = path.join(HOME, '.codex', 'config.toml');
  await Promise.all([
    ...CONTROL_HOOKS.map((name) => copyFileIfChanged(path.join(KIT_ROOT, 'assets', 'hooks', name), path.join(CONTROL_ROOT, 'hooks', name))),
    deployControlScripts(),
    ensureDir(path.join(CONTROL_ROOT, 'runtime', 'logs')),
    ensureDir(path.join(CONTROL_ROOT, 'runtime', 'reviews')),
    ensureDir(path.join(CONTROL_ROOT, 'runtime', 'plans', 'active')),
    ensureDir(path.join(CONTROL_ROOT, 'runtime', 'plans', 'archive')),
    ensureDir(path.join(CONTROL_ROOT, 'backups')),
    (async () => {
      const dst = path.join(CONTROL_ROOT, 'runtime', 'LESSONS-GLOBAL.md'), tpl = path.join(KIT_ROOT, 'assets', 'templates', 'LESSONS-GLOBAL.md');
      if (!await pathExists(dst) && await pathExists(tpl)) { await ensureDir(path.dirname(dst)); await fsp.copyFile(tpl, dst); }
    })(),
  ]);
  const magpieLibDir = path.join(magpieDir, 'library');
  await ensureDir(magpieLibDir);
  const subagentDir = path.join(KIT_ROOT, 'assets', 'subagents');
  const libJsonPath = path.join(magpieDir, 'library.json');
  const [globalInstr, codexInstr, redlinesBody, subagentTemplates, prevLibState] = await Promise.all([
    readUtf8(path.join(KIT_ROOT, 'assets', 'instructions', 'global-instructions.md')),
    readUtf8(path.join(KIT_ROOT, 'assets', 'instructions', 'codex-instructions.md')),
    readUtf8(path.join(KIT_ROOT, 'assets', 'rules', 'redlines.md')),
    fsp.readdir(subagentDir).then((files) => Promise.all(files.filter((f) => f.endsWith('.md')).sort().map(async (file) => ({ file, rawTemplate: await readUtf8(path.join(subagentDir, file)) })))),
    pathExists(libJsonPath).then(async (exists) => ({ exists, data: exists ? JSON.parse(await readUtf8(libJsonPath)) : {} })),
  ]);
  const prevLibJson = prevLibState.data;
  const libJson = structuredClone(prevLibJson);
  const retiredManagedCommands = new Set(['postmortem', 'doc-garden']);
  const magpieSubagentsDir = path.join(magpieLibDir, 'subagents');
  const deploySkills = (skillsRoot) => Promise.all(SKILL_NAMES.map((n) => replaceDirectory(path.join(KIT_ROOT, 'assets', 'skills', n), path.join(skillsRoot, n)))).then((r) => r.some(Boolean));
  const magpieFilesChanged = (await Promise.all([
    writeUtf8IfChanged(path.join(magpieLibDir, 'instructions.md'), globalInstr),
    writeUtf8IfChanged(path.join(magpieLibDir, 'instructions', 'codex.md'), codexInstr),
    deploySkills(path.join(magpieLibDir, 'skills')),
    ensureDir(magpieSubagentsDir).then(() => false),
    ...subagentTemplates.map(({ file, rawTemplate }) => writeUtf8IfChanged(path.join(magpieSubagentsDir, file), rawTemplate)),
    ...RETIRED_SUBAGENTS.map((name) => removePathIfPresent(path.join(magpieSubagentsDir, `${name}.md`))),
    ...Array.from(retiredManagedCommands).map((n) => removePathIfPresent(path.join(magpieLibDir, 'commands', `${n}.md`))),
  ])).some(Boolean);

  const subagentEntries = subagentTemplates.map(({ file, rawTemplate }) => {
    const { meta, body } = parseFrontmatter(rawTemplate);
    const name = meta.name || path.basename(file, '.md');
    const model = meta.model && !CLAUDE_MODEL_RE.test(meta.model) ? meta.model : '';
    return { name, description: meta.description || '', prompt: body, agents: ['codex'], fileHash: sha256(rawTemplate), ...(model ? { model } : {}) };
  });
  libJson.instructions = { ...(libJson.instructions && typeof libJson.instructions === 'object' ? libJson.instructions : {}), agents: ['codex'] };
  const skillMap = new Map((Array.isArray(libJson.skills) ? libJson.skills : []).map((s) => [s.name, s]));
  for (const sName of SKILL_NAMES) {
    const prev = skillMap.get(sName) || {};
    skillMap.set(sName, { ...prev, name: sName, agents: Array.from(new Set([...(Array.isArray(prev.agents) ? prev.agents : []).filter((a) => !['claude', 'claude-desktop', 'agy', 'antigravity'].includes(a)), 'codex'])) });
  }
  libJson.skills = Array.from(skillMap.values());
  const subagentMap = new Map((Array.isArray(libJson.subagents) ? libJson.subagents : []).filter((s) => s?.name).map((s) => [s.name, s]));
  for (const name of RETIRED_SUBAGENTS) subagentMap.delete(name);
  for (const e of subagentEntries) subagentMap.set(e.name, e);
  libJson.subagents = Array.from(subagentMap.values());
  const remainingCmds = (Array.isArray(libJson.commands) ? libJson.commands : []).filter((c) => !c || !retiredManagedCommands.has(c.name));
  if (remainingCmds.length) libJson.commands = remainingCmds; else delete libJson.commands;
  const ruleMap = new Map((Array.isArray(libJson.rules) ? libJson.rules : []).map((r) => [r.name, r]));
  ruleMap.set('harness-redlines', { name: 'harness-redlines', body: redlinesBody, agents: [] });
  libJson.rules = Array.from(ruleMap.values());
  const hookMap = new Map((Array.isArray(libJson.hooks) ? libJson.hooks : []).map((h) => [h.name, h]));
  hookMap.delete('harness-after-tool');
  hookMap.set('harness-session-start', { name: 'harness-session-start', description: '开局自检分支、脏工作区与本地活动 Plan', event: 'session-start', command: `${buildHookCommand('session-start.js')} --cli`, timeout: 10, agents: ['codex'] });
  hookMap.set('harness-before-tool', { name: 'harness-before-tool', description: '高危命令与删减测试断言硬拦截', event: 'before-tool', matcher: 'Bash|run_command|Write|Edit|MultiEdit|write_file|edit_file', command: `${buildHookCommand('before-tool-guard.js')} --cli`, timeout: 10, agents: ['codex'] });
  libJson.hooks = Array.from(hookMap.values());
  const envMap = new Map((Array.isArray(libJson.env) ? libJson.env : []).map((e) => [e.name, e]));
  for (const [k, v] of [['CI', 'true'], ['NO_COLOR', '1'], ['PAGER', 'cat']]) envMap.set(k, { name: k, value: v, agents: ['codex'] });
  const prevLegacyMaxConc = envMap.get('MAGPIE_HARNESS_MAX_CONCURRENT');
  envMap.delete('MAGPIE_HARNESS_MAX_CONCURRENT');
  const prevMaxConc = envMap.get('GEMPIE_MAX_CONCURRENT') || prevLegacyMaxConc;
  envMap.set('GEMPIE_MAX_CONCURRENT', {
    name: 'GEMPIE_MAX_CONCURRENT',
    value: prevMaxConc?.value !== undefined ? String(prevMaxConc.value) : String(DEFAULT_MAX_CONCURRENT),
    agents: Array.from(new Set([...(Array.isArray(prevMaxConc?.agents) ? prevMaxConc.agents : []), 'codex'])),
  });
  libJson.env = Array.from(envMap.values());

  const managedNames = new Set([...subagentEntries.map((e) => e.name), ...RETIRED_SUBAGENTS, ...SKILL_NAMES, 'harness-session-start', 'harness-before-tool', 'harness-after-tool', 'harness-redlines', 'CI', 'NO_COLOR', 'PAGER', 'GEMPIE_MAX_CONCURRENT', 'MAGPIE_HARNESS_MAX_CONCURRENT']);
  if (libJson.applied?.claude && typeof libJson.applied.claude === 'object') {
    for (const [secKey, sec] of Object.entries(libJson.applied.claude)) {
      if (Array.isArray(sec)) {
        const filtered = sec.filter((item) => !managedNames.has(typeof item === 'string' ? item : item?.name));
        if (filtered.length) libJson.applied.claude[secKey] = filtered; else delete libJson.applied.claude[secKey];
      }
    }
  }
  const codexAgentsDir = path.join(HOME, '.codex', 'agents');
  await inspectCodexAgentModels(codexAgentsDir);
  await reconcileAppliedCodexSubagents(libJson, codexAgentsDir, subagentEntries);

  const libraryChanged = !prevLibState.exists || !isLibrarySemanticallyEqual(prevLibJson, libJson);
  if (libraryChanged) { await atomicWrite(libJsonPath, JSON.stringify(libJson, null, 2)); console.log(`[Deploy] 已更新 Magpie library.json: ${libJsonPath}`); }
  const codexHooksPath = path.join(HOME, '.codex', 'hooks.json');
  const missingAgents = subagentEntries.some(({ name }) => !isExistingFile(path.join(codexAgentsDir, `${name}.toml`)));
  const [hasCodexAgentsMd, hasCodexHooks] = await Promise.all([
    pathExists(path.join(HOME, '.codex', 'AGENTS.md')),
    pathExists(codexHooksPath),
  ]);
  const shouldSync = options.force || libraryChanged || magpieFilesChanged || missingAgents || (Boolean(libJson.applied?.codex?.instructions) && !hasCodexAgentsMd) || (Boolean(libJson.applied?.codex?.hooks?.length) && !hasCodexHooks);
  const pendingSync = path.join(CONTROL_ROOT, 'runtime', 'library-sync.pending');
  if (shouldSync || await pathExists(pendingSync)) {
    await writeUtf8(pendingSync, 'sync\n');
    runMagpieSync(magpieExe, { preserveClaudeMd: true });
    await fsp.unlink(pendingSync);
  } else console.log('[skip] Magpie library 无变更，跳过 sync');
  const retiredCodexRemoved = (await Promise.all(
    RETIRED_SUBAGENTS.flatMap((name) => [
      removePathIfPresent(path.join(codexAgentsDir, `${name}.toml`)),
      removePathIfPresent(path.join(codexAgentsDir, `${name}.md`)),
    ]),
  )).some(Boolean);
  const modelsChanged = await restoreMissingCodexAgentModels(codexAgentsDir, subagentEntries);
  if (shouldSync || modelsChanged || retiredCodexRemoved) {
    const postLib = (await pathExists(libJsonPath)) ? JSON.parse(await readUtf8(libJsonPath)) : structuredClone(libJson);
    if (await reconcileAppliedCodexSubagents(postLib, codexAgentsDir, subagentEntries)) await atomicWrite(libJsonPath, JSON.stringify(postLib, null, 2));
  }
  ensureCodexHooksMatcher(codexHooksPath);
  await ensureCodexShellEnvConcurrency(codexConfigPath);

  const geminiConfigDir = path.join(HOME, '.gemini', 'config');
  const geminiSkillsReady = deploySkills(path.join(geminiConfigDir, 'skills'));
  await Promise.all([
    geminiSkillsReady,
    options.withDailySidecar ? readUtf8(path.join(KIT_ROOT, 'assets', DAILY_REFORM_SIDECAR)).then((raw) => writeUtf8IfChanged(path.join(geminiConfigDir, DAILY_REFORM_SIDECAR), JSON.stringify(renderDailyReformSidecar(raw), null, 2))) : Promise.resolve(),
    writeUtf8IfChanged(path.join(geminiConfigDir, 'GEMINI.md'), `${globalInstr.trim()}\n\n${redlinesBody.trim()}\n`),
    deployGeminiHooks(path.join(geminiConfigDir, 'hooks.json')),
    Promise.all(SKILL_NAMES.map(async (name) => {
      const target = path.join(HOME, '.codex', 'skills', name), entry = await fsp.lstat(target).catch(() => null);
      if (entry?.isSymbolicLink()) { await geminiSkillsReady; if (await pathExists(path.join(target, 'SKILL.md'))) return; }
      await replaceDirectory(path.join(KIT_ROOT, 'assets', 'skills', name), target);
    })),
    cleanupLegacyClaudeArtifacts(HOME, [...subagentEntries.map((e) => e.name), ...RETIRED_SUBAGENTS], path.join(snapshotDir, 'claude-managed')),
  ]);
  if (!options.skipRg && process.env.GEMPIE_SKIP_RG !== '1') {
    await ensureRipgrep({ controlRoot: CONTROL_ROOT, homeDir: HOME, env: process.env, warn: console.log });
  }
}

async function atomicWrite(file, text) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeUtf8(temporary, text);
    await fsp.rename(temporary, file);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

async function readGeminiHooks(file) {
  if (!await statOptional(file)) return {};
  try {
    const parsed = JSON.parse(await readUtf8(file));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (error) { throw new Error(`读取 hooks.json 失败 ${file}`, { cause: error }); }
  throw new Error(`hooks.json 根节点必须为对象 ${file}`);
}

async function deployGeminiHooks(hooksJsonPath) {
  const existing = await readGeminiHooks(hooksJsonPath);
  delete existing['harness-after-tool'];
  await writeUtf8IfChanged(hooksJsonPath, JSON.stringify({
    ...existing,
    'harness-session-start': { enabled: true, SessionStart: [{ type: 'command', command: buildHookCommand('session-start.js'), timeout: 10 }] },
    'harness-before-tool': { enabled: true, PreToolUse: [{ matcher: 'run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content', hooks: [{ type: 'command', command: buildHookCommand('before-tool-guard.js'), timeout: 10 }] }] },
  }, null, 2));
}

export function ensureCodexHooksMatcher(hooksJsonPath, controlRoot = CONTROL_ROOT) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const matcher = '^(shell|exec_command|write_stdin|apply_patch|edit_file|write_file|Bash|Write|Edit|MultiEdit|run_command|replace_file_content|multi_replace_file_content)$';
  let changed = false;
  const patchAndDedupe = (container, key, requireMatcher) => {
    if (!container || typeof container !== 'object' || !Array.isArray(container[key])) return;
    const expected = path.resolve(controlRoot, 'hooks', key === 'PreToolUse' ? 'before-tool-guard.js' : 'session-start.js');
    const isOwned = (e) => {
      if (e?.hooks?.length !== 1 || e.hooks[0]?.type !== 'command') return false;
      const m = /^node\s+"([^"]+)"(?:\s+--cli)?$/i.exec(e.hooks[0].command || '');
      if (!m) return false;
      const actual = path.resolve(m[1]);
      return process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
    };
    const isLegacyOwned = (e) => {
      if (e?.hooks?.length !== 1 || e.hooks[0]?.type !== 'command') return false;
      const m = /^node\s+"([^"]+)"(?:\s+--cli)?$/i.exec(e.hooks[0].command || '');
      if (!m) return false;
      const p = path.resolve(m[1]);
      return p.toLowerCase() !== expected.toLowerCase() &&
        /[\\/]\.magpie-harness[\\/]hooks[\\/](?:session-start|before-tool(?:-guard)?|after-tool-check)\.js$/i.test(p);
    };
    const deduped = [], seen = new Set();
    let mod = false;
    for (const orig of container[key]) {
      if (isLegacyOwned(orig)) { mod = true; continue; }
      if (!isOwned(orig)) { deduped.push(orig); continue; }
      const entry = requireMatcher && !orig.matcher?.trim() ? (mod = true, { ...orig, matcher }) : orig;
      const sig = JSON.stringify(canonicalizeJson(entry));
      if (seen.has(sig)) { mod = true; continue; }
      seen.add(sig); deduped.push(entry);
    }
    if (mod || deduped.length !== container[key].length) { container[key] = deduped; changed = true; }
  };
  if (parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks)) { patchAndDedupe(parsed.hooks, 'PreToolUse', true); patchAndDedupe(parsed.hooks, 'SessionStart', false); }
  patchAndDedupe(parsed, 'PreToolUse', true); patchAndDedupe(parsed, 'SessionStart', false);
  if (changed) fs.writeFileSync(hooksJsonPath, JSON.stringify(parsed, null, 2));
  return changed;
}

export function validateDailySidecarGrants(sidecarObj) {
  const g = sidecarObj?.agent_permissions?.access_grants;
  return Array.isArray(g) && g.length === 5 && new Set(g).size === 5 && g.every((s) => typeof s === 'string' && /^(command|read_file|write_file)\(.+\)$/.test(s)) &&
    g.some((s) => s.startsWith('command(')) && g.filter((s) => s.startsWith('read_file(')).length === 3 && g.some((s) => s.startsWith('write_file('));
}

async function runRestore(magpieExe, magpieDir) {
  const validated = await validateSnapshot(magpieDir);
  const deployed = await statOptional(deploymentRecord) ? JSON.parse(await readUtf8(deploymentRecord)) : null;
  let restored = null;
  if (!deployed && await statOptional(restoredRecord)) {
    restored = JSON.parse(await readUtf8(restoredRecord));
    const isRestoredSkip = restored?.status === 'restored' || (restored && typeof restored === 'object' && !('status' in restored));
    if (isRestoredSkip) {
      console.log('[Restore] 当前部署已还原，跳过重复操作');
      return;
    }
  }
  const items = [];
  const conflicts = [];
  for (const item of validated) {
    if (deployed && !Object.hasOwn(deployed, item.id)) {
      if (item.id === 'gemini-sidecar-daily-reform' || OPTIONAL_NEW_SUBAGENT_IDS.has(item.id)) continue;
      throw new Error(`部署记录缺少 ${item.id}`);
    }
    if (!deployed && restored?.status === 'deploying' && item.id === 'gemini-sidecar-daily-reform' && !restored.managed_sidecar) {
      continue;
    }
    if (deployed) {
      const digest = await currentDigest(item.src);
      if (digest === (item.digest ?? null) && (!item.existed || item.digest)) continue;
      if (digest && digest !== deployed[item.id]) conflicts.push(item.src);
    }
    items.push(item);
  }
  const claudeDir = path.join(snapshotRoot, 'claude-managed');
  if (await statOptional(claudeDir)) {
    const activeAgentFiles = fs.readdirSync(path.join(KIT_ROOT, 'assets', 'subagents')).filter((name) => name.endsWith('.md'));
    const allAgentFiles = [...new Set([...activeAgentFiles, ...RETIRED_SUBAGENTS.map((name) => `${name}.md`)])];
    const files = ['settings.json', 'rules/harness-redlines.md', ...SKILL_NAMES.map((name) => `skills/${name}`),
      ...allAgentFiles.map((name) => `agents/${name}`)];
    for (const file of files) {
      const backup = path.join(claudeDir, file);
      const backupEntry = await statOptional(backup);
      if (!backupEntry) continue;
      const src = path.join(HOME, '.claude', file);
      const digest = await currentDigest(src);
      if (digest === await fingerprint(backup, backupEntry)) continue;
      if (file === 'settings.json') {
        let backupSettings;
        try {
          backupSettings = JSON.parse(await readUtf8(backup));
        } catch (error) {
          throw new Error(`备份校验失败 ${backup}`, { cause: error });
        }
        const cleaned = cleanedClaudeSettings(backupSettings);
        if (digest && (cleaned === undefined || digest !== sha256(cleaned))) conflicts.push(src);
      } else if (digest && !backupEntry.isDirectory()) {
        conflicts.push(src);
      }
      items.push({ src, type: backupEntry.isDirectory() ? 'dir' : 'file', existed: true, backupRel: `claude-managed/${file}` });
    }
  }
  if (conflicts.length) throw new Error(`以下受管项在部署后发生变化，请先保留并合并修改，再恢复部署版本后重试\n${conflicts.join('\n')}`);
  const staged = [];
  const transaction = randomUUID();
  try {
    for (const item of items) {
      const current = await statOptional(item.src);
      if (!current && !item.existed) continue;
      if (current?.isDirectory() && item.type !== 'dir') throw new Error(`恢复目标类型冲突 ${item.src}`);
      const change = { ...item, current, temp: `${item.src}.${transaction}.tmp`, previous: `${item.src}.${transaction}.previous` };
      staged.push(change);
      if (item.existed) {
        await ensureDir(path.dirname(item.src));
        await fsp.cp(path.join(snapshotRoot, item.backupRel), change.temp, SNAPSHOT_COPY_OPTIONS);
      }
    }
    for (const change of staged) {
      if (change.current) await fsp.rename(change.src, change.previous);
      change.started = true;
      if (change.existed) await fsp.rename(change.temp, change.src);
    }
    runMagpieSync(magpieExe, { preserveClaudeMd: true });
  } catch (error) {
    const failures = [];
    for (const change of staged.reverse()) {
      try {
        if (change.started) {
          await removePathIfPresent(change.src);
          if (change.current) await fsp.rename(change.previous, change.src);
        }
        await removePathIfPresent(change.temp);
      } catch (failure) { failures.push(failure); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], `还原回滚未完成，请保留 ${transaction}.previous 文件`);
    throw error;
  }
  for (const change of staged) if (change.current) await removePathIfPresent(change.previous);
  if (deployed) {
    await atomicWrite(restoredRecord, JSON.stringify({
      status: 'restored',
      managed_sidecar: Object.hasOwn(deployed, 'gemini-sidecar-daily-reform'),
    }, null, 2));
    await removePathIfPresent(deploymentRecord);
  } else if (restored?.status === 'deploying') {
    await atomicWrite(restoredRecord, JSON.stringify({
      status: 'restored',
      managed_sidecar: Boolean(restored.managed_sidecar),
    }, null, 2));
  }
  console.log('[Restore] 已还原快照中的受管项');
}

async function main() {
  const { mode, force, withDailySidecar, skipRg } = parseArgs(process.argv);
  const magpieExe = findMagpieExe(), magpieDir = getMagpieDataDir(magpieExe);
  if (!magpieExe && mode !== 'backup') throw new Error('未找到 Magpie 同步程序。');
  if (!['backup', 'deploy', 'restore'].includes(mode)) throw new Error(`未知模式: ${mode}`);
  await ensureDir(CONTROL_ROOT);
  const lock = path.join(CONTROL_ROOT, 'config.lock');
  const handle = await fsp.open(lock, 'wx').catch((error) => {
    if (error.code === 'EEXIST') throw new Error(`配置操作已锁定 ${lock}，请确认其他进程状态`);
    throw error;
  });
  try {
    await handle.writeFile(String(process.pid));
    if (mode === 'backup') await runBackup(magpieExe, magpieDir);
    else if (mode === 'deploy') await runDeploy(magpieExe, magpieDir, { force, withDailySidecar, skipRg });
    else await runRestore(magpieExe, magpieDir);
  } finally {
    await handle.close();
    await fsp.unlink(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) main().catch((e) => { console.error(e); process.exitCode = 1; });

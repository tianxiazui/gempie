import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { KIT_ROOT, makeTempDir, rmTempDir, runNode, writeFile } from './helpers/fixture.mjs';
import {
  GITHUB_RIPGREP_ASSETS,
  NPM_RIPGREP_PACKAGES,
  RG_EXE_NAME,
  ensureRipgrep,
  extractRgFromTgz,
  extractRgFromZip,
  findLocalBundledRipgrep,
  verifySha256,
  verifySriIntegrity,
} from '../scripts/ripgrep-provisioner.mjs';
import { buildChildEnvWithManagedBin, findRipgrepBinary, hasRipgrepInstalled } from '../scripts/worker-runtime.mjs';

function buildTarGz(entries) {
  const blocks = [];
  for (const { name, content } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(name, 'utf8').copy(hdr, 0, 0, 100);
    Buffer.from('0000755\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    Buffer.from(data.length.toString(8).padStart(11, '0') + '\0', 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    Buffer.from('        ', 'ascii').copy(hdr, 148);
    hdr[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(hdr, 148);
    blocks.push(hdr);
    if (data.length > 0) {
      const pad = (512 - (data.length % 512)) % 512;
      blocks.push(data, Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function buildZip(entries, { deflate = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const payload = deflate ? zlib.deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function findRealHostRg() {
  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'orca'),
  ];
  for (const r of roots) {
    if (!r || !fs.existsSync(r)) continue;
    const stack = [r];
    while (stack.length) {
      const cur = stack.pop();
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const p = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile() && e.name.toLowerCase() === RG_EXE_NAME.toLowerCase()) return p;
      }
    }
  }
  return null;
}

test('extractRgFromTgz 与 extractRgFromZip 正确提取目标二进制并校验摘要', () => {
  const payload = Buffer.from('FAKE_RG_BINARY_PAYLOAD');
  const tgz = buildTarGz([
    { name: 'package/README.md', content: 'hi' },
    { name: `package/bin/${RG_EXE_NAME}`, content: payload },
  ]);
  assert.deepEqual(extractRgFromTgz(tgz), payload);
  assert.throws(() => extractRgFromTgz(buildTarGz([{ name: 'package/README.md', content: 'hi' }])), /未找到/);

  for (const deflate of [false, true]) {
    const zip = buildZip([
      { name: 'ripgrep-16.0.0/README.md', content: 'doc' },
      { name: `ripgrep-16.0.0/${RG_EXE_NAME}`, content: payload },
    ], { deflate });
    assert.deepEqual(extractRgFromZip(zip), payload);
  }
  assert.throws(() => extractRgFromZip(Buffer.from('not-a-zip')), /缺少 EOCD/);

  const sri = 'sha512-' + crypto.createHash('sha512').update(payload).digest('base64');
  assert.equal(verifySriIntegrity(payload, sri), true);
  assert.throws(() => verifySriIntegrity(Buffer.from('tampered'), sri), /完整性校验失败/);

  const hex = crypto.createHash('sha256').update(payload).digest('hex');
  assert.equal(verifySha256(payload, hex), true);
  assert.throws(() => verifySha256(Buffer.from('tampered'), hex), /SHA-256 校验失败/);
});

test('分级安装优先级：本地 IDE 复用 -> npm 首选 -> GitHub 兜底 -> 离线告警降级', async (context) => {
  const root = makeTempDir('gempie-rg-tier-');
  context.after(() => rmTempDir(root));
  const okVerify = (p) => (fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('VALID_RG') ? { ok: true, version: 'ripgrep 16.0.0' } : { ok: false, version: '' });
  const fakePayload = Buffer.from('VALID_RG_BINARY');

  // 1. 本地 IDE 复用
  const ideDir = path.join(root, 'ide', 'resources', 'ripgrep', 'bin');
  const control1 = path.join(root, 'ctrl1');
  writeFile(path.join(ideDir, RG_EXE_NAME), fakePayload);
  const localRes = await ensureRipgrep({
    controlRoot: control1,
    env: { PATH: '' },
    searchRoots: [path.join(root, 'ide')],
    skipUserPath: true,
    verify: okVerify,
    log: () => {},
    warn: () => {},
  });
  assert.equal(localRes.ok, true);
  assert.equal(localRes.source, 'local-ide');
  assert.equal(fs.existsSync(path.join(control1, 'bin', RG_EXE_NAME)), true);

  // 2. 再次运行直接命中 managed-bin
  const reused = await ensureRipgrep({
    controlRoot: control1,
    env: { PATH: '' },
    searchRoots: [],
    skipUserPath: true,
    verify: okVerify,
    log: () => {},
    warn: () => {},
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.source, 'managed-bin');

  // 3. npm 源优先 + npm 失败自动回退 GitHub 兜底
  const tgz = buildTarGz([{ name: `package/bin/${RG_EXE_NAME}`, content: fakePayload }]);
  const zip = buildZip([{ name: `ripgrep/${RG_EXE_NAME}`, content: fakePayload }], { deflate: true });
  const tgzSri = 'sha512-' + crypto.createHash('sha512').update(tgz).digest('base64');
  const zipSha = crypto.createHash('sha256').update(zip).digest('hex');

  const key = `${process.platform}-${process.arch}`;
  const origNpm = NPM_RIPGREP_PACKAGES[key];
  const origGh = GITHUB_RIPGREP_ASSETS[key];
  let failNpm = false;
  let tamperZip = false;
  const server = http.createServer((req, res) => {
    if (req.url.includes('.tgz')) {
      if (failNpm) { res.writeHead(503); res.end('down'); return; }
      res.writeHead(200); res.end(tgz); return;
    }
    if (req.url.includes('.zip')) {
      res.writeHead(200);
      res.end(tamperZip ? Buffer.from('corrupt') : zip);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  context.after(() => {
    server.close();
    if (origNpm) NPM_RIPGREP_PACKAGES[key] = origNpm;
    if (origGh) GITHUB_RIPGREP_ASSETS[key] = origGh;
  });

  NPM_RIPGREP_PACKAGES[key] = { pkg: '@vscode/ripgrep-test', shortName: 'ripgrep-test', version: '1.18.0', integrity: tgzSri };
  GITHUB_RIPGREP_ASSETS[key] = { file: 'ripgrep-test.zip', sha256: zipSha, format: 'zip' };

  const control2 = path.join(root, 'ctrl2');
  const npmRes = await ensureRipgrep({
    controlRoot: control2,
    env: { PATH: '', GEMPIE_NPM_REGISTRY: baseUrl, GEMPIE_RG_GITHUB_BASE: baseUrl },
    skipLocalScan: true,
    skipUserPath: true,
    verify: okVerify,
    log: () => {},
    warn: () => {},
  });
  assert.equal(npmRes.ok, true);
  assert.equal(npmRes.source, 'npm');

  failNpm = true;
  const control3 = path.join(root, 'ctrl3');
  const ghRes = await ensureRipgrep({
    controlRoot: control3,
    env: { PATH: '', GEMPIE_NPM_REGISTRY: baseUrl, GEMPIE_RG_GITHUB_BASE: baseUrl },
    skipLocalScan: true,
    skipUserPath: true,
    verify: okVerify,
    log: () => {},
    warn: () => {},
  });
  assert.equal(ghRes.ok, true);
  assert.equal(ghRes.source, 'github');

  // 4. GitHub 摘要篡改时拒绝落地并告警降级
  tamperZip = true;
  const warnings = [];
  const control4 = path.join(root, 'ctrl4');
  const failRes = await ensureRipgrep({
    controlRoot: control4,
    env: { PATH: '', GEMPIE_NPM_REGISTRY: baseUrl, GEMPIE_RG_GITHUB_BASE: baseUrl },
    skipLocalScan: true,
    skipUserPath: true,
    verify: okVerify,
    log: () => {},
    warn: (m) => warnings.push(m),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.source, 'none');
  assert.equal(fs.existsSync(path.join(control4, 'bin', RG_EXE_NAME)), false);
  assert.match(warnings.join('\n'), /SHA-256 校验失败/);
});

test('runtime 识别托管 bin、无重复注入 Path 并在缺失 rg 时自动注入降级提示', (context) => {
  const root = makeTempDir('gempie-rg-runtime-');
  context.after(() => rmTempDir(root));
  const control = path.join(root, 'control');
  const binDir = path.join(control, 'bin');
  const emptyBin = path.join(control, 'bin', RG_EXE_NAME);
  writeFile(emptyBin, 'stub');

  const envWithPath = { Path: 'C:\\Windows\\System32' };
  const injected = buildChildEnvWithManagedBin(envWithPath, control);
  assert.equal(Object.keys(injected).filter((k) => k.toLowerCase() === 'path').length, 1);
  assert.ok(injected.Path.startsWith(binDir + path.delimiter));

  assert.equal(findRipgrepBinary({ noCache: true, controlRoot: control }), emptyBin);
  assert.equal(hasRipgrepInstalled({ noCache: true, controlRoot: control }), true);

  // 验证 codex-worker.mjs 在无 rg 时向非 --raw-spec 任务注入提示
  const codexHome = path.join(root, 'codex');
  const spec = path.join(root, 'spec.md');
  writeFile(spec, '## Scope\n- `a.js`');
  writeFile(path.join(codexHome, 'agents', 'file-searcher.toml'), 'model = "luna"\ndeveloper_instructions = "探查正文"\n');
  const dryNoRg = runNode(path.join(KIT_ROOT, 'scripts', 'codex-worker.mjs'), ['research', '--work-dir', root, '--spec-file', spec, '--dry-run'], {
    env: { GEMPIE_HOME: path.join(root, 'no-rg-ctrl'), CODEX_HOME: codexHome, PATH: path.dirname(process.execPath), Path: path.dirname(process.execPath) },
  });
  assert.equal(dryNoRg.status, 0, dryNoRg.stderr);
  assert.match(JSON.parse(dryNoRg.stdout).workers[0].prompt_input, /未安装 rg.*git grep/);

  const dryWithRg = runNode(path.join(KIT_ROOT, 'scripts', 'codex-worker.mjs'), ['research', '--work-dir', root, '--spec-file', spec, '--dry-run'], {
    env: { GEMPIE_HOME: control, CODEX_HOME: codexHome, PATH: path.dirname(process.execPath), Path: path.dirname(process.execPath) },
  });
  assert.equal(dryWithRg.status, 0, dryWithRg.stderr);
  assert.doesNotMatch(JSON.parse(dryWithRg.stdout).workers[0].prompt_input, /未安装 rg/);
});

test('若本机存在真实 rg.exe，findLocalBundledRipgrep 能真实检索并验证版本', (context) => {
  const hostRg = findRealHostRg();
  if (!hostRg) return;
  const root = makeTempDir('gempie-rg-real-');
  context.after(() => rmTempDir(root));
  const mirror = path.join(root, 'Microsoft VS Code', 'bin', RG_EXE_NAME);
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  fs.copyFileSync(hostRg, mirror);
  return findLocalBundledRipgrep({ searchRoots: [path.join(root, 'Microsoft VS Code')] }).then((found) => {
    assert.ok(found);
    assert.equal(found.path, mirror);
    assert.match(found.version, /^ripgrep\s+\d+\.\d+/i);
  });
});

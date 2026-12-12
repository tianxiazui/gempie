import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';

export const RG_EXE_NAME = process.platform === 'win32' ? 'rg.exe' : 'rg';
export const NPM_RIPGREP_VERSION = '1.18.0';
export const GITHUB_RIPGREP_VERSION = '16.0.0';

export const NPM_RIPGREP_PACKAGES = {
  'win32-x64': {
    pkg: '@vscode/ripgrep-win32-x64',
    shortName: 'ripgrep-win32-x64',
    version: NPM_RIPGREP_VERSION,
    integrity: 'sha512-KNPvtElldqILHdnAetujPaowkNbpqJy3ssIGGN6F6Kve9Qi+nNLI2DN01O83JjCEVQbCzl8Ov3QZ9Eov3BR8Dg==',
  },
  'win32-arm64': {
    pkg: '@vscode/ripgrep-win32-arm64',
    shortName: 'ripgrep-win32-arm64',
    version: NPM_RIPGREP_VERSION,
    integrity: 'sha512-vfTIjq1OHnzUjxZcHVQAMbnggp8dpGf+0QKFOZHwWPqFwXxQC8eCWM+5NUdoJ6yrElCeMzoUTXoK/LdZaniB+Q==',
  },
  'win32-ia32': {
    pkg: '@vscode/ripgrep-win32-ia32',
    shortName: 'ripgrep-win32-ia32',
    version: NPM_RIPGREP_VERSION,
    integrity: 'sha512-//rfAE+BOw5AC2EMmepmiE36jUuevtQYNQqqlw1s3m9FlRxjxEut97RkRPHAu9BG4mSojatZx+kXZXNdyI9caQ==',
  },
  'darwin-x64': { pkg: '@vscode/ripgrep-darwin-x64', shortName: 'ripgrep-darwin-x64', version: NPM_RIPGREP_VERSION },
  'darwin-arm64': { pkg: '@vscode/ripgrep-darwin-arm64', shortName: 'ripgrep-darwin-arm64', version: NPM_RIPGREP_VERSION },
  'linux-x64': { pkg: '@vscode/ripgrep-linux-x64', shortName: 'ripgrep-linux-x64', version: NPM_RIPGREP_VERSION },
  'linux-arm64': { pkg: '@vscode/ripgrep-linux-arm64', shortName: 'ripgrep-linux-arm64', version: NPM_RIPGREP_VERSION },
};

export const GITHUB_RIPGREP_ASSETS = {
  'win32-x64': {
    file: `ripgrep-${GITHUB_RIPGREP_VERSION}-x86_64-pc-windows-msvc.zip`,
    sha256: 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931',
    format: 'zip',
  },
  'win32-arm64': {
    file: `ripgrep-${GITHUB_RIPGREP_VERSION}-aarch64-pc-windows-msvc.zip`,
    sha256: '3302ede09745d33ca2b287bf3c6434c54cb35c3b408a7d3a265939961add5a1a',
    format: 'zip',
  },
  'win32-ia32': {
    file: `ripgrep-${GITHUB_RIPGREP_VERSION}-i686-pc-windows-msvc.zip`,
    sha256: '13516d80b8851949e5929b27accfa07b5df2228791f93f8422a6c7a25b7b2980',
    format: 'zip',
  },
};

const SKIP_SCAN_DIRS = new Set([
  '.git', 'Cache', 'GPUCache', 'Code Cache', 'CachedData', 'Local Storage',
  'Session Storage', 'IndexedDB', 'logs', 'User', 'locales', 'dictionaries',
]);

function readPathEnv(env = process.env) {
  for (const key of Object.keys(env || {})) {
    if (key.toLowerCase() === 'path') return String(env[key] || '');
  }
  return '';
}

function findExeInEnvPath(cmdName, env = process.env) {
  const pathVal = readPathEnv(env);
  if (!pathVal) return null;
  const dirs = pathVal.split(path.delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const suffixes = ext ? [ext.toLowerCase(), ext] : [''];
      for (const s of suffixes) {
        const candidate = path.join(dir, cmdName + s);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {}
      }
    }
  }
  return null;
}

export function verifyRipgrepBinary(binPath) {
  try {
    const out = execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    const firstLine = String(out || '').split(/\r?\n/)[0].trim();
    if (/^ripgrep\s+\d+\.\d+/i.test(firstLine)) {
      return { ok: true, version: firstLine };
    }
    return { ok: false, version: '' };
  } catch {
    return { ok: false, version: '' };
  }
}

export function verifySriIntegrity(buffer, integrity) {
  const raw = String(integrity || '').trim();
  const match = raw.match(/^(sha256|sha512)-([A-Za-z0-9+/=]+)$/i);
  if (!match) throw new Error(`不支持的完整性摘要格式: ${raw}`);
  const algo = match[1].toLowerCase();
  const actual = crypto.createHash(algo).update(buffer).digest('base64');
  if (actual !== match[2]) {
    throw new Error(`完整性校验失败 (${algo}): 期望 ${match[2]}，实际 ${actual}`);
  }
  return true;
}

export function verifySha256(buffer, expectedHex) {
  const expected = String(expectedHex || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error(`无效的 SHA-256 期望值: ${expectedHex}`);
  const actual = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 校验失败: 期望 ${expected}，实际 ${actual}`);
  }
  return true;
}

export function extractRgFromTgz(tgzBuffer, targetExeName = RG_EXE_NAME) {
  const tar = zlib.gunzipSync(tgzBuffer);
  const wanted = targetExeName.toLowerCase();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const hdr = tar.subarray(offset, offset + 512);
    if (hdr.every((b) => b === 0)) break;
    const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeStr = hdr.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr || '0', 8);
    const typeFlag = String.fromCharCode(hdr[156] || 0);
    offset += 512;
    if (!Number.isFinite(size) || size < 0 || offset + size > tar.length) {
      throw new Error('tar 条目尺寸异常，无法解析 tgz');
    }
    const baseName = fullName.split('/').pop() || '';
    const isFileEntry = typeFlag === '0' || typeFlag === '\0' || typeFlag === '';
    if (isFileEntry && size > 0 && baseName.toLowerCase() === wanted) {
      return Buffer.from(tar.subarray(offset, offset + size));
    }
    offset += Math.ceil(size / 512) * 512;
  }
  throw new Error(`tgz 压缩包内未找到 ${targetExeName}`);
}

export function extractRgFromZip(zipBuffer, targetExeName = RG_EXE_NAME) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOff = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) throw new Error('无效 ZIP 文件: 缺少 EOCD 记录');
  const entryCount = buf.readUInt16LE(eocdOff + 10);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);
  const wanted = targetExeName.toLowerCase();

  let ptr = cdOffset;
  for (let idx = 0; idx < entryCount; idx++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error('无效 ZIP Central Directory 记录');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOff = buf.readUInt32LE(ptr + 42);
    const entryName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    const baseName = entryName.split(/[\\/]/).pop() || '';
    if (baseName.toLowerCase() !== wanted) continue;

    if (localHeaderOff + 30 > buf.length || buf.readUInt32LE(localHeaderOff) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏: ${entryName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOff + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`ZIP 条目越界: ${entryName}`);
    const payload = buf.subarray(dataStart, dataEnd);
    if (method === 0) return Buffer.from(payload);
    if (method === 8) return zlib.inflateRawSync(payload);
    throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${entryName}`);
  }
  throw new Error(`zip 压缩包内未找到 ${targetExeName}`);
}

export function downloadBuffer(url, { timeoutMs = 30000, maxRedirects = 5, maxBytes = 64 * 1024 * 1024 } = {}) {
  const fetchOnce = (targetUrl, redirectsLeft) => new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(new Error(`URL 无效: ${targetUrl}`, { cause: e })); }
    const client = parsed.protocol === 'http:' ? http : parsed.protocol === 'https:' ? https : null;
    if (!client) return reject(new Error(`不支持的协议: ${parsed.protocol}`));

    const req = client.get(parsed, { headers: { 'User-Agent': 'Gempie-Installer' } }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error(`下载重定向次数超限: ${targetUrl}`));
        const nextUrl = new URL(res.headers.location, parsed).toString();
        return resolve(fetchOnce(nextUrl, redirectsLeft - 1));
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${status} 下载失败: ${targetUrl}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new Error(`下载体积超过上限 (${maxBytes} bytes): ${targetUrl}`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`下载超时 (${timeoutMs}ms): ${targetUrl}`));
    });
    req.on('error', reject);
  });

  return fetchOnce(url, maxRedirects);
}

export async function findLocalBundledRipgrep({
  env = process.env,
  homeDir = os.homedir(),
  searchRoots,
  maxDepth = 7,
  targetExeName = RG_EXE_NAME,
  verify = verifyRipgrepBinary,
} = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const defaultRoots = process.platform === 'win32'
    ? [
        path.join(localAppData, 'Programs', 'Microsoft VS Code'),
        path.join(localAppData, 'Programs', 'cursor'),
        path.join(localAppData, 'Programs', 'Windsurf'),
        path.join(localAppData, 'Programs', 'Antigravity'),
        path.join(localAppData, 'Programs', 'orca'),
        path.join(programFiles, 'Microsoft VS Code'),
        path.join(programFiles, 'Antigravity'),
      ]
    : [];
  const roots = (Array.isArray(searchRoots) ? searchRoots : defaultRoots).filter(Boolean);
  const wanted = targetExeName.toLowerCase();
  const candidates = [];

  const walk = async (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_SCAN_DIRS.has(entry.name)) await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase() === wanted) {
        const st = await fsp.stat(full).catch(() => null);
        if (st && st.size > 0) candidates.push({ path: full, mtimeMs: st.mtimeMs });
      }
    }
  };

  for (const root of roots) {
    const st = await fsp.lstat(root).catch(() => null);
    if (st?.isDirectory()) await walk(root, 0);
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const cand of candidates) {
    const res = verify(cand.path);
    if (res?.ok) return { path: cand.path, version: res.version || '' };
  }
  return null;
}

export function ensureUserPathContains(binDir, { env = process.env, platform = process.platform, skip = false } = {}) {
  if (skip || env.GEMPIE_SKIP_USER_PATH === '1' || platform !== 'win32') {
    return { updated: false, skipped: true };
  }
  const absDir = path.resolve(binDir);
  const psScript = [
    "$target = [System.IO.Path]::GetFullPath($env:GEMPIE_ADD_PATH).TrimEnd('\\')",
    "$raw = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "$parts = @()",
    "if ($raw) { $parts = $raw -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } }",
    "$exists = $false",
    "foreach ($p in $parts) {",
    "  try {",
    "    $norm = [System.IO.Path]::GetFullPath($p.Trim('\"')).TrimEnd('\\')",
    "    if ($norm.Equals($target, [System.StringComparison]::OrdinalIgnoreCase)) { $exists = $true; break }",
    "  } catch {}",
    "}",
    "if ($exists) { Write-Output 'EXISTS'; exit 0 }",
    "$next = (@($parts) + @($target)) -join ';'",
    "[Environment]::SetEnvironmentVariable('Path', $next, 'User')",
    "Write-Output 'UPDATED'",
  ].join('\n');

  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    env: { ...env, GEMPIE_ADD_PATH: absDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
    windowsHide: true,
  });
  return { updated: String(out || '').trim() === 'UPDATED', skipped: false };
}

async function installBinaryAtomic(binPath, payloadBuffer, verify) {
  await fsp.mkdir(path.dirname(binPath), { recursive: true });
  const tmpPath = `${binPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmpPath, payloadBuffer);
    if (process.platform !== 'win32') await fsp.chmod(tmpPath, 0o755);
    const check = verify(tmpPath);
    if (!check?.ok) throw new Error('写入的二进制未通过 rg --version 校验');
    await fsp.rename(tmpPath, binPath);
    return check.version || '';
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

export async function ensureRipgrep(options = {}) {
  const {
    controlRoot = path.join(os.homedir(), '.gempie'),
    env = process.env,
    homeDir = os.homedir(),
    platform = process.platform,
    arch = process.arch,
    searchRoots,
    skipLocalScan = false,
    skipDownload = false,
    skipUserPath = false,
    timeoutMs = 30000,
    verify = verifyRipgrepBinary,
    log = console.log,
    warn = console.warn,
  } = options;

  const exeName = platform === 'win32' ? 'rg.exe' : 'rg';
  const binDir = path.join(path.resolve(controlRoot), 'bin');
  const managedBin = path.join(binDir, exeName);
  const attempts = [];
  const trySyncPath = () => {
    try {
      ensureUserPathContains(binDir, { env, platform, skip: skipUserPath });
    } catch (e) {
      warn(`[Warn] 写入用户 PATH 失败: ${e.message}`);
    }
  };

  // 第 1 级：检查当前 PATH 与已托管的 ~/.gempie/bin
  const pathHit = findExeInEnvPath('rg', env);
  if (pathHit) {
    const check = verify(pathHit);
    if (check?.ok) {
      attempts.push({ source: 'path', ok: true, binPath: pathHit });
      log(`[Deploy] 已检测到系统 ripgrep: ${pathHit} (${check.version})`);
      return { ok: true, source: 'path', binPath: pathHit, version: check.version || '', installed: false, attempts };
    }
    attempts.push({ source: 'path', ok: false, error: `不可执行: ${pathHit}` });
  }

  try {
    if (fs.existsSync(managedBin) && fs.statSync(managedBin).isFile()) {
      const check = verify(managedBin);
      if (check?.ok) {
        trySyncPath();
        attempts.push({ source: 'managed-bin', ok: true, binPath: managedBin });
        log(`[Deploy] 已复用托管 ripgrep: ${managedBin} (${check.version})`);
        return { ok: true, source: 'managed-bin', binPath: managedBin, version: check.version || '', installed: false, attempts };
      }
      attempts.push({ source: 'managed-bin', ok: false, error: `已有文件校验失败: ${managedBin}` });
    }
  } catch (e) {
    attempts.push({ source: 'managed-bin', ok: false, error: e.message });
  }

  // 第 2 级：零下载复用本机 IDE 内置 rg
  if (!skipLocalScan && env.GEMPIE_RG_SKIP_LOCAL !== '1') {
    try {
      const localHit = await findLocalBundledRipgrep({ env, homeDir, searchRoots, targetExeName: exeName, verify });
      if (localHit) {
        const bytes = await fsp.readFile(localHit.path);
        const version = await installBinaryAtomic(managedBin, bytes, verify);
        trySyncPath();
        attempts.push({ source: 'local-ide', ok: true, sourcePath: localHit.path });
        log(`[Deploy] 已从本机目录复用 ripgrep: ${localHit.path} -> ${managedBin} (${version})`);
        return { ok: true, source: 'local-ide', sourcePath: localHit.path, binPath: managedBin, version, installed: true, attempts };
      }
      attempts.push({ source: 'local-ide', ok: false, error: '未在本机 IDE 目录发现可用 rg' });
    } catch (e) {
      attempts.push({ source: 'local-ide', ok: false, error: e.message });
    }
  }

  // 第 3 级：远端下载（自定义 URL -> npm @vscode/ripgrep -> GitHub Official Release）
  if (!skipDownload) {
    const customUrl = String(env.GEMPIE_RG_URL || '').trim();
    if (customUrl) {
      try {
        const buf = await downloadBuffer(customUrl, { timeoutMs });
        if (env.GEMPIE_RG_SHA256) verifySha256(buf, env.GEMPIE_RG_SHA256);
        const isZip = /\.zip(?:[?#].*)?$/i.test(customUrl) || (buf[0] === 0x50 && buf[1] === 0x4b);
        const extracted = isZip ? extractRgFromZip(buf, exeName) : extractRgFromTgz(buf, exeName);
        const version = await installBinaryAtomic(managedBin, extracted, verify);
        trySyncPath();
        attempts.push({ source: 'custom-url', ok: true, url: customUrl });
        log(`[Deploy] 已从自定义地址安装 ripgrep: ${managedBin} (${version})`);
        return { ok: true, source: 'custom-url', binPath: managedBin, version, installed: true, attempts };
      } catch (e) {
        attempts.push({ source: 'custom-url', ok: false, error: e.message });
      }
    }

    const targetKey = `${platform}-${arch}`;
    const npmMeta = NPM_RIPGREP_PACKAGES[targetKey];
    if (npmMeta) {
      const registry = String(env.GEMPIE_NPM_REGISTRY || env.NPM_CONFIG_REGISTRY || env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/+$/, '');
      try {
        let tgzUrl = `${registry}/${npmMeta.pkg}/-/${npmMeta.shortName}-${npmMeta.version}.tgz`;
        let integrity = npmMeta.integrity || '';
        let tgzBuf;
        try {
          tgzBuf = await downloadBuffer(tgzUrl, { timeoutMs });
        } catch (err) {
          if (!String(err.message).includes('HTTP 404')) throw err;
          const metaBuf = await downloadBuffer(`${registry}/${encodeURIComponent(npmMeta.pkg)}/${npmMeta.version}`, { timeoutMs });
          const metaJson = JSON.parse(metaBuf.toString('utf8'));
          tgzUrl = metaJson?.dist?.tarball;
          if (!tgzUrl) throw new Error('npm 元数据缺少 dist.tarball');
          integrity = integrity || metaJson?.dist?.integrity || '';
          tgzBuf = await downloadBuffer(tgzUrl, { timeoutMs });
        }
        if (integrity) verifySriIntegrity(tgzBuf, integrity);
        const extracted = extractRgFromTgz(tgzBuf, exeName);
        const version = await installBinaryAtomic(managedBin, extracted, verify);
        trySyncPath();
        attempts.push({ source: 'npm', ok: true, url: tgzUrl });
        log(`[Deploy] 已通过 npm (${npmMeta.pkg}) 安装 ripgrep: ${managedBin} (${version})`);
        return { ok: true, source: 'npm', binPath: managedBin, version, installed: true, attempts };
      } catch (e) {
        attempts.push({ source: 'npm', ok: false, error: e.message });
      }
    } else {
      attempts.push({ source: 'npm', ok: false, error: `无匹配平台预设: ${targetKey}` });
    }

    const ghMeta = GITHUB_RIPGREP_ASSETS[targetKey];
    if (ghMeta) {
      const ghBase = String(env.GEMPIE_RG_GITHUB_BASE || `https://github.com/BurntSushi/ripgrep/releases/download/${GITHUB_RIPGREP_VERSION}`).replace(/\/+$/, '');
      const ghUrl = `${ghBase}/${ghMeta.file}`;
      try {
        const zipBuf = await downloadBuffer(ghUrl, { timeoutMs });
        verifySha256(zipBuf, ghMeta.sha256);
        const extracted = extractRgFromZip(zipBuf, exeName);
        const version = await installBinaryAtomic(managedBin, extracted, verify);
        trySyncPath();
        attempts.push({ source: 'github', ok: true, url: ghUrl });
        log(`[Deploy] 已通过 GitHub Release 安装 ripgrep: ${managedBin} (${version})`);
        return { ok: true, source: 'github', binPath: managedBin, version, installed: true, attempts };
      } catch (e) {
        attempts.push({ source: 'github', ok: false, error: e.message });
      }
    } else {
      attempts.push({ source: 'github', ok: false, error: `无匹配 GitHub 资产: ${targetKey}` });
    }
  }

  // 第 4 级：告警降级，不阻断部署
  const summary = attempts.map((a) => `${a.source}:${a.error || 'failed'}`).join('; ');
  warn(`[Warn] 未能自动获取 ripgrep (rg)，将继续完成 Gempie 部署；子代理将自动降级使用 git grep / Select-String。失败详情: ${summary}`);
  return { ok: false, source: 'none', binPath: null, version: '', installed: false, attempts };
}

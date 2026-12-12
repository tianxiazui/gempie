import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const KIT_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const CONTROL_ROOT = path.resolve(process.env.HARNESS_CONTROL_ROOT || path.join(KIT_ROOT));

export function makeTempDir(prefix = 'mhk-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmTempDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

export function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function runNode(scriptPath, args = [], { env = {}, cwd = KIT_ROOT, input = '' } = {}) {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd,
      env: { ...childEnv, ...env },
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

export function createMockCodexBin(dir, jsBody) {
  const jsFile = path.join(dir, 'mock-codex.mjs');
  writeFile(jsFile, jsBody);
  if (process.platform === 'win32') {
    const cmdFile = path.join(dir, 'mock-codex.cmd');
    writeFile(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
    return cmdFile;
  }
  const shFile = path.join(dir, 'mock-codex');
  writeFile(shFile, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`);
  fs.chmodSync(shFile, 0o755);
  return shFile;
}

export async function startMockResponsesServer({ delayMs = 25, fail429Count = 0 } = {}) {
  let inFlight = 0;
  let peakInFlight = 0;
  let totalRequests = 0;
  let remaining429 = fail429Count;
  const seenEfforts = [];
  const seenModels = [];

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/responses')) {
      res.writeHead(404); res.end('Not Found'); return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      totalRequests++;
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        const parsed = JSON.parse(body || '{}');
        seenModels.push(parsed.model);
        seenEfforts.push(parsed.reasoning?.effort || '');
        if (remaining429 > 0) {
          remaining429--;
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
          res.end(JSON.stringify({ error: { message: 'rate limited' } }));
          return;
        }
        await new Promise((r) => setTimeout(r, delayMs));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: `resp_${totalRequests}`,
          model: parsed.model,
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `OK:${parsed.model}:${parsed.reasoning?.effort}` }] }],
          usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 80 }, output_tokens: 24, output_tokens_details: { reasoning_tokens: 8 }, total_tokens: 144 },
        }));
      } finally {
        inFlight--;
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    getMetrics: () => ({ peakInFlight, totalRequests, seenEfforts, seenModels }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

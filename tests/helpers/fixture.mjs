import crypto from 'node:crypto';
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

export async function startLocalWsRpcServer(context, handler) {
  const server = http.createServer();
  const sockets = new Set();
  const sendText = (socket, obj) => {
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : payload.length < 65536
        ? Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
        : Buffer.from([0x81, 127, 0, 0, 0, 0, (payload.length >>> 24) & 0xff, (payload.length >>> 16) & 0xff, (payload.length >>> 8) & 0xff, payload.length & 0xff]);
    socket.write(Buffer.concat([header, payload]));
  };
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'));
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = Boolean(buf[1] & 0x80);
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const raw = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3];
        }
        buf = buf.subarray(offset + maskLen + len);
        if (opcode === 0x08) { socket.end(); return; }
        if (opcode !== 0x01) continue;
        handler(JSON.parse(raw.toString('utf8')), (obj) => sendText(socket, obj));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context?.after?.(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return {
    wsUrl: `ws://127.0.0.1:${server.address().port}`,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function createMockAppServerCodexBin(context, dir, onTurn) {
  const control = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const payload = JSON.parse(body || '{}');
      const result = await onTurn(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result || {}));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err?.message || String(err) } }));
    }
  });
  await new Promise((resolve) => control.listen(0, '127.0.0.1', resolve));
  context?.after?.(() => {
    control.closeAllConnections?.();
    control.close();
  });
  const controlUrl = `http://127.0.0.1:${control.address().port}`;
  const codexBin = createMockCodexBin(dir, `
    import crypto from 'node:crypto';
    import http from 'node:http';
    const listenIdx = process.argv.indexOf('--listen');
    if (!process.argv.includes('app-server') || listenIdx < 0) process.exit(1);
    const port = Number(new URL(process.argv[listenIdx + 1]).port);
    const threads = new Map();
    let seq = 1;
    const sendText = (socket, obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : payload.length < 65536
          ? Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
          : Buffer.from([0x81, 127, 0, 0, 0, 0, (payload.length >>> 24) & 0xff, (payload.length >>> 16) & 0xff, (payload.length >>> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    const srv = http.createServer();
    srv.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: ' + accept, '\\r\\n'].join('\\r\\n'));
      let buf = Buffer.alloc(0);
      socket.on('data', async (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = Boolean(buf[1] & 0x80);
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) return;
          const raw = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
          if (masked) { const mask = buf.subarray(offset, offset + 4); for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3]; }
          buf = buf.subarray(offset + maskLen + len);
          if (opcode === 0x08) { socket.end(); return; }
          if (opcode !== 0x01) continue;
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.method === 'initialize') { sendText(socket, { jsonrpc: '2.0', id: msg.id, result: {} }); continue; }
          if (msg.method === 'thread/start') {
            const tid = 'thr-' + (seq++);
            threads.set(tid, msg.params || {});
            sendText(socket, { jsonrpc: '2.0', id: msg.id, result: { thread: { id: tid } } });
            continue;
          }
          if (msg.method === 'turn/start') {
            const tid = msg.params?.threadId;
            const threadStart = threads.get(tid) || {};
            const res = await fetch(${JSON.stringify(controlUrl)}, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ threadStart, turnStart: msg.params || {} }),
            });
            const outcome = await res.json();
            if (outcome.rpcError) {
              sendText(socket, { jsonrpc: '2.0', id: msg.id, error: outcome.rpcError });
              continue;
            }
            sendText(socket, { jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
            sendText(socket, { jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: 'turn-1' } } });
            if (outcome.turnError) {
              sendText(socket, { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'failed', items: [], error: outcome.turnError } } });
              continue;
            }
            sendText(socket, { jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { id: 'm1', type: 'agentMessage', text: String(outcome.text || 'ok') } } });
            sendText(socket, { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'completed', items: [] } } });
          }
        }
      });
    });
    srv.listen(port, '127.0.0.1');
  `);
  return {
    codexBin,
    close: () => {
      control.closeAllConnections?.();
      return new Promise((resolve) => control.close(resolve));
    },
  };
}

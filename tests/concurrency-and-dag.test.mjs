import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveConcurrencyConfig } from '../scripts/harness-lib.mjs';
import { AimdConcurrencyLimiter, PathLeaseTable, commitHardlinkOverlay, createHardlinkOverlay, normalizeDagNodes, normalizeDagScopeEntries, runDagNodes } from '../scripts/dag-scheduler.mjs';
import { runAppServerWorker } from '../scripts/worker-runtime.mjs';
import { makeTempDir, rmTempDir, startLocalWsRpcServer, writeFile } from './helpers/fixture.mjs';

test('数字零节点可作为下游依赖参与调度', async () => {
  const nodes = normalizeDagNodes({ nodes: [
    { id: 'next', spec: 'verify', deps: [0] },
    { id: 0, spec: 'prepare' },
  ] });
  const order = [];
  await runDagNodes({
    nodes, maxConcurrent: 2,
    runNodeFn: async (node) => {
      order.push(node.id);
      return { exit_code: 0 };
    },
  });
  assert.deepEqual(order, ['0', 'next']);
});

test('DAG 并发失败保留最先发生的根因异常', async () => {
  const nodes = normalizeDagNodes({ nodes: [
    { id: 'root', spec: 'root' },
    { id: 'later', spec: 'later' },
  ] });
  await assert.rejects(
    runDagNodes({
      nodes,
      maxConcurrent: 2,
      runNodeFn: async (node) => {
        await new Promise((resolve) => setTimeout(resolve, node.id === 'root' ? 10 : 40));
        throw new Error(`${node.id}-failure`);
      },
    }),
    /root-failure/,
  );
});

test('DAG 批次限流回调与全局限流回调均只接收一次事件', async () => {
  const nodes = ['a', 'b'].map((id) => ({
    id,
    spec: id,
    deps: [],
    scope: [],
    scope_entries: [],
    logical_sandbox: 'read-only',
    worker: { batch_limit: 2 },
  }));
  const result = await runDagNodes({
    nodes,
    maxConcurrent: 4,
    runNodeFn: async (_node, { onRateLimit }) => {
      onRateLimit();
      return { exit_code: 0 };
    },
  });
  assert.equal(result.backoff_events, 2);
  assert.equal(result.batch_backoff_events, 2);
});

test('GEMPIE_MAX_CONCURRENT 三层优先级解析: CLI > env > config.toml > 默认 10', () => {
  const root = makeTempDir('mhk-env-');
  const codexHome = path.join(root, 'codex');
  const prevEnv = process.env.GEMPIE_MAX_CONCURRENT;
  try {
    writeFile(path.join(codexHome, 'config.toml'), '[shell_environment_policy.set]\nGEMPIE_MAX_CONCURRENT = "25"\n');
    delete process.env.GEMPIE_MAX_CONCURRENT;
    const fromToml = resolveConcurrencyConfig({ codexHome });
    assert.equal(fromToml.max_concurrent, 25);
    assert.match(fromToml.max_concurrent_source, /config\.toml/);

    process.env.GEMPIE_MAX_CONCURRENT = '40';
    const fromEnv = resolveConcurrencyConfig({ codexHome });
    assert.equal(fromEnv.max_concurrent, 40);
    assert.equal(fromEnv.max_concurrent_source, 'env:GEMPIE_MAX_CONCURRENT');

    const fromCli = resolveConcurrencyConfig({ cliMaxConcurrent: '60', codexHome });
    assert.equal(fromCli.max_concurrent, 60);
    assert.equal(fromCli.max_concurrent_source, 'cli:--max-concurrent');
  } finally {
    if (prevEnv === undefined) delete process.env.GEMPIE_MAX_CONCURRENT;
    else process.env.GEMPIE_MAX_CONCURRENT = prevEnv;
    rmTempDir(root);
  }
});

test('PathLeaseTable: 读共享并发，互不重叠写并发，重叠写串行互斥', async () => {
  const table = new PathLeaseTable();
  let activeOverlap = 0;
  let maxOverlap = 0;

  await Promise.all(['a.js', 'b.js', 'c.js'].map(async (file) => {
    const rel = await table.acquire([file], 'write');
    activeOverlap++;
    maxOverlap = Math.max(maxOverlap, activeOverlap);
    await new Promise((r) => setTimeout(r, 20));
    activeOverlap--;
    rel();
  }));
  assert.equal(maxOverlap, 3, '不同路径应并行写');

  let sameOverlap = 0;
  let maxSameOverlap = 0;
  await Promise.all([1, 2, 3].map(async () => {
    const rel = await table.acquire(['shared.js'], 'write');
    sameOverlap++;
    maxSameOverlap = Math.max(maxSameOverlap, sameOverlap);
    await new Promise((r) => setTimeout(r, 15));
    sameOverlap--;
    rel();
  }));
  assert.equal(maxSameOverlap, 1, '同路径写必须严格互斥');
});

test('DAG 节点 Scope 归一化绝对路径并拒绝工作区外路径', () => {
  const root = makeTempDir('mhk-dag-scope-normalize-');
  try {
    const absolute = path.join(root, 'src', 'a.js');
    assert.deepEqual(normalizeDagScopeEntries([absolute, 'src/./a.js'], root), ['src/a.js']);
    assert.throws(() => normalizeDagScopeEntries(['../outside.js'], root), { workflowCode: 'OUT_OF_SCOPE_SCOPE_ENTRY' });
  } finally {
    rmTempDir(root);
  }
});

test('DAG Scope 归一化后绝对路径与相对路径获得同一写租约', async () => {
  const root = makeTempDir('mhk-dag-scope-lease-');
  try {
    const absolute = path.join(root, 'src', 'a.js');
    const [left, right] = [absolute, 'src/a.js'].map((entry) => normalizeDagScopeEntries([entry], root));
    const table = new PathLeaseTable();
    const release = await table.acquire(left, 'write');
    const second = await Promise.race([
      table.acquire(right, 'write').then(() => 'granted'),
      new Promise((resolve) => setTimeout(() => resolve('blocked'), 80)),
    ]);
    release();
    assert.equal(second, 'blocked');
  } finally {
    rmTempDir(root);
  }
});

test('独立工作副本对重复路径只提交一次，并拒绝覆盖并发修改', (context) => {
  const ws = makeTempDir('mhk-overlay-dedup-');
  context.after(() => rmTempDir(ws));
  const source = path.join(ws, 'a.txt');
  writeFile(source, 'base');
  const scopeFiles = ['a.txt', './a.txt'];
  if (process.platform === 'win32') scopeFiles.push('A.txt');
  const overlay = createHardlinkOverlay(ws, scopeFiles);
  context.after(() => overlay.cleanup());
  assert.equal(overlay.baseHashes.size, 1);
  writeFile(path.join(overlay.overlayDir, 'a.txt'), 'staged');
  const reversed = [...scopeFiles].reverse();
  assert.deepEqual(commitHardlinkOverlay(ws, overlay, reversed), [path.basename(reversed[0])]);
  assert.equal(fs.readFileSync(source, 'utf8'), 'staged');

  const concurrent = createHardlinkOverlay(ws, scopeFiles);
  context.after(() => concurrent.cleanup());
  writeFile(path.join(concurrent.overlayDir, 'a.txt'), 'pending');
  writeFile(source, 'external');
  assert.throws(() => commitHardlinkOverlay(ws, concurrent, scopeFiles), /OVERLAY_CAS_CONFLICT/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'external');

  const nestedSource = path.join(ws, 'dir', 'a.txt');
  writeFile(nestedSource, 'nested-base');
  const nestedPaths = ['dir/a.txt', 'dir/./a.txt', 'dir//a.txt'];
  const nestedOverlay = createHardlinkOverlay(ws, nestedPaths);
  context.after(() => nestedOverlay.cleanup());
  assert.equal(nestedOverlay.baseHashes.size, 1);
  writeFile(path.join(nestedOverlay.overlayDir, 'dir', 'a.txt'), 'nested-staged');
  assert.deepEqual(commitHardlinkOverlay(ws, nestedOverlay, [...nestedPaths].reverse()), ['dir/a.txt']);
  assert.equal(fs.readFileSync(nestedSource, 'utf8'), 'nested-staged');
});

test('NTFS Hardlink Overlay: 零拷贝隔离修改并原子回写且不污染工作区', () => {
  const ws = makeTempDir('mhk-overlay-ws-');
  try {
    writeFile(path.join(ws, 'mod.js'), 'export const v = 1;\n');
    const overlay = createHardlinkOverlay(ws, ['mod.js']);
    const staged = path.join(overlay.overlayDir, 'mod.js');
    fs.unlinkSync(staged);
    fs.writeFileSync(staged, 'export const v = 2;\n', 'utf8');
    // 未 commit 前原文件保持不变
    assert.equal(fs.readFileSync(path.join(ws, 'mod.js'), 'utf8'), 'export const v = 1;\n');
    commitHardlinkOverlay(ws, overlay, ['mod.js']);
    assert.equal(fs.readFileSync(path.join(ws, 'mod.js'), 'utf8'), 'export const v = 2;\n');
    overlay.cleanup();
    assert.equal(fs.existsSync(overlay.overlayDir), false);
  } finally {
    rmTempDir(ws);
  }
});

test('50x 并发核压测: 150 路 AppServer 并发 + Luna 强制 max + 内存增量 < 600MB', async (context) => {
  let inFlight = 0;
  let peakInFlight = 0;
  let totalRequests = 0;
  const seenEfforts = [];
  const seenModels = [];
  let seq = 1;
  const threads = new Map();
  const { wsUrl } = await startLocalWsRpcServer(context, (msg, send) => {
    if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (msg.method === 'thread/start') {
      const tid = `thr-${seq++}`;
      threads.set(tid, msg.params || {});
      return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: tid } } });
    }
    if (msg.method === 'turn/start') {
      const tid = msg.params?.threadId;
      seenModels.push(threads.get(tid)?.model || '');
      seenEfforts.push(msg.params?.effort || '');
      totalRequests++;
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
      setTimeout(() => {
        inFlight--;
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { id: 'm1', type: 'agentMessage', text: 'OK' } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'completed', items: [] } } });
      }, 150);
    }
  });
  const ws = makeTempDir('mhk-150-');
  try {
    const nodes = Array.from({ length: 150 }, (_, i) => ({
      id: `n-${i + 1}`,
      agent: 'file-searcher',
      scope: [`f-${i + 1}.txt`],
      sandbox: 'read-only',
      deps: [],
    }));
    const memBefore = process.memoryUsage().rss;
    const t0 = Date.now();
    const out = await runDagNodes({
      nodes,
      maxConcurrent: 150,
      runNodeFn: async (node, { onRateLimit }) => runAppServerWorker(wsUrl, {
        cwd: ws,
        model: 'auto/gpt-6-luna',
        effort: 'medium', // 即使外部传入 medium 也必须被强制锁回 max
        input: `Check ${node.id}`,
        sandbox: 'read-only',
        runLogFile: path.join(ws, 'logs', `${node.id}.log`),
        quiet: true,
        onRateLimit,
      }),
    });
    const elapsedMs = Date.now() - t0;
    const memDeltaMb = (process.memoryUsage().rss - memBefore) / (1024 * 1024);

    assert.equal(out.results.length, 150);
    assert.ok(out.results.every((r) => r.exit_code === 0), '全部 150 路应执行成功');
    assert.equal(totalRequests, 150);
    assert.ok(peakInFlight >= 130, `真实并发峰值应达到百路级 (实际 ${peakInFlight})`);
    assert.ok(seenEfforts.every((e) => e === 'max'), 'Luna 模型必须 100% 强制锁定 effort=max');
    assert.ok(seenModels.every((m) => m === 'auto/gpt-6-luna'));
    assert.ok(memDeltaMb < 600, `150 路并发内存增量应 < 600MB (实际 ${memDeltaMb.toFixed(1)}MB)`);
    assert.ok(elapsedMs < 15000, `150 路并发墙钟耗时应极低 (实际 ${elapsedMs}ms)`);
  } finally {
    rmTempDir(ws);
  }
});

test('AIMD 窗口向下取整减半，最低为 1，每连续成功四次恢复一路', async () => {
  const limiter = new AimdConcurrencyLimiter(10);
  await limiter.run(async ({ onRateLimit }) => {
    for (const expected of [5, 2, 1, 1]) {
      onRateLimit();
      assert.equal(limiter.window, expected);
    }
  });
  for (let successes = 2; successes <= 40; successes++) {
    await limiter.run(async () => {});
    assert.equal(limiter.window, Math.min(10, 1 + Math.floor(successes / 4)));
  }
  assert.equal(limiter.backoffEvents, 4);
  assert.equal(limiter.inFlight, 0);
});

test('AIMD 自适应并发控制: 遇 429 精确减半退避并恢复', async (context) => {
  let remaining429 = 2;
  let totalRequests = 0;
  let seq = 1;
  const { wsUrl } = await startLocalWsRpcServer(context, (msg, send) => {
    if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (msg.method === 'thread/start') return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: `thr-${seq++}` } } });
    if (msg.method === 'turn/start') {
      totalRequests++;
      if (remaining429 > 0) {
        remaining429--;
        return send({ jsonrpc: '2.0', id: msg.id, error: { code: 429, message: 'Too many requests' } });
      }
      const tid = msg.params?.threadId;
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { id: 'm1', type: 'agentMessage', text: 'OK' } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn-1', status: 'completed', items: [] } } });
      }, 20);
    }
  });
  const ws = makeTempDir('mhk-aimd-');
  try {
    const nodes = Array.from({ length: 12 }, (_, i) => ({
      id: `a-${i + 1}`,
      agent: 'file-searcher',
      scope: [`f-${i + 1}.txt`],
      sandbox: 'read-only',
      deps: [],
    }));
    const out = await runDagNodes({
      nodes,
      maxConcurrent: 10,
      runNodeFn: async (node, { onRateLimit }) => {
        const invoke = () => runAppServerWorker(wsUrl, {
          cwd: ws,
          model: 'auto/gpt-6-luna',
          effort: 'max',
          input: `Check ${node.id}`,
          sandbox: 'read-only',
          runLogFile: path.join(ws, 'logs', `${node.id}.log`),
          quiet: true,
          onRateLimit,
        });
        const first = await invoke();
        return first.exit_code === 75 ? invoke() : first;
      },
    });
    assert.equal(out.results.length, nodes.length);
    assert.ok(out.results.every((r) => r.exit_code === 0));
    assert.equal(totalRequests, nodes.length + 2);
    assert.equal(out.backoff_events, 2);
    assert.equal(out.peak_in_flight, 10);
    assert.equal(out.final_window, 5);
  } finally {
    rmTempDir(ws);
  }
});

#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { isAscii } = require('node:buffer');
const { execSync } = require('child_process');
const { StringDecoder } = require('string_decoder');

function readStdinSafe() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

function runCmd(cmd, cwd) {
  try {
    return execSync(cmd, {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
    }).trim();
  } catch {
    return '';
  }
}

function normalizeDirKey(dir) {
  if (!dir || typeof dir !== 'string') return '';
  let resolved = path.resolve(dir);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // 忽略不存在目录的 realpath 错误
  }
  let normalized = resolved.replace(/\\/g, '/');
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function buildHandoffHint(plansDir, activeDir, workDir) {
  const index = readJsonSafe(path.join(plansDir, 'handoff-index.json'));
  if (!index || typeof index !== 'object') return '';

  const workKey = normalizeDirKey(workDir);
  const byWorkspace = index.byWorkspace && typeof index.byWorkspace === 'object' ? index.byWorkspace : {};

  let matchedTaskId = byWorkspace[workKey] || '';
  if (!matchedTaskId && workKey) {
    const ancestors = Object.keys(byWorkspace)
      .filter((k) => k && workKey.startsWith(k.replace(/\/+$/, '') + '/'))
      .sort((a, b) => b.length - a.length);
    if (ancestors.length > 0) {
      matchedTaskId = byWorkspace[ancestors[0]] || '';
    }
  }

  if (matchedTaskId) {
    const st = readJsonSafe(path.join(activeDir, `${matchedTaskId}.state.json`));
    if (st) {
      const phase = st.phase || 'PLAN';
      if (phase === 'PLAN' || phase === 'FIX_REQUIRED' || phase === 'EXEC') {
        return `[任务单就绪] 当前目录存在进行中任务单 ${matchedTaskId} (phase=${phase})，可使用 /harness-auto 续跑或用 handoff.mjs inspect 核查状态。`;
      }
      if (phase === 'READY_FOR_ACCEPT') {
        return `[任务单就绪] 当前目录任务单 ${matchedTaskId} 待验收 (phase=${phase})，可使用 /harness-auto 复核或运行 handoff.mjs inspect / archive 验收归档。`;
      }
      if (phase === 'BLOCKED') {
        return `[任务单阻塞] 当前目录任务单 ${matchedTaskId} 已触发熔断阻塞 (phase=BLOCKED)，请先核查原因或人工裁决。`;
      }
    }
  }

  return '';
}

function countTranscriptSteps(transcriptPath) {
  if (!fs.statSync(transcriptPath, { throwIfNoEntry: false })?.isFile()) return 0;
  const buffer = Buffer.alloc(64 * 1024);
  const decoder = new StringDecoder('utf8');
  const fd = fs.openSync(transcriptPath, 'r');
  let stepCount = 0;
  let hasContent = false;
  let previousChunkWasUnicode = false;
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      const bytes = buffer.subarray(0, bytesRead);
      const ascii = isAscii(bytes);
      const text = !ascii || previousChunkWasUnicode ? decoder.write(bytes) : null;
      previousChunkWasUnicode = !ascii;
      const length = text === null ? bytesRead : text.length;
      for (let index = 0; index < length; index++) {
        const code = text === null ? bytes[index] : text.charCodeAt(index);
        if (code === 0x0a) {
          stepCount += Number(hasContent);
          hasContent = false;
        } else if (!hasContent && code !== 0x20 && (code < 0x09 || code > 0x0d)) {
          hasContent = code < 0x80 || /\S/.test(text[index]);
        }
      }
    }
    return stepCount + Number(hasContent || /\S/.test(decoder.end()));
  } finally {
    fs.closeSync(fd);
  }
}

function buildLongSessionHint(controlRoot, workDir, payload) {
  let recentArchived = 0;
  try {
    const archiveDir = path.join(controlRoot, 'runtime', 'plans', 'archive');
    const workKey = normalizeDirKey(workDir);
    const nowMs = Date.now();
    for (const file of fs.readdirSync(archiveDir)) {
      if (!file.endsWith('.state.json')) continue;
      const statePath = path.join(archiveDir, file);
      let stat;
      try {
        stat = fs.statSync(statePath);
      } catch {
        continue;
      }
      if (nowMs - stat.mtimeMs > 24 * 60 * 60 * 1000) continue;
      const state = readJsonSafe(statePath);
      if (!state || normalizeDirKey(state.workspace_key || state.workspace) !== workKey) continue;
      try {
        const updatedMs = typeof state.updated_at === 'string' ? Date.parse(state.updated_at) : NaN;
        const ts = Number.isFinite(updatedMs) ? updatedMs : stat.mtimeMs;
        if (nowMs - ts <= 24 * 60 * 60 * 1000 && ts <= nowMs + 60_000) recentArchived++;
      } catch {
        // 单份记录无法读取时继续扫描。
      }
    }
  } catch {
    // 归档目录未初始化或不可读时，仍检查当前会话。
  }

  let stepCount = 0;
  try {
    const convId = payload?.conversationId || payload?.conversation_id || payload?.sessionId;
    if (typeof convId === 'string' && /^[a-zA-Z0-9._-]+$/.test(convId) && convId !== '.' && convId !== '..') {
      const brainDir = path.resolve(
        process.env.ANTIGRAVITY_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain')
      );
      const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
      stepCount = countTranscriptSteps(transcriptPath);
    }
  } catch {
    // transcript 无法读取时，仍可根据近期归档给出提醒。
  }

  const reasons = [];
  if (recentArchived >= 2) reasons.push(`当前工作区近 24 小时已连续归档 ${recentArchived} 个任务`);
  if (stepCount >= 1000) reasons.push(`当前会话已累计 ${stepCount} 步`);
  return reasons.length > 0
    ? `[换窗提醒] ${reasons.join('，')}。建议切换干净新会话或执行 /compact，避免超长会话惯性。`
    : '';
}

function collectContext(cwd, _isCli = false, payload = {}) {
  const workDir = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
  let gitDir = path.resolve(workDir);
  while (!fs.existsSync(path.join(gitDir, '.git'))) {
    const parent = path.dirname(gitDir);
    if (parent === gitDir) {
      gitDir = null;
      break;
    }
    gitDir = parent;
  }
  const branch = gitDir ? runCmd('git branch --show-current', workDir) : '';
  const gitStatusRaw = branch ? runCmd('git status -s', workDir) : '';
  const statusLines = gitStatusRaw ? gitStatusRaw.split(/\r?\n/).filter(Boolean) : [];
  const nodeVer = process.version;

  const controlRoot = path.resolve(
    process.env.GEMPIE_HOME || path.join(os.homedir(), '.gempie')
  );
  const plansDir = path.join(controlRoot, 'runtime', 'plans');
  const activeDir = path.join(plansDir, 'active');
  const handoffHint = buildHandoffHint(plansDir, activeDir, workDir);

  const lines = [
    `[Harness SessionStart] 工作目录: ${workDir} | Node: ${nodeVer}`,
    branch
      ? `Git 分支: ${branch} | 脏文件数: ${statusLines.length}`
      : '当前目录非 Git 仓库或无分支信息（纯本地运行模式）',
  ];
  if (handoffHint) {
    lines.push(handoffHint);
  }
  const longSessionHint = buildLongSessionHint(controlRoot, workDir, payload);
  if (longSessionHint) {
    lines.push(longSessionHint);
  }
  return lines.join('\n');
}

function runCli() {
  const isCli = process.argv.includes('--cli');
  const raw = readStdinSafe();
  let payload = {};
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }

  const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) || process.cwd();
  const summary = collectContext(cwd, isCli, payload);

  if (isCli) {
    process.stdout.write(summary + '\n');
    return;
  }

  const output = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: summary,
        },
      },
    ],
  };
  process.stdout.write(JSON.stringify(output));
}

if (require.main === module) {
  try {
    runCli();
  } catch {
    if (!process.argv.includes('--cli')) {
      process.stdout.write(JSON.stringify({ injectSteps: [] }));
    }
    process.exit(0);
  }
}

module.exports = { collectContext, buildLongSessionHint, runCli };

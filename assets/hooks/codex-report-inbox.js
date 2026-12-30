#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_MESSAGES_PER_READ = 8;
const HARNESS_SKILL_RE = /^(?:请用\s*)?`?\/(?:harness-auto|postmortem|doc-garden)`?(?=\s|$|[：:，,])/i;
const CURSOR_LOCK_STALE_MS = 15 * 1000;

function normalizeWorkspaceKey(workspace) {
  if (!workspace) return '';
  const resolved = path.resolve(workspace).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function waitBriefly() {
  const slot = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(slot, 0, 0, 5);
}

function withCursorLock(lockPath, action) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fs.mkdirSync(lockPath);
      try { return action(); } finally { fs.rmSync(lockPath, { recursive: true, force: true }); }
    } catch (error) {
      if (error?.code !== 'EEXIST') return { messages: [] };
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > CURSOR_LOCK_STALE_MS) fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {}
      waitBriefly();
    }
  }
  return { messages: [] };
}

function writeCursorAtomically(cursorPath, state) {
  const temp = `${cursorPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        fs.renameSync(temp, cursorPath);
        return;
      } catch (error) {
        if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error?.code) || attempt === 7) throw error;
        waitBriefly();
      }
    }
  } finally { fs.rmSync(temp, { force: true }); }
}

function isHarnessSession(payload) {
  const input = String(payload.lastUserInput || payload.userInput || '').replace(/^<USER_REQUEST>\s*/, '').trim();
  return HARNESS_SKILL_RE.test(input);
}

function readNewMessages(eventsPath, cursorPath, payload) {
  if (!fs.existsSync(eventsPath)) return [];
  const conversationId = String(payload.conversationId || payload.conversation_id || payload.sessionId || 'default')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  const result = withCursorLock(`${eventsPath}.lock`, () => {
    let cursorState = {};
    try { cursorState = JSON.parse(fs.readFileSync(cursorPath, 'utf8')); } catch {}
    const lines = fs.readFileSync(eventsPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const workspace = String(payload.cwd || payload.workspace || payload.workspacePaths?.[0] || '').trim();
    const workspaceKey = normalizeWorkspaceKey(workspace);
    const taskId = String(payload.taskId || payload.task_id || '').trim();
    const cursorKey = [conversationId, workspaceKey, taskId].join('|');
    const legacyCursor = cursorState[conversationId];
    const scopedCursor = cursorState[cursorKey];
    let start = Number.isInteger(scopedCursor) && scopedCursor >= 0
      ? scopedCursor
      : (workspaceKey || taskId) && Number.isInteger(legacyCursor) && legacyCursor >= 0
        ? legacyCursor
        : 0;
    if (start > lines.length) start = 0;
    const messages = [];
    let nextCursor = start;
    for (let index = start; index < lines.length && messages.length < MAX_MESSAGES_PER_READ; index++) {
      let item;
      try { item = JSON.parse(lines[index]); } catch { nextCursor = index + 1; continue; }
      nextCursor = index + 1;
      if (workspace && (!item.workspace || normalizeWorkspaceKey(item.workspace) !== workspaceKey)) continue;
      if (taskId && (!item.task_id || item.task_id !== taskId)) continue;
      if (item.message) messages.push(item.message);
    }
    if (nextCursor !== start) {
      cursorState[cursorKey] = nextCursor;
      fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
      writeCursorAtomically(cursorPath, cursorState);
    }
    return { messages };
  });
  return result.messages || [];
}

function writeHookOutput(injectSteps = []) {
  process.stdout.write(JSON.stringify({ injectSteps, terminationBehavior: '' }));
}

function main() {
  const payload = readPayload();
  if (!isHarnessSession(payload)) return writeHookOutput();
  const root = path.resolve(process.env.GEMPIE_HOME || path.join(os.homedir(), '.gempie'));
  const eventsPath = path.join(root, 'runtime', 'reports', 'live', 'codex-events.jsonl');
  const cursorPath = path.join(root, 'runtime', 'reports', 'live', 'gemini-cursor.json');
  const messages = readNewMessages(eventsPath, cursorPath, payload);
  if (!messages.length) return writeHookOutput();
  const body = ['[Codex 实时回报]', ...messages].join('\n\n');
  const modelText = [body, '[回报处理约束] 仅观察 Codex 进展。一级粗拆由 Gemini 完成，Codex 负责二级微切片、执行、验证和评审。'].join('\n\n');
  const userMarkdown = ['**Codex 实时回报**', ...messages.map((message) => message.replace(/\n/g, '  \n'))].join('\n\n');
  writeHookOutput([{ systemMessage: { systemMessage: modelText, metadata: { user_markdown: userMarkdown } } }]);
}

try { main(); } catch { writeHookOutput(); }

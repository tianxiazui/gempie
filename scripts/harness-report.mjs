import fs from 'node:fs';
import path from 'node:path';
import { getHarnessPaths, ensureDir } from './harness-lib.mjs';

const MAX_MESSAGE_LENGTH = 1200;
const MAX_EVENT_BYTES = 5 * 1024 * 1024;
const REPORT_LOCK_STALE_MS = 15_000;

function reportPaths() {
  const { RUNTIME_DIR } = getHarnessPaths();
  const directory = path.join(RUNTIME_DIR, 'reports', 'live');
  return { directory, events: path.join(directory, 'codex-events.jsonl'), cursor: path.join(directory, 'gemini-cursor.json') };
}

function trimMessage(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : text;
}

function waitBriefly() {
  const slot = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(slot, 0, 0, 5);
}

function withReportLock(lockPath, action) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      fs.mkdirSync(lockPath);
      try {
        return action();
      } finally {
        fs.rmSync(lockPath, { recursive: true, force: true });
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') return { written: false, reason: error?.code || 'REPORT_LOCK_FAILED' };
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > REPORT_LOCK_STALE_MS) fs.rmSync(lockPath, { recursive: true, force: true });
      } catch {}
      waitBriefly();
    }
  }
  return { written: false, reason: 'REPORT_LOCK_TIMEOUT' };
}

export function formatHarnessReport({ progress, resultAndReason, handling }) {
  return [`进展：${trimMessage(progress)}`, `结果与原因：${trimMessage(resultAndReason)}`, `处理结果：${trimMessage(handling)}`].join('\n');
}

export function emitHarnessReport({ skill = 'harness-auto', phase, severity = 'info', progress, resultAndReason, handling, taskId = '', attempt = null, agent = '', files = [], workspace = process.env.GEMPIE_WORKSPACE || '' } = {}) {
  if (!phase || !progress || !resultAndReason || !handling) return { written: false, reason: 'MISSING_REPORT_FIELDS' };
  const paths = reportPaths();
  try {
    ensureDir(paths.directory);
    return withReportLock(`${paths.events}.lock`, () => {
      try {
        if (fs.statSync(paths.events).size >= MAX_EVENT_BYTES) {
          const rotated = `${paths.events}.1`;
          fs.rmSync(rotated, { force: true });
          fs.renameSync(paths.events, rotated);
          fs.rmSync(paths.cursor, { force: true });
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') return { written: false, reason: error?.code || 'REPORT_ROTATE_FAILED' };
      }
      const record = {
        timestamp: new Date().toISOString(), skill, phase: String(phase), severity: String(severity),
        message: formatHarnessReport({ progress, resultAndReason, handling }),
        ...(taskId ? { task_id: taskId } : {}), ...(attempt === null || attempt === undefined ? {} : { attempt }),
        ...(agent ? { agent } : {}), ...(Array.isArray(files) && files.length ? { files: files.slice(0, 20) } : {}),
        ...(workspace ? { workspace: path.resolve(workspace) } : {}),
      };
      fs.appendFileSync(paths.events, `${JSON.stringify(record)}\n`, 'utf8');
      return { written: true, path: paths.events, record };
    });
  } catch (error) {
    return { written: false, reason: error?.code || 'REPORT_WRITE_FAILED' };
  }
}

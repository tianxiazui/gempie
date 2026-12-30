#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

function readStdinSafe() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

const DANGEROUS_CMD_RULES = [
  {
    name: '禁止强制推送 (git push --force / -f)',
    pattern: /\bgit\s+push\b[^;\n|&]*(?:--force\b|-f\b|--force-with-lease\b)/i,
  },
  {
    name: '禁止硬重置丢弃历史 (git reset --hard)',
    pattern: /\bgit\s+reset\b[^;\n|&]*--hard\b/i,
  },
  {
    name: '禁止全局/根目录高危递归删除 (rm -rf)',
    pattern: /\brm\b[^;\n|&]*(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive\b)[^;\n|&]*(?:\s|^)(?:["']?(?:\/|~|\$HOME|%USERPROFILE%|[A-Za-z]:\\?)["']?(?:\s|$|[;&|)`])|\.\.\/)/i,
  },
  {
    name: '禁止 PowerShell 危险根目录递归删除',
    pattern: /\bRemove-Item\b(?=[^;\n|&]*-Recurse\b)[^;\n|&]*(?:\s|^)["']?(?:[A-Za-z]:\\(?:Users\\[^\\\/\s"']+\\?|Windows\\?)?(?=$|[\s"'|;&)])|\$env:USERPROFILE\\?(?=$|[\s"'|;&)]))/i,
  },
  {
    name: '禁止直接删除测试目录或跳过测试文件',
    pattern: /\b(?:rm|del|Remove-Item|git\s+rm)\b[^;\n|&]*(?:__tests__|\btests[\\/]|(?<![A-Za-z]:\\Users\\)\btest[\\/]|\.test\.|\.spec\.)/i,
  },
];

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'Write',
  'Edit',
  'MultiEdit',
]);

function extractRemovedAndAddedText(toolName, args) {
  if (Array.isArray(args.ReplacementChunks)) {
    const removed = args.ReplacementChunks.map((c) => String((c && c.TargetContent) || '')).join('\n');
    const added = args.ReplacementChunks.map((c) => String((c && c.ReplacementContent) || '')).join('\n');
    return { removed, added };
  }
  const removed = String(args.Target || args.TargetContent || args.old_string || '');
  const isEdit =
    toolName === 'edit_file' ||
    toolName === 'Edit' ||
    toolName === 'replace_file_content' ||
    Boolean(removed);
  const added = isEdit
    ? String(args.Replacement ?? args.ReplacementContent ?? args.new_string ?? '')
    : String(args.Content ?? args.CodeContent ?? args.content ?? '');
  return { removed, added };
}

function splitCommandSegments(commandText) {
  const segments = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  const text = String(commandText || '');

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if ((ch === '\\' || ch === '`') && i + 1 < text.length) {
        current += ch + text[i + 1];
        i++;
        continue;
      }
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if (ch === '|' || ch === '&') {
      if (text[i + 1] === ch) i++;
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

const SAFE_TEXT_COMMAND_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*(?:echo|Write-Host|Write-Output|printf|rg|grep|findstr|Select-String|git\s+(?:commit|log|show|grep|status|diff|branch))\b/i;

function isSafeTextSegment(segment) {
  if (!SAFE_TEXT_COMMAND_RE.test(segment)) return false;
  if (/\$\(|`|>>?|<\s*/.test(segment)) return false;
  if (/\bgit\s+branch\b[^;\n|&]*(?:--?(?:delete|move)|-[dDmM])\b/i.test(segment)) return false;
  return true;
}

function tokenizeShellSegment(segment) {
  const word = /(?:'[^']*'|"(?:\\\"|`"|[^"])*"|[^\s'"])+/g;
  return Array.from(segment.matchAll(word), ([raw]) => {
    const value = raw.replace(/'([^']*)'|"((?:\\\"|`"|[^"])*)"/g, (_, single, double) =>
      single ?? double.replace(/[\\`]"/g, '"')
    );
    return { raw, value };
  });
}

const LUNA_EFFORT_RULE = '强制 gpt-6-luna (6luna) 思考强度为 max';
const LUNA_MODEL_RE = /(?:^|\/|-|_)(?:gpt-6-)?luna\b|6luna/i;
const NON_MAX_EFFORT_RE = /^(?:minimal|low|medium|high|xhigh|ultra|inherit)$/i;
const CODEX_VALUE_OPTIONS = new Set([
  '--agent', '--spec-file', '--specs', '--spec', '--message', '--task', '--thread',
  '--dir', '--work-dir', '--summary-file', '--sessions-dir', '--image', '-i',
  '--provider', '--sandbox', '-s', '--profile', '-p', '--cd', '-C',
  '--add-dir', '--ask-for-approval', '-a', '--output-last-message', '-o',
  '--output-schema', '--color', '--enable', '--disable',
]);

function hasLunaEffortViolation(segment) {
  const tokens = tokenizeShellSegment(segment);
  let i = 0;
  while (/^[A-Za-z_]\w*=/.test(tokens[i]?.value ?? '')) i++;
  const executableName = (token) => (token?.value ?? '').split(/[\\/]/).pop();
  const executable = executableName(tokens[i++]);

  const isCmd = /^cmd(?:\.exe)?$/i.test(executable);
  if (isCmd || /^(?:powershell|pwsh)(?:\.exe)?$/i.test(executable)) {
    const entryFlag = isCmd ? /^\/[ck]$/i : /^-(?:c|command|f|file)$/i;
    const entryIndex = tokens.findIndex(({ value }, index) => index >= i && entryFlag.test(value));
    const command = entryIndex >= i ? tokens.slice(entryIndex + 1) : [];
    if (!command.length) return false;
    const isFile = /^-f(?:ile)?$/i.test(tokens[entryIndex].value);
    let nested = command.map(({ raw }) => raw).join(' ');
    if (!isFile && command.length === 1) nested = command[0].value;
    if (isCmd && nested.startsWith('""') && nested.endsWith('"')) nested = nested.slice(1, -1);
    return splitCommandSegments(nested).some(hasLunaEffortViolation);
  }

  let target = executable;
  if (/^node(?:\.exe)?$/i.test(executable)) {
    while (tokens[i]?.value.startsWith('-')) {
      const flag = tokens[i++].value;
      if (flag === '--') break;
      if (/^(?:-[ep]|--(?:eval|print)(?:=|$))/.test(flag)) return false;
      if (/^(?:-r|--require|--import|--(?:experimental-)?loader)$/.test(flag)) i++;
    }
    target = executableName(tokens[i++]);
  }
  if (!/^(?:codex(?:\.(?:exe|cmd|ps1|bat))?|codex-worker\.mjs)$/i.test(target)) return false;

  const settings = Object.create(null);
  for (; i < tokens.length; i++) {
    const token = tokens[i].value;
    if (token === '--') break;
    const equals = token.indexOf('=');
    const flag = equals < 0 ? token : token.slice(0, equals);
    if (CODEX_VALUE_OPTIONS.has(flag)) {
      if (equals < 0) i++;
      continue;
    }

    let key;
    if (flag === '-m' || flag === '--model') key = 'model';
    if (flag === '--reasoning-effort') key = 'model_reasoning_effort';
    if (flag === '--subagent-effort') key = 'agents.default_subagent_reasoning_effort';
    if (key) {
      settings[key] = equals < 0 ? tokens[++i]?.value : token.slice(equals + 1);
    } else if (flag === '-c' || flag === '--config') {
      let assignment = (equals < 0 ? tokens[++i]?.value : token.slice(equals + 1)) ?? '';
      if (!assignment.includes('=') && tokens[i + 1]?.value.startsWith('=')) {
        assignment += tokens[++i].value;
      }
      if (/=\s*$/.test(assignment) && tokens[i + 1] && !tokens[i + 1].value.startsWith('-')) {
        assignment += tokens[++i].value;
      }
      const match = /^([\w.]+)\s*=\s*(.*?)\s*$/.exec(assignment.trim());
      if (match) settings[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }

  return LUNA_MODEL_RE.test(settings.model ?? '') &&
    (NON_MAX_EFFORT_RE.test(settings.model_reasoning_effort ?? '') ||
      NON_MAX_EFFORT_RE.test(settings['agents.default_subagent_reasoning_effort'] ?? ''));
}

function currentSkill(payload) {
  if (typeof payload.conversationId !== 'string' || !payload.conversationId.trim() ||
      typeof payload.lastUserInput !== 'string') return '';
  const input = payload.lastUserInput.trimStart().replace(/^<USER_REQUEST>\s*/, '').replace(/\s*<\/USER_REQUEST>\s*$/, '');
  const command = input.match(/^(?:请用\s*)?\x60?\/(harness-auto|postmortem|doc-garden)\x60?(?=\s|$|[：:，,])/);
  if (command) return command[1];
  const selected = input.match(/^(?:([\w-]+)\s*)?<SKILL>The user requested you read and use the "([\w-]+)" skill\. The path to the skill file is: [^<\r\n]+[\\/]skills[\\/]\2[\\/]SKILL\.md<\/SKILL>/);
  return selected && (!selected[1] || selected[1] === selected[2]) ? selected[2] : '';
}

function requiresHarness(segment, skill) {
  if (skill === 'harness-auto') return false;
  const rawText = String(segment || '');
  const text = rawText.replace(/[\x60'"]/g, '');
  const hasNode = /(?:^|[\s\\/(&])node(?:\.exe)?\s/i.test(text);
  const hasAlternateRunner = /(?:^|[\s\\/(&])(?:npx|bun|deno|tsx)(?:\.cmd|\.exe)?\s/i.test(text) || /(?:^|[\s\\/(&])npm\s+exec(?:\s|$)/i.test(text);
  if (!hasNode && !hasAlternateRunner) return false;
  if (/^(?:\S*[\\/])?node(?:\.exe)?\s+(?:--check|-c)\s/i.test(text)) return false;
  const managedPattern = /(?:^|[\s\\/'"`[(,])((?:codex-worker|handoff|run-verify|audit-digest)(?:\.mjs)?)(?=$|[\s\\/'"`\]),;:+])/gi;
  for (const match of rawText.matchAll(managedPattern)) {
    const script = match[1].replace(/\.mjs$/i, '').toLowerCase();
    const args = rawText.slice(match.index + match[0].length).replace(/[\x60'"]/g, '').trim();
    const action = args.split(/\s/)[0];
    if (script === 'codex-worker') {
      if (['stats', 'probe', 'help'].includes(action) || (action === 'agents' && !args.includes('--fix'))) continue;
    }
    if (script === 'handoff' && ['inspect', 'resolve', 'list', 'doctor', 'repomap', 'review-pack'].includes(action)) continue;
    if (script === 'audit-digest' && ['postmortem', 'doc-garden'].includes(skill)) continue;
    return true;
  }
  if (/node(?:\.exe)?\s+(?:-e|--eval|--print|-p)\b/i.test(text) && /(?:handoff|codex-worker|run-verify|audit-digest)/i.test(rawText)) return true;
  return false;
}

function checkPayload(payload, antigravity = false) {
  const toolCall = payload.toolCall || {};
  const toolName = toolCall.name || payload.tool_name || '';
  const args = toolCall.args || payload.tool_input || {};

  const commandText =
    args.CommandLine ||
    args.commandLine ||
    args.command ||
    args.cmd ||
    (typeof payload.command === 'string' ? payload.command : '');

  if (commandText) {
    const segments = splitCommandSegments(commandText);
    for (const seg of segments) {
      if (isSafeTextSegment(seg)) continue;
      if (SAFE_TEXT_COMMAND_RE.test(seg) && /(?:>>?|<\s*)/.test(seg)) {
        return {
          allowed: false,
          reason: '[BeforeTool Guard 拦截] 只读文本命令禁止使用重定向符覆盖或截断文件。',
        };
      }
      if (SAFE_TEXT_COMMAND_RE.test(seg) && /\bgit\s+branch\b[^;\n|&]*(?:--?(?:delete|move)|-[dDmM])\b/i.test(seg)) {
        return {
          allowed: false,
          reason: '[BeforeTool Guard 拦截] git branch 仅允许只读查询，禁止删除或重命名分支。',
        };
      }
      if (antigravity && requiresHarness(seg, currentSkill(payload))) {
        return { allowed: false, reason: '当前会话的最近用户输入未显式授权此技能命令。历史任务和压缩摘要不提供授权，请停止派发。' };
      }

      if (hasLunaEffortViolation(seg)) {
        return {
          allowed: false,
          reason: `[BeforeTool Guard 拦截] 命中红线规则「${LUNA_EFFORT_RULE}」。命令: ${commandText.slice(0, 160)}`,
        };
      }

      for (const rule of DANGEROUS_CMD_RULES) {
        if (rule.pattern.test(seg)) {
          return {
            allowed: false,
            reason: `[BeforeTool Guard 拦截] 命中红线规则「${rule.name}」。命令: ${commandText.slice(0, 160)}`,
          };
        }
      }

      if (/\b(?:Invoke-WebRequest|iwr)\b/i.test(seg) && !/-UseBasicParsing\b/i.test(seg)) {
        return {
          allowed: false,
          reason: `[BeforeTool Guard 拦截] 检测到 PowerShell 裸用 Invoke-WebRequest / iwr（未传 -UseBasicParsing），在 Windows 非交互后台环境极易触发 IE 引擎初始化 0 字节卡死。请改用 node -e "fetch(...)"、curl.exe，或显式补充 -UseBasicParsing 与 -TimeoutSec。`,
        };
      }
    }
  }

  // 检查是否试图删除或跳过已有测试断言（避免删减/放宽断言凑绿灯）
  if (WRITE_TOOL_NAMES.has(toolName)) {
    const targetPath = String(args.Path || args.TargetFile || args.file_path || args.path || '');
    if (/(?:^|[\\/])(?:tests?|__tests__)(?:[\\/]|$)|\.(?:test|spec)\.[jt]sx?$/i.test(targetPath)) {
      const { removed, added } = extractRemovedAndAddedText(toolName, args);
      const assertionRe = /\b(?:assert|expect|should)\b|\b(?:it|test|describe)\s*\(/i;
      const weakAssertionRe = /\b(?:assert\.ok|expect)\s*\(\s*true\s*\)/i;
      if (removed && assertionRe.test(removed) && (!assertionRe.test(added) || weakAssertionRe.test(added))) {
        return {
          allowed: false,
          reason: `[BeforeTool Guard 拦截] 检测到疑似直接删除测试断言 (${path.basename(targetPath)})。禁止删减断言凑绿灯，如需变更需求请先更新 Plan 并征求人工确认。`,
        };
      }
      const skipRe = /\b(?:(?:it|test|describe)\.(?:skip|only)|xit|xtest|xdescribe)\s*\(/i;
      if (skipRe.test(added) && !skipRe.test(removed)) {
        return {
          allowed: false,
          reason: `[BeforeTool Guard 拦截] 检测到测试文件新增跳过或单测隔离标记 (${path.basename(targetPath)})。禁止跳过测试凑绿灯，如需调整请先更新 Plan 并征求人工确认。`,
        };
      }
    }
  }

  return { allowed: true, reason: '' };
}

function main() {
  const isCli = process.argv.includes('--cli');
  const raw = readStdinSafe();
  let payload = {};
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      const reason = '[BeforeTool Guard 拦截] Hook 输入不是合法 JSON，拒绝执行命令。';
      if (isCli) {
        process.stderr.write(reason + '\n');
        process.exit(2);
      }
      process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
      return;
    }
  } else if (isCli && process.argv.length > 3) {
    const cmdArg = process.argv.slice(2).filter((a) => a !== '--cli').join(' ');
    payload = { toolCall: { name: 'run_command', args: { CommandLine: cmdArg } } };
  } else if (!isCli) {
    const reason = '[BeforeTool Guard 拦截] Hook 缺少输入，拒绝执行命令。';
    process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
    return;
  }

  const res = checkPayload(payload, !isCli);

  if (isCli) {
    if (!res.allowed) {
      process.stderr.write(res.reason + '\n');
      process.exit(2);
    }
    process.exit(0);
  }

  if (!res.allowed) {
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: res.reason,
      })
    );
    return;
  }

  process.stdout.write(
    JSON.stringify({
      decision: 'allow',
    })
  );
}

if (require.main === module) {
  try {
    main();
  } catch {
    if (process.argv.includes('--cli')) {
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: '[BeforeTool Guard 拦截] Hook 执行异常，拒绝执行命令。' }));
  }
}

module.exports = { checkPayload };

// Finds a harness's session log, by the session's id or by what its opening message names. It also holds
// the few facts about the log formats that the finder shares with the readers, log.mjs and usage.mjs.

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { root } from './project.mjs';

export function* jsonLines(text) {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      // A line cut off by head() or a partial write; skip it.
    }
  }
}

export const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((part) => part?.text ?? '').join('\n') : '';

/**
 * Returns a test, to be called on each entry of a Claude Code log in order, that is true for a new
 * message sent to the contestant: a user entry that carries no tool result and starts a prompt not
 * seen before. Each one opens a turn; the first is the test and the second the follow-up question.
 * The summary Claude Code writes when it compacts a long session is a user entry too, but it keeps
 * the prompt id of the turn it interrupts, so it opens nothing.
 */
export function claudeTurnOpener() {
  let promptId;
  return (entry) => {
    if (entry.type !== 'user' || entry.isMeta || entry.isCompactSummary) return false;
    const content = entry.message?.content;
    if (Array.isArray(content) && content.some((part) => part?.type === 'tool_result')) return false;
    if (entry.promptId !== undefined && entry.promptId === promptId) return false;
    promptId = entry.promptId;
    return true;
  };
}

/** The first megabyte of a log: enough to hold the opening message without reading every session whole. */
function head(file) {
  const descriptor = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(1 << 20, statSync(file).size));
    readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.toString('utf8');
  } finally {
    closeSync(descriptor);
  }
}

/** Whether a log was written to in the last `days` days. */
const recent = (file, days) => Date.now() - statSync(file).mtimeMs < days * 86_400_000;

// Claude Code: ~/.claude/projects/<project-slug>/<session>.jsonl
const claudeProjectDir = path.join(homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
function claudeLogs(days) {
  const dir = claudeProjectDir;
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name)).filter((file) => recent(file, days)) : [];
}

/** The files in Claude Code's memory folder for this project. Claude Code offers them to every session started here. */
export function claudeMemoryFiles() {
  const dir = path.join(claudeProjectDir, 'memory');
  return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((name) => statSync(path.join(dir, name)).isFile()) : [];
}

function claudeOpening(file) {
  for (const entry of jsonLines(head(file))) {
    if (entry.type === 'user') return textOf(entry.message?.content);
  }
  return '';
}

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, and ~/.codex/archived_sessions/rollout-*.jsonl once
// Codex has archived the session, which can happen within a day. After about ten days Codex compresses an
// archived log (.jsonl.zst), and this finder does not open those: record a test before then.
function codexLogs(days) {
  const logs = [];
  const archive = path.join(homedir(), '.codex', 'archived_sessions');
  for (const name of existsSync(archive) ? readdirSync(archive) : []) {
    const file = path.join(archive, name);
    if (name.endsWith('.jsonl') && recent(file, days)) logs.push(file);
  }
  const today = new Date();
  for (let back = 0; back < days; back++) {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back); // a calendar day, whatever the clock change
    const dir = path.join(
      homedir(), '.codex', 'sessions',
      String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'),
    );
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) if (name.endsWith('.jsonl')) logs.push(path.join(dir, name));
  }
  return logs;
}

function codexOpening(file) {
  let text = '';
  for (const entry of jsonLines(head(file))) {
    const payload = entry.payload ?? {};
    if (entry.type === 'event_msg' && payload.item?.type === 'UserMessage') text += `\n${textOf(payload.item.content)}`;
    if (entry.type !== 'response_item') continue;
    if (payload.type === 'message' && payload.role !== 'assistant') text += `\n${textOf(payload.content)}`;
    else if (!['additional_tools', 'configuration_update'].includes(payload.type)) break; // the model has started answering
  }
  return text;
}

// Antigravity as T3 Code runs it:
// ~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp/brain/<conversation>/.system_generated/logs/transcript_full.jsonl
// One line per step. A USER_INPUT step is a message sent to the contestant and opens a turn.
function antigravityLogs(days) {
  const providers = path.join(homedir(), '.t3', 'userdata', 'providers', 'antigravity');
  if (!existsSync(providers)) return [];
  const logs = [];
  for (const instance of readdirSync(providers)) {
    const brain = path.join(providers, instance, 'antigravity-acp', 'brain');
    if (!existsSync(brain)) continue;
    for (const conversation of readdirSync(brain)) {
      const file = path.join(brain, conversation, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (existsSync(file) && recent(file, days)) logs.push(file);
    }
  }
  return logs;
}

function antigravityOpening(file) {
  for (const entry of jsonLines(head(file))) {
    if (entry.type === 'USER_INPUT') return entry.content ?? '';
  }
  return '';
}

/** Antigravity logs the model and its thinking level as one name, such as "gemini-4-neon-xhigh". */
export function splitAntigravityModel(name) {
  const match = /^(.+)-(minimal|low|medium|high|xhigh|max)$/.exec(name ?? '');
  return match ? { model: match[1], effort: match[2] } : { model: name ?? null, effort: null };
}

/** The Claude Code, Codex and Antigravity session logs of the last `days` days whose opening message `asks` accepts, newest first. */
export function findLogs(asks, days) {
  return [
    ...claudeLogs(days).filter((file) => asks(claudeOpening(file))),
    ...codexLogs(days).filter((file) => asks(codexOpening(file))),
    ...antigravityLogs(days).filter((file) => asks(antigravityOpening(file))),
  ].sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

/**
 * The Claude Code, Codex or Antigravity log of the session with this id, or null when there is none.
 * Each harness names a session's log by the session: Claude Code <id>.jsonl, Codex rollout-<time>-<id>.jsonl,
 * Antigravity the folder <id>.
 */
export function logOf(sessionId, days) {
  const named = (file) => file.split(path.sep).some((part) => part === sessionId || part === `${sessionId}.jsonl` || part.endsWith(`-${sessionId}.jsonl`));
  return [...claudeLogs(days), ...codexLogs(days), ...antigravityLogs(days)].find(named) ?? null;
}

/**
 * Whether a message names a file of the project, such as `results/<contestant>/<test>/<test>.svg`,
 * whichever way it writes the slashes. The path starts at `results/`, so that one contestant's name
 * at the end of another's is no match.
 */
export const mentions = (message, file) => message.replace(/\\+/g, '/').includes(file);

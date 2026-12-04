// Shared by usage.mjs and calls.mjs: finds the harness session log of one contestant test.

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TESTS = ['from-memory', 'from-reference'];

export function fail(message) {
  console.error(message);
  process.exit(1);
}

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

// Claude Code: ~/.claude/projects/<project-slug>/<session>.jsonl
function claudeLogs() {
  const dir = path.join(homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name)) : [];
}

function claudeOpening(file) {
  for (const entry of jsonLines(head(file))) {
    if (entry.type === 'user') return textOf(entry.message?.content);
  }
  return '';
}

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
function codexLogs(days) {
  const logs = [];
  for (let back = 0; back < days; back++) {
    const day = new Date(Date.now() - back * 86_400_000);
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
    if (entry.type === 'event_msg' && payload.type === 'user_message') text += `\n${payload.message ?? ''}`;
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
      if (existsSync(file) && Date.now() - statSync(file).mtimeMs < days * 86_400_000) logs.push(file);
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

/**
 * The newest Claude Code, Codex or Antigravity session whose opening message asks for
 * <contestant-dir>/<test>.svg. `log` names the file directly and skips the search.
 */
export function findSessionLog(contestantDir, test, { log = null, days = 7 } = {}) {
  if (log) {
    const file = path.resolve(log);
    if (!existsSync(file)) fail(`log not found: ${file}`);
    return file;
  }
  const needle = `${path.basename(contestantDir)}/${test}.svg`;
  const matches = [
    ...claudeLogs().filter((file) => claudeOpening(file).includes(needle)),
    ...codexLogs(days).filter((file) => codexOpening(file).includes(needle)),
    ...antigravityLogs(days).filter((file) => antigravityOpening(file).includes(needle)),
  ].sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (matches.length === 0) fail(`no Claude Code, Codex or Antigravity session opens with a task for ${needle}. Pass --log <file>.`);
  if (matches.length > 1) console.error(`${matches.length} sessions match ${needle}; using the newest.`);
  return matches[0];
}

/** Splits argv into positionals and the options the session tools share. */
export function parseArgs(argv, flags = {}) {
  const positional = [];
  const options = { log: null, days: 7, ...flags };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name === null || !(name in options)) positional.push(argv[i]);
    else if (typeof options[name] === 'boolean') options[name] = true;
    else options[name] = typeof options[name] === 'number' ? Number(argv[++i]) : argv[++i];
  }
  return { positional, options };
}

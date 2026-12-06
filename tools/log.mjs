// Reads one harness session log into a common shape, whichever harness wrote it: Claude Code, Codex or
// Antigravity from the log file each one writes, and any other provider from T3 Code's own store.
//
// A session is { harness, sessionId, models, efforts, start, end, events }. `start` and `end` bound the
// first turn, which is the test. Each event has the `turn` it belongs to, a `kind` and, when the log
// stamps it, the time `at`:
//   prompt    a message sent to the contestant: `text`
//   call      a tool call the model made: `number`, `tool`, `input` (an object when the harness logs
//             one, else a string), `waitedFor`, the numbers of earlier calls, when this call only
//             waited for what those calls started (an empty list when the log does not say which),
//             and `request`, a name that the calls of one reply of the model share, when the harness
//             lets one reply make several calls
//   ran       one action a call ran, where the harness logs that apart: `text`, the `number` of the call
//             that started it, `startedMs` when the log gives the time it started, and `unsure`, the
//             numbers of the calls that were running at that time, when the log leaves open which of
//             them started it. An action with no `number` belongs to the call made last.
//   result    what a call returned: `number`, `text`, `pictures`
//   reply     what the contestant said: `text`
//   thinking  the reasoning or reasoning summary the harness kept: `text`
//   system    something the harness did: `text`, `compaction` when it replaced the earlier
//             conversation with a summary because the context was full, and `memory` when it gave the
//             session its notes on earlier sessions
//   unknown   an entry this reader does not recognise: `text`. No part of the conversation is dropped
//             silently. Claude Code also logs its own bookkeeping, which is left out: see CLAUDE_GIVEN.
// A picture is { mime, data } when the log holds the bytes, { mime, file } when it names the harness's
// own copy, and { mime, viewed } when it names only the file the call viewed.
// Antigravity stamps a step when it starts, not when it ends, so its first turn ends at the start of
// the final reply, a few seconds short.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeTurnOpener, jsonLines, splitAntigravityModel, textOf } from './sessions.mjs';

const newSession = (harness) => ({ harness, sessionId: null, models: new Set(), efforts: new Set(), start: null, end: null, events: [] });

/** A tool result as text and pictures. Results carry whole images; the text names each one as [image]. */
function resultParts(content) {
  if (typeof content === 'string') return { text: content, pictures: [] };
  if (!Array.isArray(content)) return { text: JSON.stringify(content ?? ''), pictures: [] };
  const pictures = [];
  const text = content
    .map((part) => {
      if (part?.type === 'image' && part.source?.data) {
        pictures.push({ mime: part.source.media_type ?? 'image/png', data: Buffer.from(part.source.data, 'base64') });
        return '[image]';
      }
      const dataUrl = part?.type === 'input_image' && /^data:([^;]+);base64,(.*)$/s.exec(part.image_url ?? '');
      if (dataUrl) {
        pictures.push({ mime: dataUrl[1], data: Buffer.from(dataUrl[2], 'base64') });
        return '[image]';
      }
      if (part?.type === 'image' || part?.type === 'input_image') return '[image]';
      return part?.text ?? JSON.stringify(part);
    })
    .join(' ');
  return { text, pictures };
}

/** A logged input that is JSON becomes the object it describes. */
function parsed(input) {
  if (typeof input !== 'string') return input;
  try {
    const value = JSON.parse(input);
    return value && typeof value === 'object' ? value : input;
  } catch {
    return input;
  }
}

// --- Claude Code ---

// Claude Code logs the conversation as `user` and `assistant` entries. Beside them it logs attachments.
// These kinds put something into the session that the contestant could read: a file, the listing of a
// folder, instruction files and memory, a message that arrived while it worked, a note that a file
// changed. Every other attachment and entry is the harness's own settings and bookkeeping.
const CLAUDE_GIVEN = new Set(['file', 'directory', 'instructions', 'queued_command', 'edited_text_file', 'compact_file_reference', 'hook_additional_context']);

function claudeSession(entries) {
  const session = newSession('Claude Code');
  const numbers = new Map();
  const opensTurn = claudeTurnOpener();
  let turn = 0;
  for (const entry of entries) {
    const at = entry.timestamp ?? null;
    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const { preTokens, postTokens } = entry.compactMetadata ?? {};
      session.events.push({ turn, at, kind: 'system', compaction: true, text: `Claude Code compacted the session's context here, from ${preTokens} tokens to ${postTokens}.` });
    }
    if (entry.type === 'attachment' && CLAUDE_GIVEN.has(entry.attachment?.type)) {
      const memory = (entry.attachment.files ?? []).some((file) => file.type === 'AutoMem');
      session.events.push({ turn, at, kind: 'system', ...(memory ? { memory: true } : {}), text: `Claude Code put this into the session (${entry.attachment.type}): ${JSON.stringify(entry.attachment)}` });
    }
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    if (entry.isCompactSummary) continue; // the harness's own summary of the session so far, not a message to the contestant
    const content = entry.message?.content;
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    const opens = opensTurn(entry);
    if (opens) turn++;
    const push = (event) => session.events.push({ turn, at, ...event });
    if (opens) push({ kind: 'prompt', text: textOf(content) });
    if (entry.isSidechain) push({ kind: 'unknown', text: 'sidechain entry (a sub-agent ran)' });
    session.sessionId ??= entry.sessionId;
    if (turn === 1) {
      session.start ??= entry.timestamp;
      session.end = entry.timestamp ?? session.end;
    }
    if (entry.type === 'assistant' && entry.message?.model) session.models.add(entry.message.model);
    if (entry.type === 'assistant' && entry.effort) session.efforts.add(entry.effort);
    for (const part of parts) {
      if (part.type === 'thinking') push({ kind: 'thinking', text: part.thinking });
      else if (part.type === 'text' && entry.type === 'assistant') push({ kind: 'reply', text: part.text });
      else if (part.type === 'text') continue; // the message sent to the contestant, or a note the harness added to it
      else if (part.type === 'tool_use' || part.type === 'server_tool_use') {
        if (numbers.has(part.id)) continue;
        numbers.set(part.id, numbers.size + 1);
        // Claude Code logs each part of one reply as an entry of its own; the parts share the reply's id.
        push({ kind: 'call', number: numbers.size, tool: part.name, input: part.input, ...(entry.message?.id ? { request: entry.message.id } : {}) });
      } else if (part.type === 'tool_result') {
        push({ kind: 'result', number: numbers.get(part.tool_use_id), ...resultParts(part.content) });
      } else push({ kind: 'unknown', text: `${part.type}: ${JSON.stringify(part)}` });
    }
  }
  return turn ? session : null;
}

// --- Codex ---

// The kinds of log entry and of event that this reader handles, or that hold only the harness's bookkeeping.
const CODEX_ENTRIES = new Set(['session_meta', 'turn_context', 'response_item', 'event_msg', 'world_state', 'token_usage_record']);
const CODEX_EVENTS = new Set(['item_completed', 'task_started', 'task_complete', 'token_count', 'thread_settings_applied']);

function codexSession(entries) {
  const session = newSession('Codex');
  const numbers = new Map(); // call id → call number
  // A call is a small program. It can run several actions and leave a slow command running under a
  // session id, or be left running itself under a cell id. A later call then only waits, on the session
  // or on the cell. The log notes an action when it ends, which can be several calls later, with the
  // time it started: the action belongs to the call whose program was running at that time.
  const programs = new Map(); // number of each call that can start an action → { number, from, to } in ms; `to` is null while it runs
  const cells = new Map(); // cell id → the number of the call left running under it
  const waits = new Map(); // number of a call that only waits → { cell } or { sessions }
  const firstNamed = new Map(); // session id → the number of the call whose result named it first
  const startedBy = new Map(); // session id → the number of the call that started its command
  const actions = []; // every action, until the whole log is read: { event, startedMs, session, during }
  let latest = null; // the number of the call the model made last
  let turn = 0;
  let sawCodex = false;
  for (const entry of entries) {
    const payload = entry.payload ?? {};
    const push = (event) => session.events.push({ turn, at: entry.timestamp ?? null, ...event });
    if (entry.type === 'session_meta') {
      sawCodex = true;
      session.sessionId = payload.id;
    }
    if (entry.type === 'event_msg' && payload.type === 'task_started') {
      turn++;
      if (turn === 1) session.start = entry.timestamp;
    }
    // A turn that was stopped early ends too. Its `turn_aborted` event is not in CODEX_EVENTS, so the record shows it.
    if (entry.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload.type) && turn === 1) session.end = entry.timestamp;
    if (entry.type === 'turn_context') {
      if (payload.model) session.models.add(payload.model);
      if (payload.effort) session.efforts.add(payload.effort);
    }
    // No log read so far holds a compaction, so its entry is known by its name alone. Every other entry
    // that this reader has not met goes into the record as unknown.
    const kind = entry.type === 'event_msg' ? payload.type : entry.type;
    if (/compact/i.test(kind ?? '')) push({ kind: 'system', compaction: true, text: `Codex compacted the session's context here (${kind}).` });
    else if (entry.type === 'event_msg' ? !CODEX_EVENTS.has(kind) : !CODEX_ENTRIES.has(kind)) push({ kind: 'unknown', text: `${entry.type === 'event_msg' ? 'event ' : ''}${kind}: ${JSON.stringify(payload)}` });
    if (entry.type === 'event_msg' && payload.type === 'item_completed') {
      const item = payload.item ?? {};
      // What a call did once it ran: the exact command line, the image it opened, the file it changed, the
      // page it fetched, the outside tool it used or the agent it started. record.mjs marks the last three.
      // A command is logged as the words that started it: the shell, the shell's flags, then the command line.
      const words = item.command ?? [];
      const ran = item.type === 'CommandExecution' ? (/^-/.test(words.at(-2) ?? '') ? words.at(-1) : words.join(' '))
        : item.type === 'ImageView' ? `view image ${item.path}`
        : item.type === 'FileChange' ? Object.entries(item.changes ?? {}).map(([file, change]) => `${change.type} file ${file}`).join(', ')
        : item.type === 'Extension' && item.kind === 'web.search' ? `web search ${item.action?.url ?? item.query ?? ''}`
        : item.type === 'McpToolCall' ? `mcp tool ${item.server}.${item.tool} ${JSON.stringify(item.arguments ?? {})}`
        : item.type === 'SubAgentActivity' ? `sub-agent ${item.kind} ${item.agent_path ?? ''}`
        : null;
      if (ran !== null) {
        push({ kind: 'ran', text: ran });
        actions.push({ event: session.events.at(-1), startedMs: payload.started_at_ms, session: item.process_id, during: latest });
      } else if (item.type === 'AgentMessage') push({ kind: 'reply', text: textOf(item.content) });
      else if (item.type === 'UserMessage') push({ kind: 'prompt', text: textOf(item.content) });
      else if (item.type !== 'Reasoning') push({ kind: 'unknown', text: `${item.type}: ${JSON.stringify(item)}` });
    }
    if (entry.type !== 'response_item') continue;
    if (/_call$/.test(payload.type)) {
      numbers.set(payload.call_id ?? payload.id, numbers.size + 1);
      latest = numbers.size;
      const input = parsed(payload.input ?? payload.arguments ?? payload.action ?? payload);
      const source = typeof input === 'string' ? input : '';
      // A call that only waits starts nothing: the `wait` tool on a cell, or a program that does no more
      // than read the output of running sessions and sends them no text.
      if (payload.name === 'wait' && input?.cell_id !== undefined) waits.set(latest, { cell: String(input.cell_id) });
      else if (/tools\.write_stdin\(/.test(source) && !/tools\.(?:exec_command|view_image|apply_patch)\b/.test(source) && !/chars:(?!\s*(?:""|''|``))/.test(source)) {
        waits.set(latest, { sessions: source.match(/\b\d+\b/g) ?? [] });
      } else programs.set(latest, { number: latest, from: Date.parse(entry.timestamp), to: null });
      push({ kind: 'call', number: latest, tool: payload.name ?? payload.type, input });
    } else if (/_call_output$/.test(payload.type)) {
      const result = resultParts(payload.output);
      const number = numbers.get(payload.call_id);
      const cell = /^Script running with cell ID (\d+)/.exec(result.text)?.[1];
      if (cell !== undefined && !cells.has(cell)) cells.set(cell, number);
      // A program ends when its own result, or the result of a wait on its cell, no longer says it runs.
      const ended = programs.get(waits.get(number)?.cell !== undefined ? cells.get(waits.get(number).cell) : number);
      if (cell === undefined && ended && ended.to === null) ended.to = Date.parse(entry.timestamp);
      for (const [, id] of result.text.matchAll(/"session_id":\s*(\d+)/g)) if (!firstNamed.has(id)) firstNamed.set(id, number);
      push({ kind: 'result', number, ...result });
    } else if (payload.type === 'reasoning') {
      const summary = textOf(payload.summary);
      if (summary) push({ kind: 'thinking', text: summary });
    } else if (payload.type === 'message') {
      // Codex's memory feature puts its notes on earlier sessions into the instructions of a new one.
      const notes = payload.role === 'assistant' ? '' : textOf(payload.content);
      if (/^## Memory\b/m.test(notes) && /MEMORY_SUMMARY/.test(notes)) push({ kind: 'system', memory: true, text: 'Codex put its memory of earlier sessions into this session\'s instructions.' });
    } else if (!['additional_tools', 'configuration_update'].includes(payload.type)) {
      push({ kind: 'unknown', text: `${payload.type}: ${JSON.stringify(payload)}` });
    }
  }

  // The calls a waiting call waited for: the call behind its cell or its sessions, followed through a
  // call that itself only waited.
  const waitedFor = (number, seen = new Set()) => {
    const wait = waits.get(number);
    if (!wait) return [number];
    if (seen.has(number)) return [];
    seen.add(number);
    const owners = wait.cell !== undefined ? [cells.get(wait.cell)] : wait.sessions.map((id) => startedBy.get(id) ?? firstNamed.get(id));
    return [...new Set(owners.filter(Boolean).flatMap((owner) => waitedFor(owner, seen)))].sort((a, b) => a - b);
  };
  for (const action of actions.filter((each) => Number.isFinite(each.startedMs))) {
    const running = [...programs.values()].filter((program) => program.from <= action.startedMs && (program.to === null || action.startedMs <= program.to)).map((program) => program.number);
    const before = [...programs.values()].filter((program) => program.from <= action.startedMs).at(-1)?.number;
    action.event.number = running.at(-1) ?? before ?? action.during;
    action.event.startedMs = action.startedMs;
    if (running.length > 1) action.event.unsure = running;
    if (action.session !== undefined && action.event.number) startedBy.set(String(action.session), action.event.number);
  }
  // A log that gives no start time: the action goes to the call made last, or to the call that one waited for.
  for (const action of actions.filter((each) => !Number.isFinite(each.startedMs))) action.event.number = waitedFor(action.during).at(-1) ?? action.during;
  // A wait that names its session through a variable finds no call: its list is empty.
  for (const event of session.events) {
    if (event.kind === 'call' && waits.has(event.number)) event.waitedFor = waitedFor(event.number);
  }
  return sawCodex ? session : null;
}

// --- Antigravity ---

function antigravitySession(entries, log) {
  if (!entries.some((entry) => entry.type === 'USER_INPUT' && 'step_index' in entry)) return null;
  const session = newSession('Antigravity');
  // The session is named by the folder its log is in: brain/<conversation>/.system_generated/logs/<file>.
  // A copy of the log kept somewhere else has no name.
  session.sessionId = /[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/][^\\/]+$/.exec(path.resolve(log))?.[1] ?? null;
  const waiting = []; // calls whose results are still to come: one GENERIC step each, in the order called
  let calls = 0;
  let turn = 0;
  for (const entry of entries) {
    if (entry.type === 'USER_INPUT') turn++;
    const push = (event) => session.events.push({ turn, at: entry.created_at ?? null, ...event });
    if (turn === 1) {
      session.start ??= entry.created_at;
      session.end = entry.created_at ?? session.end;
    }
    // A command the harness moved to the background is logged while RUNNING; a system message reports its end.
    // A call that failed is logged as ERROR, and its result says why.
    const settled = entry.status === 'DONE' || (entry.type === 'GENERIC' && ['RUNNING', 'ERROR'].includes(entry.status));
    if (!settled) push({ kind: 'unknown', text: `step ${entry.step_index} (${entry.type}) ended ${entry.status}` });
    if (entry.type === 'USER_INPUT') {
      push({ kind: 'prompt', text: entry.content ?? '' });
    } else if (entry.type === 'PLANNER_RESPONSE') {
      if (entry.model) {
        const { model, effort } = splitAntigravityModel(entry.model);
        session.models.add(model);
        if (effort) session.efforts.add(effort);
      }
      if (entry.thinking) push({ kind: 'thinking', text: entry.thinking });
      if (entry.content) push({ kind: 'reply', text: entry.content });
      for (const call of entry.tool_calls ?? []) {
        waiting.push(++calls);
        push({ kind: 'call', number: calls, tool: call.name, input: call.args, request: `step ${entry.step_index}` });
      }
    } else if (entry.type === 'GENERIC' && waiting.length) {
      const text = String(entry.content ?? '').replace(/^(?:(?:Created|Completed) At: \S+\s+)+/, '');
      const pictures = (entry.media ?? [])
        .filter((media) => /^image\//.test(media.mime_type ?? '') && /^file:/.test(media.uri ?? ''))
        .map((media) => ({ mime: media.mime_type, file: fileURLToPath(media.uri) }));
      const said = `${entry.status === 'ERROR' ? '[the call failed] ' : ''}${text}`;
      push({ kind: 'result', number: waiting.shift(), text: entry.media ? `${said} [image]` : said, pictures });
    } else if (entry.type === 'SYSTEM_MESSAGE') {
      push({ kind: 'system', text: entry.content });
    } else if (entry.type === 'CHECKPOINT' && /^# Resuming from a compaction\b/.test(entry.content ?? '')) {
      // The step's content is the harness's own summary of the session so far, which replaces the conversation.
      push({ kind: 'system', compaction: true, text: 'Antigravity compacted the session\'s context here: its own summary replaced the conversation so far.' });
    } else push({ kind: 'unknown', text: `${entry.type}: ${JSON.stringify(entry)}` });
  }
  return session;
}

// --- T3 Code's own store ---

// T3 Code keeps every thread it runs, whatever the provider, in one SQLite file. It is the record of
// last resort, for a provider whose harness leaves no log this reader knows. It lists the actions that
// ran, each with its input and output as text, and not the calls the model made: where one call runs
// several actions, or only waits, the two differ, so each action is read as a call. It holds no picture,
// only the path of an image a call viewed, and it marks its own token counts as partial, so a session
// read from it has no usage.
const T3_STORE = path.join(homedir(), '.t3', 'userdata', 'statev2.sqlite');
const T3_COMMON = new Set(['id', 'threadId', 'runId', 'nodeId', 'providerThreadId', 'providerTurnId', 'nativeItemRef', 'parentItemId', 'ordinal', 'status', 'title', 'startedAt', 'completedAt', 'updatedAt', 'type', 'toolName', 'input', 'output', 'results', 'result', 'exitCode', 'viewedImagePath']);
// A turn item that is a tool call, and the name of its tool when the item does not carry one.
const T3_CALLS = { command_execution: 'command', dynamic_tool: 'tool', file_change: 'file_change', web_search: 'web_search', file_search: 'file_search', subagent: 'subagent' };
const T3_BOOKKEEPING = new Set(['checkpoint', 'notification', 'todo_list']);

/** Runs `read` on T3 Code's store with a function that gives one table's rows for a thread, or returns null when the store cannot be read. */
function withT3Rows(threadId, read) {
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite || !existsSync(T3_STORE)) return null;
  const db = new sqlite.DatabaseSync(T3_STORE, { readOnly: true });
  try {
    return read((table, order) => db.prepare(`select * from orchestration_v2_projection_${table} where thread_id = ? order by ${order}`).all(threadId));
  } finally {
    db.close();
  }
}

/** The provider's own id for the session that a T3 Code thread ran, or null when the provider gave none. */
const nativeSessionId = (rows) => rows('run_attempts', 'attempt_ordinal').map((row) => JSON.parse(row.payload_json).nativeThreadId).find(Boolean) ?? null;

/**
 * What T3 Code's store says of one of its threads, or null when the store cannot be read. `held` is
 * whether the store has the thread. `sessionId` is the provider's own id for the session the thread ran,
 * which is how that provider's harness names the session's log, or null when the provider gave none.
 */
export function t3Thread(threadId) {
  return withT3Rows(threadId, (rows) => ({ held: rows('runs', 'ordinal').length > 0, sessionId: nativeSessionId(rows) }));
}

/** The session T3 Code's store holds for one of its threads, or null when it holds none. */
export function readT3Thread(threadId) {
  return withT3Rows(threadId, (rows) => {
    const runs = rows('runs', 'ordinal');
    if (runs.length === 0) return null;
    const session = newSession('T3 Code');
    const turnOf = new Map(runs.map((run) => [run.run_id, run.ordinal]));
    const first = JSON.parse(runs[0].payload_json);
    session.sessionId = nativeSessionId(rows) ?? threadId;
    if (first.modelSelection?.model) session.models.add(first.modelSelection.model);
    // Each provider names its thinking level its own way: effort, reasoningEffort, thought_level, reasoning.
    for (const option of first.modelSelection?.options ?? []) if (/effort|thought|thinking|reasoning/i.test(option.id ?? '')) session.efforts.add(option.value);
    session.start = first.requestedAt ?? first.startedAt ?? null;
    let calls = 0;
    for (const row of rows('turn_items', 'ordinal')) {
      const item = JSON.parse(row.payload_json);
      const turn = turnOf.get(row.run_id) ?? 0;
      const push = (event) => session.events.push({ turn, at: item.startedAt ?? null, ...event });
      if (T3_BOOKKEEPING.has(item.type)) continue; // what the harness keeps for itself: changed files, notices to its user, the plan it shows
      if (turn === 1) session.end = item.completedAt ?? item.updatedAt ?? session.end;
      if (item.type === 'user_message') push({ kind: 'prompt', text: item.text ?? '' });
      else if (item.type === 'reasoning') push({ kind: 'thinking', text: item.text ?? '' });
      else if (item.type === 'assistant_message') push({ kind: 'reply', text: item.text ?? '' });
      else if (['system_notice', 'compaction', 'error'].includes(item.type)) push({ kind: 'system', ...(item.type === 'compaction' ? { compaction: true } : {}), text: `${item.title ?? item.type}: ${item.message ?? JSON.stringify(item.failure ?? '')}` });
      else if (item.type in T3_CALLS) {
        const number = ++calls;
        // A call's input is what the item names as input, or else every field that is the item's own.
        const own = Object.fromEntries(Object.entries(item).filter(([key]) => !T3_COMMON.has(key)));
        const tool = item.toolName ?? /^([a-z_]+)(?::|$)/.exec(item.title ?? '')?.[1] ?? T3_CALLS[item.type]; // a title such as "powershell: process exited with status 1"
        push({ kind: 'call', number, tool, input: item.input === undefined ? own : parsed(item.input) });
        const output = item.output ?? item.results ?? item.result;
        const text = `${item.status === 'completed' ? '' : `[the call ended ${item.status}] `}${output === undefined ? '' : typeof output === 'string' ? output : JSON.stringify(output)}`;
        const viewed = item.viewedImagePath ?? /^Read image file `([^`]+)`/.exec(typeof output === 'string' ? output : '')?.[1];
        const mime = /media_type: (\S+)/.exec(typeof output === 'string' ? output : '')?.[1] ?? 'image/png';
        session.events.push({ turn, at: item.completedAt ?? null, kind: 'result', number, text, pictures: viewed ? [{ mime, viewed }] : [] });
      } else push({ kind: 'unknown', text: `${item.type}: ${JSON.stringify(item)}` });
    }
    return session;
  });
}

/** The session a log holds, or null when no harness this reader knows wrote it. */
export function readSession(log) {
  const text = readFileSync(log, 'utf8');
  const entries = [...jsonLines(text)];
  const session = codexSession(entries) ?? antigravitySession(entries, log) ?? claudeSession(entries);
  // A log that is still being written, or was cut, ends in a line that is no JSON. The test's record must say so.
  const broken = text.split('\n').filter((line) => line.trim()).length - entries.length;
  if (session && broken) session.events.push({ turn: 1, at: null, kind: 'unknown', text: `${broken} line${broken === 1 ? '' : 's'} of the log could not be read as JSON: the log is cut or still being written` });
  return session;
}

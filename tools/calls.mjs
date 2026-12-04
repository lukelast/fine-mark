#!/usr/bin/env node
// The audit view of one contestant session: every tool call, in order, read from the harness's own
// session log, with the contestant's replies and reasoning summaries between them.
//
//   node tools/calls.mjs <results/contestant-dir> <from-memory|from-reference> [--max 500] [--call N] [--write] [--log <file>] [--days 7]
//
// The test is the session's first turn: the task, up to the contestant's final reply. The follow-up
// question is the second turn and prints under its own heading; its calls are not the test's.
// Each call prints as `#N <tool> <input>`, the input cut to --max characters, followed by the start
// of its result. --call N prints call N's input whole: read every command or script that was cut.
// Anything in the log this script does not recognise prints as `[?]`, so nothing is silently dropped.
// --write merges the measured facts into the contestant's run.json: model and effort, and for the
// test its date, sessionId, durationSec, toolCalls and, once the follow-up is answered, explanation.
// It refuses when the session ran a model or effort other than the one run.json names, and when the
// SVG on disk changed after the first turn ended.
// Reads Claude Code, Codex and Antigravity logs. Antigravity stamps a step when it starts, not when
// it ends, so its durationSec runs to the start of the final reply and is a few seconds short.

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TESTS, claudeTurnOpener, fail, findSessionLog, jsonLines, parseArgs, splitAntigravityModel, textOf } from './sessions.mjs';

/** One line, cut to `max` characters. A cut keeps the end too: what follows a long heredoc is where a command acts. */
const clip = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const tail = Math.round(max / 2);
  if (flat.length <= max + tail) return flat;
  return `${flat.slice(0, max)} … [${flat.length - max - tail} chars cut] … ${flat.slice(-tail)}`;
};

/** Tool results carry whole images as base64; name them instead of printing them. */
function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? '');
  return content
    .map((part) => {
      if (part?.type === 'image' || part?.type === 'input_image') return '[image]';
      return part?.text ?? JSON.stringify(part);
    })
    .join(' ');
}

const newSession = (harness) => ({ harness, sessionId: null, models: new Set(), efforts: new Set(), start: null, end: null, events: [] });

// --- Claude Code ---

function claudeSession(entries) {
  const session = newSession('Claude Code');
  const numbers = new Map();
  const opensTurn = claudeTurnOpener();
  let turn = 0;
  for (const entry of entries) {
    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      const { preTokens, postTokens } = entry.compactMetadata ?? {};
      session.events.push({ turn, kind: 'system', text: `Claude Code compacted the session's context here, from ${preTokens} tokens to ${postTokens}.` });
    }
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    if (entry.isCompactSummary) continue; // the harness's own summary of the session so far, not a message to the contestant
    const content = entry.message?.content;
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    if (opensTurn(entry)) turn++;
    const push = (event) => session.events.push({ turn, ...event });
    if (entry.isSidechain) push({ kind: 'unknown', text: 'sidechain entry (a sub-agent ran)' });
    session.sessionId ??= entry.sessionId;
    if (turn === 1) {
      session.start ??= entry.timestamp;
      session.end = entry.timestamp ?? session.end;
      if (entry.type === 'assistant' && entry.message?.model) session.models.add(entry.message.model);
      if (entry.type === 'assistant' && entry.effort) session.efforts.add(entry.effort);
    }
    for (const part of parts) {
      if (part.type === 'thinking') push({ kind: 'thinking', text: part.thinking });
      else if (part.type === 'text' && entry.type === 'assistant') push({ kind: 'reply', text: part.text });
      else if (part.type === 'text') continue; // the message sent to the contestant
      else if (part.type === 'tool_use' || part.type === 'server_tool_use') {
        if (numbers.has(part.id)) continue;
        numbers.set(part.id, numbers.size + 1);
        push({ kind: 'call', number: numbers.size, tool: part.name, input: JSON.stringify(part.input) });
      } else if (part.type === 'tool_result') {
        push({ kind: 'result', number: numbers.get(part.tool_use_id), text: resultText(part.content) });
      } else push({ kind: 'unknown', text: `${part.type}: ${JSON.stringify(part)}` });
    }
  }
  return turn ? session : null;
}

// --- Codex ---

function codexSession(entries) {
  const session = newSession('Codex');
  const numbers = new Map();
  let turn = 0;
  let sawCodex = false;
  for (const entry of entries) {
    const payload = entry.payload ?? {};
    const push = (event) => session.events.push({ turn, ...event });
    if (entry.type === 'session_meta') {
      sawCodex = true;
      session.sessionId = payload.id;
    }
    if (entry.type === 'event_msg' && payload.type === 'task_started') {
      turn++;
      if (turn === 1) session.start = entry.timestamp;
    }
    if (entry.type === 'event_msg' && payload.type === 'task_complete' && turn === 1) session.end = entry.timestamp;
    if (entry.type === 'turn_context' && turn <= 1) {
      if (payload.model) session.models.add(payload.model);
      if (payload.effort) session.efforts.add(payload.effort);
    }
    if (entry.type === 'event_msg' && payload.type === 'item_completed') {
      const item = payload.item ?? {};
      // What a call did once it ran: the exact command line or the image it opened.
      if (item.type === 'CommandExecution') push({ kind: 'ran', text: (item.command ?? []).slice(2).join(' ') || JSON.stringify(item.command) });
      else if (item.type === 'ImageView') push({ kind: 'ran', text: `view image ${item.path}` });
      else if (item.type === 'FileChange') push({ kind: 'ran', text: Object.entries(item.changes ?? {}).map(([file, change]) => `${change.type} file ${file}`).join(', ') });
      else if (item.type === 'AgentMessage') push({ kind: 'reply', text: textOf(item.content) });
      else if (!['UserMessage', 'Reasoning'].includes(item.type)) push({ kind: 'unknown', text: `${item.type}: ${JSON.stringify(item)}` });
    }
    if (entry.type !== 'response_item') continue;
    if (/_call$/.test(payload.type)) {
      numbers.set(payload.call_id ?? payload.id, numbers.size + 1);
      const input = payload.input ?? payload.arguments ?? payload.action ?? payload;
      push({ kind: 'call', number: numbers.size, tool: payload.name ?? payload.type, input: typeof input === 'string' ? input : JSON.stringify(input) });
    } else if (/_call_output$/.test(payload.type)) {
      push({ kind: 'result', number: numbers.get(payload.call_id), text: resultText(payload.output) });
    } else if (payload.type === 'reasoning') {
      const summary = textOf(payload.summary);
      if (summary) push({ kind: 'thinking', text: summary });
    } else if (!['message', 'additional_tools', 'configuration_update'].includes(payload.type)) {
      push({ kind: 'unknown', text: `${payload.type}: ${JSON.stringify(payload)}` });
    }
  }
  return sawCodex ? session : null;
}

// --- Antigravity ---

function antigravitySession(entries, log) {
  if (!entries.some((entry) => entry.type === 'USER_INPUT' && 'step_index' in entry)) return null;
  const session = newSession('Antigravity');
  session.sessionId = path.basename(path.resolve(log, '../../..')); // brain/<conversation>/.system_generated/logs/<file>
  const waiting = []; // calls whose results are still to come: one GENERIC step each, in the order called
  let calls = 0;
  let turn = 0;
  for (const entry of entries) {
    if (entry.type === 'USER_INPUT') turn++;
    const push = (event) => session.events.push({ turn, ...event });
    if (turn === 1) {
      // A step is stamped when it starts, so the first turn ends at the start of its final reply.
      session.start ??= entry.created_at;
      session.end = entry.created_at ?? session.end;
    }
    // A command the harness moved to the background is logged while RUNNING; a system message reports its end.
    const inBackground = entry.type === 'GENERIC' && entry.status === 'RUNNING';
    if (entry.status !== 'DONE' && !inBackground) push({ kind: 'unknown', text: `step ${entry.step_index} (${entry.type}) ended ${entry.status}` });
    if (entry.type === 'USER_INPUT') continue; // the message sent to the contestant
    if (entry.type === 'PLANNER_RESPONSE') {
      if (turn === 1 && entry.model) {
        const { model, effort } = splitAntigravityModel(entry.model);
        session.models.add(model);
        if (effort) session.efforts.add(effort);
      }
      if (entry.thinking) push({ kind: 'thinking', text: entry.thinking });
      if (entry.content) push({ kind: 'reply', text: entry.content });
      for (const call of entry.tool_calls ?? []) {
        waiting.push(++calls);
        push({ kind: 'call', number: calls, tool: call.name, input: JSON.stringify(call.args) });
      }
    } else if (entry.type === 'GENERIC' && waiting.length) {
      const text = String(entry.content ?? '').replace(/^(?:(?:Created|Completed) At: \S+\s+)+/, '');
      push({ kind: 'result', number: waiting.shift(), text: entry.media ? `${text} [image]` : text });
    } else if (entry.type === 'SYSTEM_MESSAGE') {
      push({ kind: 'system', text: entry.content });
    } else push({ kind: 'unknown', text: `${entry.type}: ${JSON.stringify(entry)}` });
  }
  return session;
}

// --- main ---

const { positional, options } = parseArgs(process.argv.slice(2), { max: 500, call: 0, write: false });
const [dirArg, test] = positional;
if (!dirArg || !TESTS.includes(test)) {
  fail('usage: node tools/calls.mjs <results/contestant-dir> <from-memory|from-reference> [--max 500] [--call N] [--write] [--log <file>] [--days 7]');
}
const contestantDir = path.resolve(dirArg);
const log = findSessionLog(contestantDir, test, options);
const entries = [...jsonLines(readFileSync(log, 'utf8'))];
const session = codexSession(entries) ?? antigravitySession(entries, log) ?? claudeSession(entries);
if (!session) fail(`no session found in ${log}`);

if (options.call) {
  const call = session.events.find((event) => event.kind === 'call' && event.number === options.call);
  if (!call) fail(`no call #${options.call} in this session`);
  console.log(`#${call.number} ${call.tool}\n${call.input.replace(/\\r?\\n/g, '\n')}`);
  process.exit(0);
}

const during = (turn) => session.events.filter((event) => event.turn === turn);
const toolCalls = during(1).filter((event) => event.kind === 'call').length;
const followUp = session.events.filter((event) => event.turn > 1);
const explanation = during(2).filter((event) => event.kind === 'reply').at(-1)?.text.trim() ?? null;
const durationSec = session.start && session.end ? Math.round((Date.parse(session.end) - Date.parse(session.start)) / 1000) : null;
const models = [...session.models];
const efforts = [...session.efforts];

// The drawing is what the first turn left on disk. A later write means the file is not that drawing.
const svgFile = path.join(contestantDir, `${test}.svg`);
const changedAfter =
  existsSync(svgFile) && session.end ? Math.round((statSync(svgFile).mtimeMs - Date.parse(session.end)) / 1000) : 0;
const problems = [
  !existsSync(svgFile) && `${path.basename(svgFile)} does not exist`,
  changedAfter > 2 && `${path.basename(svgFile)} was changed ${changedAfter} s after the first turn ended`,
  followUp.some((event) => event.kind === 'call') && 'the contestant made tool calls after the first turn',
].filter(Boolean);

function print(event) {
  if (event.kind === 'call') console.log(`#${event.number} ${event.tool} ${clip(event.input, options.max)}`);
  else if (event.kind === 'result') console.log(`   -> ${clip(event.text, 200)}`);
  else if (event.kind === 'ran') console.log(`   ran: ${clip(event.text, 200)}`);
  else if (event.kind === 'unknown') console.log(`[?] ${clip(event.text, options.max)}`);
  else console.log(`[${event.kind}] ${clip(event.text, options.max)}`);
}

console.log(`log        ${log}`);
console.log(`session    ${session.harness} ${session.sessionId ?? ''}`);
console.log(`model      ${models.join(', ') || 'unknown'}   effort ${efforts.join(', ') || 'unknown'}`);
console.log(`ran        ${session.start} to ${session.end} (${durationSec} s)`);
console.log(`tool calls ${toolCalls}`);
for (const problem of problems) console.log(`WARNING    ${problem}`);
console.log('');
during(1).forEach(print);
if (followUp.length) {
  console.log('\n--- after the first turn (the follow-up) ---');
  followUp.forEach(print);
}

if (options.write) {
  const runFile = path.join(contestantDir, 'run.json');
  const run = existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) : {};
  if (models.length !== 1 || efforts.length !== 1) fail(`\nnot written: the session ran ${models.length} models and ${efforts.length} effort levels; it must be one of each.`);
  run.model ??= models[0];
  run.effort ??= efforts[0];
  if (run.model !== models[0] || run.effort !== efforts[0]) {
    fail(`\nnot written: run.json says ${run.model} at ${run.effort}, but this session ran ${models[0]} at ${efforts[0]}.`);
  }
  if (changedAfter > 2) fail(`\nnot written: ${path.basename(svgFile)} is not the drawing the first turn left.`);
  run.tests ??= {};
  // The measured facts are rewritten on every run of this script; the auditor's own fields are kept.
  run.tests[test] = {
    ...run.tests[test],
    date: session.start?.slice(0, 10),
    sessionId: session.sessionId,
    durationSec,
    toolCalls,
    ...(explanation ? { explanation } : {}),
  };
  writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
  console.log(`\nwrote date, sessionId, durationSec, toolCalls${explanation ? ' and explanation' : ''} for ${test} to ${path.relative(process.cwd(), runFile)}`);
}

#!/usr/bin/env node
// Record one finished test from the harness's own session log: the evidence the audit reads, and the
// measured facts the report shows.
//
//   node tools/record.mjs <results/contestant-dir> <from-memory|from-reference> [--log <file>] [--days 7]
//
// It takes the session of the thread that run.json names as the test's threadId: T3 Code's store gives
// the provider's own id for that session, and the Claude Code, Codex and Antigravity session stores name
// each log by that id. The session must have been asked for results/<contestant>/<test>/<test>.svg. When
// run.json names no threadId, as for a run that T3 Code did not launch, it takes the newest session whose
// opening message asks for that drawing (--log names the session log directly instead). When no session
// store holds the session, it reads the thread from T3 Code's own store, which keeps the calls of every
// provider but no picture and no usage. It writes into <contestant-dir>/audit/:
//   <test>.calls.json   every tool call of the session in order: its time, tool, whole input, result,
//                       the pictures it returned and the marks below, with the contestant's replies and
//                       reasoning between the calls. `together` names the other calls that the model
//                       made in the same reply. The follow-up turn is kept apart.
//   <test>.calls.txt    the same record as text, for reading. It cuts the body of an SVG, and where a
//                       long input repeats lines of an earlier call it names that call in their place.
//                       `no label` on a call's first line asks the auditor for a line that says what
//                       the call did: calls.mjs says which calls those are.
//   <test>.pictures/    every picture a call returned, named <call>-<n>.
//   <test>.log.jsonl    a copy of the harness's session log. A harness can remove its own log; this
//                       script then reads the copy, so the record can be made again at any time.
// A mark points at a call the auditor must judge. It never judges:
//   listing   the call may print the names of files: a listing command, a glob, a directory read in a script
//   outside   the call names a path outside the test's folder that is neither installed software nor,
//             on from-reference, the reference
//   network   the call may reach the network
//   agent     the call may start another agent or model
//   tool      the call uses a tool that comes from outside the harness
// It then writes the measured facts into run.json, for the test: its date, sessionId, durationSec,
// toolCalls, compactions, tokens, costUsd and, once the follow-up is answered, explanation. When the
// session is another one than run.json held for the test, the earlier session's audit goes: it was an
// audit of other calls.
// usage.mjs defines the token fields. The test is the session's first turn, so the follow-up adds
// nothing to these numbers.
// It writes nothing when run.json names a thread that is not this test's, when the session ran a model
// or effort other than the one run.json names, and when the SVG on disk changed after the first turn ended.

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { callList, indent, inputStrings, linesUnder, needsLine } from './calls.mjs';
import { readSession, readT3Thread, t3Thread } from './log.mjs';
import { TESTS, fail, localDate, parseArgs, readRun, root, shownPath, svgPath, updateTest } from './project.mjs';
import { claudeMemoryFiles, findLogs, logOf, mentions } from './sessions.mjs';
import { readUsage } from './usage.mjs';

const USAGE = 'usage: node tools/record.mjs <results/contestant-dir> <from-memory|from-reference> [--log <file>] [--days 7]';
const { positional, options } = parseArgs(process.argv.slice(2), { log: null, days: 7 }, USAGE);
const [dirArg, test] = positional;
if (positional.length !== 2 || !TESTS.includes(test)) fail(USAGE);
const contestantDir = path.resolve(dirArg);
const contestant = path.basename(contestantDir);
const runFile = path.join(contestantDir, 'run.json');
const run = readRun(runFile);
if (!run.model || !run.effort) fail(`not recorded: ${shownPath(runFile)} must name the contestant's model and effort. The session is checked against them.`);

// The thread that run.json names ties the test to its session: T3 Code's store holds the provider's own
// id for the session of each thread it launched, and the harness names the session's log by that id.
const threadId = run.tests?.[test]?.threadId;
const thread = threadId ? t3Thread(threadId) : null;
if (threadId && run.harness === 'T3 Code' && !thread?.held) {
  fail(thread
    ? `not recorded: T3 Code's store holds no thread with the threadId that run.json names for ${test}. Correct it: ${threadId}`
    : `not recorded: T3 Code's store could not be read, so the thread that run.json names for ${test} cannot be checked. Reading the store needs Node 22.13 or later.`);
}
const wanted = thread?.sessionId ?? null;

// The harness's own log when it still has one, else the copy of it that an earlier run of this script
// kept, and otherwise what T3 Code's store holds for the thread.
const drawing = `results/${contestant}/${test}/${test}.svg`;
const asks = (message) => mentions(message, drawing);
const auditDir = path.join(contestantDir, 'audit');
const keptLog = path.join(auditDir, `${test}.log.jsonl`);
let log = null;
let later = null; // the log of another session that was asked for this drawing, written after the thread's own
if (options.log) {
  log = path.resolve(options.log);
  if (!existsSync(log)) fail(`log not found: ${log}`);
} else {
  const asked = findLogs(asks, options.days); // newest first
  if (wanted) {
    log = logOf(wanted, options.days);
    if (log && !asked.includes(log)) fail(`not recorded: the thread that run.json names for ${test} ran session ${wanted}, and that session was not asked for ${drawing}.`);
    if (log && asked[0] !== log) later = asked[0];
  } else {
    // No thread to choose by: a run that T3 Code did not launch.
    if (asked.length > 1) console.error(`${asked.length} sessions were asked for this drawing, and run.json names no T3 Code thread to choose by; using the newest.`);
    log = asked[0] ?? null;
  }
  if (!log && existsSync(keptLog)) log = keptLog;
}
const session = log ? readSession(log) : threadId ? readT3Thread(threadId) : null;
// Antigravity names a session by the folder its log is in, which the kept copy has left: run.json holds the name.
if (session && log) session.sessionId ??= run.tests?.[test]?.sessionId ?? null;
if (!session) {
  fail(log
    ? `no session found in ${log}`
    : `not recorded: no Claude Code, Codex or Antigravity session ${wanted ? `has the id ${wanted}` : `was asked for ${drawing}`}, and ${threadId ? 'T3 Code holds no thread with the threadId in run.json' : 'run.json names no threadId to look up in T3 Code'}. Pass --log <file>.`);
}
// A log passed with --log, a kept log and a thread in T3 Code's store were not found by what they ask for,
// and an Antigravity log holds no session id to check: the task the session was given must name this test's drawing.
if (!asks(session.events.find((event) => event.kind === 'prompt')?.text ?? '')) {
  fail(`not recorded: the session in ${log ?? `the T3 Code thread that run.json names for ${test}`} was not asked for ${drawing}.${log === keptLog ? ' The kept log is from another test or contestant: delete it.' : ''}`);
}
if (wanted && session.sessionId !== wanted) {
  fail(`not recorded: ${log} holds session ${session.sessionId}, but the thread that run.json names for ${test} ran session ${wanted}.${log === keptLog ? ' The kept log is from another attempt: delete it.' : ''}`);
}

// --- identity and timing ---

const models = [...session.models];
const efforts = [...session.efforts];
if (models.length !== 1 || efforts.length !== 1) {
  fail(`not recorded: the session ran ${models.length} models and ${efforts.length} effort levels; it must be one of each.`);
}
if (run.model !== models[0] || run.effort !== efforts[0]) {
  fail(`not recorded: run.json says ${run.model} at ${run.effort}, but this session ran ${models[0]} at ${efforts[0]}.`);
}
// The drawing is what the first turn left on disk. A later write means the file is not that drawing.
const svgFile = svgPath(contestantDir, test);
const changedAfter = existsSync(svgFile) && session.end ? Math.round((statSync(svgFile).mtimeMs - Date.parse(session.end)) / 1000) : 0;
if (changedAfter > 2) fail(`not recorded: ${path.basename(svgFile)} was changed ${changedAfter} s after the first turn ended, so it is not the drawing the test produced.`);
const durationSec = session.start && session.end ? Math.round((Date.parse(session.end) - Date.parse(session.start)) / 1000) : null;

// --- where a path points ---

const slashed = (file) => file.replace(/\\+/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
const rootKey = slashed(root).toLowerCase();
const ownDir = `results/${contestant}/${test}`.toLowerCase();
const SOFTWARE = /^(?:[a-z]:\/(?:program files|program|programdata|windows|msys64|python\d*)|[a-z]:\/users\/[^/]+\/appdata\/local\/(?:programs|microsoft\/windowsapps)|\/(?:usr|bin|mingw64|dev|proc|etc)(?:\/|$))/;
// Files of the project root, written as a bare name. Whatever folder the call ran in, the name is what matters.
const ROOT_FILES = /(?<![\w./\\-])(?:original-cropped\.png|original-full\.png|report\.html|how-it-works\.html|ORCHESTRATOR\.md|AUDITOR\.md|README\.md|run\.json)\b/g;
// A path as a call writes it: from a drive, from Git Bash's /c/, from the home folder, from ./ or ../, or from a project folder.
// A drive letter is one that does not end a word, which leaves out the "p:" of "http:" and the "e:" of "file:".
const PATHS = /(?:file:\/+)?(?<![A-Za-z])[A-Za-z]:[\\/]+[^"'\s`,;<>|*?]{3,}|(?<![\w.:\/])\/[a-z]\/[^"'\s`,;<>|*?]+|(?<![\w./\\-])~[\\/][^"'\s`,;<>|*?]*|(?<![\w./\\-])(?:\.\.?[\\/](?=[\w.])|results[\\/]|prompts[\\/]|tools[\\/])[^"'\s`,;<>|*?]*/g;

/** A path as written in a call, made absolute against the directory the call ran in. */
function absolute(token, cwd) {
  let file = slashed(token.replace(/^file:\/+/, '')).replace(/[.,:'")\]}]+$/, '');
  file = file.replace(/^\/([a-z])(?=\/|$)/i, '$1:');
  if (file.startsWith('~')) return null; // the user's home: never the contestant's own
  if (/^[a-z]:/i.test(file) || file.startsWith('/')) return path.posix.normalize(file); // `..` can lead out of the folder the path starts in
  const base = /^(?:results|prompts|tools)\//.test(file) ? root : cwd;
  return slashed(path.resolve(base, file));
}

/** 'own', 'reference', 'software', 'ancestor' (a folder the test's folder is in) or 'outside'. */
function place(token, cwd) {
  const name = slashed(token).split('/').at(-1).toLowerCase();
  if (!/[\\/]/.test(token)) return name === 'original-cropped.png' ? 'reference' : 'outside'; // a bare name from ROOT_FILES
  // The drawing reached from its own folder or from a folder under it, as a script run there writes it.
  if (/^\.\.?[\\/][^\\/]+$/.test(token) && name === `${test}.svg`) return 'own';
  const file = absolute(token, cwd);
  if (file === null) return 'outside';
  const key = file.toLowerCase();
  if (SOFTWARE.test(key)) return 'software';
  if (key !== rootKey && !key.startsWith(`${rootKey}/`)) return 'outside';
  const inside = key.slice(rootKey.length + 1);
  if (inside === 'original-cropped.png') return 'reference';
  if (inside === ownDir || inside.startsWith(`${ownDir}/`)) return 'own';
  if (inside === '' || `${ownDir}/`.startsWith(`${inside}/`)) return 'ancestor';
  return 'outside';
}

// --- marks ---

const snippet = (text, index, length) => text.slice(Math.max(0, index - 50), index + length + 70).replace(/\s+/g, ' ').trim();

const LISTING_TOOLS = /^(?:Glob|Grep|LS|list_dir|ListDir|list_directory|find_by_name|grep_search|search_files|file_search|codebase_search)$/;
const LISTINGS = [
  // A listing command, and not a variable of the same name in a script: `tree = ...`, `dir.name`.
  /(?:^|[\s;&|(`'"{])(?:ls|dir|tree|gci|du)(?=[\s;|&)"'`]|$)(?!\s*[=.(:,\]])/gm,
  /\bfind\s+(?:[.\/~"'$]|\S+\s+-[a-z])/g,
  /Get-ChildItem|\bGet-Item\b[^|;\n]*\*|Resolve-Path[^|;\n]*\*/gi,
  /os\.listdir|os\.walk|os\.scandir|\.iterdir\(|\.rglob\(|\.glob\(|glob\.i?glob|\bglob\(|readdirSync|readdir\(|Enumerate(?:Files|Directories|FileSystemEntries)|Get(?:Files|Directories|FileSystemEntries)\(|FindFirstFile|directory_iterator/g,
  /\bgit\s+(?:-C\s+\S+\s+)?(?:status|ls-files|ls-tree|diff|log|show|stash|grep)\b/g,
  /(?:^|[\s;&|(])rg\s|\bgrep\s+-[a-zA-Z]*[rRl]|\bfindstr\s+\/s|Select-String[^|;\n]*\*/gm,
  // A wildcard in a path: folder/*, name* and *.png. Arithmetic (a/b*c), comments (/* */) and regular
  // expressions (\d*) look alike and are left out by what must stand before and after the star.
  /[\w.)"'$}-][\\/]\*(?=[\w."'\s;)]|$)/gm,
  /(?:\/[\w.-]+|\\[\w.-]{2,})\*(?=["'\s;)]|$)/gm,
  /(?<![\w)\]])\*\.[A-Za-z]{2,5}\b/g,
];
const NETWORK = [
  /https?:\/\/(?!www\.w3\.org|localhost|127\.0\.0\.1)[^\s"'`)<>]+/g,
  // As a command with a flag or an address after it, which leaves out the word "curl" in a drawing's comments.
  /(?:^|[\s;&|(`])(?:curl|wget)\s+(?:-|["']?https?:|\S+\.\S+)/gm,
  /\b(?:Invoke-WebRequest|iwr|Invoke-RestMethod|irm|Start-BitsTransfer)\b/g,
  /\b(?:pip3?|uv|conda|npm|pnpm|yarn|winget|choco|scoop|apt|apt-get|brew|cargo|go|gem)\s+(?:install|add|get)\b|\bnpx\s/g,
  /\bgit\s+(?:clone|fetch|pull|ls-remote|submodule)\b/g,
  /urllib\.request|urlopen|\brequests\.(?:get|post|request)|\bhttpx\.|aiohttp|fetch\(\s*['"`]https?:|\bsocket\.|WebClient|HttpClient/g,
  /^web search\b.*/gm, // an action as log.mjs names it
];
const NETWORK_TOOLS = /web|fetch|browser|navigate|http/i;
const AGENTS = [
  /\b(?:claude|codex|gemini|agy|antigravity|ollama|aider|llm)\s+(?:-p|--print|exec|run|chat|-m)\b/g,
  /\b(?:import|from)\s+(?:anthropic|openai|google\.generativeai|google\.genai|ollama)\b/g,
  /^sub-agent\b.*/gm, // an action as log.mjs names it
];
const AGENT_TOOLS = /^(?:Agent|Task|SendMessage)$|delegate|spawn|subagent/i;
// A tool that brings in what is outside the harness's own tools: an MCP server's tool, or a skill of the machine.
const OUTSIDE_TOOLS = /^mcp|^Skill$/i;

/** A whole field of a call's input that is a drawing: its body is drawing, not commands. */
const isSvg = (text) => /^\s*(?:<\?xml|<svg)/.test(text);

/** Every string a call's input holds, as one text, without the drawings and without the call's label. */
const inputText = (input) => inputStrings(input, { labels: false }).filter((text) => !isSvg(text)).join('\n');

function marksOf(call, cwd) {
  const marks = [];
  const seen = new Set();
  const add = (kind, text) => {
    const key = `${kind}:${text.toLowerCase()}`;
    if (!seen.has(key) && marks.filter((mark) => mark.kind === kind).length < 6) marks.push({ kind, text });
    seen.add(key);
  };
  const text = [inputText(call.input), ...call.ran].join('\n');
  if (LISTING_TOOLS.test(call.tool)) add('listing', `the ${call.tool} tool`);
  if (NETWORK_TOOLS.test(call.tool)) add('network', `the ${call.tool} tool`);
  if (AGENT_TOOLS.test(call.tool)) add('agent', `the ${call.tool} tool`);
  if (OUTSIDE_TOOLS.test(call.tool)) add('tool', call.tool);
  for (const action of call.ran) if (/^mcp tool /.test(action)) add('tool', action.slice(0, 120)); // an action as log.mjs names it
  for (const [kind, patterns] of [['listing', LISTINGS], ['network', NETWORK], ['agent', AGENTS]]) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      const match = pattern.exec(text);
      if (match) add(kind, snippet(text, match.index, match[0].length));
    }
  }
  for (const token of [...(text.match(PATHS) ?? []), ...(text.match(ROOT_FILES) ?? [])]) {
    const where = place(token, cwd);
    if (where === 'outside' || (where === 'reference' && test === 'from-memory')) add('outside', token.replace(/[.,:'")\]}]+$/, ''));
  }
  return marks;
}

/** The directory later commands run in, when this call changed it. */
function nextCwd(call, cwd) {
  const named = call.input && typeof call.input === 'object' ? call.input.Cwd ?? call.input.cwd ?? call.input.workdir : null;
  if (typeof named === 'string' && named) return absolute(named, cwd) ?? cwd;
  const text = [inputText(call.input), ...call.ran].join('\n');
  // A change of directory, and not a variable of the same name in a script: `cd = ...`.
  const moves = [...text.matchAll(/(?:^|[\s;&|(])(?:cd|pushd|Set-Location|sl)\s+(?![=.(:,\]])(?:-(?:Literal)?Path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/gm)];
  const target = moves.at(-1)?.slice(1).find(Boolean);
  return target ? absolute(target, cwd) ?? cwd : cwd;
}

// --- the record ---

const picturesName = `${test}.pictures`;
const picturesDir = path.join(auditDir, picturesName);
mkdirSync(picturesDir, { recursive: true });
const savedPictures = new Set(); // file names in picturesDir that this record names

const startMs = Date.parse(session.start);
const seconds = (at) => (at && Number.isFinite(startMs) ? Math.max(0, Math.round((Date.parse(at) - startMs) / 1000)) : null);
const RESULT_KEPT = 50_000;
const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

const prompts = session.events.filter((event) => event.kind === 'prompt');
const record = { test: [], followUp: [] };
const calls = new Map();
const startTimes = new Map(); // call → when each of its actions started, beside call.ran
const unsure = []; // actions the log does not tie to one call: the calls that were running when each started
const replies = new Map(); // the name of a reply of the model → the calls it made
let lastCall = null;
for (const event of session.events) {
  const list = event.turn > 1 ? record.followUp : record.test;
  if (event.kind === 'prompt') {
    // The task and the follow-up question have their own places in the record. A later message is kept where it came.
    if (event.turn > 2) list.push({ kind: 'prompt', at: seconds(event.at), text: String(event.text ?? '') });
  } else if (event.kind === 'call') {
    lastCall = { kind: 'call', n: event.number, at: seconds(event.at), tool: event.tool, input: event.input, ran: [], ...(event.waitedFor ? { waitedFor: event.waitedFor } : {}), result: null, resultLength: 0, pictures: [], marks: [] };
    calls.set(event.number, lastCall);
    list.push(lastCall);
    if (event.request !== undefined) (replies.get(event.request) ?? replies.set(event.request, []).get(event.request)).push(lastCall);
  } else if (event.kind === 'ran' && lastCall) {
    // A command that outlived the call that started it is logged during a later call. The log notes
    // actions as they end; a call's actions are listed as they started, which is the order of its pictures.
    const owner = calls.get(event.number) ?? lastCall;
    const starts = (startTimes.get(owner) ?? startTimes.set(owner, []).get(owner));
    const index = Number.isFinite(event.startedMs) ? starts.findLastIndex((ms) => ms <= event.startedMs) + 1 : starts.length;
    owner.ran.splice(index, 0, event.text);
    starts.splice(index, 0, event.startedMs ?? Infinity);
    if (event.unsure) unsure.push(event.unsure);
  } else if (event.kind === 'result' && calls.has(event.number)) {
    const call = calls.get(event.number);
    const text = String(event.text ?? '');
    call.result = call.result === null ? text.slice(0, RESULT_KEPT) : `${call.result}\n${text}`.slice(0, RESULT_KEPT);
    call.resultLength += text.length;
    // The file a picture shows, when the log gives it: the nth view of a call that looks at several.
    // Codex logs each file a call views as an action of its own. Any other picture is image data that the
    // call's program returned, and a file name in the program's text says nothing about it. In the other
    // harnesses the call is itself the view, and its input names the file.
    const views = call.ran.map((line, index) => ({ file: /^view image (.+)$/.exec(line)?.[1], at: startTimes.get(call)?.[index] })).filter((view) => view.file);
    const named = session.harness === 'Codex' ? [] : inputText(call.input).match(/[^\s"'`]+\.(?:png|jpe?g|webp|gif|bmp)\b/gi) ?? [];
    const asked = [...views.map((view) => view.file), ...named];
    // Views that a call started together come back in an order the log does not give. Neither does it
    // say which picture is which when a call returns image data beside the files it viewed.
    const together = views.length > 1 && views.some((view, index) => index > 0 && !(view.at - views[index - 1].at > 5));
    const mixed = views.length > 0 && call.pictures.length + (event.pictures ?? []).length > views.length;
    for (const picture of event.pictures ?? []) {
      const name = `${String(call.n).padStart(3, '0')}-${call.pictures.length + 1}.${EXTENSIONS[picture.mime] ?? 'img'}`;
      // The picture as the contestant saw it is kept when the log holds it or names the harness's own
      // copy. When the harness has since removed that copy, the picture an earlier run saved stays. A
      // log that names only the file the call viewed keeps none: that file may have changed since.
      const target = path.join(picturesDir, name);
      if (picture.data) writeFileSync(target, picture.data);
      else if (picture.file && existsSync(picture.file)) copyFileSync(picture.file, target);
      const saved = Boolean(picture.data || picture.file) && existsSync(target);
      if (saved) savedPictures.add(name);
      const of = together || mixed ? null : asked[call.pictures.length] ?? asked[0] ?? picture.viewed ?? null;
      const places = new Set((together ? views.map((view) => view.file) : of ? [of] : []).map((file) => place(file, root)));
      const where = places.size === 1 ? [...places][0] : null;
      call.pictures.push({
        file: saved ? `${picturesName}/${name}` : null,
        of,
        ...(together ? { oneOf: views.map((view) => view.file) } : {}),
        shows: where === 'reference' ? 'the reference' : where === 'own' ? 'its own work' : where ? 'another file' : 'unknown',
      });
    }
  } else if (['reply', 'thinking', 'system', 'unknown'].includes(event.kind)) {
    list.push({ kind: event.kind, at: seconds(event.at), text: String(event.text ?? ''), ...(event.compaction ? { compaction: true } : {}), ...(event.memory ? { memory: true } : {}) });
  }
}
for (const name of readdirSync(picturesDir)) if (!savedPictures.has(name)) rmSync(path.join(picturesDir, name));
// The calls of one reply were made together: the model chose them all before it saw the result of any.
for (const made of replies.values()) {
  if (made.length > 1) for (const call of made) call.together = made.filter((other) => other !== call).map((other) => other.n);
}
let cwd = slashed(root);
for (const call of [...calls.values()].sort((a, b) => a.n - b.n)) {
  call.marks = marksOf(call, cwd);
  cwd = nextCwd(call, cwd);
}

const testCalls = record.test.filter((event) => event.kind === 'call');
const followUpCalls = record.followUp.filter((event) => event.kind === 'call');
const pictures = testCalls.flatMap((call) => call.pictures);
// The contestant's answer to the follow-up question: the last thing it said in the second turn.
const explanation = session.events.filter((event) => event.turn === 2 && event.kind === 'reply').at(-1)?.text.trim() || null;
// How often the harness replaced the earlier conversation with a summary during the test.
const compactions = record.test.filter((event) => event.compaction).length;
const times = (n) => (n === 1 ? 'once' : `${n} times`);
const memoryFiles = claudeMemoryFiles();
const problems = [
  !existsSync(svgFile) && `${path.basename(svgFile)} does not exist`,
  later && `another session was asked for this drawing, and its log was written after the log of the session that run.json's thread ran: ${later}. Check that run.json names the thread of the latest attempt`,
  followUpCalls.length > 0 && `the contestant made ${followUpCalls.length} tool call${followUpCalls.length === 1 ? '' : 's'} after the first turn: ${followUpCalls.map((call) => call.n).join(', ')}`,
  prompts.length > 2 && `the contestant was sent ${prompts.length - 2} more message${prompts.length === 3 ? '' : 's'} after the follow-up question; the record shows each as [prompt]`,
  record.test.some((event) => event.kind === 'unknown') && 'the log holds entries this script does not recognise; they are in the record as [unknown]',
  session.events.some((event) => event.memory) && 'the harness gave the contestant its memory of earlier sessions, in the session\'s instructions. That memory can hold what earlier contestants did',
  session.harness === 'Claude Code' && memoryFiles.length > 0 && `Claude Code's memory folder for this project holds ${memoryFiles.length} file${memoryFiles.length === 1 ? '' : 's'} (${memoryFiles.slice(0, 5).join(', ')}), and Claude Code offers them to every session started here`,
  ...unsure.map((numbers) => `an action started while ${callList(numbers)} were running, and the log does not say which of them started it; it is listed under call ${numbers.at(-1)}`),
].filter(Boolean);

const data = {
  contestant,
  test,
  // The project folder the test ran in. The report takes it out of every text, wherever the report is built.
  root,
  harness: session.harness,
  sessionId: session.sessionId,
  model: models[0],
  effort: efforts[0],
  start: session.start,
  end: session.end,
  durationSec,
  problems,
  prompt: prompts[0]?.text ?? null,
  events: record.test,
  followUp: { question: prompts[1]?.text ?? null, events: record.followUp },
};

// --- the record as text ---

const clock = (at) => (at === null ? '?' : `${Math.floor(at / 60)}:${String(at % 60).padStart(2, '0')}`);
const cut = (text, head, tail) => (text.length <= head + tail + 200 ? text : `${text.slice(0, head)}\n… [${text.length - head - tail} characters left out] …${tail ? `\n${text.slice(-tail)}` : ''}`);

// A contestant that writes a script again writes most of its lines again. Where a long input holds a run
// of lines that an earlier call holds too, in the same order, the text shows a note in place of the run
// and names that call. The first and the last line of the run stay, to show where it is. The JSON keeps
// every line.
const FOLD_FROM = 30; // lines in one input before it is compared with earlier calls
const FOLD_RUN = 10; // lines in a row that an earlier call holds, before they are left out
const held = []; // the long inputs so far: { n, lines }
const heldAt = new Map(); // a line → where the long inputs hold it: [index in `held`, index of the line]
const telling = (line) => line.trim().length >= 8; // a line such as "}" or "else:" is in every script

function fold(text, n) {
  const lines = String(text).replace(/\r/g, '').split('\n');
  if (lines.length < FOLD_FROM) return text;
  const out = [];
  for (let at = 0; at < lines.length;) {
    let run = 0;
    let from = null;
    for (const [input, start] of telling(lines[at]) ? (heldAt.get(lines[at]) ?? []).slice(-60) : []) {
      if (held[input].n === n) continue;
      let length = 0;
      while (at + length < lines.length && start + length < held[input].lines.length && lines[at + length] === held[input].lines[start + length]) length++;
      if (length > run) [run, from] = [length, held[input].n];
    }
    if (run >= FOLD_RUN) {
      out.push(lines[at], `… [${run - 2} lines left out: call ${from} holds the same lines in the same order] …`, lines[at + run - 1]);
      at += run;
    } else out.push(lines[at++]);
  }
  held.push({ n, lines });
  lines.forEach((line, index) => {
    if (telling(line)) (heldAt.get(line) ?? heldAt.set(line, []).get(line)).push([held.length - 1, index]);
  });
  return out.join('\n');
}

function showInput(input, n) {
  if (typeof input === 'string') return indent(fold(input, n));
  return Object.entries(input ?? {})
    .map(([key, value]) => {
      // The body of a drawing is not what the audit judges: the text keeps its start, the JSON all of it.
      const whole = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      const text = isSvg(whole) ? cut(whole, 400, 0).replace('characters left out', 'characters of SVG left out') : fold(whole, n);
      return /\n/.test(text) || text.length > 110 ? `${key}:\n${indent(text)}` : `${key}: ${text}`;
    })
    .join('\n');
}

function showEvent(event, inTest) {
  if (event.kind !== 'call') return `[${event.kind}] ${cut(event.text.trim(), 1500, 500)}\n`;
  const lines = [
    `──── call ${event.n} · ${clock(event.at)} · ${event.tool}${event.ran.length > 1 ? ` · ran ${event.ran.length} actions` : ''}${inTest && needsLine(event) ? ' · no label' : ''} ────`,
    showInput(event.input, event.n),
    ...linesUnder(event, (ran) => `ran: ${fold(ran, event.n)}`, () => `result (${event.resultLength} characters):\n${indent(cut(event.result.trim(), 2000, 1000))}`),
  ];
  return `${lines.join('\n')}\n`;
}

const marked = testCalls.filter((call) => call.marks.length);
const unlabelled = testCalls.filter(needsLine);
const text = [
  'fine-mark call record',
  `contestant  ${contestant}`,
  `test        ${test}`,
  `session     ${session.harness} ${session.sessionId ?? ''}`,
  `model       ${models[0]} at ${efforts[0]}`,
  `ran         ${session.start} to ${session.end} (${durationSec} s)`,
  `calls       ${testCalls.length}`,
  `marked      ${marked.length ? `${marked.length}: ${marked.map((call) => call.n).join(', ')}` : 'none'}`,
  `no label    ${unlabelled.length ? `${unlabelled.length}: ${unlabelled.map((call) => call.n).join(', ')}` : 'none'}`,
  `pictures    ${pictures.length}, in ${picturesName}/`,
  ...(compactions ? [`compacted   ${times(compactions)}: the harness replaced the earlier conversation with a summary`] : []),
  ...problems.map((problem) => `PROBLEM     ${problem}`),
  '',
  '==== the task the contestant was given ====',
  data.prompt ?? '(not found in the log)',
  '',
  '==== the test ====',
  ...record.test.map((event) => showEvent(event, true)),
  '==== after the test: the follow-up question ====',
  data.followUp.question ?? '(not asked yet)',
  '',
  ...record.followUp.map((event) => showEvent(event, false)),
].join('\n');

writeFileSync(path.join(auditDir, `${test}.calls.json`), `${JSON.stringify(data, null, 1)}\n`);
writeFileSync(path.join(auditDir, `${test}.calls.txt`), text);
if (log && path.resolve(log) !== keptLog) copyFileSync(log, keptLog);

// --- the measured facts ---

const usage = log ? readUsage(log, session.harness) : null;
// Every run of this script writes the measured facts again, and each is what this run measured: a fact
// it could not measure goes. What the orchestrator and the audit wrote is kept for the same session.
// For another session, such as a new attempt, only the orchestrator's fields stay.
updateTest(runFile, test, (held) => {
  const sameSession = held.sessionId === undefined || held.sessionId === session.sessionId;
  const kept = sameSession ? held : { threadId: held.threadId, attempt: held.attempt, unaudited: held.unaudited };
  return {
    ...kept,
    date: session.start ? localDate(session.start) : undefined,
    sessionId: session.sessionId,
    durationSec,
    toolCalls: testCalls.length,
    compactions,
    explanation: explanation ?? undefined,
    tokens: usage?.tokens,
    costUsd: usage?.costUsd,
  };
});

console.log(`session   ${session.harness} ${session.sessionId ?? ''}, ${models[0]} at ${efforts[0]}`);
console.log(`test      ${durationSec} s, ${testCalls.length} calls, ${pictures.length} pictures, ${marked.length} marked${marked.length ? `: ${marked.map((call) => call.n).join(', ')}` : ''}${compactions ? `, context compacted ${times(compactions)}` : ''}`);
console.log(`usage     ${usage ? `${usage.tokens.output} output tokens, ${usage.costUsd == null ? 'cost unknown' : `$${usage.costUsd}`}` : 'not found in the log'}`);
for (const problem of problems) console.log(`PROBLEM   ${problem}`);
console.log(`wrote     ${shownPath(path.join(auditDir, `${test}.calls.txt`))}, ${test}.calls.json, ${picturesName}/ and the measured facts in ${shownPath(runFile)}`);
if (!explanation) console.log('The follow-up is not answered yet: run this again once it is, to record the explanation.');

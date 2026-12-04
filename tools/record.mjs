#!/usr/bin/env node
// Record one finished test from the harness's own session log: the evidence the audit reads, and the
// measured facts the report shows.
//
//   node tools/record.mjs <results/contestant-dir> <from-memory|from-reference> [--log <file>] [--days 7]
//
// It finds the newest session whose opening message asks for <contestant-dir>/<test>/<test>.svg, in the
// Claude Code, Codex and Antigravity session stores (--log names the session log directly instead). When
// none of them holds the session, it reads the thread that run.json names as the test's threadId from
// T3 Code's own store, which keeps the calls of every provider but no picture and no usage. It writes
// into <contestant-dir>/audit/:
//   <test>.calls.json   every tool call of the session in order: its time, tool, whole input, result,
//                       the pictures it returned and the marks below, with the contestant's replies and
//                       reasoning between the calls. The follow-up turn is kept apart.
//   <test>.calls.txt    the same record as text, for reading.
//   <test>.pictures/    every picture a call returned, named <call>-<n>.
// A mark points at a call the auditor must judge. It never judges:
//   listing   the call may print the names of files: a listing command, a glob, a directory read in a script
//   outside   the call names a path outside the test's folder that is neither installed software nor,
//             on from-reference, the reference
//   network   the call may reach the network
//   agent     the call may start another agent or model
//   tool      the call uses a tool that comes from outside the harness
// It then merges the measured facts into run.json: model and effort, and for the test its date,
// sessionId, durationSec, toolCalls, tokens, costUsd and, once the follow-up is answered, explanation.
// usage.mjs defines the token fields. The test is the session's first turn, so the follow-up adds
// nothing to these numbers.
// It writes nothing when the session ran a model or effort other than the one run.json names, and
// when the SVG on disk changed after the first turn ended.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readSession, readT3Thread } from './log.mjs';
import { TESTS, asksFor, callList, fail, findSessionLog, parseArgs, pictureLine, root, svgPath, waitLine } from './sessions.mjs';
import { readUsage } from './usage.mjs';

const { positional, options } = parseArgs(process.argv.slice(2));
const [dirArg, test] = positional;
if (!dirArg || !TESTS.includes(test)) {
  fail('usage: node tools/record.mjs <results/contestant-dir> <from-memory|from-reference> [--log <file>] [--days 7]');
}
const contestantDir = path.resolve(dirArg);
const contestant = path.basename(contestantDir);
const runFile = path.join(contestantDir, 'run.json');
const run = existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) : {};

// The harness's own log when it leaves one, and otherwise what T3 Code's store holds for the thread run.json names.
const log = findSessionLog(contestantDir, test, options);
const threadId = run.tests?.[test]?.threadId;
const session = log ? readSession(log) : threadId ? readT3Thread(threadId) : null;
if (!session) {
  fail(log
    ? `no session found in ${log}`
    : `not recorded: no Claude Code, Codex or Antigravity session was asked for ${contestant}/${test}/${test}.svg, and ${threadId ? 'T3 Code holds no thread with the threadId in run.json' : 'run.json names no threadId to look up in T3 Code'}. Pass --log <file>.`);
}
if (!log && !asksFor(contestantDir, test)(session.events.find((event) => event.kind === 'prompt')?.text ?? '')) {
  fail(`not recorded: the T3 Code thread that run.json names for ${test} was not asked for ${contestant}/${test}/${test}.svg.`);
}

// --- identity and timing ---

const models = [...session.models];
const efforts = [...session.efforts];
if (models.length !== 1 || efforts.length !== 1) {
  fail(`not recorded: the session ran ${models.length} models and ${efforts.length} effort levels; it must be one of each.`);
}
run.model ??= models[0];
run.effort ??= efforts[0];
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
// Results recorded before each test had a folder of its own kept the drawing beside it. Remove with those results.
const ownOldSvg = `results/${contestant}/${test}.svg`.toLowerCase();
const SOFTWARE = /^(?:[a-z]:\/(?:program files|program|programdata|windows|msys64|python\d*)|[a-z]:\/users\/[^/]+\/appdata\/local\/(?:programs|microsoft\/windowsapps)|\/(?:usr|bin|mingw64|dev|proc|etc)(?:\/|$))/;
// Files of the project root, written as a bare name. Whatever folder the call ran in, the name is what matters.
const ROOT_FILES = /(?<![\w./\\-])(?:original-cropped\.png|original\.png|report\.html|ORCHESTRATOR\.md|AUDITOR\.md|README\.md|run\.json)\b/g;
// A path as a call writes it: from a drive, from Git Bash's /c/, from the home folder, from ./ or ../, or from a project folder.
// A drive letter is one that does not end a word, which leaves out the "p:" of "http:" and the "e:" of "file:".
const PATHS = /(?:file:\/+)?(?<![A-Za-z])[A-Za-z]:[\\/]+[^"'\s`,;<>|*?]{3,}|(?<![\w.:\/])\/[a-z]\/[^"'\s`,;<>|*?]+|(?<![\w./\\-])~[\\/][^"'\s`,;<>|*?]*|(?<![\w./\\-])(?:\.\.?[\\/](?=[\w.])|results[\\/]|prompts[\\/]|tools[\\/])[^"'\s`,;<>|*?]*/g;

/** A path as written in a call, made absolute against the directory the call ran in. */
function absolute(token, cwd) {
  let file = slashed(token.replace(/^file:\/+/, '')).replace(/[.,:'")\]}]+$/, '');
  file = file.replace(/^\/([a-z])(?=\/|$)/i, '$1:');
  if (file.startsWith('~')) return null; // the user's home: never the contestant's own
  if (/^[a-z]:/i.test(file) || file.startsWith('/')) return file;
  const base = /^(?:results|prompts|tools)\//.test(file) ? root : cwd;
  return slashed(path.resolve(base, file));
}

/** 'own', 'reference', 'software', 'ancestor' (a folder the test's folder is in) or 'outside'. */
function place(token, cwd) {
  const name = slashed(token).split('/').at(-1).toLowerCase();
  if (!/[\\/]/.test(token)) return name === 'original-cropped.png' ? 'reference' : 'outside'; // a bare name from ROOT_FILES
  // The drawing reached from the folder beside it or the scratch folder under it, as a script run there writes it.
  if (/^\.\.?[\\/][^\\/]+$/.test(token) && name === `${test}.svg`) return 'own';
  const file = absolute(token, cwd);
  if (file === null) return 'outside';
  const key = file.toLowerCase();
  if (SOFTWARE.test(key)) return 'software';
  if (key !== rootKey && !key.startsWith(`${rootKey}/`)) return 'outside';
  const inside = key.slice(rootKey.length + 1);
  if (inside === 'original-cropped.png') return 'reference';
  if (inside === ownDir || inside.startsWith(`${ownDir}/`) || inside === ownOldSvg) return 'own';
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
  /os\.listdir|os\.walk|os\.scandir|\.iterdir\(|\.rglob\(|\.glob\(|glob\.i?glob|\bglob\(|readdirSync|readdir\(|EnumerateFiles|GetFiles\(|FindFirstFile|directory_iterator/g,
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
];
const NETWORK_TOOLS = /web|fetch|search_web|browser|navigate|http/i;
const AGENTS = [
  /\b(?:claude|codex|gemini|agy|antigravity|ollama|aider|llm)\s+(?:-p|--print|exec|run|chat|-m)\b/g,
  /\b(?:import|from)\s+(?:anthropic|openai|google\.generativeai|google\.genai|ollama)\b/g,
];
const AGENT_TOOLS = /^(?:Agent|Task)$|delegate|spawn|subagent/i;

/** Every string a call's input holds, as one text. The body of an SVG is drawing, not commands, and is left out. */
function inputText(input) {
  const texts = [];
  const walk = (value) => {
    if (typeof value === 'string') {
      if (!/^\s*(?:<\?xml|<svg)/.test(value)) texts.push(value);
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(input);
  return texts.join('\n');
}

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
  if (/^mcp/i.test(call.tool)) add('tool', call.tool);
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
  const moves = [...text.matchAll(/(?:^|[\s;&|(])(?:cd|pushd|Set-Location|sl)\s+(?:-(?:Literal)?Path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/gm)];
  const target = moves.at(-1)?.slice(1).find(Boolean);
  return target ? absolute(target, cwd) ?? cwd : cwd;
}

// --- the record ---

const auditDir = path.join(contestantDir, 'audit');
const picturesName = `${test}.pictures`;
const picturesDir = path.join(auditDir, picturesName);
rmSync(picturesDir, { recursive: true, force: true });
mkdirSync(picturesDir, { recursive: true });

const startMs = Date.parse(session.start);
const seconds = (at) => (at && Number.isFinite(startMs) ? Math.max(0, Math.round((Date.parse(at) - startMs) / 1000)) : null);
const RESULT_KEPT = 50_000;
const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

const prompts = session.events.filter((event) => event.kind === 'prompt');
const record = { test: [], followUp: [] };
const calls = new Map();
const startTimes = new Map(); // call → when each of its actions started, beside call.ran
const unsure = []; // actions the log does not tie to one call: the calls that were running when each started
let lastCall = null;
for (const event of session.events) {
  if (event.kind === 'prompt') continue;
  const list = event.turn > 1 ? record.followUp : record.test;
  if (event.kind === 'call') {
    lastCall = { kind: 'call', n: event.number, at: seconds(event.at), tool: event.tool, input: event.input, ran: [], ...(event.waitsFor ? { waitedFor: event.waitsFor } : {}), result: null, resultLength: 0, pictures: [], marks: [] };
    calls.set(event.number, lastCall);
    list.push(lastCall);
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
    // The picture the contestant asked for, when the call names it: the nth view of a call that looks at several.
    const views = call.ran.map((line, index) => ({ file: /^view image (.+)$/.exec(line)?.[1], at: startTimes.get(call)?.[index] })).filter((view) => view.file);
    const asked = [...views.map((view) => view.file), ...(inputText(call.input).match(/[^\s"'`]+\.(?:png|jpe?g|webp|gif|bmp)\b/gi) ?? [])];
    // Views that a call started together come back in an order the log does not give.
    const together = views.length > 1 && views.some((view, index) => index > 0 && !(view.at - views[index - 1].at > 5));
    for (const picture of event.pictures ?? []) {
      const name = `${String(call.n).padStart(3, '0')}-${call.pictures.length + 1}.${EXTENSIONS[picture.mime] ?? 'img'}`;
      // The picture as the contestant saw it is kept when the log holds it. A log that names only the
      // file the call viewed keeps none: that file may have changed since.
      const saved = Boolean(picture.data) || (Boolean(picture.file) && existsSync(picture.file));
      if (picture.data) writeFileSync(path.join(picturesDir, name), picture.data);
      else if (saved) copyFileSync(picture.file, path.join(picturesDir, name));
      const of = together ? null : asked[call.pictures.length] ?? asked[0] ?? picture.viewed ?? null;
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
    list.push({ kind: event.kind, at: seconds(event.at), text: String(event.text ?? '') });
  }
}
let cwd = slashed(root);
for (const call of [...calls.values()].sort((a, b) => a.n - b.n)) {
  call.marks = marksOf(call, cwd);
  cwd = nextCwd(call, cwd);
}

const testCalls = record.test.filter((event) => event.kind === 'call');
const followUpCalls = record.followUp.filter((event) => event.kind === 'call');
const pictures = testCalls.flatMap((call) => call.pictures);
const explanation = record.followUp.filter((event) => event.kind === 'reply').at(-1)?.text.trim() ?? null;
const problems = [
  !existsSync(svgFile) && `${path.basename(svgFile)} does not exist`,
  followUpCalls.length > 0 && `the contestant made ${followUpCalls.length} tool call${followUpCalls.length === 1 ? '' : 's'} after the first turn: ${followUpCalls.map((call) => call.n).join(', ')}`,
  record.test.some((event) => event.kind === 'unknown') && 'the log holds entries this script does not recognise; they are in the record as [unknown]',
  ...unsure.map((numbers) => `an action started while ${callList(numbers)} were running, and the log does not say which of them started it; it is listed under call ${numbers.at(-1)}`),
].filter(Boolean);

const data = {
  contestant,
  test,
  harness: session.harness,
  sessionId: session.sessionId,
  model: models[0],
  effort: efforts[0],
  start: session.start,
  end: session.end,
  durationSec,
  counts: {
    calls: testCalls.length,
    marked: testCalls.filter((call) => call.marks.length).length,
    pictures: pictures.length,
    looksAtReference: pictures.filter((picture) => picture.shows === 'the reference').length,
    looksAtOwnWork: pictures.filter((picture) => picture.shows === 'its own work').length,
  },
  problems,
  prompt: prompts[0]?.text ?? null,
  events: record.test,
  followUp: { question: prompts[1]?.text ?? null, events: record.followUp },
};

// --- the record as text ---

const clock = (at) => (at === null ? '?' : `${Math.floor(at / 60)}:${String(at % 60).padStart(2, '0')}`);
const indent = (text) => String(text).replace(/\r/g, '').split('\n').map((line) => `  ${line}`).join('\n');
const cut = (text, head, tail) => (text.length <= head + tail + 200 ? text : `${text.slice(0, head)}\n… [${text.length - head - tail} characters left out] …\n${text.slice(-tail)}`);

function showInput(input) {
  if (typeof input === 'string') return indent(input);
  return Object.entries(input ?? {})
    .map(([key, value]) => {
      // The body of a drawing is not what the audit judges: the text keeps its start, the JSON all of it.
      const whole = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      const text = /^\s*(?:<\?xml|<svg)/.test(whole) ? cut(whole, 400, 0).replace('characters left out', 'characters of SVG left out') : whole;
      return /\n/.test(text) || text.length > 110 ? `${key}:\n${indent(text)}` : `${key}: ${text}`;
    })
    .join('\n');
}

function showEvent(event) {
  if (event.kind !== 'call') return `[${event.kind}] ${cut(event.text.trim(), 1500, 500)}\n`;
  const lines = [`──── call ${event.n} · ${clock(event.at)} · ${event.tool}${event.ran.length > 1 ? ` · ran ${event.ran.length} actions` : ''} ────`, showInput(event.input)];
  for (const ran of event.ran) lines.push(`ran: ${ran}`);
  if (event.waitedFor) lines.push(waitLine(event.waitedFor));
  if (event.result === null) lines.push('result: none logged');
  else lines.push(`result (${event.resultLength} characters):\n${indent(cut(event.result.trim(), 2000, 1000))}`);
  for (const picture of event.pictures) lines.push(pictureLine(picture));
  for (const mark of event.marks) lines.push(`!! ${mark.kind}: ${mark.text}`);
  return `${lines.join('\n')}\n`;
}

const marked = testCalls.filter((call) => call.marks.length);
const text = [
  'fine-mark call record',
  `contestant  ${contestant}`,
  `test        ${test}`,
  `session     ${session.harness} ${session.sessionId ?? ''}`,
  `model       ${models[0]} at ${efforts[0]}`,
  `ran         ${session.start} to ${session.end} (${durationSec} s)`,
  `calls       ${testCalls.length}`,
  `marked      ${marked.length ? `${marked.length}: ${marked.map((call) => call.n).join(', ')}` : 'none'}`,
  `pictures    ${pictures.length}, in ${picturesName}/`,
  ...problems.map((problem) => `PROBLEM     ${problem}`),
  '',
  '==== the task the contestant was given ====',
  data.prompt ?? '(not found in the log)',
  '',
  '==== the test ====',
  ...record.test.map(showEvent),
  '==== after the test: the follow-up question ====',
  data.followUp.question ?? '(not asked yet)',
  '',
  ...record.followUp.map(showEvent),
].join('\n');

mkdirSync(auditDir, { recursive: true });
writeFileSync(path.join(auditDir, `${test}.calls.json`), `${JSON.stringify(data, null, 1)}\n`);
writeFileSync(path.join(auditDir, `${test}.calls.txt`), text);

// --- the measured facts ---

const usage = log ? readUsage(log) : null;
run.tests ??= {};
// The measured facts are rewritten on every run of this script; the fields others write are kept.
run.tests[test] = {
  ...run.tests[test],
  date: session.start?.slice(0, 10),
  sessionId: session.sessionId,
  durationSec,
  toolCalls: testCalls.length,
  ...(explanation ? { explanation } : {}),
  ...(usage ? { tokens: usage.tokens, costUsd: usage.costUsd } : {}),
};
writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);

const relative = (file) => path.relative(process.cwd(), file).replace(/\\/g, '/');
console.log(`session   ${session.harness} ${session.sessionId ?? ''}, ${models[0]} at ${efforts[0]}`);
console.log(`test      ${durationSec} s, ${testCalls.length} calls, ${pictures.length} pictures, ${marked.length} marked${marked.length ? `: ${marked.map((call) => call.n).join(', ')}` : ''}`);
console.log(`usage     ${usage ? `${usage.tokens.output} output tokens, ${usage.costUsd == null ? 'cost unknown' : `$${usage.costUsd}`}` : 'not found in the log'}`);
for (const problem of problems) console.log(`PROBLEM   ${problem}`);
console.log(`wrote     ${relative(path.join(auditDir, `${test}.calls.txt`))}, ${test}.calls.json, ${picturesName}/ and the measured facts in ${relative(runFile)}`);
if (!explanation) console.log('The follow-up is not answered yet: run this again once it is, to record the explanation.');

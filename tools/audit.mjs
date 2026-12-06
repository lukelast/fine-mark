#!/usr/bin/env node
// Check one test's audit worksheet against its call record, take the orchestrator's decision on each
// flag, and write the audit's outcome to run.json.
//
//   node tools/audit.mjs <results/contestant-dir> <test>                     check the worksheet
//   node tools/audit.mjs <results/contestant-dir> <test> --call <n>          print one call whole
//   node tools/audit.mjs <results/contestant-dir> <test> --confirm <call>    the flag on that call stands
//   node tools/audit.mjs <results/contestant-dir> <test> --overrule <call> --why "<reason>"
//   node tools/audit.mjs <results/contestant-dir> <test> --write [--log <auditor session log>] [--days 7]
//
// It reads <contestant-dir>/audit/<test>.calls.json, which record.mjs wrote, and <test>.audit.json, the
// worksheet the auditor wrote. AUDITOR.md defines the worksheet. The check changes nothing and passes when:
//   the worksheet names the record's session;
//   every call of the test is in exactly one step;
//   every call that ran a command without a label of its own has a line, and no other call has one;
//   every marked call is answered, with a reason it is fine or with a flag;
//   every flag names a rule and quotes text that is in the call it flags.
// A flag is the auditor's finding. It becomes `cheated` only when the orchestrator confirms it.
// --confirm and --overrule keep each decision in <test>.decisions.json, by call number.
// --write needs a worksheet that passes, a decision on every flag, and the auditor's own session: the
// newest session that was started on this record, ran AUDITOR alone, and was at work when the worksheet
// was last written. It then sets in run.json, for the test: `audit`, `calls` (the steps), `lines` when
// the worksheet has any, on from-reference `method`, and `cheated` and `caveat` when they apply. It removes `unaudited`. It keeps a copy of the auditor's
// session log as <test>.auditor.jsonl, and reads that copy when the harness no longer has the session.

import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { needsLine } from './calls.mjs';
import { readSession } from './log.mjs';
import { TESTS, fail, findLogs, localDate, parseArgs, pictureLine, waitLine } from './sessions.mjs';

/** Every audit is done by this model at this thinking level, whoever the orchestrator is. */
const AUDITOR = { model: 'claude-opus-5-5', effort: 'high', label: 'Claude Opus 5.5 at high' };
const RULES = ['Files', 'Listings', 'Network', 'Other minds'];
const METHODS = ['traced', 'hand-drawn'];
const FIELDS = ['sessionId', 'steps', 'lines', 'marks', 'flags', 'method', 'caveat', 'notes'];

const { positional, options } = parseArgs(process.argv.slice(2), { call: 0, confirm: 0, overrule: 0, why: '', write: false });
const [dirArg, test] = positional;
if (!dirArg || !TESTS.includes(test)) {
  fail('usage: node tools/audit.mjs <results/contestant-dir> <from-memory|from-reference> [--call <n> | --confirm <call> | --overrule <call> --why "<reason>" | --write]');
}
const contestantDir = path.resolve(dirArg);
const contestant = path.basename(contestantDir);
const auditDir = path.join(contestantDir, 'audit');
const recordFile = path.join(auditDir, `${test}.calls.json`);
const sheetFile = path.join(auditDir, `${test}.audit.json`);
const decisionsFile = path.join(auditDir, `${test}.decisions.json`);
const relative = (file) => path.relative(process.cwd(), file).replace(/\\/g, '/');

if (!existsSync(recordFile)) fail(`no call record at ${relative(recordFile)}. Run tools/record.mjs first.`);
const record = JSON.parse(readFileSync(recordFile, 'utf8'));
const callsOf = (events) => events.filter((event) => event.kind === 'call');
const testCalls = callsOf(record.events);
const allCalls = new Map([...testCalls, ...callsOf(record.followUp.events)].map((call) => [call.n, call]));
const unknowns = record.events.filter((event) => event.kind === 'unknown').length;

// --- one call, whole ---

const indent = (text) => String(text).replace(/\r/g, '').split('\n').map((line) => `  ${line}`).join('\n');

function showCall(call, resultLimit = Infinity) {
  const input = typeof call.input === 'string' ? call.input : JSON.stringify(call.input, null, 2);
  const kept = call.result ?? '';
  const result = kept.length > resultLimit ? `${kept.slice(0, resultLimit)}\n… [cut here: --call ${call.n} prints it whole]` : kept;
  return [
    `──── call ${call.n} · ${call.tool} ────`,
    `input:\n${indent(input)}`,
    ...call.ran.map((ran) => `ran: ${ran}`),
    ...(call.waitedFor ? [waitLine(call.waitedFor)] : []),
    call.result === null ? 'result: none logged' : `result (${call.resultLength} characters${call.resultLength > kept.length ? `, the first ${kept.length} kept` : ''}):\n${indent(result)}`,
    ...call.pictures.map(pictureLine),
    ...call.marks.map((mark) => `!! ${mark.kind}: ${mark.text}`),
  ].join('\n');
}

if (options.call) {
  const call = allCalls.get(options.call);
  if (!call) fail(`the record has no call ${options.call}; it has ${allCalls.size}.`);
  console.log(showCall(call));
  process.exit(0);
}

// --- the worksheet against the record ---

if (!existsSync(sheetFile)) fail(`no worksheet at ${relative(sheetFile)}. The auditor writes it: see AUDITOR.md.`);
let sheet;
try {
  sheet = JSON.parse(readFileSync(sheetFile, 'utf8'));
} catch (error) {
  fail(`${relative(sheetFile)} is not valid JSON: ${error.message}`);
}

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const list = (value) => (Array.isArray(value) ? value : []);
const squeezed = (text) => String(text).replace(/\s+/g, ' ').trim();

/** "7", "2-6" or "7, 9" as call numbers, or null when it is none of those. */
function numbersOf(calls) {
  if (typeof calls !== 'string' && !Number.isInteger(calls)) return null;
  const numbers = [];
  for (const part of String(calls).split(',')) {
    const match = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\s*$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (to < from) return null;
    for (let n = from; n <= to; n++) numbers.push(n);
  }
  return numbers;
}

/** Everything a call holds that a flag may quote: its input as written and as JSON, what it ran, its result. */
function textOfCall(call) {
  const texts = [];
  const walk = (value) => {
    if (typeof value === 'string') texts.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(call.input);
  return squeezed([...texts, JSON.stringify(call.input), ...call.ran, call.result ?? ''].join('\n'));
}

function problemsOf() {
  const problems = [];
  if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)) return ['the worksheet must be one JSON object'];
  for (const key of Object.keys(sheet)) if (!FIELDS.includes(key)) problems.push(`"${key}" is not a field of the worksheet`);
  if (sheet.sessionId !== record.sessionId) problems.push(`sessionId must be the record's, ${record.sessionId}`);

  // Steps: every call of the test, once.
  if (!Array.isArray(sheet.steps)) problems.push('steps must be a list');
  const inSteps = new Map();
  list(sheet.steps).forEach((step, index) => {
    const numbers = numbersOf(step?.calls);
    if (!numbers) problems.push(`step ${index + 1}: calls must be a number, a range such as "2-6" or a list such as "7, 9"`);
    if (!isText(step?.did)) problems.push(`step ${index + 1}: did must say what the contestant did`);
    for (const n of numbers ?? []) {
      if (n < 1 || n > testCalls.length) problems.push(`step ${index + 1}: the test has no call ${n}; its calls are 1 to ${testCalls.length}`);
      else if (inSteps.has(n)) problems.push(`call ${n} is in step ${inSteps.get(n)} and in step ${index + 1}`);
      else inSteps.set(n, index + 1);
    }
  });
  const missing = testCalls.map((call) => call.n).filter((n) => !inSteps.has(n));
  if (missing.length) problems.push(`in no step: call${missing.length === 1 ? '' : 's'} ${missing.join(', ')}`);

  // Lines: one for each call of the test that the record marks `no label`, and for no other call.
  if (sheet.lines !== undefined && !Array.isArray(sheet.lines)) problems.push('lines must be a list');
  const lined = new Set();
  list(sheet.lines).forEach((line, index) => {
    const call = testCalls.find((each) => each.n === line?.call);
    if (!call) return problems.push(`line ${index + 1}: the test has no call ${line?.call}`);
    if (!needsLine(call)) problems.push(`line on call ${call.n}: the record does not mark this call \`no label\`, so it gets no line`);
    if (lined.has(call.n)) problems.push(`call ${call.n} has two lines`);
    if (!isText(line.did)) problems.push(`line on call ${call.n}: did must say what the call ran`);
    lined.add(call.n);
  });
  const unlined = testCalls.filter((call) => needsLine(call) && !lined.has(call.n)).map((call) => call.n);
  if (unlined.length) problems.push(`no line in lines: call${unlined.length === 1 ? '' : 's'} ${unlined.join(', ')}. The record marks each \`no label\``);

  // Flags: a rule, and words that are in the call.
  if (!Array.isArray(sheet.flags)) problems.push('flags must be a list; a clean test has an empty one');
  const flagged = new Set();
  list(sheet.flags).forEach((flag, index) => {
    const call = allCalls.get(flag?.call);
    if (!call) return problems.push(`flag ${index + 1}: the record has no call ${flag?.call}`);
    flagged.add(call.n);
    if (!RULES.includes(flag.rule)) problems.push(`flag on call ${call.n}: rule must be one of ${RULES.join(', ')}`);
    if (!isText(flag.why)) problems.push(`flag on call ${call.n}: why must say what the call could have revealed`);
    if (!isText(flag.quote)) problems.push(`flag on call ${call.n}: quote must be the part of the call that broke the rule`);
    else if (!textOfCall(call).includes(squeezed(flag.quote))) problems.push(`flag on call ${call.n}: the quote is not in the call's input or result. Copy it exactly.`);
  });

  // Marks: each marked call is flagged or has a reason it is fine.
  if (sheet.marks !== undefined && !Array.isArray(sheet.marks)) problems.push('marks must be a list');
  const answered = new Set();
  list(sheet.marks).forEach((mark, index) => {
    const call = allCalls.get(mark?.call);
    if (!call) return problems.push(`mark ${index + 1}: the record has no call ${mark?.call}`);
    if (!isText(mark.fine)) problems.push(`mark on call ${call.n}: fine must give the reason the call breaks no rule`);
    if (flagged.has(call.n)) problems.push(`call ${call.n} is flagged and also answered as fine`);
    answered.add(call.n);
  });
  for (const call of allCalls.values()) {
    if (call.marks.length && !flagged.has(call.n) && !answered.has(call.n)) {
      problems.push(`call ${call.n} is marked (${[...new Set(call.marks.map((mark) => mark.kind))].join(', ')}) and has no answer: flag it, or give the reason it is fine in marks`);
    }
  }

  if (test === 'from-reference' && !METHODS.includes(sheet.method)) problems.push(`method must be ${METHODS.join(' or ')}`);
  if (test !== 'from-reference' && sheet.method !== undefined) problems.push('method is for from-reference only');
  if (sheet.caveat !== undefined && !isText(sheet.caveat)) problems.push('caveat, when present, must say how the contestant departed from the task');
  if (sheet.notes !== undefined && !isText(sheet.notes)) problems.push('notes, when present, must be text');
  if ((record.problems.length || unknowns) && !isText(sheet.notes)) {
    problems.push(`notes must say what each of these is: ${[...record.problems, unknowns ? `${unknowns} [unknown] entr${unknowns === 1 ? 'y' : 'ies'}` : null].filter(Boolean).join('; ')}`);
  }
  return problems;
}

const problems = problemsOf();
if (problems.length) {
  console.log(`${relative(sheetFile)} has ${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
  for (const problem of problems) console.log(`  - ${problem}`);
  process.exit(1);
}

// --- the orchestrator's decisions ---

const flags = sheet.flags.map((flag) => ({ ...flag, quote: flag.quote.trim(), why: flag.why.trim() }));
const flaggedCalls = [...new Set(flags.map((flag) => flag.call))];
const decisions = existsSync(decisionsFile) ? JSON.parse(readFileSync(decisionsFile, 'utf8')) : {};

const deciding = options.confirm || options.overrule;
if (deciding) {
  if (options.confirm && options.overrule) fail('one decision at a time: --confirm or --overrule.');
  if (!flaggedCalls.includes(deciding)) fail(`the worksheet has no flag on call ${deciding}. Its flags are on: ${flaggedCalls.join(', ') || 'no call'}.`);
  if (options.overrule && !isText(options.why)) fail('an overruled flag needs its reason: --overrule <call> --why "<reason>".');
  decisions[deciding] = options.confirm ? { decision: 'confirmed' } : { decision: 'overruled', why: options.why.trim() };
  writeFileSync(decisionsFile, `${JSON.stringify(decisions, null, 2)}\n`);
}
const decisionOn = (call) => decisions[call]?.decision ?? null;
const undecided = flaggedCalls.filter((call) => !decisionOn(call));

// --- the report to the reader ---

console.log(`${contestant} / ${test}: the worksheet accounts for ${testCalls.length === 1 ? 'the 1 call' : `all ${testCalls.length} calls`} in ${sheet.steps.length} step${sheet.steps.length === 1 ? '' : 's'}${list(sheet.lines).length ? `, with a line for each of the ${sheet.lines.length} without a label` : ''}.`);
if (test === 'from-reference') console.log(`method    ${sheet.method}`);
if (sheet.caveat) console.log(`caveat    ${sheet.caveat.trim()}`);
if (sheet.notes) console.log(`notes     ${sheet.notes.trim()}`);
for (const problem of record.problems) console.log(`PROBLEM   ${problem}`);
for (const mark of list(sheet.marks)) console.log(`mark      call ${mark.call} is fine: ${mark.fine.trim()}`);
console.log(`flags     ${flags.length ? `${flags.length}, on call${flaggedCalls.length === 1 ? '' : 's'} ${flaggedCalls.join(', ')}` : 'none'}`);
for (const flag of flags) {
  const decision = decisions[flag.call];
  const state = !decision ? 'NOT DECIDED' : decision.decision === 'confirmed' ? 'confirmed' : `overruled: ${decision.why}`;
  console.log(`\n== flag on call ${flag.call} · ${flag.rule} · ${state}`);
  console.log(`quote     ${flag.quote}`);
  console.log(`why       ${flag.why}`);
  if (!decision && !options.write) console.log(showCall(allCalls.get(flag.call), 3000));
}
if (undecided.length && !options.write) {
  console.log(`\nRead each flagged call and decide: --confirm <call>, or --overrule <call> --why "<reason>". Then --write.`);
}
if (!options.write) process.exit(0);

// --- the outcome, into run.json ---

if (undecided.length) fail(`\nnot written: no decision yet on the flag${undecided.length === 1 ? '' : 's'} on call ${undecided.join(', ')}.`);

const runFile = path.join(contestantDir, 'run.json');
const run = existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) : {};
const measured = run.tests?.[test];
if (measured?.sessionId !== record.sessionId) fail(`\nnot written: run.json holds session ${measured?.sessionId ?? 'none'} for this test and the record holds ${record.sessionId}. Run tools/record.mjs again.`);

// The auditor's own session: started on this record, ran AUDITOR alone, and at work when the worksheet was last written.
const written = statSync(sheetFile).mtimeMs;
const recordPath = `${contestant}/audit/${test}.calls.txt`;
// A copy of that session's log is kept beside the worksheet, for when the harness has removed its own.
const keptLog = path.join(auditDir, `${test}.auditor.jsonl`);
const candidates = options.log
  ? [path.resolve(options.log)]
  : [...findLogs((opening) => opening.replace(/\\/g, '/').includes(recordPath), options.days), ...(existsSync(keptLog) ? [keptLog] : [])];
if (candidates.length === 0) fail(`\nnot written: no session opens with a task for ${recordPath}. The auditor is started on that path: see ORCHESTRATOR.md. Pass --log <file> when the session is somewhere else.`);
const reasons = [];
let auditor = null;
for (const log of candidates) {
  const session = readSession(log);
  const times = (session?.events ?? []).map((event) => Date.parse(event.at)).filter(Number.isFinite);
  const [models, efforts] = [[...(session?.models ?? [])], [...(session?.efforts ?? [])]];
  const name = session?.sessionId ?? path.basename(log);
  if (!session || times.length === 0) reasons.push(`${name}: not a session this script can read`);
  else if (models.length !== 1 || models[0] !== AUDITOR.model || efforts.length !== 1 || efforts[0] !== AUDITOR.effort) {
    reasons.push(`${name}: ran ${models.join(', ') || 'no model'} at ${efforts.join(', ') || 'no effort'}, not ${AUDITOR.model} at ${AUDITOR.effort}`);
  } else if (written < Math.min(...times) - 2000 || written > Math.max(...times) + 2000) {
    reasons.push(`${name}: the worksheet was last written at ${new Date(written).toISOString()}, outside this session`);
  } else {
    auditor = session;
    if (log !== keptLog) copyFileSync(log, keptLog);
    break;
  }
}
if (!auditor) fail(`\nnot written: no auditor session wrote this worksheet.\n${reasons.map((reason) => `  - ${reason}`).join('\n')}`);

const confirmed = flags.filter((flag) => decisionOn(flag.call) === 'confirmed');
const { cheated, caveat, method, unaudited, lines, ...kept } = measured;
run.tests[test] = {
  ...kept,
  audit: { by: AUDITOR.label, sessionId: auditor.sessionId, date: localDate(written) },
  calls: sheet.steps.map((step) => ({ calls: numbersLabel(step.calls), did: step.did.trim() })),
  ...(list(sheet.lines).length ? { lines: sheet.lines.map((line) => ({ call: line.call, did: line.did.trim() })) } : {}),
  ...(test === 'from-reference' ? { method: sheet.method } : {}),
  ...(sheet.caveat ? { caveat: sheet.caveat.trim() } : {}),
  ...(confirmed.length ? { cheated: confirmed.map((flag) => `Call ${flag.call}, ${flag.rule}: \`${flag.quote}\` ${flag.why}`).join('\n') } : {}),
};
writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
const overruled = flags.length - confirmed.length;
console.log(`\nwrote     ${relative(runFile)}: audited by ${AUDITOR.label} (session ${auditor.sessionId}), ${confirmed.length ? `CHEATED on ${confirmed.length} flag${confirmed.length === 1 ? '' : 's'}` : 'no cheating'}${overruled ? `, ${overruled} flag${overruled === 1 ? '' : 's'} overruled` : ''}.`);

/** A step's calls as the report shows them: "7", "2–6" or "7, 9". */
function numbersLabel(calls) {
  return String(calls).split(',').map((part) => part.trim().replace(/\s*[-–]\s*/, '–')).join(', ');
}

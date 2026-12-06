// The report's account of what a contestant did in one test: each step the auditor named and, under it,
// each tool call as one line. The code and the result of a call show only when the reader opens the call.
//
// It reads results/<contestant>/audit/<test>.calls.json, the call record that record.mjs wrote, and takes
// the auditor's steps and lines from run.json. calls.mjs says what a call is in words. One call's line is,
// in this order: the auditor's line, the contestant's own label (shown in quotes), or a line made by script.
//
// The report is public and the call record is not, so what leaves the record is limited:
//   - Paths of this machine are removed from every text: the project folder, the home folder, the user's name.
//   - A text that may hold a secret is left out, and the build says which.
//   - Code and results are cut to their first lines.
// The pictures a call returned are shown small, from audit/<test>.thumbs/<name>.webp. A thumbnail is made
// when its picture is newer than it. That needs Python with Pillow; without it the pictures are left out.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { errorOf, kindsOf, labelOf, names, plainLine, programsOf } from './calls.mjs';

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clock = (seconds) => (Number.isFinite(seconds) ? `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}` : '');
const times = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

// --- what may leave the record ---

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The ways a call writes one folder: with backslashes, with doubled backslashes (inside JSON or code), with slashes, and as Git Bash names it. */
function forms(dir) {
  const win = dir.replace(/\//g, '\\');
  const slashes = win.replace(/\\/g, '/');
  return [win.replace(/\\/g, '\\\\'), win, slashes, slashes.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)];
}
const USER = userInfo().username;
// The home folder of any user, on this machine or on the one the test ran on.
const ANY_HOME = /(?:[A-Za-z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/])|\/(?:home|Users)\/)[^\\/\s"'`<>|:*?]+/g;

/** Returns a function that takes the paths of this machine out of a text. A path in the project becomes relative; a home folder becomes ~. */
function scrubber(root) {
  const roots = forms(root).map((form) => new RegExp(`(?:file:/+)?${escapeRegExp(form)}(\\\\\\\\|[\\\\/])?`, 'gi'));
  const homes = forms(homedir()).map((form) => new RegExp(escapeRegExp(form), 'gi'));
  // A short name would also match inside ordinary words.
  const user = USER.length >= 4 ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(USER)}(?![A-Za-z0-9])`, 'gi') : null;
  return (text) => {
    let out = String(text ?? '');
    // The project folder itself becomes ".", and a path under it loses the folder.
    for (const form of roots) out = out.replace(form, (match, separator) => (separator ? '' : '.'));
    for (const form of homes) out = out.replace(form, '~');
    out = out.replace(ANY_HOME, '~');
    return user ? out.replace(user, 'user') : out;
  };
}

// What a key, a token or a password looks like. A text that matches is left out of the report whole.
const SECRET = new RegExp([
  '-----BEGIN [A-Z ]*PRIVATE KEY-----',
  '\\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}',
  '\\bgh[pousr]_[A-Za-z0-9]{30,}',
  '\\bgithub_pat_\\w{30,}',
  '\\bAKIA[0-9A-Z]{16}\\b',
  '\\bAIza[0-9A-Za-z_-]{35}',
  '\\bxox[abprs]-[A-Za-z0-9-]{10,}',
  '\\beyJ[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{10,}',
  '(?:api[_-]?key|secret|token|passw(?:or)?d|authorization)["\']?\\s*[:=]\\s*["\']?(?:Bearer\\s+)?[A-Za-z0-9_\\-./+]{20,}',
].join('|'), 'i');

const LINE_KEPT = 240; // characters of one line
const CODE_HEAD = 8; // lines of code shown at once
const CODE_REST = 1500; // characters of code behind "more lines"
const RESULT_HEAD = 6;

/** A text cut for the page: its first lines, the lines after them up to `rest` characters, and how many lines there are beyond each. */
function cut(text, headLines, rest) {
  const lines = text.replace(/\r/g, '').replace(/\n+$/, '').split('\n').map((line) => (line.length > LINE_KEPT ? `${line.slice(0, LINE_KEPT)} … +${(line.length - LINE_KEPT).toLocaleString('en-US')} characters` : line));
  const after = lines.slice(headLines);
  const kept = [];
  let size = 0;
  for (const line of after) {
    if (size + line.length > rest) break;
    kept.push(line);
    size += line.length + 1;
  }
  return { head: lines.slice(0, headLines).join('\n'), rest: kept.join('\n'), more: after.length, left: after.length - kept.length };
}

// --- the parts of one call ---

/** What a call was given and what it ran, as titled texts. A call whose actions the harness logged shows those, not the program that started them. */
function partsOf(call) {
  const parts = [];
  const input = call.input;
  const ran = call.ran ?? [];
  if (typeof input === 'string') {
    if (!ran.length) parts.push({ title: 'its program', text: input });
  } else if (input && typeof input === 'object') {
    const file = input.file_path ?? input.Path ?? input.path ?? input.AbsolutePath;
    const command = input.command ?? input.CommandLine ?? input.cmd;
    const content = input.content ?? input.Content;
    if (typeof file === 'string') parts.push({ title: 'file', text: `${file}${input.StartLine ? `, lines ${input.StartLine} to ${input.EndLine}` : ''}`, plain: true });
    if (typeof command === 'string') parts.push({ title: 'command', text: command });
    if (typeof content === 'string') parts.push({ title: 'what it wrote', text: content });
    if (input.Edits !== undefined) parts.push({ title: 'its edits', text: typeof input.Edits === 'string' ? input.Edits : JSON.stringify(input.Edits, null, 1) });
    for (const [from, to] of [['Target', 'Replacement'], ['old_string', 'new_string']]) {
      if (input[from] !== undefined) parts.push({ title: 'replaced', text: `${input[from]}\n→\n${input[to] ?? ''}` });
    }
    if (!parts.length) parts.push({ title: 'input', text: JSON.stringify(input, null, 1) });
  }
  for (const line of ran) parts.push({ title: 'ran', text: line });
  return parts;
}

// --- the auditor's steps ---

/** "7", "2–6" or "7, 9" as call numbers. */
function numbersOf(calls) {
  const numbers = [];
  for (const part of String(calls).split(',')) {
    const match = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\s*$/.exec(part);
    if (match) for (let n = Number(match[1]); n <= Number(match[2] ?? match[1]); n++) numbers.push(n);
  }
  return numbers;
}

/**
 * The steps as rows in time order. A step whose calls are not one unbroken run gets a row for each run:
 * `part` of `parts`. The auditor's line is of the whole step, so each of its rows says which part it is.
 */
function rowsOf(steps) {
  const rows = [];
  for (const step of steps) {
    const runs = [];
    for (const n of numbersOf(step.calls).sort((a, b) => a - b)) {
      if (runs.length && n === runs.at(-1).at(-1) + 1) runs.at(-1).push(n);
      else runs.push([n]);
    }
    runs.forEach((numbers, index) => rows.push({ numbers, did: step.did, part: index + 1, parts: runs.length }));
  }
  return rows.sort((a, b) => a.numbers[0] - b.numbers[0]);
}

// --- small pictures ---

const THUMB_WIDTH = 480;
const THUMB_PY = [
  'import json, sys',
  'from PIL import Image',
  'for source, target in json.load(sys.stdin):',
  "    picture = Image.open(source).convert('RGBA')",
  "    page = Image.new('RGB', picture.size, (255, 255, 255))",
  '    page.paste(picture, mask=picture.split()[3])',
  `    width = min(${THUMB_WIDTH}, page.width)`,
  "    page.resize((width, max(1, round(page.height * width / page.width))), Image.LANCZOS).save(target, 'WEBP', quality=55, method=6)",
].join('\n');
let canResize = true; // false once Python with Pillow has failed

/** The small copy of each picture, by the picture's name without its extension. A picture with no small copy is left out. */
function thumbsOf(auditDir, test, files) {
  const dir = path.join(auditDir, `${test}.thumbs`);
  const thumbs = new Map();
  const jobs = [];
  for (const file of files) {
    const source = path.join(auditDir, file);
    if (!existsSync(source)) continue;
    const name = path.basename(file, path.extname(file));
    const target = path.join(dir, `${name}.webp`);
    thumbs.set(name, target);
    if (!existsSync(target) || statSync(target).mtimeMs < statSync(source).mtimeMs) jobs.push([source, target]);
  }
  if (jobs.length && canResize) {
    mkdirSync(dir, { recursive: true });
    try {
      execFileSync('python', ['-c', THUMB_PY], { input: JSON.stringify(jobs), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      canResize = false;
      console.warn('! the pictures that calls returned are left out of the report: making their small copies needs Python with Pillow');
    }
  }
  for (const [name, target] of thumbs) if (!existsSync(target)) thumbs.delete(name);
  return thumbs;
}

// --- the page ---

const KINDS = {
  read: { word: 'Read a file', shapes: '<path d="M4 1.8h5.2L12.5 5v9.2H4z"/><path d="M6.3 7.6h3.9M6.3 10.2h3.9"/>' },
  wrote: { word: 'Wrote a file', shapes: '<path d="M10.8 2.6l2.6 2.6-7.8 7.8-3.2.6.6-3.2z"/><path d="M9.2 4.2l2.6 2.6"/>' },
  ran: { word: 'Ran a command', shapes: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.6 6.2l2.4 1.9-2.4 1.9M8.6 10.4h2.8"/>' },
  waited: { word: 'Waited', shapes: '<circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.3 1.5"/>' },
  looked: { word: 'Looked at a picture', shapes: '<path d="M1.4 8S3.9 3.6 8 3.6 14.6 8 14.6 8 12.1 12.4 8 12.4 1.4 8 1.4 8z"/><circle cx="8" cy="8" r="1.9"/>' },
  other: { word: 'Used another tool', shapes: '<path d="M8 2.2 13.8 8 8 13.8 2.2 8z"/>' },
};
// The three kinds that fill a session have a colour each. The rare kinds are told by shape, in the ink of the page.
const COLOURED = ['wrote', 'ran', 'looked'];
const SHOWS = { 'the reference': 'The reference', 'its own work': 'A file it made', 'another file': 'Another file' };
const DOTS_SHOWN = 14;
const THUMBS_SHOWN = 3;
const OPEN_UP_TO = 24; // calls in a test whose steps all start open

/**
 * The shapes of the icons, once for the page. Each icon in a row points at its shape here. The holder
 * takes no room: the `hidden` attribute does not hide an SVG element, which would stand 150 pixels tall.
 */
export const CALL_SYMBOLS = `<svg width="0" height="0" style="position:absolute" aria-hidden="true">${Object.entries(KINDS).map(([kind, { shapes }]) => `<symbol id="ki-${kind}" viewBox="0 0 16 16">${shapes}</symbol>`).join('')}</svg>`;

const icon = (kind) => `<svg class="ki ${kind}" role="img" aria-label="${KINDS[kind].word}"><use href="#ki-${kind}"/></svg>`;

function dot(kinds) {
  const colours = kinds.filter((kind) => COLOURED.includes(kind));
  if (colours.length > 1) return `<i class="kd" style="background:linear-gradient(90deg,var(--k-${colours[0]}) 50%,var(--k-${colours.at(-1)}) 50%)"></i>`;
  return `<i class="kd ${colours[0] ?? kinds[0]}"></i>`;
}

/**
 * The section of the drawer for one test, as { html, files }, or null when the test has no call record
 * of the session that run.json names. `files` are the small pictures a website must carry, as { from, to }.
 * `href`, when given, is the folder the website keeps them in; without it the page carries them itself.
 */
export function callsSection({ root, contestantDir, test, meta, href = null }) {
  const auditDir = path.join(contestantDir, 'audit');
  const recordFile = path.join(auditDir, `${test}.calls.json`);
  if (!existsSync(recordFile)) return null;
  const record = JSON.parse(readFileSync(recordFile, 'utf8'));
  const where = `${path.basename(contestantDir)} / ${test}`;
  if (meta.sessionId && record.sessionId !== meta.sessionId) {
    console.warn(`! ${where}: the call record is of another session than run.json names, so the report leaves the calls out. Run tools/record.mjs again.`);
    return null;
  }
  const calls = record.events.filter((event) => event.kind === 'call');
  if (!calls.length) return null;
  const scrub = scrubber(root);
  const leftOut = [];
  /** A text of the record as it may show in the page, or null when it may hold a secret. */
  const shown = (text, call) => {
    const out = scrub(text);
    if (!SECRET.test(out)) return out;
    if (!leftOut.includes(call.n)) leftOut.push(call.n);
    return null;
  };

  const thumbs = thumbsOf(auditDir, test, calls.flatMap((call) => call.pictures ?? []).map((picture) => picture.file).filter(Boolean));
  const picture = (name, cls, title = '') => (href
    ? `<img class="${cls}" alt="" loading="lazy" src="${escapeHtml(`${href}/${name}.webp`)}"${title}>`
    : `<img class="${cls}" alt="" data-pic="${escapeHtml(name)}"${title}>`);
  const picturesOf = (call) => (call.pictures ?? [])
    .filter((each) => each.file && thumbs.has(path.basename(each.file, path.extname(each.file))))
    .map((each) => ({ name: path.basename(each.file, path.extname(each.file)), shows: SHOWS[each.shows] ?? (kindsOf(call).includes('ran') ? 'A picture its program returned' : 'A picture') }));

  const lines = new Map((meta.lines ?? []).map((line) => [line.call, line.did]));

  function block(part, call) {
    const text = shown(part.text, call);
    if (text === null) return `<div class="code-title">${escapeHtml(part.title)}</div><p class="code-note">Left out of the report: this text may hold a secret.</p>`;
    if (part.plain) return `<div class="code-title">${escapeHtml(part.title)}</div><p class="code-file">${escapeHtml(text)}</p>`;
    const { head, rest, more, left } = cut(text, CODE_HEAD, CODE_REST);
    const note = left ? `<p class="code-note">The last ${times(left, 'line is', 'lines are')} not in the report.</p>` : '';
    const behind = rest ? `<details class="code-rest"><summary>${times(more, 'more line', 'more lines')}</summary><pre class="code">${escapeHtml(rest)}</pre>${note}</details>` : note;
    return `<div class="code-title">${escapeHtml(part.title)}</div><pre class="code">${escapeHtml(head)}</pre>${behind}`;
  }

  function resultOf(call) {
    if (!String(call.result ?? '').trim()) return '';
    const text = shown(call.result, call);
    if (text === null) return '<div class="code-title">result</div><p class="code-note">Left out of the report: this text may hold a secret.</p>';
    const { head, more } = cut(text.trim(), RESULT_HEAD, 0);
    const length = call.resultLength ?? call.result.length;
    return `<div class="code-title">result</div><pre class="code out">${escapeHtml(head)}</pre>${more ? `<p class="code-note">${times(more, 'more line', 'more lines')}, ${times(length, 'character', 'characters')} in all.</p>` : ''}`;
  }

  function callRow(call) {
    const kinds = kindsOf(call);
    const made = plainLine(call);
    const madeText = `${made.verb}${made.object ? ` ${made.object}` : ''}${made.meta ? `, ${made.meta}` : ''}`;
    const audited = lines.get(call.n);
    const label = labelOf(call);
    const line = audited
      ? `<span>${escapeHtml(scrub(audited))}</span>`
      : label
        ? `<q>${escapeHtml(scrub(label))}</q>`
        : `<span>${escapeHtml(made.verb)}${made.object ? ` <code>${escapeHtml(made.object)}</code>` : ''}</span>${made.meta ? `<span class="call-meta">${escapeHtml(made.meta)}</span>` : ''}`;
    // A tag that repeats what the line says tells nothing new.
    const said = (audited ?? label ?? madeText).toLowerCase();
    const tags = [
      ...programsOf(call).filter((name) => !said.includes(name.toLowerCase())).map((name) => `<span class="tag">${escapeHtml(name)}</span>`),
      names(call, 'original-cropped.png') && made.object !== 'original-cropped.png' && '<span class="tag file" title="The call names the reference">reference</span>',
      names(call, `${test}.svg`) && made.object !== `${test}.svg` && '<span class="tag file" title="The call names the drawing">drawing</span>',
      call.together?.length && `<span class="tag with" title="The model made these calls in one reply">with ${call.together.map((n) => `#${n}`).join(', ')}</span>`,
      errorOf(call) && `<span class="tag error">${escapeHtml(errorOf(call))}</span>`,
    ].filter(Boolean).join('');
    const pictures = picturesOf(call);
    const more = [
      `<div class="code-title">${escapeHtml(call.tool)}${audited || label ? ` · ${escapeHtml(madeText)}` : ''}</div>`,
      ...partsOf(call).map((part) => block(part, call)),
      resultOf(call),
      pictures.length ? `<div class="seen">${pictures.map((each) => picture(each.name, 'seen-pic', ` title="${escapeHtml(each.shows)}"`)).join('')}</div>` : '',
    ].join('');
    return `<details class="call${call.together?.length ? ' together' : ''}">
      <summary><span class="call-kinds">${kinds.map(icon).join('')}</span><span class="call-n">#${call.n}</span><span class="call-at">${clock(call.at)}</span><span class="call-what">${line}${tags}</span><span class="thumbs">${pictures.slice(0, THUMBS_SHOWN).map((each) => picture(each.name, 'thumb')).join('')}</span></summary>
      <div class="call-more">${more}</div>
    </details>`;
  }

  const byNumber = new Map(calls.map((call) => [call.n, call]));
  const open = calls.length <= OPEN_UP_TO ? ' open' : '';
  const steps = Array.isArray(meta.calls) ? rowsOf(meta.calls).map((row) => ({ ...row, calls: row.numbers.map((n) => byNumber.get(n)).filter(Boolean) })).filter((row) => row.calls.length) : [];
  // The harness replaced the conversation with its own summary at these times.
  const compactions = record.events.filter((event) => event.kind === 'system' && event.compaction).map((event) => event.at ?? 0);
  const rows = [];
  for (const step of steps) {
    while (compactions.length && compactions[0] <= (step.calls[0].at ?? 0)) rows.push(`<p class="event">Context compacted at ${clock(compactions.shift())}: the harness replaced the conversation so far with its own summary.</p>`);
    const numbers = step.numbers.length === 1 ? String(step.numbers[0]) : `${step.numbers[0]}–${step.numbers.at(-1)}`;
    const pictures = step.calls.flatMap(picturesOf);
    const extra = (n) => (n > 0 ? `<span class="more-n">+${n}</span>` : '');
    rows.push(`<details class="step${step.calls.length === 1 ? ' single' : ''}"${open}>
      <summary><span class="step-n" title="Tool call${step.numbers.length === 1 ? '' : 's'} ${numbers}">${numbers}</span><span class="step-at">${clock(step.calls[0].at)}</span><span class="step-line">${escapeHtml(scrub(step.did))}${step.parts > 1 ? ` <span class="again" title="The contestant came back to this step: its calls are in ${step.parts} runs, and the line is of all of them">${step.part} of ${step.parts}</span>` : ''}</span><span class="kds" title="${times(step.calls.length, 'call', 'calls')}">${step.calls.slice(0, DOTS_SHOWN).map((call) => dot(kindsOf(call))).join('')}${extra(step.calls.length - DOTS_SHOWN)}</span><span class="thumbs">${pictures.slice(0, THUMBS_SHOWN).map((each) => picture(each.name, 'thumb')).join('')}${extra(pictures.length - THUMBS_SHOWN)}</span></summary>
      <div class="step-calls">${step.calls.map(callRow).join('\n')}</div>
    </details>`);
  }
  // A test that is not audited has no steps: its calls show as they are.
  const body = steps.length ? `<div class="steps">${rows.join('\n')}</div>` : `<div class="steps flat">${calls.map(callRow).join('\n')}</div>`;

  const present = Object.keys(KINDS).filter((kind) => calls.some((call) => kindsOf(call).includes(kind)));
  const quoted = calls.some((call) => labelOf(call) && !lines.has(call.n));
  const key = `<p class="did-key">${present.map((kind) => `<span>${icon(kind)}${KINDS[kind].word}</span>`).join('')}${quoted ? '<span><q>In quotes</q>: its own label for the call</span>' : ''}</p>`;
  const all = steps.length ? '<span class="did-all"><button type="button" data-steps="open">Open all</button><button type="button" data-steps="close">Close all</button></span>' : '';
  const hint = steps.length
    ? 'A row is one step, in the auditor’s words, with a dot for each call. Under it, each call is one line. Open a call to see its code and its result.'
    : 'Each tool call is one line. Open a call to see its code and its result.';
  // The page carries each small picture once, and the script puts it where the rows show it.
  const carried = href ? '' : `<script type="application/json" class="pics">${JSON.stringify(Object.fromEntries([...thumbs].map(([name, file]) => [name, `data:image/webp;base64,${readFileSync(file).toString('base64')}`]))).replace(/</g, '\\u003c')}</script>`;
  if (leftOut.length) console.warn(`! ${where}: text of call${leftOut.length === 1 ? '' : 's'} ${leftOut.join(', ')} may hold a secret and is left out of the report`);
  return {
    html: `<section class="did"><div class="did-head"><h3>What it did</h3>${all}</div><p class="did-hint">${hint}</p>${key}${body}${carried}</section>`,
    files: href ? [...thumbs].map(([name, file]) => ({ from: file, to: `${href}/${name}.webp` })) : [],
  };
}

/** The styles of the section. They use the report's own colours, and name one colour for each of the three common kinds of call. */
export const CALLS_STYLE = `
  /* What it did: steps that open into calls. The three colours are told apart with any colour vision, on both surfaces. */
  :root { --k-ran: #d9591a; --k-wrote: #00997b; --k-looked: #257de0; }
  @media (prefers-color-scheme: dark) { :root { --k-ran: #e76624; --k-wrote: #00a888; --k-looked: #338ced; } }
  .did { container-type: inline-size; font-size: 13px; }
  .did-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .did-all { display: flex; gap: 6px; }
  .did-all button { padding: 0 8px; border: 1.5px solid var(--ink); border-radius: 6px; background: none; font-size: 12px; font-weight: 700; cursor: pointer; }
  .did-all button:hover { background: var(--ink); color: var(--card); }
  .did-hint, .did-key { font-size: 12px; color: var(--soft); }
  .did-key { display: flex; flex-wrap: wrap; gap: 3px 14px; }
  .did-key > span { display: inline-flex; align-items: center; gap: 5px; }
  .did q { font-style: italic; }
  .ki { flex: none; width: 15px; height: 15px; fill: none; stroke: var(--soft); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
  .ki.ran { stroke: var(--k-ran); } .ki.wrote { stroke: var(--k-wrote); } .ki.looked { stroke: var(--k-looked); }
  .kd { flex: none; display: block; width: 8px; height: 8px; border-radius: 50%; background: var(--soft); }
  .kd.ran { background: var(--k-ran); } .kd.wrote { background: var(--k-wrote); } .kd.looked { background: var(--k-looked); }
  .kd.read { background: none; box-shadow: inset 0 0 0 2px var(--soft); }
  .kd.waited { height: 2px; border-radius: 1px; }
  .kd.other { border-radius: 1px; }
  .more-n { font-size: 11px; color: var(--soft); }
  .thumbs, .kds { display: flex; align-items: center; gap: 3px; }
  .thumb { display: block; width: auto; height: 22px; border-radius: 2px; background: #fff; box-shadow: 0 0 0 1px var(--rule); }

  .steps { border-bottom: 1px solid var(--rule); }
  .step, .steps.flat > .call { border-top: 1px solid var(--rule); }
  .step > summary, .call > summary { display: grid; column-gap: 8px; cursor: pointer; list-style: none; }
  .step > summary::-webkit-details-marker, .call > summary::-webkit-details-marker { display: none; }
  .step > summary:hover, .call > summary:hover { background: var(--hover); }
  .step > summary { grid-template-columns: 9px 7.5ch 4.5ch minmax(0, 1fr) auto auto; align-items: center; padding: 6px 2px; color: var(--ink); }
  .step > summary::before { content: "▸"; font-size: 10px; color: var(--soft); }
  .step[open] > summary::before { content: "▾"; }
  .step-n { font-weight: 800; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .step-at, .call-at, .call-n { font-size: 12px; color: var(--soft); font-variant-numeric: tabular-nums; }
  .step-line { font-weight: 600; }
  .again { padding: 0 6px; border-radius: 999px; box-shadow: inset 0 0 0 1px var(--rule); font-size: 11px; font-weight: 400; color: var(--soft); }
  /* An open step shows its pictures and its kinds on its calls. A call that is its step's only call has the step's number and time. */
  .step[open] > summary :is(.thumbs, .kds) { display: none; }
  .step.single :is(.call-n, .call-at) { visibility: hidden; }
  .event { padding: 5px 2px 5px 19px; border-top: 1px dashed var(--soft); font-size: 12px; color: var(--soft); }

  .step-calls { padding: 0 0 8px 17px; }
  .step-calls > .call { border-left: 2px solid var(--rule); }
  .step-calls > .call.together { border-left-color: var(--ink); }
  .call > summary { grid-template-columns: 34px 4ch 4.5ch minmax(0, 1fr) auto; align-items: start; padding: 3px 2px 3px 8px; line-height: 20px; }
  .call-kinds { display: flex; gap: 2px; padding-top: 2.5px; }
  .call-what { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 7px; min-width: 0; }
  .call-what code, .code-file { font: 12px/1.45 ui-monospace, "Cascadia Mono", Consolas, monospace; overflow-wrap: anywhere; }
  .call-meta { font-size: 12px; color: var(--soft); font-variant-numeric: tabular-nums; }
  .tag { padding: 0 6px; border-radius: 3px; background: var(--paper); font-size: 11px; line-height: 17px; color: var(--soft); white-space: nowrap; }
  .tag.file, .tag.with, .tag.error { background: none; box-shadow: inset 0 0 0 1px var(--rule); }
  .tag.with { border-radius: 999px; }
  .tag.error { box-shadow: inset 0 0 0 1px var(--flame); color: var(--ink); }
  .call .thumb { height: 20px; }

  /* The code and the result of a call, for the reader who opens it. */
  .call-more { padding: 0 0 10px 92px; }
  .code-title { margin-top: 6px; font-size: 11px; color: var(--soft); }
  .code { margin: 3px 0 0; padding: 6px 8px; max-height: 320px; overflow: auto; border-radius: 4px; background: var(--paper);
          font: 11.5px/1.45 ui-monospace, "Cascadia Mono", Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
  .code.out { background: none; box-shadow: inset 0 0 0 1px var(--rule); }
  .code-rest > summary { margin-top: 3px; font-size: 11.5px; color: var(--soft); cursor: pointer; }
  .code-note { margin-top: 2px; font-size: 11px; color: var(--soft); }
  .seen { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .seen-pic { width: auto; height: 130px; border-radius: 3px; background: #fff; box-shadow: 0 0 0 1px var(--rule); cursor: zoom-in; }
  .seen-pic.wide { width: 100%; height: auto; cursor: zoom-out; }
  /* A narrow drawer keeps the words: the dots, the second picture and the time of each call give way. */
  @container (max-width: 560px) {
    .step > summary { grid-template-columns: 9px 7.5ch 4.5ch minmax(0, 1fr) auto; }
    .step > summary .kds, .thumbs > :nth-child(n + 2) { display: none; }
    .call > summary { grid-template-columns: 34px 4ch minmax(0, 1fr) auto; }
    .call-at { display: none; }
    .call-more { padding-left: 12px; }
  }
`;

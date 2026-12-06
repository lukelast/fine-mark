#!/usr/bin/env node
// Build report.html from results/*/run.json and each test's drawing, results/*/<test>/<test>.svg.
//
//   node tools/build-report.mjs                 writes report.html
//   node tools/build-report.mjs --site <dir>    writes the report as a website into <dir>
//
// report.html is one self-contained file: every drawing and the reference are embedded.
// The website is the same page as index.html with each drawing in a file of its own, so a visitor
// downloads a drawing only when it comes into view. `publish.mjs` puts it online.
// A drawing above 400 KB is shown as a picture of it, so that a traced drawing of several megabytes
// does not make the page slow to load. The picture is results/<contestant>/<test>.webp, made when the
// SVG is newer than it. The SVG itself stays one click away.
// The report shows one test at a time, one compact row per contestant, and a run's full detail in a side drawer.
// The drawer says what the contestant did, step by step and call by call: report-calls.mjs writes that part
// from the test's call record, and says what of the record it lets into the report.
// Beside the report it writes how-it-works.html, the page that tells a visitor how the test works: report-guide.mjs.

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkSvg } from './check-svg.mjs';
import { BULLET, escapeHtml, inline, urlPath } from './html.mjs';
import { TESTS as TEST_KEYS, fail, parseArgs, referenceFile, resultsDir, root, shownPath, svgPath } from './project.mjs';
import { mayHoldSecret, scrubber } from './public-text.mjs';
import { CALLS_STYLE, CALL_SYMBOLS, callsSection } from './report-calls.mjs';
import { GUIDE_LINK_TEXT, guidePage } from './report-guide.mjs';

// The page that explains the test, beside the report.
const GUIDE = 'how-it-works.html';

const USAGE = 'usage: node tools/build-report.mjs [--site <dir>]';
const { positional, options } = parseArgs(process.argv.slice(2), { site: '' }, USAGE);
if (positional.length) fail(USAGE);
/** Where the website goes, or null when building report.html. */
const siteDir = options.site ? path.resolve(options.site) : null;

const TEST_WORDS = {
  'from-memory': { title: 'From memory', blurb: 'Closed book. No reference, no web.' },
  'from-reference': { title: 'From reference', blurb: 'Given the original image to work from.' },
};
const TESTS = TEST_KEYS.map((key) => ({ key, ...TEST_WORDS[key] }));
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultrathink'];
// A clean, audited run carries no flag: the eval has no passing status.
const FLAGS = { cheated: 'Cheated', unaudited: 'Not audited' };
// A fact about a long session, not a fault: the contestant went on from a summary of its own earlier work.
const COMPACTED = 'The session outgrew the model’s context during the test, so the harness replaced the earlier conversation with a summary';
// How the shapes of a from-reference drawing came to be. A choice the contestant made, not a verdict.
const METHODS = {
  traced: { label: 'Traced', title: "A program turned the reference's pixels into the shapes" },
  'hand-drawn': { label: 'Hand-drawn', title: 'The contestant wrote the shapes itself' },
};

// run.json is written on this machine and the report is public. Every text the report takes from run.json
// passes through here: the paths of the machine are taken out, and a text that may hold a secret is left out.
const scrub = scrubber(root);
function publicText(text, where) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const out = scrub(text);
  if (!mayHoldSecret(out)) return out;
  console.warn(`! ${where} may hold a secret and is left out of the report`);
  return 'Left out of the report: this text may hold a secret.';
}

// A Markdown link shows as its label alone: its target is a path on the machine the test ran on.
const unlinked = (text) => text.replace(/\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))+\)/g, '$1');

/** A contestant's own words. They come as light Markdown: paragraphs, bullet lists, **bold**, `code` and links. */
function prose(text) {
  const blocks = []; // runs of consecutive lines of one kind: a paragraph or a list
  for (const line of unlinked(text).trim().split('\n')) {
    const last = blocks.at(-1);
    if (!line.trim()) blocks.push(null);
    else if (last && last.list === BULLET.test(line)) last.lines.push(line);
    else blocks.push({ list: BULLET.test(line), lines: [line] });
  }
  return blocks
    .filter(Boolean)
    .map(({ list, lines }) =>
      list
        ? `<ul>${lines.map((line) => `<li>${inline(line.replace(BULLET, ''))}</li>`).join('')}</ul>`
        : `<p>${inline(lines.join(' '))}</p>`)
    .join('');
}

/** The same words as one plain run of text, for the excerpt a row shows. */
function plain(text) {
  return unlinked(text)
    .trim()
    .split('\n')
    .map((line) => line.replace(BULLET, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

function duration(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  return minutes ? `${minutes}m ${String(total % 60).padStart(2, '0')}s` : `${total}s`;
}

function money(usd) {
  return Number.isFinite(usd) ? `$${usd.toFixed(usd < 0.1 ? 3 : 2)}` : null;
}

/** A number in thousands or millions, as "9.9", "10" or "1.0" with its unit. Each limit is where the rounded number changes its form. */
function short(n, thousand, million) {
  if (n >= 999_500) return `${(n / 1e6).toFixed(1)}${million}`;
  return n >= 9_950 ? `${Math.round(n / 1e3)}${thousand}` : `${(n / 1e3).toFixed(1)}${thousand}`;
}
const count = (n) => (n >= 1e3 ? short(n, 'k', 'M') : String(n));
const fileSize = (bytes) => short(bytes, ' KB', ' MB');

const exact = (n) => Number(n).toLocaleString('en-US');

// --- the picture of a large drawing ---

const PICTURE_ABOVE = 400_000; // bytes of SVG
const PICTURE_WIDTH = 1200; // twice the reference, for dense screens
const PICTURE_PY = [
  'import io, sys',
  'import resvg_py',
  'from PIL import Image',
  'png = bytes(resvg_py.svg_to_bytes(svg_path=sys.argv[1], width=int(sys.argv[3])))',
  "Image.open(io.BytesIO(png)).save(sys.argv[2], 'WEBP', quality=82, method=6)",
].join('\n');
// Tried in order. Python with resvg_py and Pillow writes a WebP, about a tenth of the PNG for a traced
// drawing. Without them, render.mjs writes a PNG with a headless browser, at the reference's own size
// to keep it small.
const RENDERERS = [
  { ext: 'webp', mime: 'image/webp', run: (svg, out) => execFileSync('python', ['-c', PICTURE_PY, svg, out, String(PICTURE_WIDTH)], { stdio: 'pipe' }) },
  { ext: 'png', mime: 'image/png', run: (svg, out) => execFileSync(process.execPath, [path.join(root, 'tools', 'render.mjs'), svg, out, '--width', String(PICTURE_WIDTH / 2)], { stdio: 'pipe' }) },
];

/** The picture of the drawing in `svgFile` as { file, ext, mime }, or null when no renderer works. */
function pictureOf(svgFile, dir, key) {
  const fresh = (file) => existsSync(file) && statSync(file).mtimeMs >= statSync(svgFile).mtimeMs;
  for (const { ext, mime, run } of RENDERERS) {
    const file = path.join(dir, `${key}.${ext}`);
    try {
      if (!fresh(file)) run(svgFile, file);
      if (fresh(file)) return { file, ext, mime };
    } catch {
      // This renderer is not installed, or it failed on this drawing: try the next one.
    }
  }
  return null;
}

// The numbers every run has, one column each. `of` reads the value from a test result.
const METRICS = [
  { key: 'time', head: 'Time', title: 'Wall time from the task arriving to the final reply',
    of: (result) => result.meta.durationSec, show: duration },
  { key: 'cost', head: 'Cost', title: 'API list price of the tokens used',
    of: (result) => result.meta.costUsd, show: money },
  { key: 'out', head: 'Output', title: 'Output tokens, reasoning included',
    of: (result) => result.meta.tokens?.output, show: count },
  { key: 'calls', head: 'Calls', title: 'Tool calls made during the test',
    of: (result) => result.meta.toolCalls, show: String },
  { key: 'size', head: 'SVG size', title: 'Size of the SVG file',
    of: (result) => result.bytes, show: fileSize },
];

/** A metric's value for one test result, or null when it was not measured. */
function measure(metric, result) {
  const value = result ? metric.of(result) : null;
  return Number.isFinite(value) ? value : null;
}

/**
 * Where every contestant stands, per test and metric: `values` holds the measured values in ascending
 * order, and `place` puts a value between 0 and 1: 0 for the lowest, 1 for the highest, evenly between.
 */
function spreads(contestants) {
  const spread = {};
  for (const test of TESTS) {
    spread[test.key] = {};
    for (const metric of METRICS) {
      const values = contestants
        .map((contestant) => measure(metric, contestant.tests[test.key]))
        .filter((value) => value !== null)
        .sort((a, b) => a - b);
      const low = values[0];
      const high = values.at(-1);
      const place = (value) => (high > low ? (value - low) / (high - low) : 1);
      // `apart` is false when every contestant has the same value: then none is the lowest.
      spread[test.key][metric.key] = { values, place, apart: high > low };
    }
  }
  return spread;
}

function ordinal(n) {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
}

function loadContestants() {
  if (!existsSync(resultsDir)) return [];
  const contestants = [];
  for (const entry of readdirSync(resultsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(resultsDir, entry.name);
    const runFile = path.join(dir, 'run.json');
    let run = {};
    if (existsSync(runFile)) {
      try {
        run = JSON.parse(readFileSync(runFile, 'utf8')) ?? {};
      } catch (error) {
        console.warn(`! ${entry.name}/run.json is not valid JSON: ${error.message}`);
      }
    }
    const [modelFromName, effortFromName] = entry.name.split('__');
    const tests = {};
    for (const { key } of TESTS) {
      const svgFile = svgPath(dir, key);
      const found = run.tests?.[key];
      if (!existsSync(svgFile) && !found) continue;
      const where = `${entry.name} / ${key}`;
      const svg = existsSync(svgFile) ? readFileSync(svgFile, 'utf8') : null;
      const check = svg ? checkSvg(svg) : { violations: [], warnings: [] };
      // A drawing is published as it is. The build says when it holds what the report takes out of every other text.
      if (svg && (scrub(svg) !== svg || mayHoldSecret(svg))) console.warn(`! ${where}: the SVG holds a path of this machine, an email address or what may be a secret, and the report publishes the SVG as it is. Read it before you publish.`);
      // The contestant's and the orchestrator's words, as they may be shown.
      const meta = found && {
        ...found,
        explanation: publicText(found.explanation, `${where}: the explanation`),
        caveat: publicText(found.caveat, `${where}: the caveat`),
        cheated: typeof found.cheated === 'string' ? publicText(found.cheated, `${where}: the audit's note`) : found.cheated,
        unaudited: typeof found.unaudited === 'string' ? publicText(found.unaudited, `${where}: the note on the missing audit`) : found.unaudited,
      };
      // A test is audited when tools/audit.mjs wrote its outcome, which leaves `audit` in run.json.
      const flag = meta?.cheated ? 'cheated' : !meta?.audit ? 'unaudited' : null;
      const bytes = svg ? Buffer.byteLength(svg) : null;
      const picture = bytes > PICTURE_ABOVE ? pictureOf(svgFile, dir, key) : null;
      if (bytes > PICTURE_ABOVE && !picture) {
        console.warn(`! ${where}: the SVG is ${fileSize(bytes)} and no picture of it could be made (this needs Python with resvg_py and Pillow, or Chrome or Edge), so the page carries the SVG whole`);
      }
      const did = meta ? callsSection({ contestantDir: dir, test: key, meta, href: siteDir ? `calls/${entry.name}/${key}` : null }) : null;
      if (!did && meta?.calls?.length) console.warn(`! ${where}: run.json holds the auditor's steps and the test has no call record to show them with. Run tools/record.mjs again.`);
      tests[key] = {
        svg,
        bytes,
        // What the page shows in place of a large SVG, and where the website keeps it.
        picture: picture && { ...picture, to: `drawings/${entry.name}/${key}.${picture.ext}` },
        check,
        meta: meta ?? {},
        flag,
        // What the contestant did, call by call, when the test has a call record. The website keeps the calls' pictures in a folder.
        did,
        // Where the SVG file is, from the page: beside report.html in the project, and in the website's own folder.
        to: siteDir ? `drawings/${entry.name}/${key}.svg` : `results/${entry.name}/${key}/${key}.svg`,
        // A drawing that fails the check may hold a script, which runs when a visitor opens the file itself.
        // The page shows such a drawing as a picture, where nothing runs, and offers no file of it.
        offered: check.violations.length === 0,
      };
      const notes = [
        flag && FLAGS[flag].toLowerCase(),
        ...check.violations.map((v) => `violation: ${v}`),
        ...check.warnings.map((w) => `warning: ${w}`),
      ].filter(Boolean);
      console.log(`  ${where}${svg ? '' : ': no SVG'}${notes.length ? ` [${notes.join('; ')}]` : ''}`);
    }
    if (!existsSync(runFile)) {
      if (!Object.keys(tests).length) continue; // a folder that holds no run
      console.warn(`! ${entry.name} has no run.json; its drawings show as not audited`);
    }
    contestants.push({
      id: entry.name,
      label: run.label ?? run.model ?? modelFromName,
      effort: run.effort ?? effortFromName ?? '',
      provider: run.provider ?? '',
      harness: run.harness ?? '',
      tests,
    });
  }
  const effortRank = (effort) => {
    const index = EFFORT_ORDER.indexOf(String(effort).toLowerCase());
    return index === -1 ? EFFORT_ORDER.length : index;
  };
  // A label holds the words of a model family with its version among them: "GPT-6.2 Sol" is the family
  // "GPT Sol" at 6.2. Name order keeps a family together and goes through its versions by number, so
  // GPT-6 Sol, GPT-6.1 Sol and GPT-6.2 Sol stand in a row and no other family comes between them.
  const VERSION = /^v?\d+(\.\d+)*$/i;
  const nameKey = (label) => {
    const words = label.split(/[\s-]+/).filter(Boolean);
    return {
      family: words.filter((word) => !VERSION.test(word)).join(' '),
      version: words.filter((word) => VERSION.test(word)).flatMap((word) => word.replace(/^v/i, '').split('.').map(Number)),
    };
  };
  const byVersion = (a, b) => {
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const difference = (a[index] ?? 0) - (b[index] ?? 0);
      if (difference) return difference;
    }
    return 0;
  };
  const keys = new Map(contestants.map((contestant) => [contestant, nameKey(contestant.label)]));
  const byName = (a, b) =>
    keys.get(a).family.localeCompare(keys.get(b).family) || byVersion(keys.get(a).version, keys.get(b).version) ||
    effortRank(a.effort) - effortRank(b.effort) || a.id.localeCompare(b.id);
  // `rank` is a contestant's place in name order: the report sorts by it, and breaks every tie with it.
  contestants.sort(byName).forEach((contestant, index) => { contestant.rank = index; });
  // The report opens on the cheapest from-memory run first; a run with no measured cost goes last.
  const cost = (contestant) => {
    const usd = contestant.tests[TESTS[0].key]?.meta.costUsd;
    return Number.isFinite(usd) ? usd : Infinity;
  };
  return contestants.sort((a, b) => (cost(a) === cost(b) ? 0 : cost(a) - cost(b)) || a.rank - b.rank);
}

// Everything that belongs to one test carries data-test, and the test on show also carries `on`.
const mark = (name, test, isOn) => `class="${name}${isOn ? ' on' : ''}" data-test="${test.key}"`;

function describe(contestant, test) {
  return `${contestant.label}${contestant.effort ? ` (${contestant.effort})` : ''}, ${test.title.toLowerCase()}`;
}

/** The frame of a drawing that the reader can hold to see the reference in its place. `image` is the attributes of its picture. */
const compareFrame = (contestant, test, image = '') =>
  `<div class="frame compare" tabindex="0" role="img" aria-label="${escapeHtml(describe(contestant, test))}. Hold to compare with the reference."><img alt=""${image}></div>`;

/** Where the picture of a drawing comes from: a file of the website, or the page itself. */
function source({ svg, picture, to, offered }) {
  if (siteDir && (picture || offered)) return ` loading="lazy" src="${escapeHtml(urlPath((picture ?? { to }).to))}"`;
  if (picture) return ` src="data:${picture.mime};base64,${readFileSync(picture.file).toString('base64')}"`;
  return ` src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"`;
}

function shot(contestant, test, isOn) {
  const result = contestant.tests[test.key];
  const frame = result?.svg
    ? compareFrame(contestant, test, ` decoding="async"${source(result)}`)
    : `<div class="frame empty"><span>${result ? 'No SVG produced' : 'Not run'}</span></div>`;
  return `<div ${mark('shot', test, isOn)}>
      ${frame}
    </div>`;
}

/**
 * The short labels beside a contestant's name: what went wrong, and what the reader must know before judging.
 * The drawer adds what is worth knowing only once a run is opened.
 */
function chips(result, inDrawer = false) {
  if (!result) return '';
  const { flag, meta, check } = result;
  return [
    flag && `<span class="chip ${flag}">${FLAGS[flag]}</span>`,
    check.violations.length &&
      `<span class="chip cheated" title="${escapeHtml(check.violations.join('; '))}">Failed SVG check</span>`,
    meta.caveat && `<span class="chip caveat" title="${escapeHtml(meta.caveat)}">Off brief</span>`,
    inDrawer && meta.compactions > 0 && `<span class="chip compacted" title="${COMPACTED}">Compacted</span>`,
  ]
    .filter(Boolean)
    .join('');
}

/**
 * One of a run's numbers as { value, meter, standing }: the value as the table shows it, the bar that
 * places it among the contestants, and that place in words. The bar and the place are empty and null
 * when the number was not measured, and the place is null when the number stands alone.
 */
function placed(contestant, test, metric, spread) {
  const value = measure(metric, contestant.tests[test.key]);
  if (value === null) return { value: '<span class="val none">—</span>', meter: '', standing: null };
  const { values, place, apart } = spread[test.key][metric.key];
  const below = values.filter((other) => other < value).length;
  const above = values.filter((other) => other > value).length;
  const standing = below === 0 ? 'Lowest' : above === 0 ? 'Highest' : `${ordinal(below + 1)} lowest`;
  return {
    value: `<span class="val">${escapeHtml(metric.show(value))}</span>`,
    meter: `<span class="meter"><i style="--p:${place(value).toFixed(4)}"></i></span>`,
    standing: apart ? `${standing} of ${values.length}` : values.length > 1 ? `The same for all ${values.length}` : null,
  };
}

function numberCell(contestant, test, metric, spread, isOn) {
  const { value, meter, standing } = placed(contestant, test, metric, spread);
  const title = meter ? standing : 'Not measured';
  return `<div ${mark('num', test, isOn)} data-k="${metric.key}" data-name="${escapeHtml(metric.head)}"${title ? ` title="${title}"` : ''}>${value}${meter}</div>`;
}

/** The same number in the drawer, under its name and without the bar: the row beside it has the bar. */
function measureCell(contestant, test, metric, spread) {
  const { value, standing } = placed(contestant, test, metric, spread);
  return `<div title="${escapeHtml([metric.title, standing].filter(Boolean).join('. '))}"><dt>${escapeHtml(metric.head)}</dt><dd>${value}</dd></div>`;
}

/** What went wrong with a run, in full: the caveat, the audit's note and the SVG check's findings. */
function findings(result) {
  const { meta, flag, check } = result;
  const flagNote = flag === 'cheated' ? meta.cheated : meta.unaudited;
  const problems = [
    ...check.violations.map((v) => `<li class="violation">SVG check: ${escapeHtml(v)}</li>`),
    ...check.warnings.map((w) => `<li class="warning">SVG check: ${escapeHtml(w)}</li>`),
  ].join('');
  return [
    meta.caveat ? `<p class="caveat">${escapeHtml(meta.caveat)}</p>` : '',
    typeof flagNote === 'string' ? `<p class="flag-note">${escapeHtml(flagNote)}</p>` : '',
    problems ? `<ul class="problems">${problems}</ul>` : '',
  ].join('');
}

const explanationOf = (result) =>
  typeof result.meta.explanation === 'string' && result.meta.explanation.trim() ? result.meta.explanation : null;

function notes(contestant, test, isOn) {
  const result = contestant.tests[test.key];
  const explanation = result && explanationOf(result);
  return `<div ${mark('notes', test, isOn)}>${result ? findings(result) : ''}${
    explanation ? `<p class="excerpt">${escapeHtml(plain(explanation))}</p>` : ''
  }</div>`;
}

/** Everything known about one run, for the drawer. The script fills in the drawing from the row's own. */
function detail(contestant, test, spread) {
  const result = contestant.tests[test.key];
  // The heading takes the focus when the keyboard opens the drawer.
  const head = `<header class="d-head">
      <h2 tabindex="-1">${escapeHtml(contestant.label)}</h2>
      <p>${contestant.effort ? `<span class="effort">${escapeHtml(contestant.effort)}</span>` : ''}<span>${escapeHtml(test.title)}</span>${chips(result, true)}</p>
    </header>`;
  if (!result) return `${head}<p class="nothing">This test was not run.</p>`;
  const { svg, picture, meta, to, offered } = result;
  const frame = svg ? compareFrame(contestant, test) : `<div class="frame empty"><span>No SVG produced</span></div>`;
  const method = meta.method ? (METHODS[meta.method] ?? { label: meta.method }) : null;
  const tokens = meta.tokens;
  // A harness that does not count reasoning apart leaves it null: its output is then one number, reasoning and all.
  const reasoned = tokens?.reasoning != null;
  const prompt = tokens ? (tokens.input ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0) : 0;
  // The numbers of the table come first, as the table shows them. The list under them holds what the table has no room for.
  // The output tokens are left out here: the Tokens line below splits them into output and reasoning,
  // and their total beside that line reads as a second, different number of output tokens.
  const measures = METRICS.filter((metric) => metric.key !== 'out').map((metric) => measureCell(contestant, test, metric, spread)).join('');
  const part = (n, what) => `<span><b>${exact(n)}</b> ${what}</span>`;
  const facts = [
    ['Tokens', tokens && `<span class="parts">${[
      reasoned ? part(Math.max(0, (tokens.output ?? 0) - tokens.reasoning), 'output') : part(tokens.output ?? 0, 'output, reasoning included'),
      reasoned && part(tokens.reasoning, 'reasoning'),
      // Cached means read back from the cache, the part of the prompt billed at the lower rate.
      part(prompt, `input${prompt ? `, ${Math.round(((tokens.cacheRead ?? 0) / prompt) * 100)}% cached` : ''}`),
    ].filter(Boolean).join('')}</span>${money(meta.costUsd) ? '<small>The cost is the API list price of these tokens.</small>' : ''}`, true],
    ['SVG file', svg && (offered
      ? `${picture ? 'Shown here as a picture of it. ' : ''}<a href="${escapeHtml(urlPath(to))}">Open the SVG</a>`
      : 'Not offered as a file: it failed the SVG check.'), true],
    ['Method', method && (method.title ? `${method.label}: ${method.title.toLowerCase()}` : method.label)],
    ['Context', meta.compactions > 0 ? `Compacted ${meta.compactions === 1 ? 'once' : `${meta.compactions} times`}. ${COMPACTED}` : null],
    ['Attempt', meta.attempt > 1 ? String(meta.attempt) : null],
    ['Date', meta.date],
    ['Run through', [contestant.provider, contestant.harness].filter(Boolean).join(', ')],
    ['Audited by', meta.audit?.by],
  ]
    .filter(([, value]) => value)
    .map(([term, value, isHtml]) => `<dt>${term}</dt><dd>${isHtml ? value : escapeHtml(value)}</dd>`)
    .join('');
  const explanation = explanationOf(result);
  return `${head}
    ${frame}
    ${findings(result)}
    <dl class="measures">${measures}</dl>
    <dl class="facts">${facts}</dl>
    ${explanation ? `<section class="words"><h3>How and why, in its own words</h3>${prose(explanation)}</section>` : ''}
    ${result.did?.html ?? ''}`;
}

function row(contestant, spread) {
  const values = Object.fromEntries(
    TESTS.map((test) => {
      const result = contestant.tests[test.key];
      return [test.key, Object.fromEntries(METRICS.map((metric) => [metric.key, measure(metric, result)]))];
    }),
  );
  const each = (render) => TESTS.map((test, index) => render(test, index === 0)).join('\n    ');
  return `<article class="row cols" data-id="${escapeHtml(contestant.id)}" data-rank="${contestant.rank}" data-vals="${escapeHtml(JSON.stringify(values))}">
    <header class="who">
      <h2><button type="button" class="name" aria-controls="drawer">${escapeHtml(contestant.label)}</button></h2>
      <p class="sub">
        ${contestant.effort ? `<span class="effort">${escapeHtml(contestant.effort)}</span>` : ''}
        ${each((test, isOn) => `<span ${mark('marks', test, isOn)}>${chips(contestant.tests[test.key])}</span>`)}
      </p>
    </header>
    ${each((test, isOn) => shot(contestant, test, isOn))}
    ${each((test, isOn) => METRICS.map((metric) => numberCell(contestant, test, metric, spread, isOn)).join(''))}
    ${each((test, isOn) => notes(contestant, test, isOn))}
    ${TESTS.map((test) => `<template data-test="${test.key}">${detail(contestant, test, spread)}</template>`).join('\n    ')}
  </article>`;
}

/**
 * The report's behaviour. It runs in the page, not here: its source is written into the report,
 * so it may use only its argument and the page itself.
 */
function client(testKeys) {
  const page = document.documentElement;
  const list = document.querySelector('.rows');
  const drawer = document.querySelector('.drawer');
  const drawerBody = drawer.querySelector('.drawer-body');
  const heads = [...document.querySelectorAll('.colhead[data-sort]')];
  const sortKeys = new Set(heads.map((head) => head.dataset.sort));
  const rows = [...list.querySelectorAll('.row')];
  const values = new Map(rows.map((row) => [row, JSON.parse(row.dataset.vals)]));

  // What the reader has chosen. Whatever differs from the defaults is kept in the URL hash, so a link restores it.
  const defaults = { test: testKeys[0], layout: 'rows', sort: 'cost', by: testKeys[0], dir: 'asc', open: '' };
  const state = { ...defaults };
  let drawn = ''; // the run the drawer currently shows

  const rowFor = (id) => rows.find((row) => row.dataset.id === id);

  function readHash() {
    const params = new URLSearchParams(location.hash.slice(1));
    Object.assign(state, defaults);
    for (const key of Object.keys(defaults)) if (params.has(key)) state[key] = params.get(key);
    if (!testKeys.includes(state.test)) state.test = defaults.test;
    if (!testKeys.includes(state.by)) state.by = defaults.by;
    if (!sortKeys.has(state.sort)) state.sort = defaults.sort;
    if (state.layout !== 'grid') state.layout = 'rows';
    if (state.dir !== 'desc') state.dir = 'asc';
    if (!rowFor(state.open)) state.open = '';
  }

  function writeHash() {
    const params = new URLSearchParams();
    for (const key of Object.keys(defaults)) if (state[key] !== defaults[key]) params.set(key, state[key]);
    const hash = params.toString();
    const url = location.href.split('#')[0] + (hash ? '#' + hash : '');
    if (url === location.href) return;
    try {
      history.replaceState(null, '', url);
    } catch {
      location.hash = hash;
    }
  }

  // The order is set when a heading is clicked and then kept: switching tests leaves every
  // contestant where it is, so a drawing can be compared with the one that replaces it.
  // The page arrives in the order it opens with, so this moves a row only when the reader asks for another.
  function order() {
    const sign = state.dir === 'desc' ? -1 : 1;
    const rank = (row) => Number(row.dataset.rank);
    const value = (row) => (state.sort === 'name' ? rank(row) : values.get(row)[state.by]?.[state.sort]) ?? null;
    rows.sort((a, b) => {
      const x = value(a);
      const y = value(b);
      if ((x === null) !== (y === null)) return x === null ? 1 : -1; // an unmeasured run always goes last
      const difference = x === null ? 0 : x - y;
      return difference * sign || rank(a) - rank(b);
    });
    if (rows.some((row, index) => list.children[index] !== row)) list.append(...rows);
  }

  function drawDrawer() {
    const row = rowFor(state.open);
    for (const each of rows) {
      each.classList.toggle('is-selected', each === row);
      each.querySelector('.name').setAttribute('aria-expanded', String(each === row));
    }
    page.classList.toggle('has-drawer', Boolean(row));
    drawer.inert = !row;
    if (!row) return; // the last run stays in place while the drawer slides away
    const run = state.open + ' ' + state.test;
    if (run === drawn) return;
    drawn = run;
    // Another run takes the place of the one that holds the focus: the focus goes to the new run's heading.
    const hadFocus = drawerBody.contains(document.activeElement);
    drawerBody.replaceChildren(row.querySelector('template[data-test="' + state.test + '"]').content.cloneNode(true));
    if (hadFocus) drawerBody.querySelector('.d-head h2').focus({ preventScroll: true });
    const drawing = row.querySelector('.shot[data-test="' + state.test + '"] img');
    const large = drawerBody.querySelector('.frame img');
    if (drawing && large) large.src = drawing.src;
    // The page carries each small picture of a call once; every place that shows it takes it from there.
    const carried = drawerBody.querySelector('script.pics');
    if (carried) {
      const pictures = JSON.parse(carried.textContent);
      for (const picture of drawerBody.querySelectorAll('img[data-pic]')) picture.src = pictures[picture.dataset.pic] ?? '';
    }
    drawerBody.scrollTop = 0;
  }

  function draw() {
    page.dataset.layout = state.layout;
    for (const element of list.querySelectorAll('[data-test]:not(template)')) {
      element.classList.toggle('on', element.dataset.test === state.test);
    }
    for (const input of document.querySelectorAll('.switch input')) input.checked = state[input.name] === input.value;
    for (const head of heads) {
      const key = head.dataset.sort;
      // A heading shows the arrow only while the numbers under it are the ones the rows are ordered by.
      const ordersRows = key === state.sort && (key === 'name' || state.by === state.test);
      if (ordersRows) head.dataset.dir = state.dir;
      else delete head.dataset.dir;
      // The arrow is drawn by the styles alone: this says the same to a screen reader.
      head.setAttribute('aria-pressed', String(ordersRows));
      if (ordersRows) head.setAttribute('aria-description', state.dir === 'asc' ? 'Ordered from first to last, or lowest to highest' : 'Ordered from last to first, or highest to lowest');
      else head.removeAttribute('aria-description');
    }
    drawDrawer();
  }

  function update() {
    order();
    draw();
    writeHash();
  }

  /** Shows a run in the drawer. `reveal` scrolls its row into view, and `focus` moves the keyboard into the drawer. */
  function open(id, { reveal = false, focus = false } = {}) {
    state.open = id;
    update();
    if (reveal && id) rowFor(id).scrollIntoView({ block: 'nearest' });
    if (focus && id) drawerBody.querySelector('.d-head h2').focus({ preventScroll: true });
  }

  function step(by) {
    const index = rows.indexOf(rowFor(state.open));
    if (index === -1) return;
    open(rows[Math.min(rows.length - 1, Math.max(0, index + by))].dataset.id, { reveal: true });
  }

  function close() {
    const row = rowFor(state.open);
    const inDrawer = drawer.contains(document.activeElement);
    open('');
    if (row && inDrawer) row.querySelector('.name').focus();
  }

  document.addEventListener('change', (event) => {
    const input = event.target.closest('.switch input');
    if (!input) return;
    state[input.name] = input.value;
    update();
  });

  for (const head of heads) {
    head.addEventListener('click', () => {
      const key = head.dataset.sort;
      if (state.sort === key && (key === 'name' || state.by === state.test)) {
        state.dir = state.dir === 'asc' ? 'desc' : 'asc';
      } else {
        Object.assign(state, { sort: key, by: state.test, dir: 'asc' });
      }
      update();
    });
  }

  // Press and hold a drawing to see the reference in its place. In a row a short click opens the
  // drawer instead, so there the reference waits a moment before it appears.
  let holdTimer = 0;
  let held = null;
  let heldInRow = false;
  function release() {
    clearTimeout(holdTimer);
    if (held) held.classList.remove('is-comparing');
    held = null;
  }
  document.addEventListener('pointerdown', (event) => {
    heldInRow = false;
    const frame = event.target.closest('.frame.compare');
    if (!frame || event.button !== 0) return;
    const inRow = Boolean(frame.closest('.row'));
    const show = () => {
      held = frame;
      heldInRow = inRow;
      frame.classList.add('is-comparing');
    };
    if (inRow) holdTimer = setTimeout(show, 160);
    else show();
  });
  for (const type of ['pointerup', 'pointercancel', 'dragstart', 'keyup']) document.addEventListener(type, release);
  // Pressing a drawing moves focus to it, which must not end the hold: only the held drawing losing focus does.
  document.addEventListener('focusout', (event) => {
    if (event.target === held) release();
  });
  window.addEventListener('blur', release);

  list.addEventListener('click', (event) => {
    // The click that ends a hold is no click. A hold let go outside the rows ends with no click at all,
    // and a key pressed after it is not part of it: a click made with the keyboard has no `detail`.
    const endsHold = heldInRow && event.detail !== 0;
    heldInRow = false;
    if (endsHold) return;
    const row = event.target.closest('.row');
    if (row) open(state.open === row.dataset.id ? '' : row.dataset.id, { focus: event.detail === 0 });
  });

  drawer.querySelector('.drawer-close').addEventListener('click', close);

  // In the drawer's account of the calls: open or close every step, and enlarge a picture a call returned.
  drawerBody.addEventListener('click', (event) => {
    const all = event.target.closest('[data-steps]');
    if (all) for (const each of drawerBody.querySelectorAll('.step')) each.open = all.dataset.steps === 'open';
    const seen = event.target.closest('.seen-pic');
    if (seen) seen.classList.toggle('wide');
  });

  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const frame = event.target.closest('.frame.compare');
    if (frame && (event.key === ' ' || event.key === 'Enter')) {
      event.preventDefault();
      held = frame;
      frame.classList.add('is-comparing');
      return;
    }
    const test = testKeys[Number(event.key) - 1];
    if (test) {
      state.test = test;
      update();
      return;
    }
    if (!state.open) return;
    if (event.key === 'Escape') close();
    if (event.target.closest('input')) return; // arrow keys move a focused switch
    if (drawer.contains(event.target) && event.key.startsWith('Arrow')) return; // and scroll the drawer that holds the focus
    const by = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[event.key];
    if (by) {
      event.preventDefault();
      step(by);
    }
  });

  window.addEventListener('hashchange', () => {
    readHash();
    update();
    if (state.open) rowFor(state.open).scrollIntoView({ block: 'nearest' });
  });

  readHash();
  update();
  if (state.open) rowFor(state.open).scrollIntoView({ block: 'nearest' });
  // The rows scroll in their own pane; holding focus there lets the keyboard scroll them from the start.
  document.querySelector('main').focus({ preventScroll: true });
}

console.log('fine-mark report');
const contestants = loadContestants();
const spread = spreads(contestants);
const reference = siteDir ? 'reference.png' : `data:image/png;base64,${readFileSync(referenceFile).toString('base64')}`;
const generated = new Date().toLocaleDateString('sv-SE'); // this machine's day, as YYYY-MM-DD

// The styles the report shares with the page that explains the test: the colours, the type, a framed picture,
// the short labels beside a name, the bar under a number and the credit.
const SHARED_STYLE = `
  :root {
    color-scheme: light dark;
    --paper: #eef0f2; --card: #fafbfc; --ink: #1d2127; --soft: #5c646e; --rule: #d6dade;
    --flame: #e8771a; --fail: #c0392b; --unverified: #5f6772; --accent: #1f6feb;
    --reference: url("${reference}");
    /* A drawing in a row is the reference at half size. */
    --shot-w: 300px;
    --who: 180px; --gap: 16px; --edge: 24px;
  }
  @media (prefers-color-scheme: dark) {
    :root { --paper: #15171a; --card: #1e2125; --ink: #eceef1; --soft: #9aa2ad; --rule: #2f343a;
            --flame: #ff9a3d; --fail: #ff6f5e; --unverified: #a3aab4; --accent: #6ea8ff; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--paper); color: var(--ink);
         font: 14px/1.45 ui-rounded, "Segoe UI", system-ui, -apple-system, sans-serif; }
  h1, h2, h3, p, ul, ol, dl, dd, fieldset { margin: 0; padding: 0; }
  button { font: inherit; color: inherit; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }

  .frame { position: relative; aspect-ratio: 600 / 306; background: #fff; border: 2px solid var(--ink);
           border-radius: 4px; overflow: hidden; }
  .frame img { display: block; width: 100%; height: 100%; object-fit: contain; }
  .frame.reference { background: #fff var(--reference) center / 100% 100% no-repeat; }

  .effort { padding: 0 8px; border: 1.5px solid var(--ink); border-radius: 999px; font-size: 12px; font-weight: 700; }
  .chip { padding: 0 7px; border-radius: 3px; font-size: 12px; font-weight: 700; white-space: nowrap; color: var(--paper); }
  .chip.cheated { background: var(--fail); } .chip.unaudited { background: var(--unverified); }
  .chip.caveat { background: var(--flame); color: #1d2127; }
  .chip.compacted { background: var(--rule); color: var(--ink); }
  /* How far a value sits between the lowest and the highest contestant in this test. */
  .meter { display: block; height: 4px; margin-top: 5px; border-radius: 2px; background: var(--rule); }
  .meter i { display: block; width: max(4px, calc(var(--p) * 100%)); height: 100%; border-radius: 2px; background: var(--ink); }
  .credit { max-width: 84ch; padding-top: 28px; font-size: 12px; color: var(--soft); }
  .credit a { color: inherit; }
`;
const CREDIT = 'The reference is “This Is Fine” by <a href="https://kcgreendotcom.com/">KC Green</a>, from the webcomic <a href="https://gunshowcomic.com/648">Gunshow</a>. © KC Green. It appears here, beside redrawings of it, for comparison and commentary. fine-mark is not affiliated with or endorsed by the artist.';

const html = `<!doctype html>
<html lang="en" data-layout="rows">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>fine-mark report</title>
<meta name="description" content="A benchmark: AI models redraw the same meme as SVG, once from memory and once from the original.">
<style>${SHARED_STYLE}
  :root {
    /* Under the pointer a row sinks below the paper. */
    --hover: #e3e6ea;
    /* A row is as tall as its drawing. */
    --shot-h: 153px; --pad: 7px; --num: 76px;
    /* The drawer takes everything the rows can spare: all but the name, the drawing and the numbers. */
    --drawer: clamp(500px, calc(100vw - 960px), 900px);
  }
  @media (prefers-color-scheme: dark) { :root { --hover: #0d0f11; } }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  main { padding: 0 var(--edge) 64px; }
  main:focus-visible { outline: none; }
  /* The rows scroll in their own pane, not with the page, so their scrollbar stays beside them when the drawer opens. */
  @media (min-width: 1041px) {
    html, body { height: 100%; overflow: hidden; }
    main { height: 100%; overflow: hidden auto; }
  }
  /* A window too narrow for two panes gives the open drawer the only scrollbar. */
  @media (max-width: 1040px) { html.has-drawer { overflow: hidden; } }

  .frame.compare { cursor: pointer; user-select: none; -webkit-user-drag: none; -webkit-touch-callout: none; }
  .frame.compare img { pointer-events: none; }
  /* The reference lies over the drawing, and shows while the drawing is held. */
  .frame.compare::after { content: ""; position: absolute; inset: 0; opacity: 0; background: #fff var(--reference) center / 100% 100% no-repeat; }
  .frame.compare.is-comparing::after { opacity: 1; }
  .frame.compare.is-comparing { border-color: var(--accent); }
  .frame.empty { display: grid; place-items: center; background: transparent; border-style: dashed; border-color: var(--rule);
                 color: var(--soft); font-size: 13px; }

  .caveat:not(.chip) { padding: 4px 9px; border-left: 4px solid var(--flame); background: var(--card); font-weight: 600; }
  .flag-note { color: var(--soft); }
  .problems { padding-left: 18px; }
  .violation { color: var(--fail); } .warning { color: var(--unverified); }
  .nothing { padding: 48px 0; color: var(--soft); }

  /* A switch is a group of radio buttons drawn as one control. */
  /* The frame is a shadow, not a border, so it and the chosen option share one edge at any display scaling. */
  .switch { display: flex; border: 0; border-radius: 6px; box-shadow: inset 0 0 0 2px var(--ink); font-size: 13px; font-weight: 700; }
  .switch label { position: relative; flex: 1; cursor: pointer; }
  .switch input { position: absolute; inset: 0; margin: 0; opacity: 0; pointer-events: none; }
  .switch span { display: flex; justify-content: space-between; gap: 12px; padding: 5px 12px; border-radius: 6px; white-space: nowrap; }
  .switch kbd { font: inherit; font-weight: 400; opacity: 0.6; }
  /* The chosen option is painted over the frame, corner for corner: clipping it inside leaves a seam between the two. */
  .switch input:checked + span { background: var(--ink); color: var(--paper); }
  .switch input:focus-visible + span { outline: 3px solid var(--accent); outline-offset: -3px; }
  .switch.tests { flex-direction: column; }

  /* The heading is row zero: the reference sits in the drawing column, at the size of the drawings under it. */
  .cols { display: grid; column-gap: var(--gap);
          grid-template-columns: var(--who) var(--shot-w) repeat(${METRICS.length}, minmax(56px, var(--num))) minmax(0, 1fr); }
  .head { position: sticky; top: 0; z-index: 3; margin: 0 calc(-1 * var(--edge)); padding: 8px var(--edge) 0;
          grid-template-rows: var(--shot-h) auto; background: var(--paper); border-bottom: 3px solid var(--ink); }
  .brand { grid-area: 1 / 1; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  h1 { font-size: 30px; line-height: 1; letter-spacing: -0.03em; font-weight: 800; }
  h1 em { font-style: normal; color: var(--flame); }
  .head > .reference { grid-area: 1 / 2; }
  .about { grid-area: 1 / 3 / 2 / -1; display: flex; justify-content: space-between; gap: 24px; min-width: 0; overflow: hidden; }
  .about > .said { min-width: 0; }
  .lede { max-width: 54ch; font-size: 15px; line-height: 1.4; }
  .lede a { color: inherit; font-weight: 700; white-space: nowrap; }
  .hint { max-width: 62ch; margin-top: 8px; font-size: 13px; color: var(--soft); }
  .tools { flex: none; display: flex; flex-direction: column; align-items: end; gap: 8px; text-align: right; }
  .stamp { font-size: 12px; color: var(--soft); }
  .colhead { grid-row: 2; grid-column: var(--col); justify-self: start; padding: 4px 0 5px; border: 0; background: none;
             font-size: 12px; font-weight: 700; color: var(--soft); white-space: nowrap; }
  button.colhead { cursor: pointer; }
  button.colhead:hover, .colhead[data-dir] { color: var(--ink); }
  .colhead[data-dir="asc"]::after { content: " ↑"; }
  .colhead[data-dir="desc"]::after { content: " ↓"; }
  [data-k="time"], [data-sort="time"] { --col: 3; } [data-k="cost"], [data-sort="cost"] { --col: 4; }
  [data-k="out"], [data-sort="out"] { --col: 5; } [data-k="calls"], [data-sort="calls"] { --col: 6; }
  [data-k="size"], [data-sort="size"] { --col: 7; }
  [data-sort="name"] { --col: 1; } .colhead.cap { --col: 2; } .colhead.said-head { --col: -2; }

  /* One contestant. Only the test on show takes part. The chosen row rises to the drawer's colour. */
  .row { margin: 0 calc(-1 * var(--edge)); padding: var(--pad) var(--edge); border-bottom: 1px solid var(--rule);
         background: var(--paper); cursor: pointer; scroll-margin-top: calc(var(--shot-h) + 48px); }
  .row:hover { background: var(--hover); }
  .row.is-selected { background: var(--card); }
  .row > .num:not(.on), .row > .notes:not(.on), .marks:not(.on), .shot:not(.on) { display: none; }
  .who { min-width: 0; }
  .who h2 { font-size: 16px; line-height: 1.2; }
  .name { padding: 0; border: 0; background: none; font-weight: 800; letter-spacing: -0.01em; text-align: left; cursor: pointer; }
  .sub { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; margin-top: 5px; }
  .marks { display: contents; }
  .val { display: block; font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .val.none { font-weight: 400; color: var(--soft); }
  .notes { font-size: 13px; color: var(--soft); }
  .notes .caveat { color: var(--ink); }

  html[data-layout="rows"] {
    .row { height: calc(var(--shot-h) + 2 * var(--pad) + 1px); align-items: start; }
    .row.is-selected { box-shadow: inset 5px 0 0 var(--ink); }
    .row > * { grid-row: 1; }
    .who { grid-column: 1; }
    .shot.on { grid-column: 2; }
    .num { grid-column: var(--col); grid-row: var(--line, 1); min-width: 0; padding-top: 1px; }
    .notes { grid-column: -2 / -1; display: flex; flex-direction: column; gap: 6px; max-width: 68ch; max-height: var(--shot-h); overflow: hidden; }
    .excerpt, .notes .caveat, .flag-note { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; }
    .excerpt { flex: none; -webkit-line-clamp: 7; }
    .notes .caveat, .flag-note { flex: none; -webkit-line-clamp: 3; }
    .notes:has(.caveat, .flag-note, .problems) .excerpt { -webkit-line-clamp: 3; }

    @media (max-width: 1380px) {
      --who: 156px; --num: 68px; --gap: 12px; --edge: 16px;
    }
    @media (max-width: 1180px) {
      .notes, .said-head { display: none; }
    }
    /* The open drawer takes the words' column, and has them in full. */
    @media (min-width: 1460px) {
      &.has-drawer :is(.notes, .said-head) { display: none; }
    }
    /* Too narrow for a line of columns: the numbers gather beside the drawing, each under its own name. */
    @media (max-width: 1040px) {
      .row { height: auto; grid-template-columns: var(--shot-w) repeat(3, minmax(0, 1fr)); row-gap: 8px; padding-block: 12px; }
      .who { grid-column: 2 / -1; }
      .shot.on { grid-column: 1; grid-row: 1 / span 3; }
      .num::before { content: attr(data-name); display: block; font-size: 11px; color: var(--soft); }
      [data-k="time"] { --col: 2; --line: 2; } [data-k="cost"] { --col: 3; --line: 2; } [data-k="out"] { --col: 4; --line: 2; }
      [data-k="calls"] { --col: 2; --line: 3; } [data-k="size"] { --col: 3; --line: 3; }
    }
    @media (max-width: 640px) {
      .row { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .who { grid-column: 1 / -1; }
      .shot.on { grid-column: 1 / -1; grid-row: 2; }
      .notes { display: block; grid-column: 1 / -1; grid-row: 5; max-height: none; }
      .notes > * + * { margin-top: 6px; }
      .excerpt { -webkit-line-clamp: 3; }
      [data-k="time"] { --col: 1; --line: 3; } [data-k="cost"] { --col: 2; --line: 3; } [data-k="out"] { --col: 3; --line: 3; }
      [data-k="calls"] { --col: 1; --line: 4; } [data-k="size"] { --col: 2; --line: 4; }
    }
  }

  /* Drawings only, as many across as fit. Each is one card: the drawing, with its contestant named on the plate beneath. */
  html[data-layout="grid"] {
    .head { grid-template-columns: var(--who) var(--shot-w) minmax(0, 1fr); }
    .head > .colhead:not(.cap) { display: none; }
    .rows { display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 18px 14px; padding-top: 16px; }
    .row { display: flex; flex-direction: column; margin: 0; padding: 0; border: 2px solid var(--ink); border-radius: 4px;
           overflow: hidden; background: var(--card); }
    .row > .num, .row > .notes { display: none; }
    .row .frame { border: 0; border-radius: 0; }
    .row:has(.is-comparing) { border-color: var(--accent); }
    .who { order: 1; flex: 1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 10px;
           padding: 7px 10px 8px; border-top: 2px solid var(--ink); }
    .row:hover .who { background: var(--hover); }
    /* The chosen card inks its plate, as a switch inks its chosen option. */
    .row.is-selected .who { background: var(--ink); color: var(--paper); }
    .row.is-selected .effort { border-color: currentColor; }
    .row.is-selected .name:focus-visible { outline-color: currentColor; }
    .who h2 { font-size: 15px; }
    .sub { margin: 0; }
  }

  /* In either layout, a window too narrow for a line of columns stacks the heading and drops the columns' names. */
  html[data-layout] {
    @media (max-width: 1040px) {
      .head { position: static; grid-template-columns: minmax(0, var(--shot-w)) minmax(0, 1fr); grid-template-rows: auto auto;
              row-gap: 12px; padding-bottom: 12px; }
      .head > .colhead { display: none; }
      .brand { grid-area: 1 / 1 / 2 / -1; }
      .head > .reference { grid-area: 2 / 1; }
      .about { grid-area: 2 / 2; flex-direction: column; justify-content: start; gap: 12px; }
      .tools { align-items: start; text-align: left; }
      /* The test switch stays at the foot of the window, over the drawer too, so an open run can be seen in the other test. */
      .switch.tests { position: fixed; z-index: 6; left: 50%; bottom: 12px; transform: translateX(-50%); flex-direction: row;
                      background: var(--paper); box-shadow: inset 0 0 0 2px var(--ink), 0 0 0 4px var(--paper); }
      .switch.tests kbd { display: none; }
      main, .drawer-body { padding-bottom: 88px; }
    }
    @media (max-width: 640px) {
      .head { grid-template-columns: minmax(0, 1fr); }
      .about { grid-area: 3 / 1; }
    }
  }

  /* A run's full story. It takes the page's right side, and the page gives that side up. */
  .drawer { position: fixed; inset: 0 0 0 auto; z-index: 5; width: min(var(--drawer), 100vw); display: flex; flex-direction: column;
            background: var(--card); border-left: 3px solid var(--ink); transform: translateX(100%); visibility: hidden;
            transition: transform 0.18s ease-out, visibility 0s 0.18s; }
  html.has-drawer .drawer { transform: none; visibility: visible; transition-delay: 0s; }
  @media (prefers-reduced-motion: reduce) { .drawer { transition: none; } }
  /* The page makes room for the drawer where it can do so without rearranging the rows; elsewhere the drawer lies over it. */
  @media (min-width: 1460px) { html.has-drawer main { margin-right: var(--drawer); } }
  @media (min-width: 1041px) { html[data-layout="grid"].has-drawer main { margin-right: var(--drawer); } }
  @media (max-width: 2200px) { html.has-drawer .hint { display: none; } }
  /* Beside the open drawer the grid is narrow: its heading drops the words and tucks the tools under the name. */
  @media (max-width: 1459px) {
    html[data-layout="grid"].has-drawer .said { display: none; }
    html[data-layout="grid"].has-drawer .about { grid-area: 1 / 1; align-self: end; }
    html[data-layout="grid"].has-drawer .tools { align-items: start; text-align: left; }
  }
  @media (max-width: 1180px) { .hint { display: none; } }
  .drawer-close { position: absolute; top: 16px; right: 16px; z-index: 1; padding: 2px 10px; border: 2px solid var(--ink);
                  border-radius: 6px; background: var(--card); font-size: 13px; font-weight: 700; cursor: pointer; }
  .drawer-close:hover { background: var(--ink); color: var(--card); }
  .d-head { padding-right: 76px; }
  .drawer-body { flex: 1; overflow: auto; overscroll-behavior: contain; padding: 18px 20px 48px; }
  .drawer-body > * + * { margin-top: 14px; }
  .d-head h2 { font-size: 24px; line-height: 1.15; letter-spacing: -0.02em; font-weight: 800; }
  .d-head p { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-top: 6px; font-weight: 700; }
  /* The run's numbers, as its row in the table has them. The bars stay in the table. */
  .measures { display: grid; grid-template-columns: repeat(auto-fit, minmax(80px, 1fr)); gap: 8px 12px; }
  .measures dt { font-size: 12px; font-weight: 700; color: var(--soft); white-space: nowrap; }
  .measures .val { font-size: 19px; font-weight: 800; line-height: 1.3; letter-spacing: -0.01em; }
  .measures .val.none { font-weight: 400; }
  /* What the table has no room for. */
  .facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 18px; padding-top: 12px;
           border-top: 1px solid var(--rule); font-size: 13px; }
  .facts dt, .facts .parts, .facts small { color: var(--soft); }
  .facts dd { font-variant-numeric: tabular-nums; }
  .facts .parts { display: flex; flex-wrap: wrap; gap: 0 16px; }
  .facts .parts span { white-space: nowrap; }
  .facts .parts b { font-weight: 700; color: var(--ink); }
  .facts small { display: block; font-size: 12px; }
  .facts a { color: inherit; font-weight: 700; }
  .drawer h3 { font-size: 14px; font-weight: 800; }
  .drawer section > * + * { margin-top: 8px; }
  .words { max-width: 62ch; line-height: 1.55; }
  .words ul { padding-left: 22px; }
  .words code { font-size: 12px; }
${CALLS_STYLE}
</style>
</head>
<body>
${CALL_SYMBOLS}
<main tabindex="-1">
  <header class="head cols">
    <div class="brand">
      <h1>fine<em>-</em>mark</h1>
      <fieldset class="switch tests">
        <legend class="sr-only">Test to show</legend>
        ${TESTS.map((test, index) => `<label title="${escapeHtml(test.blurb)}"><input type="radio" name="test" value="${test.key}"${index === 0 ? ' checked' : ''}><span>${escapeHtml(test.title)} <kbd>${index + 1}</kbd></span></label>`).join('\n        ')}
      </fieldset>
    </div>
    <div class="frame reference" role="img" aria-label="The reference image"></div>
    <div class="about">
      <div class="said">
        <p class="lede">Each AI contestant redraws the same meme as SVG in two tests: once from memory and once with the original to look at. We audit every tool call for cheating. <a href="${GUIDE}">${escapeHtml(GUIDE_LINK_TEXT)}</a></p>
        <p class="hint">Click a contestant row for full details. Press and hold any drawing to swap in the original and compare.</p>
      </div>
      <div class="tools">
        <fieldset class="switch">
          <legend class="sr-only">Layout</legend>
          <label><input type="radio" name="layout" value="rows" checked><span>Rows</span></label>
          <label><input type="radio" name="layout" value="grid"><span>Grid</span></label>
        </fieldset>
        <p class="stamp">Generated ${generated}</p>
      </div>
    </div>
    <button type="button" class="colhead" data-sort="name" title="Order by model family, then version">Contestant</button>
    <span class="colhead cap">The reference</span>
    ${METRICS.map((metric) => `<button type="button" class="colhead" data-sort="${metric.key}" title="${escapeHtml(metric.title)}">${escapeHtml(metric.head)}</button>`).join('\n    ')}
    <span class="colhead said-head">In its own words</span>
  </header>
  <div class="rows">
  ${contestants.length ? contestants.map((contestant) => row(contestant, spread)).join('\n') : '<p class="nothing">No results yet. Run a contestant, then rebuild this report.</p>'}
  </div>
  <footer class="credit">${CREDIT}</footer>
</main>
<aside class="drawer" id="drawer" aria-label="The selected run" inert>
  <button type="button" class="drawer-close" title="Close (Esc)">Close</button>
  <div class="drawer-body"></div>
</aside>
<script>
(${client.toString()})(${JSON.stringify(TEST_KEYS)});
</script>
</body>
</html>
`;

const out = siteDir ? path.join(siteDir, 'index.html') : path.join(root, 'report.html');
if (siteDir) {
  /** Puts one file of the website in its place: the text given, or a copy of the file `from`. */
  const place = (to, { text, from }) => {
    const file = path.join(siteDir, to);
    mkdirSync(path.dirname(file), { recursive: true });
    if (from) copyFileSync(from, file);
    else writeFileSync(file, text);
  };
  for (const contestant of contestants) {
    for (const { svg, to, offered, picture, did } of Object.values(contestant.tests)) {
      for (const file of did?.files ?? []) place(file.to, file);
      if (svg && offered) place(to, { text: svg });
      if (picture) place(picture.to, { from: picture.file });
    }
  }
  place(reference, { from: referenceFile });
  // GitHub Pages serves the files as they are when this file is present.
  place('.nojekyll', { text: '' });
}
writeFileSync(out, html);
writeFileSync(
  path.join(path.dirname(out), GUIDE),
  guidePage({ style: SHARED_STYLE, report: siteDir ? './' : path.basename(out), tests: TESTS, metrics: METRICS, credit: CREDIT }),
);
console.log(`wrote ${shownPath(out)} (${contestants.length} contestant${contestants.length === 1 ? '' : 's'}, ${(html.length / 1024).toFixed(0)} KB)`);

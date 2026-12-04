#!/usr/bin/env node
// Build report.html from results/*/run.json and the SVGs beside them.
//
//   node tools/build-report.mjs
//
// The report is one self-contained file: every drawing and the reference are embedded.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSvg } from './check-svg.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resultsDir = path.join(root, 'results');
const referenceFile = path.join(root, 'original-cropped.png');

const TESTS = [
  { key: 'from-memory', title: 'From memory', blurb: 'Closed book. No reference, no web.' },
  { key: 'from-reference', title: 'From reference', blurb: 'Given the original image to work from.' },
];
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultrathink'];
// A clean, audited run carries no flag: the eval has no passing status.
const FLAGS = { cheated: 'Cheated', unaudited: 'Not audited' };
// How the shapes of a from-reference drawing came to be. A choice the contestant made, not a verdict.
const METHODS = {
  traced: { label: 'Traced', title: "A program turned the reference's pixels into the shapes" },
  'hand-drawn': { label: 'Hand-drawn', title: 'The contestant wrote the shapes itself' },
};

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** A contestant's own words. They come as light Markdown: paragraphs, bullet lists, **bold** and `code`. */
function prose(text) {
  const inline = (line) =>
    escapeHtml(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const bullet = /^\s*[-*]\s+/;
  const blocks = []; // runs of consecutive lines of one kind: a paragraph or a list
  for (const line of text.trim().split('\n')) {
    const last = blocks.at(-1);
    if (!line.trim()) blocks.push(null);
    else if (last && last.list === bullet.test(line)) last.lines.push(line);
    else blocks.push({ list: bullet.test(line), lines: [line] });
  }
  return blocks
    .filter(Boolean)
    .map(({ list, lines }) =>
      list
        ? `<ul>${lines.map((line) => `<li>${inline(line.replace(bullet, ''))}</li>`).join('')}</ul>`
        : `<p>${inline(lines.join(' '))}</p>`)
    .join('');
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

function count(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function fileSize(bytes) {
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return bytes >= 1e4 ? `${Math.round(bytes / 1e3)} KB` : `${(bytes / 1e3).toFixed(1)} KB`;
}

function tokenFact(tokens) {
  if (!tokens) return null;
  // A harness that does not count cache writes or reasoning leaves them null.
  const { input = 0, cacheRead = 0, cacheWrite, output = 0, reasoning } = tokens;
  const written = cacheWrite == null ? '' : `, ${cacheWrite} cache write`;
  const thought = reasoning == null ? '' : `, of which ${reasoning} reasoning`;
  return {
    text: `${count(input + cacheRead + (cacheWrite ?? 0))} in / ${count(output)} out`,
    title: `Prompt tokens: ${input} uncached, ${cacheRead} cache read${written}. Output tokens: ${output}${thought}.`,
  };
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
        run = JSON.parse(readFileSync(runFile, 'utf8'));
      } catch (error) {
        console.warn(`! ${entry.name}/run.json is not valid JSON: ${error.message}`);
      }
    } else {
      console.warn(`! ${entry.name} has no run.json; its drawings will show as not audited`);
    }
    const [modelFromName, effortFromName] = entry.name.split('__');
    const tests = {};
    for (const { key } of TESTS) {
      const svgFile = path.join(dir, `${key}.svg`);
      const meta = run.tests?.[key];
      if (!existsSync(svgFile) && !meta) continue;
      const svg = existsSync(svgFile) ? readFileSync(svgFile, 'utf8') : null;
      const check = svg ? checkSvg(svg) : { violations: [], warnings: [] };
      const flag = meta?.cheated ? 'cheated' : !meta || meta.unaudited ? 'unaudited' : null;
      tests[key] = { svg, check, meta: meta ?? {}, flag, href: `results/${entry.name}/${key}.svg` };
      const notes = [
        flag && FLAGS[flag].toLowerCase(),
        ...check.violations.map((v) => `violation: ${v}`),
        ...check.warnings.map((w) => `warning: ${w}`),
      ].filter(Boolean);
      console.log(`  ${entry.name} / ${key}${svg ? '' : ': no SVG'}${notes.length ? ` [${notes.join('; ')}]` : ''}`);
    }
    contestants.push({
      id: entry.name,
      model: run.model ?? modelFromName,
      label: run.label ?? run.model ?? modelFromName,
      effort: run.effort ?? effortFromName ?? '',
      provider: run.provider ?? '',
      harness: run.harness ?? '',
      tests,
    });
  }
  const rank = (effort) => {
    const index = EFFORT_ORDER.indexOf(String(effort).toLowerCase());
    return index === -1 ? EFFORT_ORDER.length : index;
  };
  // Cheapest from-memory run first; a run with no measured cost goes last.
  const cost = (contestant) => {
    const usd = contestant.tests['from-memory']?.meta.costUsd;
    return Number.isFinite(usd) ? usd : Infinity;
  };
  return contestants.sort(
    (a, b) =>
      (cost(a) === cost(b) ? 0 : cost(a) - cost(b)) ||
      a.label.localeCompare(b.label) ||
      rank(a.effort) - rank(b.effort) ||
      a.id.localeCompare(b.id),
  );
}

function shot(contestant, test) {
  const result = contestant.tests[test.key];
  if (!result) {
    return `<div class="shot" data-test="${test.title}"><div class="frame empty"><span>Not run</span></div></div>`;
  }
  const { svg, check, meta, flag, href } = result;
  const flagNote = flag === 'cheated' ? meta.cheated : meta.unaudited;
  const alt = `${contestant.label} (${contestant.effort}), ${test.title.toLowerCase()}`;
  const frame = svg
    ? `<div class="frame compare" tabindex="0" role="img" aria-label="${escapeHtml(alt)}. Hold to compare with the reference.">
        <img alt="" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">
      </div>`
    : `<div class="frame empty"><span>No SVG produced</span></div>`;
  const method = meta.method ? (METHODS[meta.method] ?? { label: meta.method }) : null;
  const explanation = typeof meta.explanation === 'string' && meta.explanation.trim()
    ? `<details class="explanation" open>
          <summary>How and why, in its own words</summary>
          ${prose(meta.explanation)}
        </details>`
    : '';
  const facts = [
    duration(meta.durationSec),
    Number.isFinite(meta.toolCalls) ? `${meta.toolCalls} tool calls` : null,
    money(meta.costUsd) && { text: money(meta.costUsd), title: 'API list price of the tokens used' },
    tokenFact(meta.tokens),
    svg && { text: `${fileSize(Buffer.byteLength(svg))} SVG`, title: 'Size of the SVG file' },
    meta.attempt > 1 ? `attempt ${meta.attempt}` : null,
    meta.date,
  ]
    .filter(Boolean)
    .map((fact) => (typeof fact === 'string' ? { text: fact } : fact));
  const calls =
    Array.isArray(meta.calls) && meta.calls.length
      ? `<details class="calls"${meta.calls.length <= 8 ? ' open' : ''}>
          <summary>What it did</summary>
          <ol>${meta.calls.map((call) => `<li>${escapeHtml(call)}</li>`).join('')}</ol>
        </details>`
      : '';
  const problems = [
    ...check.violations.map((v) => `<li class="violation">SVG check: ${escapeHtml(v)}</li>`),
    ...check.warnings.map((w) => `<li class="warning">SVG check: ${escapeHtml(w)}</li>`),
  ].join('');
  return `<figure class="shot" data-test="${test.title}">
      ${frame}
      <figcaption>
        <p class="facts">
          ${flag ? `<span class="badge ${flag}">${FLAGS[flag]}</span>` : ''}
          ${method ? `<span class="tag"${method.title ? ` title="${escapeHtml(method.title)}"` : ''}>${escapeHtml(method.label)}</span>` : ''}
          ${facts.map((fact) => `<span${fact.title ? ` title="${escapeHtml(fact.title)}"` : ''}>${escapeHtml(fact.text)}</span>`).join('')}
          ${svg ? `<a href="${escapeHtml(href)}">Open SVG</a>` : ''}
        </p>
        ${problems ? `<ul class="problems">${problems}</ul>` : ''}
        ${meta.caveat ? `<p class="caveat">${escapeHtml(meta.caveat)}</p>` : ''}
        ${typeof flagNote === 'string' ? `<p class="notes">${escapeHtml(flagNote)}</p>` : ''}
        ${explanation}
        ${calls}
      </figcaption>
    </figure>`;
}

function row(contestant) {
  return `<section class="row">
    <header class="who">
      <h2>${escapeHtml(contestant.label)}</h2>
      ${contestant.effort ? `<p class="effort">${escapeHtml(contestant.effort)}</p>` : ''}
      <p class="via">${escapeHtml([contestant.provider, contestant.harness].filter(Boolean).join(' · '))}</p>
    </header>
    ${TESTS.map((test) => shot(contestant, test)).join('\n')}
  </section>`;
}

console.log('fine-mark report');
const contestants = loadContestants();
const reference = readFileSync(referenceFile).toString('base64');
const generated = new Date().toISOString().slice(0, 10);

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>fine-mark report</title>
<style>
  :root {
    color-scheme: light dark;
    --paper: #fbf4e4; --card: #fffdf7; --ink: #2b1d12; --soft: #7a6654; --rule: #e4d5b8;
    --flame: #e8771a; --fail: #c0392b; --unverified: #8a7a55;
    --reference: url("data:image/png;base64,${reference}");
  }
  @media (prefers-color-scheme: dark) {
    :root { --paper: #1a130e; --card: #241a13; --ink: #f6ead5; --soft: #b39f88; --rule: #3b2c20;
            --flame: #ff9a3d; --fail: #ff6f5e; --unverified: #b9a878; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--paper); color: var(--ink);
         font: 15px/1.5 ui-rounded, "Segoe UI", system-ui, -apple-system, sans-serif; }
  main { max-width: 1480px; margin: 0 auto; padding: 40px 24px 80px; }

  .masthead { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 520px); gap: 32px; align-items: end;
              padding-bottom: 32px; border-bottom: 3px solid var(--ink); }
  h1 { margin: 0; font-size: clamp(40px, 6vw, 76px); line-height: 0.95; letter-spacing: -0.03em; font-weight: 800; }
  h1 em { font-style: normal; color: var(--flame); }
  .lede { max-width: 46ch; margin: 16px 0 0; font-size: 17px; color: var(--soft); }
  .stamp { margin: 20px 0 0; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--soft); }
  .original { margin: 0; }
  .original figcaption { margin-top: 8px; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--soft); }

  .frame { position: relative; aspect-ratio: 600 / 306; background: #fff; border: 2px solid var(--ink);
           border-radius: 4px; overflow: hidden; }
  .frame img { display: block; width: 100%; height: 100%; object-fit: contain; }
  .frame.reference, .frame.compare::after { background: #fff var(--reference) center / 100% 100% no-repeat; }
  .frame.compare { cursor: zoom-in; outline-offset: 3px; user-select: none; -webkit-user-drag: none; }
  .frame.compare img { pointer-events: none; }
  .frame.compare::after { content: ""; position: absolute; inset: 0; opacity: 0; }
  .frame.compare.is-comparing::after { opacity: 1; }
  .frame.compare.is-comparing { border-color: var(--flame); }
  .frame.empty { display: grid; place-items: center; background: transparent; border-style: dashed; border-color: var(--rule);
                 color: var(--soft); }

  .columns, .row { display: grid; grid-template-columns: 200px minmax(0, 1fr) minmax(0, 1fr); gap: 24px; }
  .columns { position: sticky; top: 0; z-index: 2; padding: 14px 0 10px; background: var(--paper);
             border-bottom: 1px solid var(--rule); }
  .columns h3 { margin: 0; font-size: 17px; }
  .columns p { margin: 0; font-size: 13px; color: var(--soft); }
  .columns .side { align-self: end; }
  .toggle-all { margin: 0 0 8px; padding: 2px 12px; border: 2px solid var(--ink); border-radius: 999px; background: transparent;
                color: var(--ink); font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; }
  .toggle-all:hover, .toggle-all:focus-visible { background: var(--ink); color: var(--paper); }
  .row { padding: 24px 0; border-bottom: 1px solid var(--rule); align-items: start; }
  .who h2 { margin: 0; font-size: 22px; line-height: 1.15; letter-spacing: -0.01em; }
  .effort { display: inline-block; margin: 8px 0 0; padding: 1px 10px; border: 2px solid var(--ink); border-radius: 999px;
            font-size: 13px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; }
  .via { margin: 10px 0 0; font-size: 12px; color: var(--soft); overflow-wrap: anywhere; }

  .shot { margin: 0; min-width: 0; }
  .facts { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: center; margin: 10px 0 0; font-size: 13px; color: var(--soft); }
  .facts a { color: inherit; }
  .badge { padding: 1px 9px; border-radius: 3px; color: var(--paper); font-weight: 700; letter-spacing: 0.04em; }
  .badge.cheated { background: var(--fail); } .badge.unaudited { background: var(--unverified); }
  .tag { padding: 0 8px; border: 1.5px solid var(--ink); border-radius: 3px; color: var(--ink); font-weight: 700; letter-spacing: 0.04em; }
  .problems { margin: 8px 0 0; padding-left: 18px; font-size: 13px; }
  .violation { color: var(--fail); } .warning { color: var(--unverified); }
  .caveat { margin: 10px 0 0; padding: 6px 10px; border-left: 4px solid var(--flame); background: var(--card);
            font-size: 13px; font-weight: 600; max-width: 70ch; }
  .notes { margin: 8px 0 0; font-size: 13px; color: var(--soft); max-width: 70ch; }
  .calls, .explanation { margin: 10px 0 0; font-size: 13px; color: var(--soft); max-width: 70ch; }
  .calls summary, .explanation summary { cursor: pointer; font-weight: 700; color: var(--ink); }
  .explanation p, .explanation ul { margin: 6px 0 0; border-left: 2px solid var(--rule); }
  .explanation p { padding-left: 12px; }
  .explanation ul { padding-left: 30px; }
  .explanation code { font-size: 12px; }
  .calls ol { margin: 6px 0 0; padding-left: 22px; }
  .nothing { padding: 48px 0; color: var(--soft); }

  @media (max-width: 900px) {
    .masthead { grid-template-columns: 1fr; }
    .columns { grid-template-columns: 1fr; }
    .columns > div:not(.side) { display: none; }
    .row { grid-template-columns: 1fr; gap: 16px; }
    .shot::before { content: attr(data-test); display: block; margin-bottom: 6px; font-weight: 700; }
  }
</style>
</head>
<body>
<main>
  <div class="masthead">
    <div>
      <h1>fine<em>-</em>mark</h1>
      <p class="lede">AI agents redraw one meme as SVG, twice: once from memory alone, once with the original in front of them. Every run's tool calls are audited for cheating.</p>
      <p class="stamp">${contestants.length} contestant${contestants.length === 1 ? '' : 's'} · cheapest from-memory run first · generated ${generated}</p>
    </div>
    <figure class="original">
      <div class="frame reference" role="img" aria-label="The reference image"></div>
      <figcaption>The reference</figcaption>
    </figure>
  </div>

  <div class="columns">
    <div class="side">
      <button type="button" class="toggle-all" hidden></button>
      <p>Press and hold a drawing to see the reference in its place.</p>
    </div>
    ${TESTS.map((test) => `<div><h3>${test.title}</h3><p>${test.blurb}</p></div>`).join('\n    ')}
  </div>
  ${contestants.length ? contestants.map(row).join('\n') : '<p class="nothing">No results yet. Run a contestant, then rebuild this report.</p>'}
</main>
<script>
  for (const frame of document.querySelectorAll('.frame.compare')) {
    const show = (on) => frame.classList.toggle('is-comparing', on);
    frame.addEventListener('pointerdown', () => show(true));
    for (const type of ['pointerup', 'pointerleave', 'pointercancel', 'blur']) frame.addEventListener(type, () => show(false));
    frame.addEventListener('keydown', (event) => {
      if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); show(true); }
    });
    frame.addEventListener('keyup', () => show(false));
  }

  // One button opens or closes every "How and why" and "What it did" section at once.
  const sections = [...document.querySelectorAll('details')];
  const toggleAll = document.querySelector('.toggle-all');
  if (sections.length) {
    const anyOpen = () => sections.some((section) => section.open);
    const label = () => { toggleAll.textContent = anyOpen() ? 'Collapse all' : 'Expand all'; };
    toggleAll.hidden = false;
    toggleAll.addEventListener('click', () => {
      const open = !anyOpen();
      for (const section of sections) section.open = open;
      label();
    });
    for (const section of sections) section.addEventListener('toggle', label);
    label();
  }
</script>
</body>
</html>
`;

const out = path.join(root, 'report.html');
writeFileSync(out, html);
console.log(`wrote ${path.relative(process.cwd(), out) || 'report.html'} (${contestants.length} contestant${contestants.length === 1 ? '' : 's'}, ${(html.length / 1024).toFixed(0)} KB)`);

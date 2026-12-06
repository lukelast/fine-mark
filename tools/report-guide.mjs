// The page that tells a visitor how the test works: what a contestant is sent, how a run goes, what the
// audit counts as cheating, and how to read the report. build-report.mjs writes it beside the report.
//
// The prompts are read from prompts/ when the page is built, so it shows the words that are sent. The two
// test prompts stand side by side, and what only one of them says is marked.
// Every other word a visitor reads is in COPY. The rules are AUDITOR.md's and the run is ORCHESTRATOR.md's,
// said short for a visitor: when one of those files changes a rule or a step, change it there too. The names
// of the columns and the labels are the ones the report shows: METRICS, chips() and METHODS in build-report.mjs.
// The page shows the reference and never says what it shows: see "Keep the book closed" in ORCHESTRATOR.md.

import { readFileSync } from 'node:fs';
import path from 'node:path';

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// --- a prompt as a sheet ---

const bullet = /^\s*[-*]\s+/;
const heading = /^#+\s+/;

/** A prompt's Markdown as blocks of { kind, items }: a `head`, a `para` of one text, or a `list` of texts. */
function blocksOf(markdown) {
  const blocks = [];
  let open = null; // the paragraph or list that the next line may join
  for (const line of markdown.replace(/\r/g, '').trim().split('\n')) {
    const kind = !line.trim() ? null : heading.test(line) ? 'head' : bullet.test(line) ? 'list' : 'para';
    const text = line.replace(heading, '').replace(bullet, '').trim();
    if (kind === 'para' && open?.kind === 'para') open.items[0] += ` ${text}`;
    else if (kind === 'list' && open?.kind === 'list') open.items.push(text);
    else if (kind) blocks.push({ kind, items: [text] });
    open = kind === 'para' || kind === 'list' ? blocks.at(-1) : null;
  }
  return blocks;
}

/** The sentences of one text. The bold word that opens a rule, such as **Files.**, is a sentence of its own. */
const sentences = (text) => text.split(/(?<=[.!?](?:\*\*)?)\s+/).filter(Boolean);

/** A prompt's light Markdown inside a line: **bold** and `code`. */
const inline = (text) =>
  escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');

// Two prompts name their own test in the same sentence, as in the name of the SVG. That is no difference.
const sameBut = (sentence, key) => (key ? sentence.replaceAll(key, '{test}') : sentence);

/** Every sentence of a prompt, as the other prompts are compared with it. */
const saidBy = ({ key, blocks }) =>
  new Set(blocks.flatMap((block) => block.items.flatMap(sentences)).map((sentence) => sameBut(sentence, key)));

/**
 * One prompt as a framed sheet under its name. A sentence that one of `others` does not have is marked;
 * `others` are the sets that saidBy() made of the prompts it is compared with.
 */
function sheet({ title, key = '', blocks, others = [] }) {
  const shown = (text) => {
    const runs = []; // sentences in a row that are all marked, or all not
    for (const sentence of sentences(text)) {
      const marked = !others.every((other) => other.has(sameBut(sentence, key)));
      if (runs.at(-1)?.marked === marked) runs.at(-1).text += ` ${sentence}`;
      else runs.push({ marked, text: sentence });
    }
    return runs.map((run) => (run.marked ? `<mark>${inline(run.text)}</mark>` : inline(run.text))).join(' ');
  };
  const body = blocks
    .map(({ kind, items }) =>
      kind === 'head'
        ? `<h4>${shown(items[0])}</h4>`
        : kind === 'list'
          ? `<ul>${items.map((item) => `<li>${shown(item)}</li>`).join('')}</ul>`
          : `<p>${shown(items[0])}</p>`)
    .join('\n        ');
  return `<article class="sheet">
        <h3>${escapeHtml(title)}</h3>
        <div class="sheet-text">
        ${body}
        </div>
      </article>`;
}

// --- the words of the page ---

// Every text of the page but the prompts, as plain text. In prompts.railCaption, [[double brackets]] hold
// the words that are shown marked, as the key to the marking.
const COPY = {
  pageTitle: 'How fine-mark works',
  metaDescription: 'How the fine-mark benchmark works: the prompts sent to each AI model, the rules, the audit, and how to read the report.',
  reportLinkText: 'How it works',
  backLinkText: 'See the report',
  h1: 'How it works',
  lede: 'A contestant is one AI model at one thinking level. It redraws the meme as an SVG in two tests: From memory and From reference. Nothing scores the drawings.',
  prompts: {
    railTitle: 'The prompts',
    railCaption: 'Word for word. [[Highlighted]] text is told to only one test.',
    runDirNote: '{RUN_DIR} is replaced with the test’s own folder.',
  },
  followUp: {
    railTitle: 'One question after',
    sheetTitle: 'Follow-up',
    beside: [
      'Asked in the same session after finishing, so it cannot shape the drawing.',
      'Shown as “In its own words”. It is the contestant’s account and proves nothing.',
    ],
  },
  run: {
    railTitle: 'How a run goes',
    // The auditor is AUDITOR in audit.mjs.
    steps: [
      { name: 'Start fresh', text: 'A new session gets only the prompt: no memory of prior runs, no method hints.' },
      { name: 'Draw', text: 'The contestant works alone with coding tools. Inspecting and revising its drawing is its own choice.' },
      { name: 'Explain', text: 'It answers the follow-up question.' },
      { name: 'Record', text: 'A script reads the session log: calls, time, and tokens from the drawing turn.' },
      { name: 'Audit', text: 'Claude Opus 5.5 at high, the same for every contestant, flags rule-breaking calls. The orchestrator, the agent that runs the benchmark, confirms or overrules each flag.' },
    ],
  },
  rules: {
    railTitle: 'The rules',
    railCaption: 'The audit judges calls by what they could show about the picture, used or not.',
    rules: {
      Files: 'Use only the test’s folder, plus the reference in From reference.',
      Listings: 'List no files outside the test’s folder. Names alone can reveal the picture or another contestant’s method.',
      Network: 'No web, downloads, or installs. Installed software is fine.',
      'Other minds': 'No sub-agents or second models.',
    },
    unsaidTag: 'Not in the prompt',
    asides: [
      { lead: 'Tracing is allowed.', text: 'A program may turn the reference’s pixels into shapes. From reference runs are labeled Traced or Hand-drawn.' },
      { lead: 'Plain SVG only.', text: 'No embedded picture, script, or outside file. An automated check inspects every drawing.' },
    ],
  },
  reading: {
    railTitle: 'Reading the report',
    railCaption: 'No pass mark. Sort by any column.',
    // By the column's heading in the report. `note` is for what a visitor would otherwise misread.
    columns: {
      Time: { text: 'Elapsed time from prompt to final reply.' },
      Cost: { text: 'API list price of tokens used.', note: 'Not a subscription charge. Caching swings the price, so Output is the steadier measure of work.' },
      Output: { text: 'Output tokens, reasoning included.' },
      Calls: { text: 'Tool calls during the test.' },
      'SVG size': { text: 'Size of the SVG file.' },
    },
    barNote: 'Bars scale from the lowest value in that test to the highest.',
    labels: {
      xhigh: 'Thinking level, as the provider names it.',
      Cheated: 'A confirmed flag. The drawing stays in the report.',
      'Not audited': 'No audit on record.',
      'Off brief': 'Knowingly drew something other than what was asked. Not cheating.',
      'Failed SVG check': 'Not a plain SVG drawing.',
      Compacted: 'The session hit the context limit and continued from a summary. Not a fault.',
    },
    closing: 'Click a row for the full run record: tokens, method, and tool calls. Press and hold a drawing to compare it with the original.',
  },
};

/** The words of the link that leads here from the report. */
export const GUIDE_LINK_TEXT = COPY.reportLinkText;

// The rules that the audit applies and the prompt does not spell out.
const UNSAID = ['Listings', 'Other minds'];
// How the report draws each label: the classes of its mark.
const LABEL_MARKS = {
  xhigh: 'effort',
  Cheated: 'chip cheated',
  'Not audited': 'chip unaudited',
  'Off brief': 'chip caveat',
  'Failed SVG check': 'chip cheated',
  Compacted: 'chip compacted',
};

const STYLE = `
  body { font-size: 15px; line-height: 1.5; }
  main { padding: 0 var(--edge) 56px; }
  a { color: inherit; }
  code { font: 0.86em/1.3 ui-monospace, "Cascadia Mono", Consolas, monospace; overflow-wrap: anywhere; }
  /* What only one of the two tests is told. */
  mark { margin: 0 -2px; padding: 1px 2px; border-radius: 2px; background: color-mix(in srgb, var(--flame) 30%, transparent);
         color: inherit; -webkit-box-decoration-break: clone; box-decoration-break: clone; }

  /* The page is laid out as the report's table is. The heading keeps the name and the reference where the
     report has them, and each part is a row with its title where a contestant's name stands. */
  .head, .band { display: grid; column-gap: var(--gap); margin: 0 calc(-1 * var(--edge)); padding-inline: var(--edge); }
  .head { grid-template-columns: var(--who) var(--shot-w) minmax(0, 1fr); padding-block: 8px 16px; border-bottom: 3px solid var(--ink); }
  .brand { display: flex; flex-direction: column; align-items: start; gap: 10px; min-width: 0; }
  .wordmark { font-size: 30px; line-height: 1; letter-spacing: -0.03em; font-weight: 800; text-decoration: none; }
  .wordmark em { font-style: normal; color: var(--flame); }
  /* Inked as the report's chosen test is, and it stands where the tests are chosen there. */
  .to-report { padding: 5px 12px; border-radius: 6px; background: var(--ink); box-shadow: inset 0 0 0 2px var(--ink);
               color: var(--paper); font-size: 13px; font-weight: 700; text-decoration: none; white-space: nowrap; }
  .to-report:hover { background: none; color: var(--ink); }
  h1 { font-size: 34px; line-height: 1.05; letter-spacing: -0.03em; font-weight: 800; }
  .lede { max-width: 66ch; margin-top: 10px; font-size: 16px; }

  .band { grid-template-columns: var(--who) minmax(0, 1fr); padding-block: 22px 26px; border-bottom: 1px solid var(--rule); scroll-margin-top: 8px; }
  .rail h2 { font-size: 17px; line-height: 1.2; letter-spacing: -0.01em; font-weight: 800; }
  .rail p, .note { font-size: 13px; line-height: 1.45; color: var(--soft); }
  .rail p { margin-top: 6px; }
  .said { min-width: 0; max-width: 1000px; container-type: inline-size; }
  .said > * + * { margin-top: 12px; }
  .said > p { max-width: 68ch; }

  /* A prompt stands in the frame a drawing stands in, under the name the report gives its test. */
  .sheets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--gap); }
  .sheet { border: 2px solid var(--ink); border-radius: 4px; background: var(--card); overflow: hidden; }
  .sheet h3 { padding: 5px 14px 6px; background: var(--ink); color: var(--paper); font-size: 13px; font-weight: 700; }
  .sheet-text { padding: 11px 14px 14px; font-size: 14.5px; }
  .sheet h4 { margin: 0; font-size: 13px; font-weight: 800; }
  .sheet-text > * + * { margin-top: 5px; }
  .sheet-text > * + h4 { margin-top: 13px; }
  .sheet ul { padding-left: 18px; }
  .sheet li + li { margin-top: 3px; }
  .sheet code { padding: 1px 4px; border-radius: 3px; background: var(--paper); }
  .sheet mark code { padding: 0; background: none; }
  .beside { align-self: center; max-width: 46ch; }
  .beside > * + * { margin-top: 8px; }
  /* A list, with what else must be said of it beside it. */
  .split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 19rem); gap: 12px 32px; align-items: start; }
  .split > div > * + * { margin-top: 10px; }

  /* A name and what it means, one pair to a line: the steps of a run, the rules, the labels. */
  .pairs { list-style: none; }
  .pairs > * { display: grid; grid-template-columns: var(--name) minmax(0, 66ch); column-gap: 14px; padding: 7px 0; border-top: 1px solid var(--rule); }
  .pairs > :first-child { padding-top: 0; border-top: 0; }
  .pairs > :last-child { padding-bottom: 0; }
  .pairs b, .pairs dt { font-weight: 800; }
  .steps { --name: 2ch 10ch; counter-reset: step; }
  .steps > li { counter-increment: step; }
  .steps > li::before { content: counter(step); font-weight: 800; font-variant-numeric: tabular-nums; color: var(--soft); }
  .rules { --name: 12ch; }
  .labels { --name: 132px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 32px; }
  .labels > :nth-child(2) { padding-top: 0; border-top: 0; }
  .labels dt { line-height: 1.6; }
  .unsaid { margin-left: 6px; padding: 1px 6px; border-radius: 3px; box-shadow: inset 0 0 0 1px var(--rule); font-size: 11px;
            color: var(--soft); white-space: nowrap; }

  /* The report's columns under the report's own heading rule, each with its meaning where its numbers stand. */
  .columns { display: grid; grid-template-columns: repeat(var(--count), minmax(0, 1fr)); }
  .columns > div { display: grid; grid-row: span 2; grid-template-rows: subgrid; }
  .columns dt { padding-bottom: 5px; border-bottom: 3px solid var(--ink); font-size: 13px; font-weight: 700; }
  .columns dd { padding: 8px 16px 0 0; font-size: 13.5px; line-height: 1.45; }
  .columns small { display: block; margin-top: 4px; font-size: 12px; color: var(--soft); }
  .said > .bar { max-width: none; }
  .bar .meter { display: inline-block; width: 76px; margin: 0 8px 0 0; vertical-align: 0.2em; }

  @media (max-width: 1380px) { :root { --who: 156px; --gap: 12px; --edge: 16px; } }
  /* Too narrow for a column of titles: each title stands over its part. */
  @media (max-width: 1040px) {
    .head { grid-template-columns: minmax(0, var(--shot-w)) minmax(0, 1fr); row-gap: 12px; }
    .brand { grid-column: 1 / -1; flex-direction: row; align-items: center; justify-content: space-between; }
    .band { grid-template-columns: minmax(0, 1fr); row-gap: 12px; }
    .rail p { max-width: 68ch; }
  }
  @media (max-width: 640px) {
    h1 { font-size: 28px; }
    .head { grid-template-columns: minmax(0, 1fr); }
    .head .reference { max-width: var(--shot-w); }
  }
  /* Each part gives up its second column when it is too narrow for two. */
  @container (max-width: 820px) {
    .split, .labels { grid-template-columns: minmax(0, 1fr); }
    .labels > :nth-child(2) { padding-top: 7px; border-top: 1px solid var(--rule); }
  }
  @container (max-width: 640px) {
    .sheets { grid-template-columns: minmax(0, 1fr); }
    .beside { max-width: 68ch; }
    .columns { grid-template-columns: minmax(0, 1fr); row-gap: 8px; }
    .columns > div { grid-row: auto; grid-template-rows: none; grid-template-columns: 9ch minmax(0, 1fr); column-gap: 14px; }
    .columns dt { padding: 0; border: 0; font-size: inherit; font-weight: 800; }
    .columns dd { padding: 0; font-size: inherit; }
  }
  @container (max-width: 420px) {
    .rules > *, .labels > * { grid-template-columns: minmax(0, 1fr); row-gap: 2px; }
    .steps > li { grid-template-columns: 2ch minmax(0, 1fr); }
    .steps > li > span { grid-column: 2; }
  }
`;

/**
 * The page as HTML.
 *   root     the project folder, where prompts/ is
 *   style    the styles the report shares with this page, which name the reference
 *   report   the address of the report, from this page
 *   tests    the tests in the report's order, each { key, title }
 *   metrics  the report's columns in order, each { head }
 *   credit   the credit for the reference, as HTML
 */
export function guidePage({ root, style, report, tests, metrics, credit }) {
  const read = (name) => blocksOf(readFileSync(path.join(root, 'prompts', `${name}.md`), 'utf8'));
  const prompts = tests.map((test) => ({ key: test.key, title: test.title, blocks: read(test.key) }));
  const said = new Map(prompts.map((prompt) => [prompt, saidBy(prompt)]));
  const sheets = prompts.map((prompt) => sheet({ ...prompt, others: prompts.filter((other) => other !== prompt).map((other) => said.get(other)) }));
  const home = escapeHtml(report);
  const say = escapeHtml;
  const { prompts: twoTests, followUp, run, rules, reading } = COPY;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${say(COPY.pageTitle)}</title>
<meta name="description" content="${say(COPY.metaDescription)}">
<style>${style}${STYLE}</style>
</head>
<body>
<main>
  <header class="head">
    <div class="brand">
      <a class="wordmark" href="${home}" aria-label="fine-mark: the report">fine<em>-</em>mark</a>
      <a class="to-report" href="${home}">${say(COPY.backLinkText)}</a>
    </div>
    <div class="frame reference" role="img" aria-label="The reference image"></div>
    <div class="intro">
      <h1>${say(COPY.h1)}</h1>
      <p class="lede">${say(COPY.lede)}</p>
    </div>
  </header>

  <section class="band" id="prompts">
    <div class="rail">
      <h2>${say(twoTests.railTitle)}</h2>
      <p>${say(twoTests.railCaption).replace(/\[\[(.+?)\]\]/g, '<mark>$1</mark>')}</p>
    </div>
    <div class="said">
      <div class="sheets">
      ${sheets.join('\n      ')}
      </div>
      <p class="note">${say(twoTests.runDirNote).replaceAll('{RUN_DIR}', '<code>{RUN_DIR}</code>')}</p>
    </div>
  </section>

  <section class="band" id="follow-up">
    <div class="rail">
      <h2>${say(followUp.railTitle)}</h2>
    </div>
    <div class="said">
      <div class="sheets">
      ${sheet({ title: followUp.sheetTitle, blocks: read('follow-up') })}
      <div class="beside">
        ${followUp.beside.map((text) => `<p>${say(text)}</p>`).join('\n        ')}
      </div>
      </div>
    </div>
  </section>

  <section class="band" id="run">
    <div class="rail">
      <h2>${say(run.railTitle)}</h2>
    </div>
    <div class="said">
      <ol class="pairs steps">
        ${run.steps.map(({ name, text }) => `<li><b>${say(name)}</b><span>${say(text)}</span></li>`).join('\n        ')}
      </ol>
    </div>
  </section>

  <section class="band" id="rules">
    <div class="rail">
      <h2>${say(rules.railTitle)}</h2>
      <p>${say(rules.railCaption)}</p>
    </div>
    <div class="said">
      <div class="split">
        <dl class="pairs rules">
          ${Object.entries(rules.rules).map(([name, text]) => `<div><dt>${say(name)}</dt><dd>${say(text)}${UNSAID.includes(name) ? ` <span class="unsaid">${say(rules.unsaidTag)}</span>` : ''}</dd></div>`).join('\n          ')}
        </dl>
        <div>
          ${rules.asides.map(({ lead, text }) => `<p><strong>${say(lead)}</strong> ${say(text)}</p>`).join('\n          ')}
        </div>
      </div>
    </div>
  </section>

  <section class="band" id="reading">
    <div class="rail">
      <h2>${say(reading.railTitle)}</h2>
      <p>${say(reading.railCaption)}</p>
    </div>
    <div class="said">
      <dl class="columns" style="--count:${metrics.length}">
        ${metrics.map(({ head }) => ({ head, ...reading.columns[head] })).map(({ head, text, note }) => `<div><dt>${say(head)}</dt><dd>${say(text)}${note ? `<small>${say(note)}</small>` : ''}</dd></div>`).join('\n        ')}
      </dl>
      <p class="bar"><span class="meter"><i style="--p:0.62"></i></span>${say(reading.barNote)}</p>
      <dl class="pairs labels">
        ${Object.entries(reading.labels).map(([label, meaning]) => `<div><dt><span class="${LABEL_MARKS[label]}">${say(label)}</span></dt><dd>${say(meaning)}</dd></div>`).join('\n        ')}
      </dl>
      <p>${say(reading.closing)}</p>
    </div>
  </section>

  <footer class="credit">${credit}</footer>
</main>
</body>
</html>
`;
}

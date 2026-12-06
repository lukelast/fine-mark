// What every script shares: where the project's files are, the two tests, who audits, and the small
// helpers of a command-line script.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const resultsDir = path.join(root, 'results');
export const referenceFile = path.join(root, 'original-cropped.png');
export const TESTS = ['from-memory', 'from-reference'];
/** Every audit is done by this model at this thinking level, whoever the orchestrator is. */
export const AUDITOR = { model: 'claude-opus-5-5', effort: 'high', label: 'Claude Opus 5.5 at high' };

/** Where a test's drawing lives: in the test's own folder, with every other file the contestant made. */
export const svgPath = (contestantDir, test) => path.join(contestantDir, test, `${test}.svg`);

export function fail(message) {
  console.error(message);
  process.exit(1);
}

/** A file as a message names it: from the folder the script was started in. */
export const shownPath = (file) => path.relative(process.cwd(), file).replace(/\\/g, '/');

/** The calendar day of a moment on this machine's clock, as YYYY-MM-DD. */
export function localDate(moment) {
  const date = new Date(moment);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * Splits argv into its positional words and its options. `flags` names each option with its default: a
 * boolean takes no value, a number takes a whole number above zero, and any other takes one word.
 * An option it does not know, a missing value or a bad number ends the script with `usage`.
 */
export function parseArgs(argv, flags, usage) {
  const positional = [];
  const options = { ...flags };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name === null) positional.push(argv[i]);
    else if (!(name in flags)) fail(`unknown option --${name}\n${usage}`);
    else if (typeof flags[name] === 'boolean') options[name] = true;
    else {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) fail(`--${name} needs a value\n${usage}`);
      if (typeof flags[name] !== 'number') options[name] = value;
      else if (/^[1-9]\d*$/.test(value)) options[name] = Number(value);
      else fail(`--${name} needs a whole number above zero, not ${value}\n${usage}`);
    }
  }
  return { positional, options };
}

/** A contestant's run.json as it is now, or an empty one. */
export const readRun = (runFile) => (existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) ?? {} : {});

/**
 * Changes one test's entry in a contestant's run.json. It reads the file at this moment, so that two
 * scripts at work on the two tests of one contestant do not write over each other. `change` takes the
 * entry as it is and returns the entry to keep.
 */
export function updateTest(runFile, test, change) {
  const run = readRun(runFile);
  run.tests = { ...run.tests, [test]: change(run.tests?.[test] ?? {}) };
  writeFileSync(runFile, `${JSON.stringify(run, null, 2)}\n`);
}

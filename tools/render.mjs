#!/usr/bin/env node
// Render an SVG (or PNG) to a PNG with headless Chrome/Edge, optionally zoomed into a region.
//
//   node tools/render.mjs <input.svg|input.png> <output.png> [--width 1200] [--crop x,y,w,h]
//
// --crop is in the input's own units (SVG viewBox units, or PNG pixels).
// The SVG is drawn through an <img> element, exactly as report.html shows it:
// scripts do not run and external resources do not load.
// Set FINEMARK_BROWSER to the path of a Chromium-based browser to override detection.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function fail(message) {
  console.error(`render: ${message}`);
  process.exit(1);
}

function findBrowser() {
  const env = process.env;
  if (env.FINEMARK_BROWSER) {
    if (!existsSync(env.FINEMARK_BROWSER)) fail(`FINEMARK_BROWSER names no file: ${env.FINEMARK_BROWSER}`);
    return env.FINEMARK_BROWSER;
  }
  const candidates = [];
  if (process.platform === 'win32') {
    for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
      if (!root) continue;
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      const found = spawnSync('which', [name], { encoding: 'utf8' });
      if (found.status === 0) candidates.push(found.stdout.trim());
    }
  }
  return candidates.find((candidate) => existsSync(candidate));
}

/** Natural size of the input, in its own units. */
function naturalSize(file) {
  const bytes = readFileSync(file);
  if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  const root = bytes.toString('utf8').match(/<svg\b[^>]*>/i);
  if (!root) fail(`${file} is neither a PNG nor an SVG (no <svg> root element found)`);
  const viewBox = root[0].match(/\bviewBox\s*=\s*["']\s*([^"']+)["']/i);
  if (viewBox) {
    const [, , width, height] = viewBox[1].trim().split(/[\s,]+/).map(Number);
    if (width > 0 && height > 0) return { width, height };
  }
  const attr = (name) => parseFloat(root[0].match(new RegExp(`\\s${name}\\s*=\\s*["']([^"']+)["']`, 'i'))?.[1]);
  const width = attr('width');
  const height = attr('height');
  if (width > 0 && height > 0) return { width, height };
  return { width: 300, height: 150 }; // the CSS default size of an SVG that declares none
}

const positional = [];
const options = { width: 1200, crop: null };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--width') options.width = Number(argv[++i]);
  else if (argv[i] === '--crop') options.crop = String(argv[++i]).split(',').map(Number);
  else positional.push(argv[i]);
}
if (positional.length !== 2) {
  fail('usage: node tools/render.mjs <input.svg|input.png> <output.png> [--width 1200] [--crop x,y,w,h]');
}
const input = path.resolve(positional[0]);
const output = path.resolve(positional[1]);
if (!existsSync(input)) fail(`input not found: ${input}`);
if (!(options.width >= 16 && options.width <= 4096)) fail('--width must be between 16 and 4096');

const natural = naturalSize(input);
const [cropX, cropY, cropW, cropH] = options.crop ?? [0, 0, natural.width, natural.height];
if (![cropX, cropY, cropW, cropH].every(Number.isFinite) || cropW <= 0 || cropH <= 0) {
  fail('--crop needs four numbers x,y,w,h with positive w and h');
}

const scale = options.width / cropW;
const outWidth = Math.round(options.width);
const outHeight = Math.max(1, Math.round(cropH * scale));

const browser = findBrowser();
if (!browser) fail('no Chrome/Edge/Chromium found; set FINEMARK_BROWSER to a browser executable');

const scratch = mkdtempSync(path.join(tmpdir(), 'fine-mark-render-'));
let problem = null;
try {
  const page = path.join(scratch, 'page.html');
  writeFileSync(
    page,
    `<!doctype html><meta charset="utf-8">
<style>
  html, body { margin: 0; background: #fff; overflow: hidden; }
  img { position: absolute; left: ${-cropX * scale}px; top: ${-cropY * scale}px;
        width: ${natural.width * scale}px; height: ${natural.height * scale}px; }
</style>
<img src="${pathToFileURL(input).href}">`,
  );
  mkdirSync(path.dirname(output), { recursive: true });
  rmSync(output, { force: true });
  const run = spawnSync(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--force-device-scale-factor=1',
      `--user-data-dir=${path.join(scratch, 'profile')}`,
      `--window-size=${outWidth},${outHeight}`,
      `--screenshot=${output}`,
      pathToFileURL(page).href,
    ],
    { encoding: 'utf8', timeout: 90_000 },
  );
  if (!existsSync(output) || statSync(output).size === 0) {
    problem = `browser produced no screenshot (${run.error?.message ?? `exit ${run.status}`})\n${run.stderr ?? ''}`;
  }
} finally {
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // The browser can hold its profile directory for a moment after exiting; the OS temp cleaner takes it.
  }
}
// After the clean-up: fail() ends the process, and a `finally` does not run then.
if (problem) fail(problem);
console.log(`rendered ${path.relative(process.cwd(), output)} (${outWidth}x${outHeight})`);

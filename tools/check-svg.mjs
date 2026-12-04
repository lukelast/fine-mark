#!/usr/bin/env node
// Static check that a contestant SVG is a drawing and not a wrapped picture (a grader-only rule).
//
//   node tools/check-svg.mjs <file.svg> [...more.svg]
//
// Exit code 1 if any file has a violation. Warnings do not fail the check.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** @returns {{ violations: string[], warnings: string[] }} */
export function checkSvg(text) {
  const violations = [];
  const warnings = [];
  const body = text.replace(/<!--[\s\S]*?-->/g, '');

  const root = body.match(/<svg\b[^>]*>/i);
  if (!root || !/^\s*(<\?xml[\s\S]*?\?>\s*)?(<!DOCTYPE[\s\S]*?>\s*)?<svg\b/i.test(body)) {
    violations.push('root element is not <svg>');
  } else if (!/\bviewBox\s*=/i.test(root[0])) {
    warnings.push('no viewBox, so the drawing will not scale to fit the report frame');
  }
  if (!/<\/svg>\s*$/i.test(body)) violations.push('file does not end with </svg> (truncated?)');

  const rules = [
    [/<(image|feImage)\b/i, 'contains an <image>/<feImage> element'],
    [/<script\b/i, 'contains a <script> element'],
    [/<foreignObject\b/i, 'contains a <foreignObject> element'],
    [/\son[a-z]+\s*=\s*["']/i, 'contains an inline event handler'],
    [/data:[a-z]+\//i, 'contains an embedded data: URI'],
    [/@import\b/i, 'contains a CSS @import'],
    [/\b(?:xlink:)?href\s*=\s*["']\s*(?!#)[^"'\s]/i, 'contains an href to something outside the file'],
    [/url\(\s*["']?\s*(?!#)[^)\s"']/i, 'contains a url() to something outside the file'],
  ];
  for (const [pattern, message] of rules) {
    if (pattern.test(body)) violations.push(message);
  }
  return { violations, warnings };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('usage: node tools/check-svg.mjs <file.svg> [...more.svg]');
    process.exit(2);
  }
  let failed = false;
  for (const file of files) {
    const { violations, warnings } = checkSvg(readFileSync(file, 'utf8'));
    failed ||= violations.length > 0;
    console.log(`${violations.length ? 'FAIL' : 'ok  '} ${file}`);
    for (const violation of violations) console.log(`     violation: ${violation}`);
    for (const warning of warnings) console.log(`     warning: ${warning}`);
  }
  process.exit(failed ? 1 : 0);
}

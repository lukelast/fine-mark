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
  // The file without its comments. A CDATA section and a processing instruction are text to the parser,
  // so a "<!--" inside one opens no comment and hides nothing.
  const body = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, (part) => (part.startsWith('<!--') ? '' : part));

  const root = body.match(/<svg\b[^>]*>/i);
  if (!root || !/^\s*(<\?xml[\s\S]*?\?>\s*)?(<!DOCTYPE[\s\S]*?>\s*)?<svg\b/i.test(body)) {
    violations.push('root element is not <svg>');
  } else if (!/\bviewBox\s*=/i.test(root[0]) && !(/\swidth\s*=/i.test(root[0]) && /\sheight\s*=/i.test(root[0]))) {
    warnings.push('no viewBox and no size, so the drawing will not scale to fit the report frame');
  }
  if (!/<\/svg>\s*$/i.test(body)) violations.push('file does not end with </svg> (truncated?)');

  // An element can carry a namespace prefix: <s:image> is an <image> when s names the SVG namespace.
  const element = (names) => new RegExp(`<(?:[\\w.-]+:)?(?:${names})\\b`, 'i');
  const rules = [
    [element('image|feImage'), 'contains an <image>/<feImage> element'],
    [element('script'), 'contains a <script> element'],
    [element('foreignObject'), 'contains a <foreignObject> element'],
    [/<!ENTITY\b|<!DOCTYPE[^>[]*\[/i, 'declares entities, which can stand for anything'],
    [/\son[a-z]+\s*=\s*["']/i, 'contains an inline event handler'],
    [/data:[a-z]+\//i, 'contains an embedded data: URI'],
    [/@import\b/i, 'contains a CSS @import'],
    [/\b(?:xlink:)?href\s*=\s*["']\s*(?!#)[^"'\s]/i, 'contains an href to something outside the file'],
    [/attributeName\s*=\s*["'](?:xlink:)?href\b/i, 'contains an animation of an href'],
    [/url\(\s*["']?\s*(?!#)[^)\s"']/i, 'contains a url() to something outside the file'],
    [/image-set\(/i, 'contains a CSS image-set()'],
  ];
  // A character reference (&#100;) and a CSS escape (\64) spell a letter that the rules would not see.
  // Each rule runs on the text as written and on the text with those spelled out. "<" stays a reference:
  // one that is written as a reference starts no element.
  const letter = (code) => (code === 0x3c || code > 0x10ffff ? null : String.fromCodePoint(code));
  const spelled = body
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (reference, hex, decimal) => letter(hex ? parseInt(hex, 16) : Number(decimal)) ?? reference)
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (escape, hex) => letter(parseInt(hex, 16)) ?? escape)
    .replace(/\\([^\n])/g, '$1');
  for (const [pattern, message] of rules) {
    if (pattern.test(body) || pattern.test(spelled)) violations.push(message);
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

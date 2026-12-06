#!/usr/bin/env node
// Put the report online: build it as a website and push that to the `gh-pages` branch of `origin`,
// which GitHub Pages serves.
//
//   node tools/publish.mjs
//
// The branch holds the built website and nothing else, as one commit that every publish replaces, so the
// drawings never pile up in the repository's history. `results/` itself stays on this machine.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, root } from './project.mjs';

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

/** What git answers, or the end of the script with `message` when git refuses. */
function ask(message, ...args) {
  try {
    return git(root, ...args);
  } catch {
    return fail(message);
  }
}

const remote = ask('This project has no remote named origin to publish to.', 'remote', 'get-url', 'origin');
// The commit is made in the name of whoever commits to the project.
const identity = ['user.name', 'user.email'].flatMap((key) => ['-c', `${key}=${ask(`git has no ${key} to make the commit with. Set it with: git config ${key} <value>`, 'config', key)}`]);
const site = mkdtempSync(path.join(os.tmpdir(), 'fine-mark-site-'));
try {
  execFileSync(process.execPath, [path.join(root, 'tools', 'build-report.mjs'), '--site', site], { stdio: 'inherit' });
  git(site, 'init', '--quiet', '--initial-branch=gh-pages');
  // No line-ending conversion: the published drawing is byte for byte the file whose size the report states.
  git(site, '-c', 'core.autocrlf=false', 'add', '--all');
  git(site, ...identity, 'commit', '--quiet', '--message', 'Publish report');
  git(site, 'push', '--force', remote, 'gh-pages');
} finally {
  rmSync(site, { recursive: true, force: true, maxRetries: 3 });
}

const github = remote.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/);
// A repository named <owner>.github.io is served from the address itself, and any other from a folder of its name.
const folder = github && github[2].toLowerCase() === `${github[1]}.github.io`.toLowerCase() ? '' : `${github?.[2]}/`;
console.log(github ? `published: https://${github[1]}.github.io/${folder}` : `published to gh-pages of ${remote}`);

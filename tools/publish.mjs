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
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

const remote = git(root, 'remote', 'get-url', 'origin');
// The commit is made in the name of whoever commits to the project.
const identity = ['user.name', 'user.email'].flatMap((key) => ['-c', `${key}=${git(root, 'config', key)}`]);
const site = mkdtempSync(path.join(os.tmpdir(), 'fine-mark-site-'));
try {
  execFileSync(process.execPath, [path.join(root, 'tools', 'build-report.mjs'), '--site', site], { stdio: 'inherit' });
  git(site, 'init', '--quiet', '--initial-branch=gh-pages');
  git(site, 'add', '--all');
  git(site, ...identity, 'commit', '--quiet', '--message', 'Publish report');
  git(site, 'push', '--force', remote, 'gh-pages');
} finally {
  rmSync(site, { recursive: true, force: true, maxRetries: 3 });
}

const github = remote.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/);
console.log(github ? `published: https://${github[1]}.github.io/${github[2]}/` : `published to gh-pages of ${remote}`);

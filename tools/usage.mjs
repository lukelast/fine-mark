#!/usr/bin/env node
// Token usage and cost of one contestant session, read from the harness's own session log.
//
//   node tools/usage.mjs <results/contestant-dir> <from-memory|from-reference> [--write] [--log <file>] [--days 7]
//
// Finds the newest session whose opening message asks for <contestant-dir>/<test>.svg, looking in
// the Claude Code, Codex and Antigravity session stores. --log names the session log directly instead.
// It counts the test only, which is the session's first turn: the follow-up question's tokens are
// left out. --write merges `tokens` and `costUsd` into the contestant's run.json.
//
// tokens: `input` is uncached prompt tokens, `cacheRead` and `cacheWrite` are cached prompt tokens,
// `output` is every generated token, and `reasoning` is the part of `output` spent thinking.
// Antigravity logs neither cache writes nor reasoning apart: those two are null for its sessions.
// costUsd is the API list price of those tokens, not what a subscription was charged. Claude Code
// logs it; for Codex and Antigravity it is tokens times the rates in T3 Code's rate table
// (FINEMARK_RATES overrides the path). It is null when the model is not in that table, and when the
// model charges extra for cache writes that the log does not count.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { TESTS, claudeTurnOpener, fail, findSessionLog, jsonLines, parseArgs, splitAntigravityModel } from './sessions.mjs';

// --- Claude Code ---

function claudeUsage(file) {
  let costState = null;
  let turn = 0;
  const opensTurn = claudeTurnOpener();
  const messages = new Map(); // one API response spans several lines; the last line carries its final usage
  for (const entry of jsonLines(readFileSync(file, 'utf8'))) {
    if (opensTurn(entry) && ++turn > 1) break;
    if (entry.type === 'cost-state') costState = entry; // cumulative, written when a turn ends
    else if (entry.type === 'assistant' && entry.message?.usage) messages.set(entry.message.id, entry.message);
  }
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  if (costState) {
    for (const usage of Object.values(costState.modelUsage ?? {})) {
      tokens.input += usage.inputTokens ?? 0;
      tokens.cacheRead += usage.cacheReadInputTokens ?? 0;
      tokens.cacheWrite += usage.cacheCreationInputTokens ?? 0;
      tokens.output += usage.outputTokens ?? 0;
      tokens.reasoning += usage.thinkingTokens ?? 0;
    }
    return {
      harness: 'Claude Code',
      models: Object.keys(costState.modelUsage ?? {}),
      tokens,
      costUsd: costState.hasUnknownModelCost ? null : costState.totalCostUSD,
    };
  }
  if (messages.size === 0) return null;
  // No closing cost record (the session was cut short): add up the responses, and leave the cost unknown.
  for (const { usage } of messages.values()) {
    tokens.input += usage.input_tokens ?? 0;
    tokens.cacheRead += usage.cache_read_input_tokens ?? 0;
    tokens.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    tokens.output += usage.output_tokens ?? 0;
    tokens.reasoning += usage.output_tokens_details?.thinking_tokens ?? 0;
  }
  return { harness: 'Claude Code', models: [...new Set([...messages.values()].map((message) => message.model))], tokens, costUsd: null };
}

// --- Codex ---

function priceFromRates(model, tokens) {
  const file = process.env.FINEMARK_RATES ?? path.join(homedir(), '.t3', 'userdata', 'usage-model-rates.json');
  if (!model || !existsSync(file)) return null;
  const rates = JSON.parse(readFileSync(file, 'utf8')).document ?? {};
  const rate = rates[model] ?? rates[`openai/${model}`] ?? rates[`gemini/${model}`];
  if (!rate?.input_cost_per_token || !rate?.output_cost_per_token) return null;
  // A log that leaves cache writes uncounted cannot price a model that charges extra for them.
  if (tokens.cacheWrite == null && rate.cache_creation_input_token_cost) return null;
  const input = rate.input_cost_per_token;
  return (
    tokens.input * input +
    tokens.cacheRead * (rate.cache_read_input_token_cost ?? input) +
    (tokens.cacheWrite ?? 0) * (rate.cache_creation_input_token_cost ?? input) +
    tokens.output * rate.output_cost_per_token
  );
}

function codexUsage(file) {
  let total = null;
  let model = null;
  let turn = 0;
  for (const entry of jsonLines(readFileSync(file, 'utf8'))) {
    const payload = entry.payload ?? {};
    if (entry.type === 'event_msg' && payload.type === 'task_started' && ++turn > 1) break;
    if (entry.type === 'turn_context' && payload.model) model = payload.model;
    if (entry.type === 'event_msg' && payload.type === 'token_count' && payload.info?.total_token_usage) {
      total = payload.info.total_token_usage; // cumulative, so the last one is the turn's total
    }
  }
  if (!total) return null;
  // Codex counts cached tokens inside input_tokens and reasoning tokens inside output_tokens.
  const cacheRead = total.cached_input_tokens ?? 0;
  const cacheWrite = total.cache_write_input_tokens ?? 0;
  const tokens = {
    input: Math.max(0, (total.input_tokens ?? 0) - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: total.output_tokens ?? 0,
    reasoning: total.reasoning_output_tokens ?? 0,
  };
  return { harness: 'Codex', models: [model].filter(Boolean), tokens, costUsd: priceFromRates(model, tokens) };
}

// --- Antigravity ---

function antigravityUsage(file) {
  // Each model step logs its own request: uncached and cached prompt tokens apart, and every
  // generated token as output. It counts neither cache writes nor reasoning separately.
  const tokens = { input: 0, cacheRead: 0, cacheWrite: null, output: 0, reasoning: null };
  const models = new Set();
  let turn = 0;
  for (const entry of jsonLines(readFileSync(file, 'utf8'))) {
    if (entry.type === 'USER_INPUT' && ++turn > 1) break;
    if (entry.type !== 'PLANNER_RESPONSE') continue;
    models.add(splitAntigravityModel(entry.model).model);
    tokens.input += entry.input_tokens ?? 0;
    tokens.cacheRead += entry.cache_read_tokens ?? 0;
    tokens.output += entry.output_tokens ?? 0;
  }
  if (models.size === 0) return null;
  return { harness: 'Antigravity', models: [...models], tokens, costUsd: models.size === 1 ? priceFromRates([...models][0], tokens) : null };
}

// --- main ---

const { positional, options } = parseArgs(process.argv.slice(2), { write: false });
const [dirArg, test] = positional;
if (!dirArg || !TESTS.includes(test)) {
  fail('usage: node tools/usage.mjs <results/contestant-dir> <from-memory|from-reference> [--write] [--log <file>] [--days 7]');
}
const contestantDir = path.resolve(dirArg);
const log = findSessionLog(contestantDir, test, options);

const usage = claudeUsage(log) ?? codexUsage(log) ?? antigravityUsage(log);
if (!usage) fail(`no token usage found in ${log}`);
const costUsd = usage.costUsd == null ? null : Math.round(usage.costUsd * 10_000) / 10_000;
console.log(JSON.stringify({ log, harness: usage.harness, models: usage.models, tokens: usage.tokens, costUsd }, null, 2));

if (options.write) {
  const runFile = path.join(contestantDir, 'run.json');
  const run = existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) : {};
  run.tests ??= {};
  run.tests[test] = { ...run.tests[test], tokens: usage.tokens, costUsd };
  writeFileSync(runFile, `${JSON.stringify(run, null, 2)}
`);
  console.log(`wrote tokens and costUsd for ${test} to ${path.relative(process.cwd(), runFile)}`);
}

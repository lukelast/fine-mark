// Token usage and cost of one contestant session, read from the harness's own session log.
// Used by record.mjs. It counts the test only, which is the session's first turn: the follow-up
// question's tokens are left out. Every request the test made counts, and so do the requests the
// harness made to compact the context.
//
// tokens: `input` is uncached prompt tokens, `cacheRead` and `cacheWrite` are cached prompt tokens,
// `output` is every generated token, and `reasoning` is the part of `output` spent thinking.
// Antigravity logs neither cache writes nor reasoning apart: those two are null for its sessions.
// costUsd is the API list price of those tokens, not what a subscription was charged. Claude Code
// logs it; for Codex and Antigravity it is tokens times the rates in T3 Code's rate table
// (FINEMARK_RATES overrides the path). It is null when the model is not in that table, when the
// model charges extra for cache writes that the log does not count, and when one request was large
// enough for the model's higher rate: the session's totals do not say how much of them that rate covers.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { claudeTurnOpener, jsonLines, splitAntigravityModel } from './sessions.mjs';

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
    return { tokens, costUsd: costState.hasUnknownModelCost ? null : costState.totalCostUSD };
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
  return { tokens, costUsd: null };
}

// --- the rate table ---

/** The list price of a session's tokens, or null. `largestPrompt` is the prompt size of its largest request. */
function priceFromRates(model, tokens, largestPrompt) {
  const file = process.env.FINEMARK_RATES ?? path.join(homedir(), '.t3', 'userdata', 'usage-model-rates.json');
  if (!model || !existsSync(file)) return null;
  const rates = JSON.parse(readFileSync(file, 'utf8')).document ?? {};
  let rate = rates[model] ?? rates[`openai/${model}`] ?? rates[`gemini/${model}`];
  if (rate?.alias_of) rate = rates[rate.alias_of]; // a second name for a model
  if (!rate?.input_cost_per_token || !rate?.output_cost_per_token) return null;
  // A log that leaves cache writes uncounted cannot price a model that charges extra for them.
  if (tokens.cacheWrite == null && rate.cache_creation_input_token_cost) return null;
  // A model can charge a higher rate for a request above a prompt size, such as ..._above_272k_tokens.
  const tiers = Object.keys(rate).map((key) => /_above_(\d+)k_tokens$/.exec(key)?.[1]).filter(Boolean);
  if (tiers.some((thousands) => largestPrompt > thousands * 1000)) return null;
  const input = rate.input_cost_per_token;
  return (
    tokens.input * input +
    tokens.cacheRead * (rate.cache_read_input_token_cost ?? input) +
    (tokens.cacheWrite ?? 0) * (rate.cache_creation_input_token_cost ?? input) +
    tokens.output * rate.output_cost_per_token
  );
}

// --- Codex ---

function codexUsage(file) {
  let total = null;
  let model = null;
  let largestPrompt = 0;
  let turn = 0;
  for (const entry of jsonLines(readFileSync(file, 'utf8'))) {
    const payload = entry.payload ?? {};
    if (entry.type === 'event_msg' && payload.type === 'task_started' && ++turn > 1) break;
    if (entry.type === 'turn_context' && payload.model) model = payload.model;
    if (entry.type === 'event_msg' && payload.type === 'token_count' && payload.info?.total_token_usage) {
      total = payload.info.total_token_usage; // cumulative, so the last one is the turn's total
      largestPrompt = Math.max(largestPrompt, payload.info.last_token_usage?.input_tokens ?? 0);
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
  return { tokens, costUsd: priceFromRates(model, tokens, largestPrompt) };
}

// --- Antigravity ---

function antigravityUsage(file) {
  // Antigravity logs no total for the session. Each step that made a request to the model logs that
  // request: uncached and cached prompt tokens apart, and every generated token as output. It counts
  // neither cache writes nor reasoning separately. Every such step counts: each reply of the model, and
  // each summary the harness had it write to compact the context. A summary step names no model and
  // is priced as the session's.
  const tokens = { input: 0, cacheRead: 0, cacheWrite: null, output: 0, reasoning: null };
  const models = new Set();
  let largestPrompt = 0;
  let turn = 0;
  for (const entry of jsonLines(readFileSync(file, 'utf8'))) {
    if (entry.type === 'USER_INPUT' && ++turn > 1) break;
    if (entry.type === 'PLANNER_RESPONSE' && entry.model) models.add(splitAntigravityModel(entry.model).model);
    tokens.input += entry.input_tokens ?? 0;
    tokens.cacheRead += entry.cache_read_tokens ?? 0;
    tokens.output += entry.output_tokens ?? 0;
    largestPrompt = Math.max(largestPrompt, (entry.input_tokens ?? 0) + (entry.cache_read_tokens ?? 0));
  }
  if (models.size === 0) return null;
  return { tokens, costUsd: models.size === 1 ? priceFromRates([...models][0], tokens, largestPrompt) : null };
}

const READERS = { 'Claude Code': claudeUsage, Codex: codexUsage, Antigravity: antigravityUsage };

/** { tokens, costUsd } for the first turn of the session in `log`, which `harness` wrote, or null when the log counts no tokens. */
export function readUsage(log, harness) {
  const usage = READERS[harness]?.(log) ?? null;
  return usage && { ...usage, costUsd: usage.costUsd == null ? null : Math.round(usage.costUsd * 10_000) / 10_000 };
}

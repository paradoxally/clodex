// GitHub Copilot's `/models` catalog → clodex cached models.
//
// The catalog lists every model the seat can see, across three wire protocols. clodex relays only
// Anthropic Messages to Copilot, so a model is kept only when it advertises `/v1/messages` and the
// seat's policy has it `enabled`; GPT (`/responses`) and Gemini (`/chat/completions`) rows are
// left out rather than routed somewhere they would fail.
//
// The context window reported to Claude Code is the smaller of `max_context_window_tokens` and
// `max_prompt_tokens`.
//
// Prices are Copilot AI credits per `batch_size` tokens, and one credit is one US cent. The
// `default` tier is used. Some models also publish a `long_context` tier above `context_max` at a
// higher rate (Haiku 5.5: five times the price above 100,000 tokens); that tier is not modelled.
//
// Effort levels are the row's `capabilities.supports.reasoning_effort`, as listed. A row without
// that list (Haiku 4.5 uses a thinking budget instead) is stored as taking no effort, so a Claude
// id rule cannot offer levels Copilot does not.

import type { ModelRuntimeCompatibility } from '../model-runtime-compatibility.js';
import { deriveBrand } from '../models.js';
import { hasControlChars } from './server-text.js';
import type { CachedModel } from './types.js';

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** USD per million tokens, from credits per `batchSize` tokens. */
function usdPerMillion(credits: number, batchSize: number): number {
  return Number(((credits / 100) * (1_000_000 / batchSize)).toPrecision(12));
}

function parseCost(billing: unknown): CachedModel['cost'] | undefined {
  if (!isRecord(billing) || !isRecord(billing.token_prices)) return undefined;
  const prices = billing.token_prices;
  const tier = prices.default;
  if (!isRecord(tier)) return undefined;
  const batchSize = positiveInteger(prices.batch_size) ?? 1_000_000;
  const input = nonNegative(tier.input_price);
  const output = nonNegative(tier.output_price);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = nonNegative(tier.cache_price);
  const cacheWrite = nonNegative(tier.cache_write_price);
  return {
    input: usdPerMillion(input, batchSize),
    output: usdPerMillion(output, batchSize),
    ...(cacheRead !== undefined ? { cache_read: usdPerMillion(cacheRead, batchSize) } : {}),
    ...(cacheWrite !== undefined ? { cache_write: usdPerMillion(cacheWrite, batchSize) } : {}),
  };
}

function parseEffort(supports: unknown): ModelRuntimeCompatibility {
  const listed = isRecord(supports) && Array.isArray(supports.reasoning_effort)
    ? supports.reasoning_effort
    : [];
  const levels = [...new Set(listed.filter((level): level is string =>
    typeof level === 'string' && /^[a-z]+$/.test(level)))];
  if (levels.length === 0) return { supportsReasoningEffort: false };
  return { reasoningEffortMap: Object.fromEntries(levels.map(level => [level, level])) };
}

export function parseGitHubCopilotModels(body: unknown): CachedModel[] {
  const rows = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  const models: CachedModel[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id || hasControlChars(id) || seen.has(id)) continue;
    const endpoints = Array.isArray(row.supported_endpoints) ? row.supported_endpoints : [];
    if (!endpoints.includes('/v1/messages')) continue;
    if (!isRecord(row.policy) || row.policy.state !== 'enabled') continue;

    const rawName = typeof row.name === 'string' ? row.name.trim() : '';
    const name = rawName && !hasControlChars(rawName) ? rawName : id;
    const capabilities = isRecord(row.capabilities) ? row.capabilities : {};
    const limits = isRecord(capabilities.limits) ? capabilities.limits : {};
    const family = typeof capabilities.family === 'string' && !hasControlChars(capabilities.family)
      ? capabilities.family
      : id;
    // Copilot caps the prompt below the advertised window on most models (936,000 of 1,000,000;
    // 136,000 of 200,000 for Haiku 4.5). Claude Code compacts relative to the window it is told,
    // so the prompt cap is the window that keeps a long session from overrunning Copilot's limit.
    const window = positiveInteger(limits.max_context_window_tokens);
    const promptCap = positiveInteger(limits.max_prompt_tokens);
    const contextWindow = window !== undefined && promptCap !== undefined ? Math.min(window, promptCap) : window ?? promptCap;
    const maxOutputTokens = positiveInteger(limits.max_output_tokens);
    const cost = parseCost(row.billing);
    seen.add(id);
    models.push({
      id,
      name,
      upstreamModelId: id,
      family,
      brand: deriveBrand(family),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(cost !== undefined ? { cost } : {}),
      compatibility: parseEffort(capabilities.supports),
      modelFormat: 'anthropic',
      npm: '@ai-sdk/anthropic',
    });
  }
  return models;
}

// GitHub Copilot serves Claude models on its own `/v1/messages` endpoint (backed by Vertex), so a
// Copilot model rides the raw Anthropic relay rather than the SDK adapter. That endpoint is
// stricter than Anthropic's own about the request: it rejects fields and betas only Anthropic
// implements. The strips below are the set a real Claude Code 2.1.332 body needed before Copilot
// answered 200 (bisected field by field against a Copilot Business seat). Everything else in that
// body was accepted unchanged — `tool_addition` blocks, deferred tools, `context_management`,
// `output_config.effort`, adaptive thinking, the 1h cache TTL and every other beta — so this
// module removes nothing beyond the list.
//
// Claude Code grows new request fields often, and each one Copilot does not know turns every
// request into a 400. `repairGitHubCopilotRejection` reads the two rejection shapes Copilot uses
// for an unknown field or beta and resends without it once; the caller logs each repair so the
// next field shows up in the log before it is added to the fixed list. It also resends a request
// whose structured output Copilot's policy refuses, with the schema asked for in the system prompt
// instead, and remembers the model so later requests to it are sent that way from the start.
// Structured output is not stripped before a refusal, so a model Copilot does allow it for keeps it.

import { writeInferenceRequestRepairLog } from './trace-log.js';
import type { RelayAnthropicOptions } from './upstream-forward.js';

export const GITHUB_COPILOT_PROVIDER_ID = 'github-copilot';
export const GITHUB_COPILOT_PROVIDER_NAME = 'GitHub Copilot';
export const GITHUB_COPILOT_DEFAULT_BASE_URL = 'https://api.githubcopilot.com';
export const GITHUB_COPILOT_API_VERSION = '2026-06-01';

type Body = Record<string, unknown>;

function isRecord(value: unknown): value is Body {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The bare GitHub Enterprise domain a Copilot login belongs to (`acme.ghe.com`), or undefined when
 * the value is not a plain hostname. OpenCode stores it with or without a scheme.
 */
export function normalizeGitHubEnterpriseDomain(value: string | undefined): string | undefined {
  const domain = value?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return domain && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? domain : undefined;
}

/**
 * Hosts a Copilot credential may be sent to: the public API and its plan subdomains, and — only
 * for a login made against a GitHub Enterprise domain — exactly `copilot-api.<that domain>`, the
 * host OpenCode derives for it. HTTPS only. Any other `copilot-api.*` host is refused, so a
 * lookalike address in a hand-edited registry or OpenCode record cannot receive the token.
 */
export function isGitHubCopilotBaseUrl(url: string, enterpriseDomain?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'api.githubcopilot.com' || host.endsWith('.githubcopilot.com')) return true;
  const domain = normalizeGitHubEnterpriseDomain(enterpriseDomain);
  return domain !== undefined && host === `copilot-api.${domain}`;
}

/** Copilot handling follows the provider id, or a public Copilot host for a custom provider. */
export function isGitHubCopilotUpstream(upstream: { providerId?: string; baseUrl?: string }): boolean {
  if (upstream.providerId === GITHUB_COPILOT_PROVIDER_ID) return true;
  return typeof upstream.baseUrl === 'string' && isGitHubCopilotBaseUrl(upstream.baseUrl);
}

/** The base URL OpenCode derives for a Copilot login from its enterprise domain, if it has one. */
export function gitHubCopilotBaseUrlFor(enterpriseDomain: string | undefined): string {
  const domain = normalizeGitHubEnterpriseDomain(enterpriseDomain);
  return domain ? `https://copilot-api.${domain}` : GITHUB_COPILOT_DEFAULT_BASE_URL;
}

function hasImage(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(part => isRecord(part) && (
    part.type === 'image'
    || (part.type === 'tool_result' && hasImage(part.content))
  ));
}

/**
 * Copilot bills a request as a premium user turn or as an agent continuation from `x-initiator`.
 * OpenCode's rule: `user` only when the last message is a user turn carrying anything other than
 * tool results; every tool-loop continuation is `agent`. Claude Code can append `system`-role
 * messages (hook output) after the user's prompt, so those are looked past.
 */
export function gitHubCopilotInitiator(body: Body): 'user' | 'agent' {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let last: unknown;
  for (let i = messages.length - 1; i >= 0 && last === undefined; i--) {
    const message: unknown = messages[i];
    if (!isRecord(message) || message.role !== 'system') last = message;
  }
  if (!isRecord(last) || last.role !== 'user') return 'agent';
  const content = last.content;
  if (typeof content === 'string') return 'user';
  if (!Array.isArray(content)) return 'agent';
  return content.some(part => !isRecord(part) || part.type !== 'tool_result') ? 'user' : 'agent';
}

export function gitHubCopilotRequestHeaders(body: Body): Record<string, string> {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return {
    'X-GitHub-Api-Version': GITHUB_COPILOT_API_VERSION,
    'Openai-Intent': 'conversation-edits',
    'x-initiator': gitHubCopilotInitiator(body),
    ...(messages.some(message => isRecord(message) && hasImage(message.content))
      ? { 'Copilot-Vision-Request': 'true' }
      : {}),
  };
}

// `advisor-tool-*`: the advisor tool itself is removed from the body (third-party-anthropic-body.ts).
// `dangerous-tool-use-*`: auto mode's server-side classifier, which only Anthropic runs; without
// the beta Claude Code falls back to its local classifier.
const REJECTED_BETA_PREFIXES = ['advisor-tool-', 'dangerous-tool-use-'];

function withoutBetas(beta: string | undefined, drop: (name: string) => boolean): string | undefined {
  if (beta === undefined) return undefined;
  const kept = beta.split(',').map(name => name.trim()).filter(name => name && !drop(name));
  return kept.length > 0 ? kept.join(',') : undefined;
}

export function gitHubCopilotBetaHeader(beta: string | undefined): string | undefined {
  return withoutBetas(beta, name => REJECTED_BETA_PREFIXES.some(prefix => name.startsWith(prefix)));
}

// Anthropic-only request metadata: thread bookkeeping (a continuation never gets this far — proxy
// mode refuses those for any upstream that holds no threads, the endpoint server for Copilot),
// diagnostics, data-flow edges,
// server-side model fallbacks and auto mode's safeguards. Copilot rejects each one even with the
// beta that enables it.
const REJECTED_TOP_LEVEL_FIELDS = ['diagnostics', 'data_flow', 'thread', 'fallbacks', 'safeguards'];
// Tool provenance (`tool-provenance-*` beta) tags MCP tools with their owner.
const REJECTED_TOOL_FIELDS = ['ownership_metadata'];

/** A block without `cache_control.scope`, or the block itself when it has none. */
function withoutCacheScope(block: unknown): unknown {
  if (!isRecord(block)) return block;
  let next = block;
  const cacheControl = block.cache_control;
  if (isRecord(cacheControl) && 'scope' in cacheControl) {
    const { scope: _scope, ...rest } = cacheControl;
    next = { ...next, cache_control: rest };
  }
  if (block.type === 'tool_result' && Array.isArray(block.content)) {
    const content = withoutCacheScopes(block.content);
    if (content !== block.content) next = { ...next, content };
  }
  return next;
}

function withoutCacheScopes(blocks: unknown[]): unknown[] {
  let changed = false;
  const out = blocks.map(block => {
    const next = withoutCacheScope(block);
    if (next !== block) changed = true;
    return next;
  });
  return changed ? out : blocks;
}

/**
 * Returns `body` itself when it carries nothing Copilot rejects; never mutates it. With the
 * upstream's base URL, a model Copilot has already refused structured output for gets its schema
 * in the system prompt instead.
 */
export function gitHubCopilotRequestBody<T extends Body>(body: T, baseUrl?: string): T {
  let next: Body = body;
  const copy = (): Body => (next === body ? { ...body } : next);

  for (const field of REJECTED_TOP_LEVEL_FIELDS) {
    if (field in next) {
      next = copy();
      delete next[field];
    }
  }
  for (const key of ['system', 'tools'] as const) {
    const list = next[key];
    if (!Array.isArray(list)) continue;
    const cleaned = withoutCacheScopes(list);
    if (cleaned !== list) next = { ...copy(), [key]: cleaned };
  }
  if (Array.isArray(next.tools) && next.tools.some(tool => isRecord(tool) && REJECTED_TOOL_FIELDS.some(f => f in tool))) {
    next = {
      ...copy(),
      tools: next.tools.map(tool => {
        if (!isRecord(tool)) return tool;
        const kept = { ...tool };
        for (const field of REJECTED_TOOL_FIELDS) delete kept[field];
        return kept;
      }),
    };
  }
  if (Array.isArray(next.messages)) {
    let changed = false;
    const messages = next.messages.map(message => {
      if (!isRecord(message) || !Array.isArray(message.content)) return message;
      const content = withoutCacheScopes(message.content);
      if (content === message.content) return message;
      changed = true;
      return { ...message, content };
    });
    if (changed) next = { ...copy(), messages };
  }
  if (baseUrl !== undefined && refusedStructuredOutput(baseUrl, next.model)) {
    next = withSchemaInSystemPrompt({ body: next })?.body ?? next;
  }
  return next as T;
}

export interface AnthropicRelayRequest {
  body: Body;
  inboundBeta?: string;
}

export interface RepairedRelayRequest extends AnthropicRelayRequest {
  /** What was removed: a request-body path or `anthropic-beta: <names>`. Never request content. */
  removed: string;
}

function rejectionMessage(errorBody: string): string {
  try {
    const parsed = JSON.parse(errorBody) as unknown;
    if (isRecord(parsed)) {
      const error = parsed.error;
      if (isRecord(error) && typeof error.message === 'string') return error.message;
      if (typeof parsed.message === 'string') return parsed.message;
    }
  } catch {
    // Not JSON; read the raw text.
  }
  return errorBody;
}

const UNKNOWN_FIELD = /^([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*): Extra inputs are not permitted/;
const UNKNOWN_BETA = /Unexpected value\(s\) `([^`]+)` for the `anthropic-beta` header/;
const BETA_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * Remove the field a validation path names. The path is Pydantic's: list indexes are numbers, and
 * a tagged union adds the member's tag (`cache_control.ephemeral.scope` for `cache_control.scope`
 * on an `ephemeral` block), which is skipped when it matches the object's own `type`. Copilot names
 * only the first offending list entry, so the field goes from every entry of that list.
 */
function removeAtPath(node: unknown, path: string[]): boolean {
  const [segment, ...rest] = path;
  if (segment === undefined) return false;
  if (Array.isArray(node) && /^\d+$/.test(segment)) {
    let removed = false;
    for (const entry of node) removed = removeAtPath(entry, rest) || removed;
    return removed;
  }
  if (!isRecord(node)) return false;
  if (rest.length === 0) {
    if (!Object.hasOwn(node, segment)) return false;
    delete node[segment];
    return true;
  }
  if (Object.hasOwn(node, segment)) return removeAtPath(node[segment], rest);
  // A tool without `type` validates as the `custom` member.
  if (node.type === segment || (node.type === undefined && segment === 'custom')) return removeAtPath(node, rest);
  return false;
}

function withoutPath(body: Body, path: string[]): Body | null {
  const root = structuredClone(body);
  return removeAtPath(root, path) ? root : null;
}

/**
 * Copilot's Vertex project can refuse structured output for a Claude model with an organization
 * policy error naming the `structured_outputs` feature. Claude Code's own fallback for an
 * unsupported `output_config.format` does not recognize that wording, so its hook and `/goal`
 * evaluators fail outright.
 */
function refusesStructuredOutputs(message: string): boolean {
  return message.includes('allowedPartnerModelFeatures') && /\bstructured_outputs\b/.test(message);
}

// Models Copilot refused structured output for, per base URL, for the life of the process. Without
// it every hook and `/goal` check on such a model costs a refused request before the one that
// works, and spends the single resend a newly unknown field would otherwise get.
const structuredOutputRefusals = new Set<string>();

function structuredOutputKey(baseUrl: string, model: unknown): string | undefined {
  return typeof model === 'string' ? `${baseUrl}\u0000${model}` : undefined;
}

function hasOutputFormat(body: Body): boolean {
  return isRecord(body.output_config) && 'format' in body.output_config;
}

function refusedStructuredOutput(baseUrl: string, model: unknown): boolean {
  const key = structuredOutputKey(baseUrl, model);
  return key !== undefined && structuredOutputRefusals.has(key);
}

/**
 * The same request with `output_config.format` replaced by an instruction in the system prompt.
 * Claude Code parses the evaluator's reply as bare JSON (one surrounding code fence tolerated) and
 * validates the schema itself. The instruction is a new block without `cache_control`, so the
 * request's cache breakpoints stay where they were.
 */
function withSchemaInSystemPrompt(request: AnthropicRelayRequest): RepairedRelayRequest | null {
  const config = request.body.output_config;
  if (!isRecord(config) || !isRecord(config.format)) return null;
  const { format, ...keptConfig } = config;
  const system = request.body.system;
  if (system !== undefined && typeof system !== 'string' && !Array.isArray(system)) return null;
  // Without a schema there is nothing to put in the system prompt in its place.
  if (!isRecord(format.schema)) return null;

  const body: Body = { ...request.body };
  if (Object.keys(keptConfig).length > 0) body.output_config = keptConfig;
  else delete body.output_config;
  const instruction = {
    type: 'text',
    text: 'Reply with only a JSON object that matches the JSON schema below. Do not wrap it in code '
      + `fences and do not add any other text.\n\n${JSON.stringify(format.schema)}`,
  };
  const blocks = typeof system === 'string' ? (system ? [{ type: 'text', text: system }] : []) : (system ?? []);
  body.system = [...blocks, instruction];
  return {
    body,
    inboundBeta: withoutBetas(request.inboundBeta, name => name.startsWith('structured-outputs-')),
    removed: 'output_config.format',
  };
}

/**
 * The request to resend after a 400 that names one unknown field or beta, or refuses structured
 * output, or null when the rejection is anything else or names nothing the request carries. The
 * caller resends at most once, so a second rejection reaches the client as-is.
 */
export function repairGitHubCopilotRejection(
  status: number,
  errorBody: string,
  request: AnthropicRelayRequest,
): RepairedRelayRequest | null {
  if (status !== 400) return null;
  const message = rejectionMessage(errorBody);

  if (refusesStructuredOutputs(message)) return withSchemaInSystemPrompt(request);

  const beta = UNKNOWN_BETA.exec(message);
  if (beta && request.inboundBeta !== undefined) {
    const rejected = new Set(beta[1]!.split(',').map(name => name.trim()).filter(name => BETA_NAME.test(name)));
    const inboundBeta = withoutBetas(request.inboundBeta, name => rejected.has(name));
    if (rejected.size === 0 || inboundBeta === request.inboundBeta) return null;
    return { body: request.body, inboundBeta, removed: `anthropic-beta: ${[...rejected].join(',')}` };
  }

  const field = UNKNOWN_FIELD.exec(message);
  if (field) {
    const path = field[1]!;
    const body = withoutPath(request.body, path.split('.'));
    if (!body) return null;
    return { body, inboundBeta: request.inboundBeta, removed: path };
  }
  return null;
}

/**
 * Relay options for a Copilot upstream: its headers, the betas it rejects removed, and the
 * one-shot repair. Any other upstream gets `options` back unchanged.
 */
export function withGitHubCopilotRelay(
  options: RelayAnthropicOptions,
  upstream: { providerId?: string; baseUrl?: string },
  body: Body,
  onRepaired?: (removed: string, status: number) => void,
): RelayAnthropicOptions {
  if (!isGitHubCopilotUpstream(upstream)) return options;
  const baseUrl = upstream.baseUrl ?? '';
  const inboundBeta = gitHubCopilotBetaHeader(options.inboundBeta);
  return {
    ...options,
    inboundBeta: refusedStructuredOutput(baseUrl, body.model) && !hasOutputFormat(body)
      ? withoutBetas(inboundBeta, name => name.startsWith('structured-outputs-'))
      : inboundBeta,
    extraHeaders: { ...options.extraHeaders, ...gitHubCopilotRequestHeaders(body) },
    // Copilot serves Claude, which already answers these requests with empty signed thinking
    // blocks, and Claude Code sends each block back on the next turn.
    hideThinkingText: false,
    // Copilot answers with `msg_` ids but holds no threads; Claude Code must not anchor one on them.
    anchorSafeMessageIds: true,
    repairRejectedRequest: (status, errorBody, request) => {
      const repaired = repairGitHubCopilotRejection(status, errorBody, request);
      const key = repaired && refusesStructuredOutputs(rejectionMessage(errorBody))
        ? structuredOutputKey(baseUrl, request.body.model)
        : undefined;
      if (key !== undefined) structuredOutputRefusals.add(key);
      return repaired;
    },
    onRequestRepaired: onRepaired,
    rewriteErrorBody: withGitHubCopilotLoginHint,
  };
}

export const GITHUB_COPILOT_LOGIN_HINT =
  'clodex: GitHub Copilot rejected the saved login. If this keeps happening, sign in to Copilot in '
  + 'OpenCode again, then run: clodex providers auth github-copilot --from-opencode';

/**
 * A 401 that reaches the client has already been retried with any newer login OpenCode held, so
 * it says how to replace the saved one. Copilot also answers an occasional 401 that a plain retry
 * clears, hence "if this keeps happening".
 */
export function withGitHubCopilotLoginHint(status: number, body: string): string {
  if (status !== 401) return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return `${body.trimEnd()}\n${GITHUB_COPILOT_LOGIN_HINT}`;
  }
  if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
    return JSON.stringify({ ...parsed, error: { ...parsed.error, message: `${parsed.error.message} (${GITHUB_COPILOT_LOGIN_HINT})` } });
  }
  if (isRecord(parsed) && typeof parsed.message === 'string') {
    return JSON.stringify({ ...parsed, message: `${parsed.message} (${GITHUB_COPILOT_LOGIN_HINT})` });
  }
  // JSON with no message to extend: appending text would leave the client unable to parse it.
  return body;
}

/** Report a repair to the server's output and, when there is one, the inference log. */
export function logGitHubCopilotRepair(
  inferenceLogPath: string | undefined,
  entry: { requestId?: string; modelId: string; provider: string },
): (removed: string, status: number) => void {
  return (removed, statusCode) => {
    console.warn(
      `clodex: ${GITHUB_COPILOT_PROVIDER_NAME} rejected part of a Claude Code request (HTTP ${statusCode}); `
      + `resent once without ${removed}`,
    );
    if (inferenceLogPath) {
      writeInferenceRequestRepairLog(inferenceLogPath, { ...entry, route: 'passthrough', statusCode, removed });
    }
  };
}

/** The model Claude Code's own WebSearch request uses when its search setting picks Haiku. */
export const GITHUB_COPILOT_SEARCH_MODEL = 'claude-haiku-5-5';

/**
 * Whether the request declares Anthropic's server-side web search. Claude Code sends WebSearch as
 * its own request, on Claude Haiku or on the session's main model depending on a remote setting;
 * Copilot does not run the tool. Matched by prefix because Anthropic dates the type.
 */
export function carriesWebSearchTool(body: Body): boolean {
  return Array.isArray(body.tools)
    && body.tools.some(tool => isRecord(tool) && typeof tool.type === 'string' && tool.type.startsWith('web_search_'));
}

/**
 * Where no Claude login is at hand — the endpoint server, and the single-model endpoint launch —
 * a search request bound for Copilot is refused here with this message instead of reaching Copilot.
 */
export const GITHUB_COPILOT_SEARCH_UNAVAILABLE =
  'Web search is not available on a GitHub Copilot model here: Copilot does not run it, and this '
  + 'connection has no Claude login to send the search to Claude Haiku instead. Use clodex\'s proxy '
  + 'mode (the default), which does.';

export function refusesGitHubCopilotSearch(
  upstream: { providerId?: string; baseUrl?: string },
  body: Body,
): boolean {
  return isGitHubCopilotUpstream(upstream) && carriesWebSearchTool(body);
}

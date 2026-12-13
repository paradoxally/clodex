import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeGitHubEnterpriseDomain,
  GITHUB_COPILOT_LOGIN_HINT,
  withGitHubCopilotLoginHint,
  carriesWebSearchTool,
  refusesGitHubCopilotSearch,
  gitHubCopilotBaseUrlFor,
  gitHubCopilotBetaHeader,
  gitHubCopilotInitiator,
  gitHubCopilotRequestHeaders,
  isGitHubCopilotBaseUrl,
  isGitHubCopilotUpstream,
  logGitHubCopilotRepair,
  repairGitHubCopilotRejection,
  withGitHubCopilotRelay,
} from '../src/github-copilot.js';
import { anthropicBodyForUpstream } from '../src/third-party-anthropic-body.js';
import { relayAnthropicMessages } from '../src/upstream-forward.js';

const COPILOT = { providerId: 'github-copilot', baseUrl: 'https://copilot-api.example.ghe.com' };
const GO = { providerId: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go' };
const ANTHROPIC = { providerId: 'claude-code', baseUrl: 'https://api.anthropic.com' };

/** The shape of a real Claude Code 2.1.332 request, cut down to the parts Copilot cares about. */
function claudeCodeBody(): Record<string, unknown> {
  return {
    model: 'claude-haiku-5.5',
    max_tokens: 32000,
    stream: true,
    metadata: { user_id: 'u' },
    thinking: { type: 'adaptive', display: 'omitted' },
    context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
    output_config: { effort: 'xhigh' },
    thread: { type: 'create' },
    diagnostics: { previous_message_id: null },
    data_flow: { session: { type: 'claude_code_session', id: 's' }, edges: [] },
    fallbacks: [{ model: 'claude-sonnet-5' }],
    system: [
      { type: 'text', text: 'billing' },
      { type: 'text', text: 'identity' },
      { type: 'text', text: 'static prompt', cache_control: { type: 'ephemeral', ttl: '1h', scope: 'global' } },
      { type: 'text', text: 'dynamic prompt', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ],
    tools: [
      { name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { p: { type: 'string', pattern: '^[^\\0]*$' } } } },
      { name: 'Later', description: 'deferred', input_schema: { type: 'object' }, defer_loading: true, ownership_metadata: { server: 'docs' } },
      { type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5', defer_loading: true },
    ],
    messages: [
      { role: 'system', content: [{ type: 'tool_addition', tool_name: 'Later' }] },
      { role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral', scope: 'global' } }] },
    ],
  };
}

describe('isGitHubCopilotBaseUrl', () => {
  it('accepts the public API, its plan hosts, and the copilot-api host of the login\'s own enterprise domain', () => {
    for (const url of ['https://api.githubcopilot.com', 'https://api.business.githubcopilot.com/']) {
      expect(isGitHubCopilotBaseUrl(url), url).toBe(true);
    }
    expect(isGitHubCopilotBaseUrl('https://copilot-api.creditoagricola.ghe.com', 'creditoagricola.ghe.com')).toBe(true);
    expect(isGitHubCopilotBaseUrl('https://copilot-api.github.example.com/', 'https://github.example.com/')).toBe(true);
  });

  it('refuses a copilot-api host that is not exactly the enterprise domain\'s', () => {
    expect(isGitHubCopilotBaseUrl('https://copilot-api.acme.ghe.com')).toBe(false);
    expect(isGitHubCopilotBaseUrl('https://copilot-api.evil.example', 'acme.ghe.com')).toBe(false);
    expect(isGitHubCopilotBaseUrl('https://copilot-api.acme.ghe.com.evil.example', 'acme.ghe.com')).toBe(false);
    expect(isGitHubCopilotBaseUrl('https://copilot-api.acme.ghe.com:8443', 'acme.ghe.com')).toBe(false);
    expect(isGitHubCopilotBaseUrl('https://copilot-api.acme.ghe.com', 'acme.ghe.com/evil')).toBe(false);
  });

  it('refuses any other host, plain HTTP and embedded credentials', () => {
    for (const url of [
      'http://api.githubcopilot.com',
      'https://githubcopilot.com.evil.example',
      'https://evil.example/api.githubcopilot.com',
      'https://copilot-api',
      'https://api.anthropic.com',
      'https://user:pw@api.githubcopilot.com',
      'not a url',
    ]) expect(isGitHubCopilotBaseUrl(url, 'acme.ghe.com'), url).toBe(false);
  });

  it('recognizes a Copilot upstream by provider id or by public Copilot address', () => {
    expect(isGitHubCopilotUpstream({ providerId: 'github-copilot', baseUrl: 'https://x.example' })).toBe(true);
    expect(isGitHubCopilotUpstream({ providerId: 'custom', baseUrl: 'https://api.githubcopilot.com' })).toBe(true);
    expect(isGitHubCopilotUpstream({ providerId: 'custom', baseUrl: 'https://copilot-api.acme.ghe.com' })).toBe(false);
    expect(isGitHubCopilotUpstream(GO)).toBe(false);
    expect(isGitHubCopilotUpstream(ANTHROPIC)).toBe(false);
  });

  it('takes an enterprise domain only as a plain hostname', () => {
    expect(normalizeGitHubEnterpriseDomain('https://Acme.GHE.com/')).toBe('acme.ghe.com');
    expect(normalizeGitHubEnterpriseDomain('acme.ghe.com/evil')).toBeUndefined();
    expect(normalizeGitHubEnterpriseDomain('acme.ghe.com@evil.example')).toBeUndefined();
    expect(normalizeGitHubEnterpriseDomain('localhost')).toBeUndefined();
    expect(normalizeGitHubEnterpriseDomain(undefined)).toBeUndefined();
  });

  it('derives the base URL the way OpenCode does', () => {
    expect(gitHubCopilotBaseUrlFor(undefined)).toBe('https://api.githubcopilot.com');
    expect(gitHubCopilotBaseUrlFor('https://acme.ghe.com/')).toBe('https://copilot-api.acme.ghe.com');
  });
});

describe('Copilot request headers', () => {
  it('sends user only for a user turn with something besides tool results', () => {
    expect(gitHubCopilotInitiator({ messages: [{ role: 'user', content: 'hi' }] })).toBe('user');
    expect(gitHubCopilotInitiator({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })).toBe('user');
    expect(gitHubCopilotInitiator({
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }],
    })).toBe('agent');
    expect(gitHubCopilotInitiator({
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' }, { type: 'text', text: 'more' }] }],
    })).toBe('user');
    expect(gitHubCopilotInitiator({ messages: [{ role: 'assistant', content: 'prefill' }] })).toBe('agent');
    expect(gitHubCopilotInitiator({
      messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: [{ type: 'text', text: 'hook output' }] }],
    })).toBe('user');
    expect(gitHubCopilotInitiator({
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' }] },
        { role: 'system', content: [{ type: 'tool_addition', tool_name: 'Later' }] },
      ],
    })).toBe('agent');
    expect(gitHubCopilotInitiator({})).toBe('agent');
  });

  it('flags vision only when an image is present, including inside a tool result', () => {
    const text = gitHubCopilotRequestHeaders({ messages: [{ role: 'user', content: 'hi' }] });
    expect(text).toEqual({
      'X-GitHub-Api-Version': '2026-06-01',
      'Openai-Intent': 'conversation-edits',
      'x-initiator': 'user',
    });
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
    expect(gitHubCopilotRequestHeaders({ messages: [{ role: 'user', content: [image] }] })['Copilot-Vision-Request']).toBe('true');
    expect(gitHubCopilotRequestHeaders({
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [image] }] }],
    })['Copilot-Vision-Request']).toBe('true');
  });

  it('drops only the betas Copilot rejects', () => {
    expect(gitHubCopilotBetaHeader('oauth-2025-04-20,advisor-tool-2026-03-01,effort-2025-11-24,dangerous-tool-use-2026-01-01'))
      .toBe('oauth-2025-04-20,effort-2025-11-24');
    expect(gitHubCopilotBetaHeader('advisor-tool-2026-03-01')).toBeUndefined();
    expect(gitHubCopilotBetaHeader(undefined)).toBeUndefined();
  });
});

describe('anthropicBodyForUpstream on a Copilot upstream', () => {
  it('removes exactly the fields Copilot rejects and keeps everything it accepts', () => {
    const body = claudeCodeBody();
    const snapshot = structuredClone(body);
    const out = anthropicBodyForUpstream(body, COPILOT) as Record<string, any>;

    expect(body).toEqual(snapshot);
    for (const field of ['thread', 'diagnostics', 'data_flow', 'fallbacks']) expect(out).not.toHaveProperty(field);
    expect(out.tools[1]).toEqual({ name: 'Later', description: 'deferred', input_schema: { type: 'object' }, defer_loading: true });
    expect(out.system[2].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(out.system[3].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(out.messages[1].content[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(out.tools.map((tool: { name: string }) => tool.name)).toEqual(['Bash', 'Later']);

    expect(out.messages[0]).toEqual(snapshot.messages && (snapshot.messages as unknown[])[0]);
    expect(out.tools[1].defer_loading).toBe(true);
    expect(out.tools[0].input_schema.properties.p.pattern).toBe('^[^\\0]*$');
    for (const field of ['thinking', 'context_management', 'output_config', 'metadata', 'stream', 'max_tokens']) {
      expect(out[field]).toEqual(snapshot[field]);
    }
  });

  it('strips auto mode safeguards and a cache scope inside a tool result', () => {
    const out = anthropicBodyForUpstream({
      model: 'm',
      safeguards: { mode: 'auto' },
      messages: [{
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral', scope: 'global' } }] }],
      }],
    }, COPILOT) as Record<string, any>;
    expect(out).not.toHaveProperty('safeguards');
    expect(out.messages[0].content[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('returns the body itself when nothing needs removing', () => {
    const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
    expect(anthropicBodyForUpstream(body, COPILOT)).toBe(body);
  });

  it('leaves the OpenCode Go and Anthropic shapes as they were', () => {
    const go = anthropicBodyForUpstream(claudeCodeBody(), GO) as Record<string, any>;
    expect(go.messages.some((m: any) => JSON.stringify(m).includes('tool_addition'))).toBe(false);
    expect(go).toHaveProperty('diagnostics');
    expect(go.system[2].cache_control.scope).toBe('global');
    const body = claudeCodeBody();
    expect(anthropicBodyForUpstream(body, ANTHROPIC)).toBe(body);
  });
});

describe('repairGitHubCopilotRejection', () => {
  const request = () => ({ body: claudeCodeBody(), inboundBeta: 'oauth-2025-04-20,future-beta-2027-01-01' });
  const envelope = (message: string) => JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } });

  it('removes a top-level field Copilot names', () => {
    const repaired = repairGitHubCopilotRejection(400, envelope('diagnostics: Extra inputs are not permitted'), request());
    expect(repaired?.removed).toBe('diagnostics');
    expect(repaired?.body).not.toHaveProperty('diagnostics');
    expect(repaired?.inboundBeta).toBe('oauth-2025-04-20,future-beta-2027-01-01');
  });

  it('follows a validation path through list indexes and a tagged-union member', () => {
    const repaired = repairGitHubCopilotRejection(
      400,
      envelope('system.2.cache_control.ephemeral.scope: Extra inputs are not permitted'),
      request(),
    );
    expect(repaired?.removed).toBe('system.2.cache_control.ephemeral.scope');
    expect((repaired?.body.system as any[])[2].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('removes a field from every entry of the list Copilot names one entry of', () => {
    const body = {
      model: 'm',
      tools: [
        { name: 'A', input_schema: {} },
        { name: 'B', input_schema: {}, ownership_metadata: { server: 'x' } },
        { name: 'C', input_schema: {}, ownership_metadata: { server: 'y' } },
      ],
    };
    const repaired = repairGitHubCopilotRejection(400, envelope('tools.1.custom.ownership_metadata: Extra inputs are not permitted'), { body });
    expect(repaired?.removed).toBe('tools.1.custom.ownership_metadata');
    expect(repaired?.body.tools).toEqual([
      { name: 'A', input_schema: {} },
      { name: 'B', input_schema: {} },
      { name: 'C', input_schema: {} },
    ]);
    expect(body.tools[1]).toHaveProperty('ownership_metadata');
  });

  it('reads a bare message envelope too', () => {
    const repaired = repairGitHubCopilotRejection(400, JSON.stringify({ message: 'thread: Extra inputs are not permitted' }), request());
    expect(repaired?.body).not.toHaveProperty('thread');
  });

  it('removes a beta Copilot names and keeps the rest', () => {
    const repaired = repairGitHubCopilotRejection(
      400,
      envelope('Unexpected value(s) `future-beta-2027-01-01` for the `anthropic-beta` header. Please consult our documentation'),
      request(),
    );
    expect(repaired?.removed).toBe('anthropic-beta: future-beta-2027-01-01');
    expect(repaired?.inboundBeta).toBe('oauth-2025-04-20');
  });

  describe('a structured-output refusal', () => {
    const SCHEMA = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, reason: { type: 'string' }, impossible: { type: 'boolean' } },
      required: ['ok', 'reason'],
      additionalProperties: false,
    };
    // Verbatim from Copilot, answering a Claude Code 2.1.336 hook evaluator request.
    const refusal = JSON.stringify({
      error: {
        code: 400,
        message: 'Organization Policy constraint constraints/vertexai.allowedPartnerModelFeatures violated for '
          + '`projects/984370428331` attempting to use a disallowed feature structured_outputs for Partner model '
          + 'claude-opus-5-5. Please contact your organization administrator to fix this violation by adding '
          + '`publishers/anthropic/models/claude-opus-5-5:structured_outputs` to the allowed values. For more info, '
          + 'see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/control-model-access',
        status: 'FAILED_PRECONDITION',
      },
    });
    const evaluatorBody = (system: unknown, outputConfig: Record<string, unknown> = {}) => ({
      model: 'cp-opus',
      max_tokens: 200,
      ...(system === undefined ? {} : { system }),
      messages: [{ role: 'user', content: 'Condition: the sky is blue.' }],
      output_config: { ...outputConfig, format: { type: 'json_schema', schema: SCHEMA } },
    });
    const instructionOf = (system: unknown) => (system as any[]).at(-1);

    it('drops the format, keeps effort, and asks for the schema in a new system block', () => {
      const body = evaluatorBody('You are evaluating a hook.', { effort: 'high' });
      const repaired = repairGitHubCopilotRejection(400, refusal, {
        body,
        inboundBeta: 'oauth-2025-04-20,structured-outputs-2025-12-15,effort-2025-11-24',
      });
      expect(repaired?.removed).toBe('output_config.format');
      expect(repaired?.body.output_config).toEqual({ effort: 'high' });
      expect(repaired?.inboundBeta).toBe('oauth-2025-04-20,effort-2025-11-24');
      expect(repaired?.body.system).toEqual([
        { type: 'text', text: 'You are evaluating a hook.' },
        { type: 'text', text: expect.stringContaining(JSON.stringify(SCHEMA)) },
      ]);
      expect(instructionOf(repaired?.body.system).text).toMatch(/^Reply with only a JSON object .*no.*code fences/is);
      expect(body.output_config.format).toBeDefined();
      expect(body.system).toBe('You are evaluating a hook.');
    });

    it('drops output_config when the format was all it held', () => {
      const repaired = repairGitHubCopilotRejection(400, refusal, { body: evaluatorBody('s') });
      expect(repaired?.body).not.toHaveProperty('output_config');
      expect(repaired?.inboundBeta).toBeUndefined();
    });

    it('appends after a block array and leaves its cache breakpoints alone', () => {
      const system = [
        { type: 'text', text: 'billing header' },
        { type: 'text', text: 'You are evaluating a hook.', cache_control: { type: 'ephemeral', ttl: '1h' } },
      ];
      const repaired = repairGitHubCopilotRejection(400, refusal, { body: evaluatorBody(system) });
      const sent = repaired?.body.system as any[];
      expect(sent.slice(0, 2)).toEqual(system);
      expect(sent).toHaveLength(3);
      expect(sent[2]).not.toHaveProperty('cache_control');
      expect(sent[2].type).toBe('text');
    });

    it('adds the instruction as the only system block when the request had none', () => {
      const repaired = repairGitHubCopilotRejection(400, refusal, { body: evaluatorBody(undefined) });
      expect(repaired?.body.system).toEqual([{ type: 'text', text: expect.stringContaining('"required":["ok","reason"]') }]);
    });

    it('declines a format without a schema, leaving nothing to ask for', () => {
      const body = { ...evaluatorBody('s'), output_config: { format: { type: 'json_schema' } } };
      expect(repairGitHubCopilotRejection(400, refusal, { body })).toBeNull();
    });

    it('declines a refusal for a request that asked for no structured output', () => {
      expect(repairGitHubCopilotRejection(400, refusal, request())).toBeNull();
    });

    it('declines other policy refusals and other statuses', () => {
      const otherFeature = refusal.replaceAll('structured_outputs', 'web_search');
      expect(repairGitHubCopilotRejection(400, otherFeature, { body: evaluatorBody('s') })).toBeNull();
      expect(repairGitHubCopilotRejection(403, refusal, { body: evaluatorBody('s') })).toBeNull();
      const noPolicy = JSON.stringify({ error: { message: 'structured_outputs is temporarily unavailable' } });
      expect(repairGitHubCopilotRejection(400, noPolicy, { body: evaluatorBody('s') })).toBeNull();
    });
  });

  it('declines anything else', () => {
    expect(repairGitHubCopilotRejection(500, envelope('diagnostics: Extra inputs are not permitted'), request())).toBeNull();
    expect(repairGitHubCopilotRejection(400, envelope('nope.deeper: Extra inputs are not permitted'), request())).toBeNull();
    expect(repairGitHubCopilotRejection(400, envelope('Unexpected value(s) `absent-beta` for the `anthropic-beta` header'), request())).toBeNull();
    expect(repairGitHubCopilotRejection(400, envelope('messages: Field required'), request())).toBeNull();
    expect(repairGitHubCopilotRejection(400, 'not json at all', request())).toBeNull();
  });
});

describe('relayAnthropicMessages with the Copilot options', () => {
  const makeRes = () => {
    const chunks: Buffer[] = [];
    let status = 0;
    const res = {
      writeHead(code: number) { status = code; return res; },
      write(chunk: unknown) { chunks.push(Buffer.from(chunk as Buffer)); return true; },
      end(chunk?: unknown) { if (chunk) chunks.push(Buffer.from(chunk as Buffer)); },
      destroy() {},
      on() { return res; },
      once() { return res; },
      emit() { return false; },
      removeListener() { return res; },
      body: () => Buffer.concat(chunks).toString('utf8'),
      status: () => status,
    };
    return res;
  };
  const rejection = (message: string) => new Response(
    JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }),
    { status: 400, headers: { 'Content-Type': 'application/json' } },
  );
  const ok = () => new Response(
    JSON.stringify({ id: 'msg_vrtx_1', type: 'message', model: 'claude-haiku-5.5', content: [{ type: 'text', text: 'pong' }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

  afterEach(() => vi.unstubAllGlobals());

  async function relay(fetchMock: ReturnType<typeof vi.fn>, onRepaired = vi.fn()) {
    vi.stubGlobal('fetch', fetchMock);
    const res = makeRes();
    const body = { model: 'claude-haiku-5.5', newfield: 1, messages: [{ role: 'user', content: 'hi' }] };
    await relayAnthropicMessages(res as never, `${COPILOT.baseUrl}/v1/messages`, body, 'tok', false,
      withGitHubCopilotRelay({ inboundBeta: 'advisor-tool-2026-03-01,effort-2025-11-24' }, COPILOT, body, onRepaired));
    const sent = fetchMock.mock.calls.map(([, init]) => ({
      body: JSON.parse((init as RequestInit).body as string) as Record<string, unknown>,
      headers: (init as RequestInit).headers as Record<string, string>,
    }));
    return { res, sent, onRepaired };
  }

  it('sends the Copilot headers and resends once without a field Copilot rejects', async () => {
    const { res, sent, onRepaired } = await relay(vi.fn()
      .mockResolvedValueOnce(rejection('newfield: Extra inputs are not permitted'))
      .mockResolvedValueOnce(ok()));
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body).toHaveProperty('newfield');
    expect(sent[1]!.body).not.toHaveProperty('newfield');
    for (const { headers } of sent) {
      expect(headers).toMatchObject({
        Authorization: 'Bearer tok',
        'X-GitHub-Api-Version': '2026-06-01',
        'Openai-Intent': 'conversation-edits',
        'x-initiator': 'user',
        'anthropic-beta': 'effort-2025-11-24',
      });
    }
    expect(onRepaired).toHaveBeenCalledWith('newfield', 400);
    expect(res.status()).toBe(200);
    expect(res.body()).toContain('pong');
  });

  it('never resends twice: a second rejection reaches the client', async () => {
    const { res, sent } = await relay(vi.fn()
      .mockResolvedValueOnce(rejection('newfield: Extra inputs are not permitted'))
      .mockResolvedValueOnce(rejection('model: Extra inputs are not permitted'))
      .mockResolvedValue(ok()));
    expect(sent).toHaveLength(2);
    expect(res.status()).toBe(400);
    expect(res.body()).toContain('model: Extra inputs');
  });

  describe('a structured-output refusal', () => {
    const policy = (model: string) => new Response(JSON.stringify({ error: {
      code: 400,
      message: `Organization Policy constraint constraints/vertexai.allowedPartnerModelFeatures violated: disallowed feature structured_outputs for Partner model ${model}.`,
      status: 'FAILED_PRECONDITION',
    } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    // Built the way proxy.ts and router.ts build it: the body through anthropicBodyForUpstream,
    // then the relay options from that same body.
    const send = async (fetchMock: ReturnType<typeof vi.fn>, model: string, baseUrl = COPILOT.baseUrl) => {
      vi.stubGlobal('fetch', fetchMock);
      const upstream = { providerId: 'github-copilot', baseUrl };
      const res = makeRes();
      const onRepaired = vi.fn();
      const body = anthropicBodyForUpstream({
        model,
        system: 'Judge the condition.',
        messages: [{ role: 'user', content: 'hi' }],
        output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object' } } },
      } as Record<string, unknown>, upstream);
      await relayAnthropicMessages(res as never, `${baseUrl}/v1/messages`, body, 'tok', false,
        withGitHubCopilotRelay({ inboundBeta: 'structured-outputs-2025-12-15,effort-2025-11-24' }, upstream, body, onRepaired));
      const sent = fetchMock.mock.calls.map(([, init]) => ({
        body: JSON.parse((init as RequestInit).body as string) as Record<string, any>,
        headers: (init as RequestInit).headers as Record<string, string>,
      }));
      return { res, sent, onRepaired };
    };
    const expectSchemaInSystemPrompt = (sent: { body: Record<string, any>; headers: Record<string, string> }) => {
      expect(sent.body.output_config).toEqual({ effort: 'low' });
      expect(sent.body.system.at(-1).text).toContain('{"type":"object"}');
      expect(sent.headers['anthropic-beta']).toBe('effort-2025-11-24');
    };

    it('resends once with the schema in the system prompt, then sends that way from the start', async () => {
      const first = await send(vi.fn().mockResolvedValueOnce(policy('model-a')).mockResolvedValueOnce(ok()), 'model-a');
      expect(first.sent).toHaveLength(2);
      expect(first.sent[0]!.body.output_config.format).toEqual({ type: 'json_schema', schema: { type: 'object' } });
      expect(first.sent[0]!.headers['anthropic-beta']).toBe('structured-outputs-2025-12-15,effort-2025-11-24');
      expectSchemaInSystemPrompt(first.sent[1]!);
      expect(first.onRepaired).toHaveBeenCalledWith('output_config.format', 400);
      expect(first.res.status()).toBe(200);

      const later = await send(vi.fn().mockResolvedValue(ok()), 'model-a');
      expect(later.sent).toHaveLength(1);
      expectSchemaInSystemPrompt(later.sent[0]!);
      expect(later.onRepaired).not.toHaveBeenCalled();
    });

    it('remembers the refusal for that model and base URL only', async () => {
      await send(vi.fn().mockResolvedValueOnce(policy('model-b')).mockResolvedValueOnce(ok()), 'model-b');
      for (const [model, baseUrl] of [['model-c', COPILOT.baseUrl], ['model-b', 'https://api.githubcopilot.com']]) {
        const other = await send(vi.fn().mockResolvedValue(ok()), model!, baseUrl);
        expect(other.sent).toHaveLength(1);
        expect(other.sent[0]!.body.output_config.format).toBeDefined();
        expect(other.sent[0]!.headers['anthropic-beta']).toBe('structured-outputs-2025-12-15,effort-2025-11-24');
      }
    });

    it('keeps the beta for a remembered model when the body still carries its format', async () => {
      await send(vi.fn().mockResolvedValueOnce(policy('model-g')).mockResolvedValueOnce(ok()), 'model-g');
      const relayed = (body: Record<string, unknown>) => withGitHubCopilotRelay(
        { inboundBeta: 'structured-outputs-2025-12-15,effort-2025-11-24' }, COPILOT, body).inboundBeta;
      const noSchema = anthropicBodyForUpstream(
        { model: 'model-g', output_config: { format: { type: 'json_schema' } } } as Record<string, unknown>, COPILOT);
      expect(noSchema.output_config).toEqual({ format: { type: 'json_schema' } });
      expect(relayed(noSchema)).toBe('structured-outputs-2025-12-15,effort-2025-11-24');
      expect(relayed({ model: 'model-g' })).toBe('effort-2025-11-24');
    });

    it('never resends twice: a second refusal reaches the client', async () => {
      const twice = await send(vi.fn()
        .mockResolvedValueOnce(policy('model-d'))
        .mockResolvedValueOnce(policy('model-d-again'))
        .mockResolvedValue(ok()), 'model-d');
      expect(twice.sent).toHaveLength(2);
      expect(twice.res.status()).toBe(400);
      expect(twice.res.body()).toContain('model-d-again');
    });

    it('remembers nothing for a field repair, even one that removes the format', async () => {
      for (const [message, model] of [
        ['output_config.effort: Extra inputs are not permitted', 'model-e'],
        ['output_config.format: Extra inputs are not permitted', 'model-f'],
      ]) {
        const field = await send(vi.fn().mockResolvedValueOnce(rejection(message!)).mockResolvedValueOnce(ok()), model!);
        expect(field.sent).toHaveLength(2);
        const later = await send(vi.fn().mockResolvedValue(ok()), model!);
        expect(later.sent[0]!.body.output_config.format).toBeDefined();
      }
    });
  });

  it('relays an unrepairable rejection untouched after one call', async () => {
    const { res, sent, onRepaired } = await relay(vi.fn().mockResolvedValueOnce(rejection('messages: Field required')));
    expect(sent).toHaveLength(1);
    expect(onRepaired).not.toHaveBeenCalled();
    expect(res.status()).toBe(400);
    expect(res.body()).toContain('messages: Field required');
  });

  it('keeps thinking blocks on Copilot and changes nothing for other upstreams', () => {
    const base = { inboundBeta: 'advisor-tool-2026-03-01', hideThinkingText: true };
    expect(withGitHubCopilotRelay(base, COPILOT, {}).hideThinkingText).toBe(false);
    expect(withGitHubCopilotRelay(base, GO, {})).toBe(base);
    expect(withGitHubCopilotRelay(base, ANTHROPIC, {})).toBe(base);
  });

  it('logs each repair to the inference log without request content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-copilot-log-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const path = join(dir, 'inference.jsonl');
      logGitHubCopilotRepair(path, { requestId: 'r1', modelId: 'cp-haiku', provider: 'github-copilot' })('system.2.cache_control.ephemeral.scope', 400);
      const entry = JSON.parse(readFileSync(path, 'utf8').trim()) as Record<string, unknown>;
      expect(entry).toMatchObject({
        event: 'upstream_request_repaired',
        requestId: 'r1',
        modelId: 'cp-haiku',
        provider: 'github-copilot',
        statusCode: 400,
        removed: 'system.2.cache_control.ephemeral.scope',
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('system.2.cache_control.ephemeral.scope'));
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('carriesWebSearchTool', () => {
  it('recognizes any dated web search server tool and nothing else', () => {
    expect(carriesWebSearchTool({ tools: [{ type: 'web_search_20250305', name: 'web_search' }] })).toBe(true);
    expect(carriesWebSearchTool({ tools: [{ name: 'Bash' }, { type: 'web_search_20270101', name: 'web_search' }] })).toBe(true);
    expect(carriesWebSearchTool({ tools: [{ name: 'web_search', input_schema: {} }] })).toBe(false);
    expect(carriesWebSearchTool({ tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] })).toBe(false);
    expect(carriesWebSearchTool({ messages: [] })).toBe(false);
  });

  it('refuses a search only on a Copilot upstream', () => {
    const search = { tools: [{ type: 'web_search_20250305', name: 'web_search' }] };
    expect(refusesGitHubCopilotSearch(COPILOT, search)).toBe(true);
    expect(refusesGitHubCopilotSearch(GO, search)).toBe(false);
    expect(refusesGitHubCopilotSearch(ANTHROPIC, search)).toBe(false);
    expect(refusesGitHubCopilotSearch(COPILOT, { tools: [] })).toBe(false);
  });
});

describe('withGitHubCopilotLoginHint', () => {
  it('tells the user how to replace a rejected login, on a 401 only', () => {
    const body = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'token authentication failed' } });
    const hinted = JSON.parse(withGitHubCopilotLoginHint(401, body)) as { error: { type: string; message: string } };
    expect(hinted.error.type).toBe('authentication_error');
    expect(hinted.error.message).toBe(`token authentication failed (${GITHUB_COPILOT_LOGIN_HINT})`);
    expect(JSON.parse(withGitHubCopilotLoginHint(401, '{"message":"Bad credentials"}')).message).toContain('--from-opencode');
    expect(withGitHubCopilotLoginHint(401, 'unauthorized')).toBe(`unauthorized\n${GITHUB_COPILOT_LOGIN_HINT}`);
    for (const json of ['{"error":{"code":"unauthorized"}}', '{"error":"unauthorized"}', '["unauthorized"]', '"unauthorized"']) {
      expect(withGitHubCopilotLoginHint(401, json), json).toBe(json);
    }
    expect(withGitHubCopilotLoginHint(400, body)).toBe(body);
    expect(withGitHubCopilotLoginHint(429, body)).toBe(body);
  });
});

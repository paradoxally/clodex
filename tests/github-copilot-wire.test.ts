import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy.js';
import { startServer, type ServerHandle } from '../src/server/router.js';
import { createGatewayModelCatalog } from '../src/server/models.js';
import { localModelToRoute } from '../src/catalog.js';

const BASE = 'https://copilot-api.acme.ghe.com';
const BETA = 'oauth-2025-04-20,advisor-tool-2026-03-01';
const NEW_BETA = `${BETA},future-beta-2027-01-01`;

interface Sent { url: string; body: Record<string, any>; headers: Record<string, string> }

/** A Copilot that knows neither `newfield` nor `future-beta-2027-01-01`, and answers 200 otherwise. */
function fakeCopilot(): Sent[] {
  const sent: Sent[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    const headers = init?.headers as Record<string, string>;
    sent.push({ url, body, headers });
    const reject = (message: string) => new Response(
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
    if ('newfield' in body) return reject('newfield: Extra inputs are not permitted');
    if (headers['anthropic-beta']?.includes('future-beta-2027-01-01')) {
      return reject('Unexpected value(s) `future-beta-2027-01-01` for the `anthropic-beta` header. Please consult our documentation');
    }
    const reply = url.endsWith('/count_tokens')
      ? { input_tokens: 9 }
      : { id: 'msg_vrtx_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } };
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  return sent;
}

function claudeCodeBody(model: string, newField = false): Record<string, unknown> {
  return {
    model,
    max_tokens: 100,
    ...(newField ? { newfield: true } : {}),
    thread: { type: 'create' },
    diagnostics: { previous_message_id: null },
    data_flow: { edges: [] },
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h', scope: 'global' } }],
    tools: [{ type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5' }],
    messages: [
      { role: 'system', content: [{ type: 'tool_addition', tool_name: 'Later' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'done' }] },
    ],
  };
}

/** Each case is one client request: the rejected first call, then the repaired one. */
const CASES = [
  { newField: true, beta: BETA, removed: 'newfield' },
  { newField: false, beta: NEW_BETA, removed: 'anthropic-beta: future-beta-2027-01-01' },
];

function expectRepairedPair(calls: Sent[]): void {
  expect(calls).toHaveLength(2);
  const last = calls[1]!;
  expect(last.body.model).toBe('claude-haiku-5.5');
  expect(last.body).not.toHaveProperty('newfield');
  for (const field of ['thread', 'diagnostics', 'data_flow']) expect(last.body).not.toHaveProperty(field);
  expect(last.body.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  expect(last.body.tools).toEqual([]);
  expect(last.body.messages[0].content[0].type).toBe('tool_addition');
  expect(last.headers).toMatchObject({
    Authorization: 'Bearer copilot-token',
    'X-GitHub-Api-Version': '2026-06-01',
    'Openai-Intent': 'conversation-edits',
    'x-initiator': 'agent',
    'anthropic-beta': 'oauth-2025-04-20',
  });
}

describe('GitHub Copilot through proxy mode', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'clodex-copilot-wire-')); });
  afterEach(() => { vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

  const route: ProxyRoute = {
    aliasId: 'clodex:github-copilot:claude-haiku-5.5',
    realModelId: 'claude-haiku-5.5',
    displayName: 'Claude Haiku 5.5',
    upstreamUrl: BASE,
    apiKey: 'copilot-token',
    modelFormat: 'anthropic',
    providerId: 'github-copilot',
  };

  function post(port: number, token: string, path: string, body: unknown, beta: string): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1', port, path, method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': beta,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  it('sends Copilot its headers and a body it accepts, repairing unknown fields and betas', async () => {
    const sent = fakeCopilot();
    const logPath = join(dir, 'inference.jsonl');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handle = await startProxyCatalog([route], route.aliasId, false, logPath);
    try {
      for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
        for (const { newField, beta } of CASES) {
          const before = sent.length;
          const response = await post(handle.port, handle.token, path, claudeCodeBody(route.aliasId, newField), beta);
          expect(response.status).toBe(200);
          if (path === '/v1/messages') expect(JSON.parse(response.text).content[0].text).toBe('ok');
          expect(sent.slice(before).every(call => call.url === `${BASE}${path}`)).toBe(true);
          expectRepairedPair(sent.slice(before));
        }
      }
      const repairs = readFileSync(logPath, 'utf8').trim().split('\n')
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(entry => entry.event === 'upstream_request_repaired');
      expect(repairs.map(entry => entry.removed)).toEqual([...CASES, ...CASES].map(c => c.removed));
      expect(repairs.every(entry => entry.provider === 'github-copilot' && entry.modelId === route.aliasId)).toBe(true);
    } finally {
      warn.mockRestore();
      handle.close();
    }
  });
});

describe('GitHub Copilot through the endpoint server', () => {
  const handles: ServerHandle[] = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(handles.splice(0).map(handle => handle.close()));
  });

  it('applies the same Copilot request rules on /anthropic', async () => {
    const sent = fakeCopilot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      apiKey: 'server-key',
      serverPassword: null,
      catalog: createGatewayModelCatalog([{
        id: 'claude-haiku-5.5',
        name: 'Claude Haiku 5.5',
        isFree: false,
        brand: 'Anthropic',
        providerId: 'github-copilot',
        sourceBackend: 'github-copilot',
        modelFormat: 'anthropic',
        upstreamModelId: 'claude-haiku-5.5',
        baseUrl: BASE,
        apiKey: 'copilot-token',
      }]),
    });
    handles.push(handle);
    try {
      for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
        for (const { newField, beta } of CASES) {
          const before = sent.length;
          const response = await fetch(`${handle.url}/anthropic${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'anthropic-beta': beta },
            body: JSON.stringify(claudeCodeBody('claude-haiku-5.5', newField)),
          });
          await response.text();
          expect(response.status).toBe(200);
          expect(sent.slice(before).every(call => call.url === `${BASE}${path}`)).toBe(true);
          expectRepairedPair(sent.slice(before));
        }
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe('GitHub Copilot web search without a Claude login', () => {
  let dir: string;
  const handles: ServerHandle[] = [];
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'clodex-copilot-search-')); });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(handles.splice(0).map(handle => handle.close()));
    rmSync(dir, { recursive: true, force: true });
  });

  const search = (model: string) => ({
    model,
    max_tokens: 100,
    messages: [{ role: 'user', content: 'node version' }],
    tools: [{ type: 'web_search_20250305', name: 'web_search' }],
  });
  const refusals = (logPath: string) => readFileSync(logPath, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(entry => entry.event === 'web_search_refused');

  it('is refused by the endpoint server with a reason, without spending a Copilot call', async () => {
    const sent = fakeCopilot();
    const logPath = join(dir, 'inference.jsonl');
    const handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      apiKey: 'server-key',
      serverPassword: null,
      inferenceLogPath: logPath,
      catalog: createGatewayModelCatalog([{
        id: 'claude-haiku-5.5',
        name: 'Claude Haiku 5.5',
        isFree: false,
        brand: 'Anthropic',
        providerId: 'github-copilot',
        sourceBackend: 'github-copilot',
        modelFormat: 'anthropic',
        upstreamModelId: 'claude-haiku-5.5',
        baseUrl: BASE,
        apiKey: 'copilot-token',
      }]),
    });
    handles.push(handle);
    const response = await fetch(`${handle.url}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(search('claude-haiku-5.5')),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Web search is not available on a GitHub Copilot model');
    expect(sent).toEqual([]);
    expect(refusals(logPath)).toEqual([expect.objectContaining({ modelId: 'claude-haiku-5.5', provider: 'github-copilot' })]);
  });

  it('is refused by the relay a single-model launch uses, and other requests still pass', async () => {
    const sent = fakeCopilot();
    const logPath = join(dir, 'inference.jsonl');
    const route: ProxyRoute = {
      aliasId: 'clodex:github-copilot:claude-haiku-5.5',
      realModelId: 'claude-haiku-5.5',
      displayName: 'Claude Haiku 5.5',
      upstreamUrl: BASE,
      apiKey: 'copilot-token',
      modelFormat: 'anthropic',
      providerId: 'github-copilot',
    };
    const handle = await startProxyCatalog([route], route.aliasId, false, logPath);
    const post = (body: unknown) => fetch(`http://127.0.0.1:${handle.port}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}` },
      body: JSON.stringify(body),
    });
    try {
      const refused = await post(search(route.aliasId));
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain('Use clodex');
      expect(sent).toEqual([]);
      const plain = await post({ model: route.aliasId, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
      await plain.text();
      expect(plain.status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(refusals(logPath)).toEqual([expect.objectContaining({ modelId: route.aliasId, provider: 'github-copilot' })]);
    } finally {
      handle.close();
    }
  });
});

describe('GitHub Copilot thread continuations on the endpoint server', () => {
  const handles: ServerHandle[] = [];
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(handles.splice(0).map(handle => handle.close()));
  });

  it('refuses a continuation and hides Copilot message ids Claude Code would anchor on', async () => {
    const sent = fakeCopilot();
    const handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      apiKey: 'server-key',
      serverPassword: null,
      catalog: createGatewayModelCatalog([{
        id: 'claude-haiku-5.5',
        name: 'Claude Haiku 5.5',
        isFree: false,
        brand: 'Anthropic',
        providerId: 'github-copilot',
        sourceBackend: 'github-copilot',
        modelFormat: 'anthropic',
        upstreamModelId: 'claude-haiku-5.5',
        baseUrl: BASE,
        apiKey: 'copilot-token',
      }]),
    });
    handles.push(handle);
    const post = (body: unknown) => fetch(`${handle.url}/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const continued = await post({
      model: 'claude-haiku-5.5',
      max_tokens: 10,
      thread: { type: 'continue', previous_message_id: 'msg_x' },
      messages: [{ role: 'user', content: 'next' }],
    });
    expect(continued.status).toBe(400);
    expect(await continued.text()).toContain('thread_unsupported_request');
    expect(sent).toEqual([]);

    const fresh = await post({ model: 'claude-haiku-5.5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
    const message = JSON.parse(await fresh.text()) as { id: string };
    expect(fresh.status).toBe(200);
    expect(message.id.startsWith('msg_')).toBe(false);
  });
});

describe('a stale Copilot login', () => {
  let dir: string;
  let previousXdg: string | undefined;
  const handles: ServerHandle[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clodex-copilot-stale-'));
    previousXdg = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dir;
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(handles.splice(0).map(handle => handle.close()));
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  function openCodeHolds(token: string): void {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    mkdirSync(join(dir, 'opencode'), { recursive: true });
    const db = new DatabaseSync(join(dir, 'opencode', 'opencode.db'));
    db.exec(`CREATE TABLE IF NOT EXISTS credential (id text PRIMARY KEY, integration_id text, label text NOT NULL,
      value text NOT NULL, connector_id text, method_id text, active integer,
      time_created integer NOT NULL, time_updated integer NOT NULL); DELETE FROM credential`);
    db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, 1, 0, 0)')
      .run('c', 'github-copilot', 'l', JSON.stringify({ refresh: token, metadata: { enterpriseUrl: 'acme.ghe.com', apiEndpoint: BASE } }));
    db.close();
  }

  /** A Copilot that accepts only `copilot-new`. */
  function copilotAccepting(): string[] {
    const tokens: string[] = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
      const token = ((init?.headers as Record<string, string>).Authorization ?? '').replace('Bearer ', '');
      tokens.push(token);
      if (token !== 'copilot-new') {
        return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'token authentication failed' } }), { status: 401 });
      }
      return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5.5', content: [] }), { status: 200 });
    }));
    return tokens;
  }

  const provider = () => ({
    id: 'github-copilot',
    name: 'GitHub Copilot',
    apiKey: 'copilot-old',
    authRef: 'env:CLODEX_TEST_COPILOT_TOKEN',
    authType: 'api' as const,
    models: [{
      id: 'claude-haiku-5.5',
      name: 'Claude Haiku 5.5',
      family: 'claude-haiku-5.5',
      brand: 'Anthropic',
      modelFormat: 'anthropic' as const,
      upstreamModelId: 'claude-haiku-5.5',
      baseUrl: BASE,
    }],
  });
  const body = { model: 'clodex:github-copilot:claude-haiku-5.5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] };

  it('picks up OpenCode\'s newer login in proxy mode and keeps using it', async () => {
    openCodeHolds('copilot-new');
    const tokens = copilotAccepting();
    const lp = provider();
    const route = localModelToRoute(lp, lp.models[0]!)!;
    const handle = await startProxyCatalog([route], route.aliasId, false);
    const post = () => fetch(`http://127.0.0.1:${handle.port}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}` },
      body: JSON.stringify({ ...body, model: route.aliasId }),
    });
    try {
      const first = await post();
      await first.text();
      expect(first.status).toBe(200);
      const second = await post();
      await second.text();
      expect(second.status).toBe(200);
      expect(tokens).toEqual(['copilot-old', 'copilot-new', 'copilot-new']);
    } finally {
      handle.close();
    }
  });

  async function gateway(): Promise<ServerHandle> {
    const lp = provider();
    const handle = await startServer({
      host: '127.0.0.1',
      port: 0,
      apiKey: 'server-key',
      serverPassword: null,
      catalog: createGatewayModelCatalog([{
        id: 'claude-haiku-5.5',
        name: 'Claude Haiku 5.5',
        isFree: false,
        brand: 'Anthropic',
        providerId: lp.id,
        sourceBackend: lp.id,
        modelFormat: 'anthropic',
        upstreamModelId: 'claude-haiku-5.5',
        baseUrl: BASE,
        apiKey: lp.apiKey,
        authRef: lp.authRef,
      }]),
    });
    handles.push(handle);
    return handle;
  }
  const call = async (handle: ServerHandle, path: string) => {
    const response = await fetch(`${handle.url}/anthropic${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, model: 'claude-haiku-5.5' }),
    });
    return { status: response.status, text: await response.text() };
  };

  it('answers the 401 with how to sign in again when OpenCode has nothing newer', async () => {
    openCodeHolds('copilot-old');
    const tokens = copilotAccepting();
    const response = await call(await gateway(), '/v1/messages');
    expect(response.status).toBe(401);
    expect(response.text).toContain('clodex providers auth github-copilot --from-opencode');
    expect(tokens).toEqual(['copilot-old']);
  });

  for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
    it(`picks up OpenCode's newer login on the endpoint server's ${path}`, async () => {
      openCodeHolds('copilot-new');
      const tokens = copilotAccepting();
      const handle = await gateway();
      expect((await call(handle, path)).status).toBe(200);
      expect((await call(handle, path)).status).toBe(200);
      expect(tokens).toEqual(['copilot-old', 'copilot-new', 'copilot-new']);
    });
  }
});

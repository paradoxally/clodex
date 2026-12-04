import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGitHubCopilotModels } from '../src/registry/github-copilot-models.js';
import { getPatchReasoningCapabilities } from '../src/provider-factory.js';
import { fetchTemplateModels } from '../src/registry/fetch-template-models.js';
import { getTemplateById, listSupportedTemplates } from '../src/provider-templates.js';
import {
  gitHubCopilotTokenRefresher,
  importGitHubCopilotFromOpenCode,
  refreshGitHubCopilotFromOpenCode,
  openCodeDatabasePath,
  parseOpenCodeCopilotCredential,
  readOpenCodeCopilotLogin,
} from '../src/github-copilot-opencode.js';
import { parseProvidersArgs } from '../src/providers-command.js';
import { addProviderFromTemplate } from '../src/registry/add-template.js';
import { cachedModelToLocal } from '../src/registry/materialize.js';
import type { RegistryProvider } from '../src/registry/types.js';

vi.mock('../src/registry/add-template.js', () => ({
  addProviderFromTemplate: vi.fn(async () => ({ added: true, modelCount: 5 })),
}));

const catalog = () => JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'github-copilot-models.json'), 'utf8'),
) as { data: Record<string, any>[] };

const TOKEN = 'gho_TESTTOKEN0123456789';
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

describe('parseGitHubCopilotModels', () => {
  it('keeps only enabled models served on /v1/messages', () => {
    const body = catalog();
    const sonnet5 = body.data.find(row => row.id === 'claude-sonnet-5')!;
    body.data.push({ ...structuredClone(sonnet5), id: 'claude-disabled', policy: { state: 'disabled' } });
    body.data.push({ ...structuredClone(sonnet5), id: 'claude-unconfigured', policy: undefined });
    expect(parseGitHubCopilotModels(body).map(model => model.id)).toEqual([
      'claude-haiku-5.5',
      'claude-opus-5.5',
      'claude-opus-5',
      'claude-sonnet-5.5',
      'claude-sonnet-5',
      'claude-haiku-4.5',
    ]);
  });

  it('reads the window, output limit and the default-tier price in US dollars', () => {
    const models = parseGitHubCopilotModels(catalog());
    const haiku = models.find(model => model.id === 'claude-haiku-5.5')!;
    expect(haiku).toMatchObject({
      name: 'Claude Haiku 5.5',
      upstreamModelId: 'claude-haiku-5.5',
      family: 'claude-haiku-5.5',
      contextWindow: 936_000,
      maxOutputTokens: 128_000,
      modelFormat: 'anthropic',
      npm: '@ai-sdk/anthropic',
      cost: { input: 0.11, output: 0.55, cache_read: 0.01, cache_write: 0.13 },
    });
    expect(models.find(model => model.id === 'claude-opus-5.5')!.cost)
      .toEqual({ input: 4.4, output: 22, cache_read: 0.22, cache_write: 5.5 });
    expect(models.find(model => model.id === 'claude-opus-5.5')!.contextWindow).toBe(1_000_000);
    expect(models.find(model => model.id === 'claude-haiku-4.5')!.contextWindow).toBe(136_000);
    const noCap = catalog();
    delete noCap.data.find(row => row.id === 'claude-haiku-4.5')!.capabilities.limits.max_prompt_tokens;
    expect(parseGitHubCopilotModels(noCap).find(model => model.id === 'claude-haiku-4.5')!.contextWindow).toBe(200_000);
  });

  it('scales a price quoted per a different batch size', () => {
    const body = catalog();
    const haiku = body.data.find(row => row.id === 'claude-haiku-5.5')!;
    haiku.billing.token_prices.batch_size = 1000;
    expect(parseGitHubCopilotModels(body).find(model => model.id === 'claude-haiku-5.5')!.cost!.input).toBe(110);
  });

  it('offers exactly the effort levels each catalog row lists, and none where it lists none', () => {
    const levels = Object.fromEntries(parseGitHubCopilotModels(catalog()).map(model => [
      model.id,
      getPatchReasoningCapabilities(model.npm!, model.upstreamModelId!, {
        providerId: 'github-copilot',
        compatibility: model.compatibility,
        upstreamModelId: model.upstreamModelId,
      }).levels,
    ]));
    const all = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect(levels).toEqual({
      'claude-haiku-5.5': all,
      'claude-opus-5.5': all,
      'claude-opus-5': all,
      'claude-sonnet-5.5': all,
      'claude-sonnet-5': all,
      'claude-haiku-4.5': [],
    });
  });

  it('follows a row that lists fewer levels, and drops one that stops listing any', () => {
    const body = catalog();
    body.data.find(row => row.id === 'claude-haiku-5.5')!.capabilities.supports.reasoning_effort = ['low', 'medium', 'high'];
    delete body.data.find(row => row.id === 'claude-opus-5')!.capabilities.supports.reasoning_effort;
    const models = parseGitHubCopilotModels(body);
    expect(models.find(model => model.id === 'claude-haiku-5.5')!.compatibility)
      .toEqual({ reasoningEffortMap: { low: 'low', medium: 'medium', high: 'high' } });
    expect(models.find(model => model.id === 'claude-opus-5')!.compatibility)
      .toEqual({ supportsReasoningEffort: false });
    expect(getPatchReasoningCapabilities('@ai-sdk/anthropic', 'claude-opus-5', {
      compatibility: models.find(model => model.id === 'claude-opus-5')!.compatibility,
    }).levels).toEqual([]);
  });

  it('returns nothing for an answer that is not a catalog', () => {
    expect(parseGitHubCopilotModels([])).toEqual([]);
    expect(parseGitHubCopilotModels({ data: 'x' })).toEqual([]);
    expect(parseGitHubCopilotModels({ data: [{ id: 'claude\u001b[2Jx', supported_endpoints: ['/v1/messages'], policy: { state: 'enabled' } }] })).toEqual([]);
  });
});

describe('GitHub Copilot discovery', () => {
  const template = getTemplateById('github-copilot')!;

  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(catalog()), { status: 200 }))));
  afterEach(() => vi.unstubAllGlobals());

  it('lists the Claude models with a bearer token and the Copilot API version', async () => {
    const result = await fetchTemplateModels(template, TOKEN, 'https://copilot-api.acme.ghe.com', undefined, { enterpriseDomain: 'acme.ghe.com' });
    expect(result.error).toBeUndefined();
    expect(result.models).toHaveLength(6);
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe('https://copilot-api.acme.ghe.com/models');
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      'X-GitHub-Api-Version': '2026-06-01',
    });
    expect((init as RequestInit).headers).not.toHaveProperty('x-api-key');
  });

  it('never sends the token to an address that is not Copilot', async () => {
    for (const [url, enterpriseDomain] of [
      ['https://evil.example', 'acme.ghe.com'],
      ['https://copilot-api.acme.ghe.com', undefined],
      ['https://copilot-api.evil.example', 'acme.ghe.com'],
    ] as const) {
      const result = await fetchTemplateModels(template, TOKEN, url, undefined, { enterpriseDomain });
      expect(result.models).toEqual([]);
      expect(result.error).toContain('does not accept the API base URL');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('is not offered as a paste-a-key provider', () => {
    expect(listSupportedTemplates().map(t => t.id)).not.toContain('github-copilot');
  });
});

describe('OpenCode login import', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'clodex-opencode-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); vi.mocked(addProviderFromTemplate).mockClear(); });

  function writeDb(rows: Array<{ id: string; integration: string; value: string; active: number; updated: number }>): string {
    const path = join(dir, 'opencode.db');
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text NOT NULL,
      value text NOT NULL, connector_id text, method_id text, active integer,
      time_created integer NOT NULL, time_updated integer NOT NULL)`);
    const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, 0, ?)');
    for (const row of rows) insert.run(row.id, row.integration, 'l', row.value, row.active, row.updated);
    db.close();
    return path;
  }

  const credential = (token: string, metadata: Record<string, unknown>) =>
    JSON.stringify({ type: 'oauth', refresh: token, access: token, expires: 0, metadata });

  it('reads the active Copilot login and its enterprise endpoint', async () => {
    const path = writeDb([
      { id: 'a', integration: 'github-copilot', value: credential('gho_OLD', {}), active: 0, updated: 9 },
      { id: 'b', integration: 'github-copilot', value: credential(TOKEN, { enterpriseUrl: 'acme.ghe.com', apiEndpoint: 'https://copilot-api.acme.ghe.com/' }), active: 1, updated: 1 },
      { id: 'c', integration: 'mcp_x', value: credential('other', {}), active: 1, updated: 99 },
    ]);
    await expect(readOpenCodeCopilotLogin(path)).resolves.toEqual({
      token: TOKEN,
      baseUrl: 'https://copilot-api.acme.ghe.com',
      enterpriseDomain: 'acme.ghe.com',
    });
  });

  it('opens the database read-only', async () => {
    const path = writeDb([{ id: 'b', integration: 'github-copilot', value: credential(TOKEN, {}), active: 1, updated: 1 }]);
    const real = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const opened: unknown[] = [];
    const spy = vi.spyOn(process, 'getBuiltinModule').mockImplementation(((id: string) => id === 'node:sqlite'
      ? {
          DatabaseSync: class extends real.DatabaseSync {
            constructor(file: string, options?: import('node:sqlite').DatabaseSyncOptions) {
              opened.push(options);
              super(file, options);
            }
          },
        }
      : undefined) as typeof process.getBuiltinModule);
    try {
      await readOpenCodeCopilotLogin(path);
    } finally {
      spy.mockRestore();
    }
    expect(opened).toEqual([{ readOnly: true }]);
  });

  it('names the unreadable enterprise domain instead of importing for the public host', () => {
    expect(() => parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: 'acme.ghe.com:8443', apiEndpoint: 'https://api.githubcopilot.com' })))
      .toThrow('not a plain hostname');
    expect(parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: '  ' })).baseUrl).toBe('https://api.githubcopilot.com');
  });

  it('falls back to the base URL OpenCode derives', () => {
    expect(parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: 'acme.ghe.com' })).baseUrl)
      .toBe('https://copilot-api.acme.ghe.com');
    expect(parseOpenCodeCopilotCredential(credential(TOKEN, {})).baseUrl).toBe('https://api.githubcopilot.com');
  });

  it('refuses a login pointed elsewhere, or without a token, and never echoes the token', () => {
    const errors = [
      () => parseOpenCodeCopilotCredential(credential(TOKEN, { apiEndpoint: 'https://evil.example' })),
      () => parseOpenCodeCopilotCredential(credential(TOKEN, { apiEndpoint: 'https://copilot-api.acme.ghe.com' })),
      () => parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: 'acme.ghe.com:8443' })),
      () => parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: 'acme.ghe.com/path' })),
      () => parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: 'user@acme.ghe.com', apiEndpoint: 'https://api.githubcopilot.com' })),
      () => parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: 'acme.ghe.com?x=1' })),
      () => parseOpenCodeCopilotCredential(credential(TOKEN, { enterpriseUrl: 'acme.ghe.com', apiEndpoint: 'https://copilot-api.evil.example' })),
      () => parseOpenCodeCopilotCredential(credential('', {})),
      () => parseOpenCodeCopilotCredential(credential(`${TOKEN}\n`, { apiEndpoint: 'http://api.githubcopilot.com' })),
      () => parseOpenCodeCopilotCredential(`{"refresh":"${TOKEN}"`),
    ];
    for (const run of errors) {
      expect(run).toThrow();
      try { run(); } catch (err) { expect(String(err)).not.toContain(TOKEN); }
    }
  });

  it('explains a missing database or login', async () => {
    await expect(readOpenCodeCopilotLogin(join(dir, 'missing.db'))).rejects.toThrow('was not found');
    const path = writeDb([{ id: 'c', integration: 'mcp_x', value: credential('x', {}), active: 1, updated: 1 }]);
    await expect(readOpenCodeCopilotLogin(path)).rejects.toThrow('has no GitHub Copilot login');
  });

  it('saves the login as the GitHub Copilot provider, replacing an earlier import', async () => {
    const path = writeDb([{ id: 'b', integration: 'github-copilot', value: credential(TOKEN, { enterpriseUrl: 'acme.ghe.com', apiEndpoint: 'https://copilot-api.acme.ghe.com' }), active: 1, updated: 1 }]);
    const result = await importGitHubCopilotFromOpenCode(path);
    expect(result.baseUrl).toBe('https://copilot-api.acme.ghe.com');
    expect(addProviderFromTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'github-copilot' }),
      TOKEN,
      { replaceExisting: true, baseUrl: 'https://copilot-api.acme.ghe.com', enterpriseDomain: 'acme.ghe.com' },
    );
  });

  it('finds the database where OpenCode keeps it', () => {
    expect(openCodeDatabasePath({ XDG_DATA_HOME: '/x/data' })).toBe('/x/data/opencode/opencode.db');
    expect(openCodeDatabasePath({})).toMatch(/\.local\/share\/opencode\/opencode\.db$/);
  });
});

describe('providers auth --from-opencode', () => {
  it('is accepted only for GitHub Copilot, and Copilot only takes it', () => {
    expect(parseProvidersArgs(['auth', 'github-copilot', '--from-opencode'])).toMatchObject({
      subcommand: 'auth',
      removeId: 'github-copilot',
      fromOpenCode: true,
    });
    expect(parseProvidersArgs(['auth', 'openai', '--from-opencode']).error).toContain('imports a GitHub Copilot login');
    expect(parseProvidersArgs(['auth', 'github-copilot']).error).toContain('--from-opencode');
    expect(parseProvidersArgs(['auth', 'github-copilot', '--from-opencode', '--browser']).error).toContain('no other auth options');
    expect(parseProvidersArgs(['auth', 'openai'])).not.toHaveProperty('fromOpenCode');
  });
});

describe('refreshing a rejected Copilot token from OpenCode', () => {
  const target = { authRef: 'keyring:provider:github-copilot', baseUrl: 'https://copilot-api.acme.ghe.com' };
  const login = (token: string, baseUrl = target.baseUrl) => vi.fn(async () => ({ token, baseUrl }));

  it('saves and returns a newer token OpenCode holds for the same seat', async () => {
    const save = vi.fn(async () => true);
    await expect(refreshGitHubCopilotFromOpenCode(target, 'gho_OLD', { read: login('gho_NEW'), save })).resolves.toBe('gho_NEW');
    expect(save).toHaveBeenCalledWith(target.authRef, 'gho_NEW');
  });

  it('gives up when OpenCode has the same token, another seat, or nothing', async () => {
    const save = vi.fn(async () => true);
    await expect(refreshGitHubCopilotFromOpenCode(target, 'gho_OLD', { read: login('gho_OLD'), save })).resolves.toBeNull();
    await expect(refreshGitHubCopilotFromOpenCode(target, 'gho_OLD', { read: login('gho_NEW', 'https://api.githubcopilot.com'), save })).resolves.toBeNull();
    await expect(refreshGitHubCopilotFromOpenCode(target, 'gho_OLD', { read: vi.fn(async () => { throw new Error('no db'); }), save })).resolves.toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('still uses the newer token when saving it fails', async () => {
    const save = vi.fn(async () => { throw new Error('keychain locked'); });
    await expect(refreshGitHubCopilotFromOpenCode(target, 'gho_OLD', { read: login('gho_NEW'), save })).resolves.toBe('gho_NEW');
  });

  it('reads OpenCode once for rejections that arrive together', async () => {
    const read = login('gho_NEW');
    const save = vi.fn(async () => true);
    const results = await Promise.all([1, 2, 3].map(() => refreshGitHubCopilotFromOpenCode(target, 'gho_OLD', { read, save })));
    expect(results).toEqual(['gho_NEW', 'gho_NEW', 'gho_NEW']);
    expect(read).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
  });

  it('is offered only to a Copilot model with a stored credential', async () => {
    const copilot = { providerId: 'github-copilot', baseUrl: target.baseUrl, authRef: target.authRef, current: () => 'gho_NOW' };
    const refresher = gitHubCopilotTokenRefresher(copilot)!;
    await expect(refresher()).resolves.toBe('gho_NOW');
    expect(gitHubCopilotTokenRefresher({ ...copilot, authRef: undefined })).toBeUndefined();
    expect(gitHubCopilotTokenRefresher({ ...copilot, providerId: 'opencode-go', baseUrl: 'https://opencode.ai/zen/go' })).toBeUndefined();
  });
});

describe('building Copilot routes from the registry', () => {
  const model = parseGitHubCopilotModels(catalog()).find(m => m.id === 'claude-haiku-5.5')!;
  const provider = (url: string, enterpriseDomain?: string): RegistryProvider => ({
    id: 'github-copilot',
    templateId: 'github-copilot',
    name: 'GitHub Copilot',
    enabled: true,
    authRef: 'keyring:provider:github-copilot',
    authType: 'api',
    api: { npm: '@ai-sdk/anthropic', url, ...(enterpriseDomain ? { enterpriseDomain } : {}) },
    addedAt: '2026-12-04T00:00:00.000Z',
  });

  it('builds a route only for an address the stored login may reach', () => {
    expect(cachedModelToLocal({ ...model, apiUrl: 'https://copilot-api.acme.ghe.com' }, provider('https://copilot-api.acme.ghe.com', 'acme.ghe.com'))?.baseUrl)
      .toBe('https://copilot-api.acme.ghe.com');
    expect(cachedModelToLocal({ ...model, apiUrl: 'https://api.githubcopilot.com' }, provider('https://api.githubcopilot.com'))?.baseUrl)
      .toBe('https://api.githubcopilot.com');
    expect(cachedModelToLocal({ ...model, apiUrl: 'https://copilot-api.evil.example' }, provider('https://copilot-api.acme.ghe.com', 'acme.ghe.com'))).toBeNull();
    expect(cachedModelToLocal({ ...model, apiUrl: 'https://copilot-api.acme.ghe.com' }, provider('https://copilot-api.acme.ghe.com'))).toBeNull();
  });
});

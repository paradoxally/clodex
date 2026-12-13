// Keeping claude-runtime.json in step with what clodex saves: provider enable/disable, favorites,
// aliases, and the hook that ties every save to a refresh.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as p from '@clack/prompts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshClaudeRuntimeFile } from '../src/patcher.js';
import { onClodexStateSaved } from '../src/state-saved.js';
import { savePreferences } from '../src/config.js';
import { runProvidersCommand, parseProvidersArgs } from '../src/providers-command.js';
import { main } from '../src/cli.js';
import { fetchModelsDevCache } from '../src/registry/models-dev.js';
import { buildConfiguredHttpProxyOptions, loadHttpProxyRoutes } from '../src/http-proxy/index.js';

let home: string;
const previousHome = process.env.CLODEX_HOME;

function provider(id: string, enabled: boolean, models: Array<Record<string, unknown>>) {
  return {
    id,
    templateId: 'openai',
    name: id === 'openai' ? 'OpenAI' : 'Other Provider',
    enabled,
    authRef: `env:${id.toUpperCase().replace(/-/g, '_')}_KEY`,
    api: { npm: '@ai-sdk/openai' },
    modelsCache: { fetchedAt: '2026-12-01T00:00:00.000Z', models },
    addedAt: '2026-12-01T00:00:00.000Z',
  };
}

function writeState(otherEnabled = true): void {
  writeFileSync(join(home, 'providers.json'), JSON.stringify({
    schemaVersion: 1,
    providers: [
      provider('openai', true, [{ id: 'gpt-6-luna', name: 'GPT-6 Luna', contextWindow: 922_000 }]),
      provider('other', otherEnabled, [{ id: 'flash-1', name: 'Flash One', contextWindow: 500_000 }]),
    ],
  }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    favoriteModels: [
      { providerId: 'openai', modelId: 'gpt-6-luna' },
      { providerId: 'other', modelId: 'flash-1' },
    ],
    modelAliases: [
      { name: 'luna6', providerId: 'openai', modelId: 'gpt-6-luna' },
      { name: 'flash', providerId: 'other', modelId: 'flash-1' },
    ],
  }));
}

const runtimePath = () => join(home, 'claude-runtime.json');
const runtime = () => JSON.parse(readFileSync(runtimePath(), 'utf8'));
const registry = () => JSON.parse(readFileSync(join(home, 'providers.json'), 'utf8'));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-runtime-sync-'));
  mkdirSync(home, { recursive: true });
  process.env.CLODEX_HOME = home;
  for (const level of ['info', 'warn', 'error', 'success', 'step', 'message'] as const) {
    vi.spyOn(p.log, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  onClodexStateSaved(undefined);
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.CLODEX_HOME;
  else process.env.CLODEX_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('refreshClaudeRuntimeFile', () => {
  it('lists the models of enabled providers only', () => {
    writeState(false);

    refreshClaudeRuntimeFile();

    expect(runtime().claude.identities).toEqual(['luna6']);
    expect(runtime().claude.contextWindows).toEqual({ luna6: 922_000, 'clodex:openai:gpt-6-luna': 922_000 });
    expect(runtime().models).toEqual([expect.objectContaining({
      id: 'clodex:openai:gpt-6-luna',
      providerId: 'openai',
      modelId: 'gpt-6-luna',
      aliases: ['luna6'],
      name: 'GPT-6 Luna',
      provider: 'OpenAI',
      contextWindow: 922_000,
    })]);
  });

  it('writes the Claude Code settings beside it from the same list, so a disabled provider\'s rows go too', () => {
    writeState(false);

    refreshClaudeRuntimeFile();

    const settings = JSON.parse(readFileSync(join(home, 'claude-settings.json'), 'utf8'));
    expect(settings.modelPicker.options.map((row: { model: string }) => row.model)).toEqual(['luna6']);
    expect(settings.modelSettings.luna6.autoCompactWindow).toBe(922_000);
    expect(settings.modelSettings).not.toHaveProperty('flash');

    writeState(true);
    refreshClaudeRuntimeFile();
    const enabled = JSON.parse(readFileSync(join(home, 'claude-settings.json'), 'utf8'));
    expect(enabled.modelPicker.options.map((row: { model: string }) => row.model)).toEqual(['luna6', 'flash']);
  });

  it('keeps a favorite whose provider is not in the registry, as the patch always has', () => {
    writeState();
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      ...config,
      favoriteModels: [...config.favoriteModels, { providerId: 'gone', modelId: 'm' }],
    }));

    refreshClaudeRuntimeFile();

    expect(runtime().claude.identities).toEqual(['luna6', 'flash', 'clodex:gone:m']);
  });
});

describe('refreshClaudeRuntimeFile with an input it cannot read', () => {
  const inputs = [
    ['providers.json', '{"schemaVersion":1,"providers":['],
    ['providers.json', '{"schemaVersion":1,"providers":"none"}'],
    ['config.json', '{"favoriteModels":['],
    ['config.json', '[]'],
    ['models-dev-cache.json', 'not json'],
  ] as const;

  it.each(inputs)('keeps the previous file when %s reads %s', (name, content) => {
    writeState();
    refreshClaudeRuntimeFile();
    const before = readFileSync(runtimePath(), 'utf8');
    writeFileSync(join(home, name), content);

    expect(() => refreshClaudeRuntimeFile()).toThrow(
      new RegExp(`could not read .*${name.replace('.', '\\.')} .*kept the previous .*claude-runtime\\.json`),
    );
    expect(readFileSync(runtimePath(), 'utf8')).toBe(before);
  });

  it('blames config.json, not providers.json, for favorites that are not a list', () => {
    writeState();
    refreshClaudeRuntimeFile();
    const before = readFileSync(runtimePath(), 'utf8');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ favoriteModels: 'luna6' }));

    expect(() => refreshClaudeRuntimeFile()).toThrow(
      /^could not read .*config\.json \("favoriteModels" is not a list\); kept the previous /,
    );
    expect(readFileSync(runtimePath(), 'utf8')).toBe(before);
  });

  it('reports a fault in building the list as itself, not as an unreadable providers.json', () => {
    writeState();
    refreshClaudeRuntimeFile();
    const before = readFileSync(runtimePath(), 'utf8');
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...config, modelAliases: { name: 'luna6' } }));

    let message = '';
    try {
      refreshClaudeRuntimeFile();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^could not build the model list \(Saved model aliases are malformed.*\); kept the previous /);
    expect(message).not.toContain('providers.json');
    expect(readFileSync(runtimePath(), 'utf8')).toBe(before);
  });

  it('does not claim to have kept a file that never existed', () => {
    writeState();
    writeFileSync(join(home, 'providers.json'), '{"schemaVersion":1,"providers":[');

    expect(() => refreshClaudeRuntimeFile()).toThrow(/; no .*claude-runtime\.json was written$/);
    expect(existsSync(runtimePath())).toBe(false);
  });

  it('keeps the previous file when providers.json is not a readable file', () => {
    writeState();
    refreshClaudeRuntimeFile();
    const before = readFileSync(runtimePath(), 'utf8');
    rmSync(join(home, 'providers.json'));
    mkdirSync(join(home, 'providers.json'));

    expect(() => refreshClaudeRuntimeFile()).toThrow(/could not read .*providers\.json/);
    expect(readFileSync(runtimePath(), 'utf8')).toBe(before);
  });

  it('keeps the previous file, and the save still succeeds, when the hook hits one', () => {
    writeState();
    refreshClaudeRuntimeFile();
    const before = readFileSync(runtimePath(), 'utf8');
    onClodexStateSaved(refreshClaudeRuntimeFile);
    writeFileSync(join(home, 'models-dev-cache.json'), 'not json');

    expect(() => savePreferences({ modelAliases: [] })).not.toThrow();
    expect(readFileSync(runtimePath(), 'utf8')).toBe(before);
  });

  it('still writes when the optional inputs are simply absent', () => {
    writeState();
    rmSync(join(home, 'config.json'));

    refreshClaudeRuntimeFile();

    expect(runtime().claude.identities).toEqual([]);
  });
});

describe('clodex providers enable / disable', () => {
  it('parses both subcommands and refuses a missing or extra id', () => {
    expect(parseProvidersArgs(['disable', 'other'])).toEqual({ subcommand: 'disable', showHelp: false, removeId: 'other' });
    expect(parseProvidersArgs(['enable', 'other'])).toEqual({ subcommand: 'enable', showHelp: false, removeId: 'other' });
    expect(parseProvidersArgs(['disable']).error).toBe('Usage: clodex providers disable <id>');
    expect(parseProvidersArgs(['enable', 'a', 'b']).error).toBe('Usage: clodex providers enable <id>');
  });

  it('hides and restores a provider\'s models, leaving its sign-in alone', async () => {
    writeState();
    onClodexStateSaved(refreshClaudeRuntimeFile);
    refreshClaudeRuntimeFile();
    const before = registry().providers.find((entry: { id: string }) => entry.id === 'other');
    expect(runtime().claude.aliases).toEqual(['luna6', 'flash']);

    expect(await runProvidersCommand(['disable', 'other'])).toBe(0);
    expect(runtime().claude.aliases).toEqual(['luna6']);
    expect(runtime().claude.pickerOptions.map((row: { value: string }) => row.value)).toEqual(['luna6']);
    const disabled = registry().providers.find((entry: { id: string }) => entry.id === 'other');
    expect(disabled).toEqual({ ...before, enabled: false });

    expect(await runProvidersCommand(['enable', 'other'])).toBe(0);
    expect(runtime().claude.aliases).toEqual(['luna6', 'flash']);
    expect(registry().providers.find((entry: { id: string }) => entry.id === 'other')).toEqual(before);
  });

  it('reports an unknown provider and an unchanged one without writing', async () => {
    writeState();
    const saved = readFileSync(join(home, 'providers.json'), 'utf8');

    expect(await runProvidersCommand(['disable', 'missing'])).toBe(1);
    expect(await runProvidersCommand(['enable', 'other'])).toBe(0);
    expect(readFileSync(join(home, 'providers.json'), 'utf8')).toBe(saved);
  });
});

describe('routing a disabled provider\'s alias', () => {
  it('refuses it as an unavailable route instead of sending it anywhere', async () => {
    writeState(false);
    vi.stubEnv('OPENAI_KEY', 'sk-test-openai');
    vi.stubEnv('OTHER_KEY', 'sk-test-other');
    try {
      const loaded = await loadHttpProxyRoutes();
      const options = buildConfiguredHttpProxyOptions(loaded, 17645, false, join(home, 'inference.jsonl'));

      expect(loaded.routes.map(route => route.aliasId)).toEqual(['clodex:openai:gpt-6-luna']);
      expect(loaded.unavailableAliases.map(alias => alias.name)).toEqual(['flash']);
      expect(options.reservedModelIds).toContain('flash');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the state-saved hook', () => {
  it('refreshes the file after a favorites or alias save', () => {
    writeState();
    onClodexStateSaved(refreshClaudeRuntimeFile);

    savePreferences({ modelAliases: [{ name: 'moon', providerId: 'openai', modelId: 'gpt-6-luna' }] });

    expect(runtime().claude.aliases).toEqual(['moon']);
  });

  it('writes nothing when no entry point registered it', async () => {
    writeState();

    savePreferences({ modelAliases: [] });
    expect(await runProvidersCommand(['disable', 'other'])).toBe(0);

    expect(existsSync(runtimePath())).toBe(false);
  });

  it('is registered by the clodex CLI for every command', async () => {
    writeState();

    expect(await main(['providers', 'disable', 'other'])).toBe(0);

    expect(runtime().claude.aliases).toEqual(['luna6']);
  });

  it('refreshes the file after a models.dev cache update, which can change windows and effort', async () => {
    const saved = vi.fn();
    onClodexStateSaved(saved);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ openai: { id: 'openai', models: {} } }))));
    try {
      expect(await fetchModelsDevCache()).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('never fails the save that triggered it', () => {
    writeState();
    onClodexStateSaved(() => {
      throw new Error('disk full');
    });

    expect(() => savePreferences({ modelAliases: [] })).not.toThrow();
  });
});

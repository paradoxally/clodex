// The runtime model list a patched Claude Code reads at startup: the reader injected into the
// bundle, the tables clodex writes for it, and the patched sites executed against both.
//
// The patched fixture is EXECUTED in a fresh `vm` context per "process", so each case reads the
// file the way a new Claude Code session would: once, through the injected reader, with its own
// `globalThis` cache.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { CLAUDE_FIXTURE, CONTEXT_RESOLVER } from './fixtures/claude-bundle.js';
import { applyClodexPatches, type PatchScriptModelConfig } from '../src/patch-transforms.js';
import {
  CLAUDE_RUNTIME_EXPRESSION,
  CLAUDE_RUNTIME_FILE_NAME,
  CLAUDE_RUNTIME_SCHEMA_VERSION,
} from '../src/claude-runtime-reader.js';
import {
  buildClaudeRuntimeFile,
  buildClaudeRuntimeTables,
  writeClaudeRuntimeFile,
} from '../src/claude-runtime.js';

const CONFIG: PatchScriptModelConfig = {
  'clodex:openai-oauth:gpt-5.6-sol': {
    alias: 'sol',
    moreAliases: ['sol56'],
    context: 272_000,
    display: 'GPT-5.6 Sol (OpenAI (ChatGPT))',
    name: 'GPT-5.6 Sol',
    provider: 'OpenAI (ChatGPT)',
    effort: { levels: ['low', 'medium', 'high', 'xhigh'], defaultLevel: 'high' },
  },
  'clodex:opencode-go:deepseek-v4.1-flash': {
    alias: 'deepseek',
    context: 1_000_000,
    name: 'DeepSeek V4.1 Flash',
    provider: 'OpenCode Go',
    effort: { levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'medium' },
  },
  'clodex:openai:mystery': { display: 'Mystery (OpenAI)' },
};

/** Names every lookup is probed with: aliases in several spellings, ids, natives and junk. */
const PROBES = [
  'sol', 'SOL', ' sol ', 'sol[1m]', 'sol56', 'deepseek', 'deepseek[1m]',
  'clodex:openai-oauth:gpt-5.6-sol', 'clodex:openai:mystery', 'clodex:opencode-go:deepseek-v4.1-flash',
  'opus', 'sonnet', 'best', 'unknown', '', undefined, null,
];

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'clodex-runtime-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writeRuntime(content: unknown, dir = home): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, CLAUDE_RUNTIME_FILE_NAME),
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

/** A fresh "Claude Code process": its own globals, env and module evaluation. */
function newContext(env: Record<string, string | undefined> = { CLODEX_HOME: home }) {
  return vm.createContext({
    process: { env, getBuiltinModule: (name: string) => process.getBuiltinModule(name) },
  });
}

function readTables(env?: Record<string, string | undefined>) {
  return JSON.parse(JSON.stringify(vm.runInContext(CLAUDE_RUNTIME_EXPRESSION, newContext(env))));
}

const EMPTY_TABLES = {
  identities: [],
  aliases: {},
  pickerOptions: [],
  agentModelHint: '',
  contextWindows: {},
  effort: {},
  xhighEffort: {},
  maxEffort: {},
  defaultEffort: {},
};

/**
 * Evaluate a patched fixture and observe every model-carrying site. The stubs are the helpers the
 * fixture's minified functions call; each answers the way Claude Code does for a model it does
 * not know.
 */
function observe(
  source: string,
  env: Record<string, string | undefined> = { CLODEX_HOME: home },
  probes: unknown[] = PROBES,
) {
  const context = newContext(env);
  Object.assign(context, {
    z: { enum: (values: string[]) => ({ optional: () => ({ describe: (description: string) => ({ values, description }) }) }) },
    hint: () => false,
    cur: () => 'opus',
    Dlh: (options: unknown[], value: string) => options.push({ value, native: true }),
    FAc: () => undefined,
    EHi: () => false,
    Dve: 1_000_000,
    $Ac: () => 200_000,
    SNr: () => false,
    Ede: () => undefined,
    ww: () => undefined,
    lo: (id: unknown) => id,
    fromCatalog: () => [{ value: 'opus', native: true }],
    env: {},
  });
  vm.runInContext('var agentModel=z' + source, context);
  const run = <T>(code: string): T => JSON.parse(JSON.stringify(vm.runInContext(code, context) ?? null));
  return {
    enumValues: run<string[]>('agentModel.values'),
    description: run<string>('agentModel.description'),
    known: run<string[]>('KNOWN'),
    legacyPicker: run<unknown[]>('opts([],"x","haiku")'),
    catalogPicker: run<unknown[]>('mkOpts("e","n")'),
    perName: probes.map(name => {
      const arg = JSON.stringify(name ?? null);
      return {
        name,
        resolved: run(`rz(${arg})`),
        window: run(`RS(${arg},"w")`),
        effort: run(`OI(${arg})`),
        xhigh: run(`I_e(${arg})`),
        max: run(`eqe(${arg})`),
        defaultEffort: run(`ait(${arg})`),
      };
    }),
  };
}

const runtimeSource = applyClodexPatches(CLAUDE_FIXTURE, {}, { runtime: true }).content;

describe('the injected runtime reader', () => {
  it('reads the claude tables from $CLODEX_HOME', () => {
    const file = buildClaudeRuntimeFile(CONFIG);
    writeRuntime(file);

    const tables = readTables();
    expect(tables.identities).toEqual(['sol', 'sol56', 'deepseek', 'clodex:openai:mystery']);
    expect(tables.aliases).toEqual({ sol: 1, sol56: 1, deepseek: 1 });
    expect(tables.contextWindows).toEqual(file.claude.contextWindows);
    expect(tables.pickerOptions).toEqual(file.claude.pickerOptions);
  });

  it('falls back to ~/.clodex when CLODEX_HOME is unset or blank', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG), join(home, '.clodex'));

    expect(readTables({ HOME: home }).identities).toContain('sol');
    expect(readTables({ HOME: home, CLODEX_HOME: '   ' }).identities).toContain('sol');
    expect(readTables({ USERPROFILE: home }).identities).toContain('sol');
  });

  it('trims CLODEX_HOME the way clodex does', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG));
    expect(readTables({ CLODEX_HOME: `  ${home}  ` }).identities).toContain('sol');
  });

  it('reads an empty list when the file is missing', () => {
    expect(readTables()).toEqual(EMPTY_TABLES);
  });

  it('reads an empty list when the file cannot be read', () => {
    mkdirSync(join(home, CLAUDE_RUNTIME_FILE_NAME));
    expect(readTables()).toEqual(EMPTY_TABLES);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reads an empty list when the file is not readable by this user',
    () => {
      writeRuntime(buildClaudeRuntimeFile(CONFIG));
      chmodSync(join(home, CLAUDE_RUNTIME_FILE_NAME), 0o000);
      expect(readTables()).toEqual(EMPTY_TABLES);
    },
  );

  it('reads an empty list when the file is not JSON', () => {
    writeRuntime('{"schemaVersion":1,"claude":');
    expect(readTables()).toEqual(EMPTY_TABLES);
  });

  it('reads an empty list for a newer or missing schema version', () => {
    const file = buildClaudeRuntimeFile(CONFIG);
    writeRuntime({ ...file, schemaVersion: CLAUDE_RUNTIME_SCHEMA_VERSION + 1 });
    expect(readTables()).toEqual(EMPTY_TABLES);
    writeRuntime({ ...file, schemaVersion: undefined });
    expect(readTables()).toEqual(EMPTY_TABLES);
  });

  it('reads nothing from a file with any malformed table, so the sites cannot disagree', () => {
    const file = buildClaudeRuntimeFile(CONFIG);
    const corruptions: Array<Record<string, unknown>> = [
      { identities: 'sol' },
      { identities: ['sol', 7] },
      { identities: [''] },
      { aliases: [{}] },
      { pickerOptions: [{ value: 'sol', label: 'Sol' }] },
      { pickerOptions: [null] },
      { agentModelHint: 1 },
      { contextWindows: { sol: '272000' } },
      { contextWindows: { sol: 0 } },
      { contextWindows: { sol: 1.5 } },
      { contextWindows: [] },
      { effort: { sol: 'yes' } },
      { xhighEffort: null },
      { maxEffort: { sol: 1 } },
      { defaultEffort: { sol: 'ultra' } },
    ];
    for (const corruption of corruptions) {
      writeRuntime({ ...file, claude: { ...file.claude, ...corruption } });
      expect(readTables(), JSON.stringify(corruption)).toEqual(EMPTY_TABLES);
    }
    writeRuntime({ ...file, claude: null });
    expect(readTables()).toEqual(EMPTY_TABLES);
  });

  it('never throws, even where it cannot load fs at all', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG));
    const context = vm.createContext({ process: { env: { CLODEX_HOME: home } } });
    expect(JSON.parse(JSON.stringify(vm.runInContext(CLAUDE_RUNTIME_EXPRESSION, context))))
      .toEqual(EMPTY_TABLES);
    expect(JSON.parse(JSON.stringify(vm.runInContext(CLAUDE_RUNTIME_EXPRESSION, vm.createContext({})))))
      .toEqual(EMPTY_TABLES);
  });

  it('reads the file once per process', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG));
    const context = newContext();
    const first = vm.runInContext(CLAUDE_RUNTIME_EXPRESSION, context);
    writeRuntime(buildClaudeRuntimeFile({}));
    expect(vm.runInContext(CLAUDE_RUNTIME_EXPRESSION, context)).toBe(first);
    expect(readTables().identities).toEqual([]);
  });

  it('gives map lookups no inherited keys', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG));
    const context = newContext();
    expect(vm.runInContext(`${CLAUDE_RUNTIME_EXPRESSION}.contextWindows.constructor`, context)).toBeUndefined();
    expect(vm.runInContext(`${CLAUDE_RUNTIME_EXPRESSION}.aliases.toString`, context)).toBeUndefined();
  });

  it('is plain ASCII, because Bun loads Claude Code modules as Latin-1', () => {
    expect(/^[\x20-\x7e]*$/.test(CLAUDE_RUNTIME_EXPRESSION)).toBe(true);
  });
});

describe('the runtime-patched sites', () => {
  it('behave exactly as the baked patch does for the same models', () => {
    const baked = applyClodexPatches(CLAUDE_FIXTURE, CONFIG).content;
    writeRuntime(buildClaudeRuntimeFile(CONFIG));

    const fromRuntime = observe(runtimeSource);
    const fromBaked = observe(baked);

    expect(fromRuntime).toEqual(fromBaked);
    // Pin that the comparison has teeth: the models are really there, not absent on both sides.
    expect(fromRuntime.enumValues).toEqual(['sonnet', 'opus', 'haiku', 'fable', 'sol', 'sol56', 'deepseek', 'clodex:openai:mystery']);
    expect(fromRuntime.perName.find(probe => probe.name === 'SOL')).toMatchObject({
      resolved: null, window: 272_000, effort: true, xhigh: true, max: false, defaultEffort: 'high',
    });
    expect(fromRuntime.perName.find(probe => probe.name === 'deepseek')).toMatchObject({
      resolved: 'deepseek', window: 1_000_000, max: true,
    });
    expect(fromRuntime.catalogPicker).toContainEqual({
      value: 'deepseek', label: 'DeepSeek V4.1 Flash', description: 'OpenCode Go · /model deepseek',
    });
    expect(fromRuntime.description).toContain('Additional custom models: sol = GPT-5.6 Sol (OpenAI (ChatGPT)); ');
  });

  // The baked context table is a plain object literal, so it answers `constructor` with a function.
  it('treat inherited property names as unknown models', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG));
    const names = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];
    expect(observe(runtimeSource, undefined, names).perName).toEqual(observe(CLAUDE_FIXTURE, undefined, names).perName);
  });

  it('show only Claude Code\'s own models when the file is missing', () => {
    const pristine = observe(CLAUDE_FIXTURE);
    const patched = observe(runtimeSource);

    expect(patched).toEqual(pristine);
    expect(patched.enumValues).toEqual(['sonnet', 'opus', 'haiku', 'fable']);
    expect(patched.perName.find(probe => probe.name === 'sol')).toMatchObject({
      resolved: null, window: 200_000, effort: false, defaultEffort: 'high',
    });
  });

  it('pick up a changed file in the next process without a re-patch', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG));
    expect(observe(runtimeSource).enumValues).toContain('deepseek');

    const withoutGo = Object.fromEntries(
      Object.entries(CONFIG).filter(([id]) => !id.startsWith('clodex:opencode-go:')),
    );
    writeRuntime(buildClaudeRuntimeFile({
      ...withoutGo,
      'clodex:openai-oauth:gpt-5.6-sol': { ...CONFIG['clodex:openai-oauth:gpt-5.6-sol']!, context: 400_000 },
    }));
    const next = observe(runtimeSource);
    expect(next.enumValues).not.toContain('deepseek');
    expect(next.catalogPicker).not.toContainEqual(expect.objectContaining({ value: 'deepseek' }));
    expect(next.perName.find(probe => probe.name === 'deepseek')).toMatchObject({ resolved: null, window: 200_000 });
    expect(next.perName.find(probe => probe.name === 'sol')?.window).toBe(400_000);
  });

  it('are the same bytes whatever the configured models are', () => {
    expect(applyClodexPatches(CLAUDE_FIXTURE, CONFIG, { runtime: true }).content).toBe(runtimeSource);
    expect(applyClodexPatches(CLAUDE_FIXTURE, {}, { runtime: true }).content).toBe(runtimeSource);
  });

  it('apply every model-carrying site even with no models configured', () => {
    const { results } = applyClodexPatches(CLAUDE_FIXTURE, {}, { runtime: true });
    expect(results.map(result => [result.name, result.status])).toEqual([
      ['PATCH 1: Agent tool model enum', 'OK'],
      ['PATCH 3: known-alias validator list', 'OK'],
      ['PATCH 6: alias resolver switch', 'OK'],
      ['PATCH 5: model picker options', 'OK'],
      ['PATCH 11: catalog picker options', 'OK'],
      ['PATCH 4: Agent tool model description', 'OK'],
      ['PATCH 7: per-model context window', 'OK'],
      ['PATCH 8a: effort capability', 'OK'],
      ['PATCH 8b: xhigh effort capability', 'OK'],
      ['PATCH 8c: max effort capability', 'OK'],
      ['PATCH 9: default effort', 'OK'],
      ['PATCH F1: hook banner start time', 'OK'],
      ['PATCH F2: hook banner delay', 'OK'],
      ['PATCH 10: child network environment', 'OK'],
    ]);
  });

  it('skip every site on a re-run, leaving the bytes alone', () => {
    const again = applyClodexPatches(runtimeSource, {}, { runtime: true });
    expect(again.content).toBe(runtimeSource);
    expect(again.results.every(result => result.status === 'SKIP')).toBe(true);
  });
});

describe('the runtime context window on the 2.1.335 split resolver', () => {
  const WRAPPER = 'function jh(e,n,r){let g=sB(e,n,r?.context1mBeta??qft(e));return mVa(g,r?.longContextCredits)?Bx:g}';
  const ADAPTER = 'function pTn(e){return oat(e.model)?e.modelContextWindowWithoutContext1m:e.modelContextWindow}'
    + 'function Cj(e){return SFt(e)?Bx:pTn(e)}function SFt(e){return mVa(pTn(e))}';
  const source = CLAUDE_FIXTURE.replace(CONTEXT_RESOLVER, `${WRAPPER}\n${ADAPTER}`);
  const patched = applyClodexPatches(source, {}, { runtime: true }).content;

  function load() {
    const context = newContext();
    Object.assign(context, {
      sB: () => 400_000,
      qft: () => false,
      oat: () => false,
      mVa: (window: number) => window > 200_000,
      Bx: 200_000,
    });
    const lines = patched.split('\n').filter(line => line.startsWith('function jh(') || line.startsWith('function pTn('));
    expect(lines).toHaveLength(2);
    vm.runInContext(lines.join('\n'), context);
    return {
      window: (model: string) => vm.runInContext(`jh(${JSON.stringify(model)})`, context),
      clamped: (model: string, window: number) => vm.runInContext(
        `Cj(${JSON.stringify({ model, modelContextWindow: window, modelContextWindowWithoutContext1m: window })})`,
        context,
      ),
    };
  }

  it('serves the file\'s window and exempts it from the credits clamp', () => {
    writeRuntime(buildClaudeRuntimeFile(CONFIG));
    const { window, clamped } = load();

    expect(window('deepseek')).toBe(1_000_000);
    expect(clamped('deepseek', 1_000_000)).toBe(1_000_000);
    expect(window('opus')).toBe(200_000);
    expect(clamped('opus', 1_000_000)).toBe(200_000);
  });

  it('leaves every model to Claude Code when the file is missing', () => {
    const { window, clamped } = load();

    expect(window('deepseek')).toBe(200_000);
    expect(clamped('deepseek', 1_000_000)).toBe(200_000);
  });
});

describe('buildClaudeRuntimeTables', () => {
  it('drops only an unsafe alias, keeping its model reachable by id', () => {
    const tables = buildClaudeRuntimeTables({
      'clodex:a:one': { alias: 'opus' },
      'clodex:a:two': { alias: 'Two Words', moreAliases: ['two'] },
      'clodex:a:three': { alias: 'three' },
    });
    expect(tables.aliases).toEqual(['two', 'three']);
    expect(tables.identities).toEqual(['clodex:a:one', 'two', 'three']);
  });

  it('leaves out a name too long for the reader, which would refuse the whole file', () => {
    const long = 'x'.repeat(257);
    const file = buildClaudeRuntimeFile({
      [`clodex:a:${long}`]: {},
      'clodex:a:long-alias': { alias: long },
      'clodex:a:fine': { alias: 'fine' },
    });
    writeRuntime(file);

    expect(file.claude.identities).toEqual(['clodex:a:long-alias', 'fine']);
    expect(readTables().identities).toEqual(['clodex:a:long-alias', 'fine']);
  });

  it('drops a context window on a [1m] name and an effort ladder without the base levels', () => {
    const tables = buildClaudeRuntimeTables({
      'clodex:a:big[1m]': { alias: 'big', context: 500_000 },
      'clodex:a:low': { alias: 'low', effort: { levels: ['high'], defaultLevel: 'high' } },
    });
    expect(tables.contextWindows).toEqual({});
    expect(tables.effort).toMatchObject({ low: false, big: false });
    expect(tables.defaultEffort).toEqual({});
  });
});

describe('writeClaudeRuntimeFile', () => {
  it('writes the file privately and reports whether it changed', () => {
    const path = join(home, CLAUDE_RUNTIME_FILE_NAME);
    const file = buildClaudeRuntimeFile(CONFIG);

    expect(writeClaudeRuntimeFile(file, path)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(file);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(writeClaudeRuntimeFile(file, path)).toBe(false);
    expect(writeClaudeRuntimeFile(buildClaudeRuntimeFile({}), path)).toBe(true);
    expect(readdirSync(home)).toEqual([CLAUDE_RUNTIME_FILE_NAME]);
  });
});

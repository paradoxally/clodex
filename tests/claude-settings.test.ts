// The Claude Code settings clodex generates for an unpatched Claude Code: picker rows, per-model
// compaction windows and effort ladders, built from the same model list as claude-runtime.json.

import { describe, it, expect } from 'vitest';
import { buildClaudeRuntimeFile } from '../src/claude-runtime.js';
import {
  MIN_AUTO_COMPACT_WINDOW,
  NO_EFFORT_STAND_IN,
  NO_EFFORT_STAND_IN_WINDOW,
  buildClaudeCodeSettings,
} from '../src/claude-settings.js';
import type { PatchScriptModelConfig } from '../src/native-effort.js';

const FULL_LADDER = { levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'high' };
const COPILOT_LADDER = { levels: ['low', 'medium', 'high'], defaultLevel: 'high' };

function settingsFor(config: PatchScriptModelConfig, windows: Record<string, number> = {}) {
  const meta = Object.fromEntries(Object.entries(windows).map(([id, contextWindow]) => [id, { contextWindow }]));
  return buildClaudeCodeSettings(buildClaudeRuntimeFile(config, meta));
}

describe('buildClaudeCodeSettings picker rows', () => {
  it('titles each alias row with the model name and says where it comes from, as the patched picker does', () => {
    const settings = settingsFor({
      'clodex:opencode-go:glm-5.3': { alias: 'glm5.3', name: 'GLM-5.3', provider: 'OpenCode Go', effort: FULL_LADDER },
    });
    expect(settings.modelPicker).toEqual({
      options: [{ model: 'glm5.3', label: 'GLM-5.3', description: 'OpenCode Go · /model glm5.3' }],
    });
  });

  it('gives every saved alias of one model its own row', () => {
    const settings = settingsFor({
      'clodex:openai:gpt-6-luna': { alias: 'luna6', moreAliases: ['luna'], name: 'GPT-6 Luna', provider: 'OpenAI', effort: FULL_LADDER },
    });
    expect(settings.modelPicker?.options.map(row => row.model)).toEqual(['luna6', 'luna']);
  });

  it('marks a model with no effort ladder as the built-in model that has none, so its row offers no effort', () => {
    const settings = settingsFor({
      'clodex:github-copilot:claude-haiku-4.5': { alias: 'cphaiku', name: 'Claude Haiku 4.5', provider: 'GitHub Copilot', context: 144_000 },
      'clodex:github-copilot:claude-opus-5.5': { alias: 'cp-opus', name: 'Claude Opus 5.5', provider: 'GitHub Copilot', effort: COPILOT_LADDER, context: 144_000 },
    });
    const rows = settings.modelPicker!.options;
    expect(rows.find(row => row.model === 'cphaiku')?.behavesAs).toBe(NO_EFFORT_STAND_IN);
    expect(rows.find(row => row.model === 'cp-opus')).not.toHaveProperty('behavesAs');
  });

  it('keeps the slider on a model without effort whose window the stand-in would cap, or is unknown', () => {
    const settings = settingsFor({
      'clodex:x:exactly-cap': { alias: 'cap', context: NO_EFFORT_STAND_IN_WINDOW + 1 },
      'clodex:x:at-cap': { alias: 'at' },
      'clodex:opencode-go:deepseek-v4.1-flash': { alias: 'deepseek', context: 1_000_000 },
      'clodex:x:unknown': { alias: 'unknown' },
    }, { 'clodex:x:at-cap': NO_EFFORT_STAND_IN_WINDOW });
    const behaves = Object.fromEntries(settings.modelPicker!.options.map(row => [row.model, row.behavesAs]));
    expect(behaves).toEqual({ cap: undefined, at: NO_EFFORT_STAND_IN, deepseek: undefined, unknown: undefined });
  });

  it('lists no row for a model known only by its id, matching the patched picker', () => {
    const settings = settingsFor({ 'clodex:openai:gpt-6-luna': { name: 'GPT-6 Luna', provider: 'OpenAI' } }, {
      'clodex:openai:gpt-6-luna': 922_000,
    });
    expect(settings.modelPicker).toBeUndefined();
    expect(settings.modelSettings?.['clodex:openai:gpt-6-luna']).toEqual({ autoCompactWindow: 922_000 });
  });
});

describe('buildClaudeCodeSettings per-model settings', () => {
  it('sets the compaction window under every alias and the full id', () => {
    const settings = settingsFor({ 'clodex:openai:gpt-6-luna': { alias: 'luna6', moreAliases: ['luna'], context: 922_000 } });
    expect(settings.modelSettings).toEqual({
      luna6: { autoCompactWindow: 922_000 },
      luna: { autoCompactWindow: 922_000 },
      'clodex:openai:gpt-6-luna': { autoCompactWindow: 922_000 },
    });
  });

  it('states a 200k window outright, since an unpatched Claude Code assumes 1M for a model it does not know', () => {
    // The patch config omits `context` at 200k (the JS builds' own default); the model metadata keeps it.
    const settings = settingsFor({ 'clodex:x:two-hundred': { alias: 'two' } }, { 'clodex:x:two-hundred': 200_000 });
    expect(settings.modelSettings?.two).toEqual({ autoCompactWindow: 200_000 });
  });

  it('leaves out a window below the floor Claude Code accepts, and one it does not know', () => {
    const settings = settingsFor({
      'clodex:x:small': { alias: 'small', context: MIN_AUTO_COMPACT_WINDOW - 1 },
      'clodex:x:exact': { alias: 'exact', context: MIN_AUTO_COMPACT_WINDOW },
      'clodex:x:unknown': { alias: 'unknown' },
    });
    expect(settings.modelSettings).toEqual({
      exact: { autoCompactWindow: MIN_AUTO_COMPACT_WINDOW },
      'clodex:x:exact': { autoCompactWindow: MIN_AUTO_COMPACT_WINDOW },
    });
  });

  it('gives no window to a [1m] name, as the patch refuses one there', () => {
    const settings = settingsFor({ 'clodex:x:big': { alias: 'big[1m]', context: 1_000_000 } });
    expect(settings.modelSettings).toBeUndefined();
  });

  it('caps effort at the top of the model\'s own ladder and starts at its default', () => {
    const settings = settingsFor({
      'clodex:github-copilot:claude-opus-5.5': { alias: 'cp-opus', effort: COPILOT_LADDER },
      'clodex:opencode-go:glm-5.3': { alias: 'glm5.3', effort: FULL_LADDER },
    });
    expect(settings.modelSettings?.['cp-opus']).toEqual({ maxEffortLevel: 'high', effortLevel: 'high' });
    expect(settings.modelSettings?.['glm5.3']).toEqual({ maxEffortLevel: 'max', effortLevel: 'high' });
  });

  it('never sets a key that would switch off the mod\'s agent model tags', () => {
    const settings = settingsFor({ 'clodex:opencode-go:glm-5.3': { alias: 'glm5.3', context: 272_000, effort: FULL_LADDER } });
    for (const key of ['availableModels', 'deniedModels', 'modelOverrides']) expect(settings).not.toHaveProperty(key);
  });

  it('is empty for no models, so the file adds nothing to a session', () => {
    expect(settingsFor({})).toEqual({});
  });
});

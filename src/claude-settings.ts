// src/claude-settings.ts — the Claude Code settings file clodex passes with `--settings`.
//
// A Claude Code clodex has not patched (every AOT-compiled build from 2.1.339 among them) cannot read
// claude-runtime.json, but it does honor native settings that carry the same model facts: picker rows
// (`modelPicker`) and, per model, the window it compacts at and its effort ladder (`modelSettings`).
// Claude Code reads a `--settings` file once at launch and keeps that copy for the session, so the
// file is rewritten whenever the runtime file is, and the next session picks the change up.

import { getClaudeSettingsPath } from './paths.js';
import { writeFileIfChanged, type ClaudeRuntimeFile } from './claude-runtime.js';

/** Claude Code refuses a smaller `autoCompactWindow`; the gateways' context guard covers those models. */
export const MIN_AUTO_COMPACT_WINDOW = 100_000;

/**
 * The built-in model a row with no controllable effort stands in for. Claude Code offers no effort
 * for it, so the row shows "Effort not supported" and sends no effort, while the request still
 * carries the row's own model id. Measured on 2.1.346, it also switches that row's thinking to a
 * token budget (ignored on the translated path) and caps the window it compacts at to 200k for the
 * name, picked or typed, which a subagent started on it shares. Every built-in model without effort
 * caps it the same way, so a model with a larger or unknown window keeps the slider instead.
 */
export const NO_EFFORT_STAND_IN = 'claude-haiku-4-5';
export const NO_EFFORT_STAND_IN_WINDOW = 200_000;

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface ClaudeSettingsPickerRow {
  model: string;
  label: string;
  description: string;
  behavesAs?: string;
}

export interface ClaudeSettingsModel {
  autoCompactWindow?: number;
  maxEffortLevel?: string;
  effortLevel?: string;
}

/**
 * Never `availableModels`, `deniedModels` or `modelOverrides`: clodex's Claude Code mod refuses every
 * `[model: alias]` tag while any settings source sets one, since each could run the agent elsewhere.
 */
export interface ClaudeCodeSettings {
  modelPicker?: { options: ClaudeSettingsPickerRow[] };
  modelSettings?: Record<string, ClaudeSettingsModel>;
}

export function buildClaudeCodeSettings(runtime: ClaudeRuntimeFile): ClaudeCodeSettings {
  const modelByName = new Map<string, ClaudeRuntimeFile['models'][number]>();
  for (const model of runtime.models) {
    for (const name of [...model.aliases, model.id]) modelByName.set(name.trim().toLowerCase(), model);
  }

  const options: ClaudeSettingsPickerRow[] = runtime.claude.pickerOptions.map(option => {
    const model = modelByName.get(option.value.trim().toLowerCase());
    return {
      model: option.value,
      label: option.label,
      description: option.description,
      ...(model && !model.effort && model.contextWindow !== undefined
        && model.contextWindow <= NO_EFFORT_STAND_IN_WINDOW ? { behavesAs: NO_EFFORT_STAND_IN } : {}),
    };
  });

  const modelSettings: Record<string, ClaudeSettingsModel> = {};
  for (const model of runtime.models) {
    const entry: ClaudeSettingsModel = {};
    const window = model.contextWindow;
    const oneM = [model.id, ...model.aliases].some(name => /\[1m\]$/i.test(name));
    if (window !== undefined && Number.isInteger(window) && window >= MIN_AUTO_COMPACT_WINDOW && !oneM) {
      entry.autoCompactWindow = window;
    }
    if (model.effort) {
      const top = EFFORT_ORDER.filter(level => model.effort!.levels.includes(level)).at(-1);
      if (top) entry.maxEffortLevel = top;
      if (model.effort.levels.includes(model.effort.defaultLevel)) entry.effortLevel = model.effort.defaultLevel;
    }
    if (Object.keys(entry).length === 0) continue;
    for (const name of new Set([...model.aliases, model.id].map(value => value.trim().toLowerCase()))) {
      modelSettings[name] = entry;
    }
  }

  return {
    ...(options.length > 0 ? { modelPicker: { options } } : {}),
    ...(Object.keys(modelSettings).length > 0 ? { modelSettings } : {}),
  };
}

export function writeClaudeSettingsFile(
  settings: ClaudeCodeSettings,
  path: string = getClaudeSettingsPath(),
): boolean {
  return writeFileIfChanged(path, `${JSON.stringify(settings, null, 2)}\n`);
}

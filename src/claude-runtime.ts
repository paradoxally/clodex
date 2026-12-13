// src/claude-runtime.ts — the file a patched Claude Code reads its clodex models from at startup.
//
// `clodex patch` installs a reader (claude-runtime-reader.ts) in place of the literals it used to
// bake, so the binary no longer changes when favorites, aliases, enabled providers, context windows
// or effort levels do. This module builds the file from that same patch config and writes it.

import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getAppHome } from './paths.js';
import { syncParentDirectory, writeSecureFile } from './registry/io.js';
import { isReservedModelAlias } from './model-aliases.js';
import {
  projectNativeEffort,
  type PatchScriptEffort,
  type PatchScriptModelConfig,
  type PatchScriptModelEntry,
} from './patch-transforms.js';
import {
  CLAUDE_RUNTIME_FILE_NAME,
  CLAUDE_RUNTIME_SCHEMA_VERSION,
  type ClaudeRuntimeTables,
} from './claude-runtime-reader.js';

export interface ClaudeRuntimeModel {
  /** Canonical `clodex:<provider>:<model>` id. */
  id: string;
  providerId?: string;
  modelId?: string;
  /** Saved aliases, first one primary. Empty when the model is known by its id. */
  aliases: string[];
  name?: string;
  provider?: string;
  display?: string;
  contextWindow?: number;
  effort?: PatchScriptEffort;
}

/**
 * `models` describes each model for other tools (it is what a settings sync should read);
 * `claude` is what the patched binary reads, and nothing else in it is consulted there.
 */
export interface ClaudeRuntimeFile {
  schemaVersion: typeof CLAUDE_RUNTIME_SCHEMA_VERSION;
  models: ClaudeRuntimeModel[];
  claude: ClaudeRuntimeTables;
}

export interface ClaudeRuntimeModelMeta {
  providerId?: string;
  modelId?: string;
  contextWindow?: number;
}

const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]*(\[1m\])?$/;
/** The injected reader rejects the whole file over a longer name, so the writer drops the model. */
const MAX_NAME_LENGTH = 256;

export function getClaudeRuntimePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getAppHome(env), CLAUDE_RUNTIME_FILE_NAME);
}

function capabilityKeys(value: string): string[] {
  const normalized = value.trim().toLowerCase();
  const bare = normalized.replace(/\[1m\]$/i, '');
  return [...new Set([bare, `${bare}[1m]`])];
}

/** The /model row for one alias, as `modelPickerOption` spells it for the baked patch. */
function pickerOption(alias: string, id: string, entry: PatchScriptModelEntry) {
  const name = entry.name ? String(entry.name) : '';
  return {
    value: alias,
    label: name || alias.charAt(0).toUpperCase() + alias.slice(1),
    description: name
      ? (entry.provider ? String(entry.provider) + ' · ' : '') + '/model ' + alias
      : 'Custom model (' + id + ')',
  };
}

function aliasNamesOf(entry: PatchScriptModelEntry): string[] {
  if (entry.alias === undefined) return [];
  return [String(entry.alias), ...(entry.moreAliases ?? []).map(String)].filter((name) => {
    const alias = name.trim().toLowerCase();
    return ALIAS_PATTERN.test(alias) && alias.length <= MAX_NAME_LENGTH && !isReservedModelAlias(alias);
  });
}

/**
 * The tables `applyClodexPatches` would bake for `config`, keyed the same way. Where the baked
 * patch refuses a whole config (an unsafe alias, a context window on a `[1m]` name, an effort
 * ladder without low/medium/high), this drops only the offending value, because a bad entry must
 * not hide every other model from a session that is already running.
 */
export function buildClaudeRuntimeTables(config: PatchScriptModelConfig): ClaudeRuntimeTables {
  const identities: string[] = [];
  const aliasToId = new Map<string, { id: string; entry: PatchScriptModelEntry }>();
  const displayByIdentity = new Map<string, string>();
  const contextWindows: Record<string, number> = {};
  const configuredKeys = new Set<string>();
  const effortByKey = new Map<string, PatchScriptEffort>();
  const addIdentity = (identity: string) => {
    if (!identities.includes(identity)) identities.push(identity);
  };

  for (const [id, entry] of Object.entries(config)) {
    const names = aliasNamesOf(entry);
    if (names.length === 0 && (id.length === 0 || id.length > MAX_NAME_LENGTH)) continue;
    for (const name of names) {
      const alias = name.trim().toLowerCase();
      aliasToId.set(alias, { id, entry });
      addIdentity(alias);
      if (entry.display) displayByIdentity.set(alias, String(entry.display));
      for (const key of capabilityKeys(name)) configuredKeys.add(key);
    }
    if (names.length === 0) {
      addIdentity(id);
      if (entry.display) displayByIdentity.set(id, String(entry.display));
    }
    for (const key of capabilityKeys(id)) configuredKeys.add(key);

    const context = Number(entry.context);
    const oneM = names.some(name => /\[1m\]/i.test(name)) || /\[1m\]/i.test(id);
    if (entry.context !== undefined && Number.isInteger(context) && context > 0 && !oneM) {
      for (const name of names) contextWindows[name.trim().toLowerCase()] = context;
      contextWindows[id.trim().toLowerCase()] = context;
    }

    const effort = projectNativeEffort(entry.effort);
    if (effort) {
      for (const name of [...names, id]) {
        for (const key of capabilityKeys(name)) effortByKey.set(key, effort);
      }
    }
  }

  const safe = (value: string) => value.replace(/`/g, "'").replace(/\$\{/g, '(');
  const listing = identities
    .map(identity => {
      const display = displayByIdentity.get(identity);
      return display ? safe(identity) + ' = ' + safe(display) : safe(identity);
    })
    .join('; ');
  const verdicts = (level?: 'xhigh' | 'max') => Object.fromEntries([...configuredKeys].map(key => {
    const effort = effortByKey.get(key);
    return [key, effort !== undefined && (level === undefined || effort.levels.includes(level))];
  }));

  return {
    identities,
    aliases: [...aliasToId.keys()],
    pickerOptions: [...aliasToId].map(([alias, { id, entry }]) => pickerOption(alias, id, entry)),
    agentModelHint: identities.length ? ' Additional custom models: ' + listing + '.' : '',
    contextWindows,
    effort: verdicts(),
    xhighEffort: verdicts('xhigh'),
    maxEffort: verdicts('max'),
    defaultEffort: Object.fromEntries([...effortByKey].map(([key, effort]) => [key, effort.defaultLevel])),
  };
}

export function buildClaudeRuntimeFile(
  config: PatchScriptModelConfig,
  metaById: Record<string, ClaudeRuntimeModelMeta | undefined> = {},
): ClaudeRuntimeFile {
  return {
    schemaVersion: CLAUDE_RUNTIME_SCHEMA_VERSION,
    models: Object.entries(config).map(([id, entry]) => {
      const meta = metaById[id];
      const effort = projectNativeEffort(entry.effort);
      const contextWindow = entry.context ?? meta?.contextWindow;
      return {
        id,
        ...(meta?.providerId ? { providerId: meta.providerId } : {}),
        ...(meta?.modelId ? { modelId: meta.modelId } : {}),
        aliases: aliasNamesOf(entry).map(name => name.trim().toLowerCase()),
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.provider ? { provider: entry.provider } : {}),
        ...(entry.display ? { display: entry.display } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(effort ? { effort } : {}),
      };
    }),
    claude: buildClaudeRuntimeTables(config),
  };
}

/**
 * Publish the file by rename, so a Claude Code starting mid-write reads the old file or the new one
 * and never a torn one. Returns whether the bytes changed; an unchanged file is not rewritten.
 */
export function writeClaudeRuntimeFile(
  file: ClaudeRuntimeFile,
  path: string = getClaudeRuntimePath(),
): boolean {
  return writeFileIfChanged(path, `${JSON.stringify(file, null, 2)}\n`);
}

/** The publish-by-rename write `writeClaudeRuntimeFile` describes, for any of clodex's own files. */
export function writeFileIfChanged(path: string, payload: string): boolean {
  try {
    if (readFileSync(path, 'utf8') === payload) return false;
  } catch {
    // Missing or unreadable: write it.
  }
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeSecureFile(tmp, payload);
    renameSync(tmp, path);
    syncParentDirectory(path);
  } finally {
    try {
      unlinkSync(tmp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return true;
}

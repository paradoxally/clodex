// Import the GitHub Copilot login OpenCode already holds, so clodex needs no Copilot sign-in of its
// own. OpenCode keeps it in its SQLite database, table `credential`, row
// `integration_id = 'github-copilot'`: `value` is JSON whose `refresh` field is a long-lived GitHub
// OAuth token that Copilot accepts directly as a bearer token (there is no token exchange), and
// whose `metadata.apiEndpoint` is the seat's Copilot base URL.
//
// The database is opened read-only and the token goes straight into clodex's credential store. It
// is never printed or logged.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import type { AddTemplateResult } from './registry/add-template.js';
import { saveProviderCredential } from './env.js';
import {
  GITHUB_COPILOT_PROVIDER_ID,
  gitHubCopilotBaseUrlFor,
  isGitHubCopilotBaseUrl,
  isGitHubCopilotUpstream,
  normalizeGitHubEnterpriseDomain,
} from './github-copilot.js';

export interface OpenCodeCopilotLogin {
  token: string;
  baseUrl: string;
  /** The GitHub Enterprise domain the login was made against, when it was. */
  enterpriseDomain?: string;
}

/** OpenCode's data directory follows XDG on every platform, macOS included. */
export function openCodeDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share');
  return join(dataHome, 'opencode', 'opencode.db');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const TOKEN_SHAPE = /^[\x21-\x7e]{1,4096}$/;

/** Parse a `credential.value` cell. Errors name what is wrong, never the token. */
export function parseOpenCodeCopilotCredential(value: string): OpenCodeCopilotLogin {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('OpenCode\'s GitHub Copilot credential is not valid JSON.');
  }
  if (!isRecord(parsed)) throw new Error('OpenCode\'s GitHub Copilot credential has an unexpected shape.');
  const token = typeof parsed.refresh === 'string' ? parsed.refresh.trim() : '';
  if (!TOKEN_SHAPE.test(token)) {
    throw new Error('OpenCode\'s GitHub Copilot credential holds no usable token. Sign in to Copilot in OpenCode again.');
  }
  const metadata = isRecord(parsed.metadata) ? parsed.metadata : {};
  const stored = typeof metadata.apiEndpoint === 'string' ? metadata.apiEndpoint.trim().replace(/\/+$/, '') : '';
  const enterpriseUrl = typeof metadata.enterpriseUrl === 'string' ? metadata.enterpriseUrl.trim() : '';
  const enterpriseDomain = normalizeGitHubEnterpriseDomain(enterpriseUrl || undefined);
  // An enterprise login whose domain cannot be read must not fall back to the public endpoint:
  // its token would be imported for api.githubcopilot.com instead of being refused.
  if (enterpriseUrl && !enterpriseDomain) {
    throw new Error(`OpenCode's GitHub Copilot login names the enterprise domain ${JSON.stringify(enterpriseUrl)}, which is not a plain hostname. Sign in to Copilot in OpenCode again with the bare domain (for example acme.ghe.com).`);
  }
  const baseUrl = stored || gitHubCopilotBaseUrlFor(enterpriseDomain);
  if (!isGitHubCopilotBaseUrl(baseUrl, enterpriseDomain)) {
    throw new Error(`OpenCode's GitHub Copilot login points at ${JSON.stringify(baseUrl)}, which is not the GitHub Copilot API address for ${enterpriseDomain ?? 'github.com'}.`);
  }
  return { token, baseUrl, ...(enterpriseDomain ? { enterpriseDomain } : {}) };
}

export async function readOpenCodeCopilotLogin(dbPath: string = openCodeDatabasePath()): Promise<OpenCodeCopilotLogin> {
  if (!existsSync(dbPath)) {
    throw new Error(`OpenCode's database was not found at ${dbPath}. Sign in to GitHub Copilot in OpenCode first.`);
  }
  // Not a static import: Node 22 releases before 22.13 have no `node:sqlite` without a flag, and
  // clodex must still start there.
  const sqlite = typeof process.getBuiltinModule === 'function'
    ? process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined
    : undefined;
  if (!sqlite?.DatabaseSync) {
    throw new Error(`Reading OpenCode's database needs Node.js 22.13 or later (running ${process.version}).`);
  }
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare(
      'SELECT value FROM credential WHERE integration_id = ? ORDER BY active DESC, time_updated DESC LIMIT 1',
    ).get(GITHUB_COPILOT_PROVIDER_ID) as { value?: unknown } | undefined;
    if (!row || typeof row.value !== 'string') {
      throw new Error('OpenCode has no GitHub Copilot login. Sign in to Copilot in OpenCode first.');
    }
    return parseOpenCodeCopilotCredential(row.value);
  } finally {
    db.close();
  }
}

/** Copy OpenCode's Copilot login into clodex, replacing an earlier import. */
export async function importGitHubCopilotFromOpenCode(
  dbPath?: string,
): Promise<AddTemplateResult & { baseUrl: string }> {
  // Loaded here, not at the top: the request path imports this module for the refresh below and
  // must not pull in the whole provider-add machinery.
  const { getTemplateById } = await import('./provider-templates.js');
  const { addProviderFromTemplate } = await import('./registry/add-template.js');
  const template = getTemplateById(GITHUB_COPILOT_PROVIDER_ID);
  if (!template) throw new Error('The GitHub Copilot provider template is missing.');
  const login = await readOpenCodeCopilotLogin(dbPath);
  const result = await addProviderFromTemplate(template, login.token, {
    replaceExisting: true,
    baseUrl: login.baseUrl,
    ...(login.enterpriseDomain ? { enterpriseDomain: login.enterpriseDomain } : {}),
  });
  return { ...result, baseUrl: login.baseUrl };
}

const refreshes = new Map<string, Promise<string | null>>();

/**
 * After Copilot rejects clodex's saved token: OpenCode's current login, saved over clodex's copy,
 * when it is a different token for the same Copilot address. Null when OpenCode has nothing newer
 * (no database, no login, the same token, or a login for another seat), so the rejection stands.
 * Concurrent rejections share one read.
 */
export function refreshGitHubCopilotFromOpenCode(
  target: { authRef: string; baseUrl: string },
  rejectedToken: string,
  deps: {
    read?: () => Promise<OpenCodeCopilotLogin>;
    save?: (authRef: string, token: string) => Promise<boolean>;
  } = {},
): Promise<string | null> {
  const key = `${target.authRef}\u0000${rejectedToken}`;
  const pending = refreshes.get(key);
  if (pending) return pending;
  const read = deps.read ?? (() => readOpenCodeCopilotLogin());
  const save = deps.save ?? ((authRef: string, token: string) => saveProviderCredential(authRef, token));
  const run = (async () => {
    let login: OpenCodeCopilotLogin;
    try {
      login = await read();
    } catch {
      return null;
    }
    const sameSeat = login.baseUrl.replace(/\/+$/, '') === target.baseUrl.replace(/\/+$/, '');
    if (!sameSeat || login.token === rejectedToken) return null;
    // The new token is used either way; failing to persist it only means the next start reads
    // OpenCode again after the stale copy is rejected.
    await save(target.authRef, login.token).catch(() => false);
    return login.token;
  })().finally(() => refreshes.delete(key));
  refreshes.set(key, run);
  return run;
}

/**
 * The relay's retry-after-401 hook for a Copilot model with a stored credential, else undefined.
 * Called with no argument before dispatch, it answers the token in use.
 */
export function gitHubCopilotTokenRefresher(model: {
  providerId?: string;
  baseUrl?: string;
  authRef?: string;
  current: () => string;
}): ((rejectedToken?: string) => Promise<string | null>) | undefined {
  const { authRef, baseUrl } = model;
  if (!authRef || !baseUrl || !isGitHubCopilotUpstream(model)) return undefined;
  return rejectedToken => rejectedToken === undefined
    ? Promise.resolve(model.current())
    : refreshGitHubCopilotFromOpenCode({ authRef, baseUrl }, rejectedToken);
}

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
import { addProviderFromTemplate, type AddTemplateResult } from './registry/add-template.js';
import { getTemplateById } from './provider-templates.js';
import {
  GITHUB_COPILOT_PROVIDER_ID,
  gitHubCopilotBaseUrlFor,
  isGitHubCopilotBaseUrl,
} from './github-copilot.js';

export interface OpenCodeCopilotLogin {
  token: string;
  baseUrl: string;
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
  const enterprise = typeof metadata.enterpriseUrl === 'string' ? metadata.enterpriseUrl : undefined;
  const baseUrl = stored || gitHubCopilotBaseUrlFor(enterprise);
  if (!isGitHubCopilotBaseUrl(baseUrl)) {
    throw new Error(`OpenCode's GitHub Copilot login points at ${JSON.stringify(baseUrl)}, which is not a GitHub Copilot API address.`);
  }
  return { token, baseUrl };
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
  const template = getTemplateById(GITHUB_COPILOT_PROVIDER_ID);
  if (!template) throw new Error('The GitHub Copilot provider template is missing.');
  const login = await readOpenCodeCopilotLogin(dbPath);
  const result = await addProviderFromTemplate(template, login.token, {
    replaceExisting: true,
    baseUrl: login.baseUrl,
  });
  return { ...result, baseUrl: login.baseUrl };
}

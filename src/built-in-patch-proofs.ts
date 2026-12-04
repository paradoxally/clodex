import {
  modelPickerOption,
  RUNTIME_PATCH_MARKERS,
  type PatchScriptModelConfig,
  type PatchScriptModelEntry,
  type PatchSiteResult,
} from './patch-transforms.js';
import { CLAUDE_RUNTIME_EXPRESSION } from './claude-runtime-reader.js';

/**
 * Version of the proof set below, folded into the patch config hash ONLY while local patches are
 * enabled (`computePatchConfigHash`). Proofs decide whether local patches publish, so a proof fix
 * changes what an install with local patches gets — and without a hash change that install stays
 * `current` until something else re-patches it (a Claude Code update, a config change). Installs
 * without local patches never run a proof, so their hash, and their patch, are left alone.
 *
 * Bump it when a proof changes on its own. A change that lands together with a
 * `PATCH_TRANSFORMS_VERSION` bump needs no bump here, because that one already re-patches every
 * install. A test pins this file's digest so the decision is made deliberately.
 *
 * 1 — first version. The PATCH 1 proof knew only the inline enum array, so from Claude Code
 * 2.1.314, where PATCH 1 writes a spread over a hoisted constant, capture threw and every enabled
 * local patch was dropped with "could not capture built-in postconditions". Adding the version
 * changes every local-patch hash once, so those installs re-patch even if nothing else changed.
 */
export const BUILT_IN_PATCH_PROOFS_VERSION = 1;

export interface BuiltInPatchProof {
  name: string;
  protectedText: string;
  occurrences: number;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countExactOccurrences(source: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while ((offset = source.indexOf(needle, offset)) !== -1) {
    count += 1;
    offset += needle.length;
  }
  return count;
}

function uniqueMatch(source: string, name: string, pattern: RegExp): string {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const matcher = new RegExp(pattern.source, flags);
  const match = matcher.exec(source);
  if (!match || matcher.exec(source)) {
    throw new Error(`clodex patch: could not capture built-in postcondition: ${name}`);
  }
  return match[0];
}

function captureNeedle(
  source: string,
  name: string,
  needle: string,
  expected = 1,
): BuiltInPatchProof {
  if (countExactOccurrences(source, needle) !== expected) {
    throw new Error(`clodex patch: could not capture built-in postcondition: ${name}`);
  }
  return {
    name,
    protectedText: needle,
    occurrences: expected,
  };
}

function capturePattern(
  source: string,
  name: string,
  pattern: RegExp,
): BuiltInPatchProof {
  return captureNeedle(source, name, uniqueMatch(source, name, pattern));
}

function normalizedPatchName(name: string): string {
  return name.replace(/ \(refresh\)$/, '');
}

function protectsResult(results: PatchSiteResult[], name: string): boolean {
  const result = results.find(entry => normalizedPatchName(entry.name) === name);
  return result !== undefined
    && result.status !== 'FAIL'
    && result.extra !== 'no aliases configured';
}

function configuredAliases(config: PatchScriptModelConfig): Array<{
  alias: string;
  id: string;
  entry: PatchScriptModelEntry;
}> {
  const aliases = new Map<string, { id: string; entry: PatchScriptModelEntry }>();
  for (const [id, entry] of Object.entries(config)) {
    if (entry.alias === undefined) continue;
    for (const name of [entry.alias, ...(entry.moreAliases ?? [])]) {
      aliases.set(String(name).trim().toLowerCase(), { id, entry });
    }
  }
  return [...aliases].map(([alias, value]) => ({ alias, ...value }));
}

function effortProofPattern(marker: string): RegExp {
  return new RegExp(
    escapeRegex(marker)
    + 'var _ccv=Object\\.assign\\(Object\\.create\\(null\\),\\{[^{}]*\\}\\)'
    + '\\[String\\([\\w$]+\\|\\|""\\)\\.trim\\(\\)\\.toLowerCase\\(\\)\\];'
    + 'if\\(_ccv!==void 0\\)return _ccv;',
  );
}

/**
 * What each model-carrying site writes in runtime mode (`applyClodexPatches` `runtime`), whole: a
 * local patch must keep the native members beside the lookup as well as the lookup itself.
 */
function runtimeSitePatterns(): Record<string, RegExp> {
  const rt = (field: string) => escapeRegex(CLAUDE_RUNTIME_EXPRESSION) + '\\.' + field;
  const m = (marker: string) => escapeRegex(marker);
  const lookup = (variable: string, marker: string, field: string, result: string) => new RegExp(
    m(marker) + 'var ' + variable + '=\\(?' + rt(field) + '\\)?\\[String\\([\\w$]+\\|\\|""\\)\\.trim\\(\\)\\.toLowerCase\\(\\)\\];'
    + 'if\\(' + variable + '!==void 0\\)return ' + result + ';',
  );
  const append = (marker: string) => new RegExp(
    m(marker) + rt('pickerOptions') + '\\.forEach\\(function\\(_o\\)\\{if\\(![\\w$]+\\.some\\(function\\(_i\\)\\{return _i\\.value===_o\\.value\\}\\)\\)'
    + '[\\w$]+\\.push\\(\\{value:_o\\.value,label:_o\\.label,description:_o\\.description\\}\\)\\}\\)',
  );
  const identities = (marker: string) => ',' + m(marker) + '\\.\\.\\.' + rt('identities') + '\\]';
  return {
    'PATCH 1: Agent tool model enum': new RegExp(
      '(?:\\.enum|model:[A-Za-z_$][\\w$]*)\\(\\["sonnet","opus","haiku"(?:,"[^"]+")*' + identities(RUNTIME_PATCH_MARKERS.agentEnum)
      + '\\)\\.optional\\(\\)\\.describe\\(|model:[A-Za-z_$][\\w$]*\\(\\[\\.\\.\\.[A-Za-z_$][\\w$]*' + identities(RUNTIME_PATCH_MARKERS.agentEnum)
      + '\\)\\.optional\\(\\)\\.describe\\(`Optional model override for this agent',
    ),
    'PATCH 3: known-alias validator list': new RegExp(
      '\\["sonnet","opus","haiku","fable"(?:,"[^"]+")*,"opusplan"(?:,"[^"]+")*' + identities(RUNTIME_PATCH_MARKERS.knownAliases),
    ),
    'PATCH 4: Agent tool model description': new RegExp(
      '\\$\\{' + m(RUNTIME_PATCH_MARKERS.agentModels) + rt('agentModelHint') + '\\}`',
    ),
    'PATCH 5: model picker options': append(RUNTIME_PATCH_MARKERS.picker),
    'PATCH 6: alias resolver switch': new RegExp(
      'case"best":\\{[^{}]*\\}' + m(RUNTIME_PATCH_MARKERS.aliasResolver) + 'case\\(typeof ([\\w$]+)=="string"&&'
      + rt('aliases') + '\\[\\1\\]===1\\?\\1:NaN\\):return \\1;',
    ),
    'PATCH 7: per-model context window': lookup('_ccw', RUNTIME_PATCH_MARKERS.contextWindow, 'contextWindows', '_ccw'),
    'PATCH 8a: effort capability': lookup('_ccv', RUNTIME_PATCH_MARKERS.effort, 'effort', '_ccv'),
    'PATCH 8b: xhigh effort capability': lookup('_ccv', RUNTIME_PATCH_MARKERS.xhighEffort, 'xhighEffort', '_ccv'),
    'PATCH 8c: max effort capability': lookup('_ccv', RUNTIME_PATCH_MARKERS.maxEffort, 'maxEffort', '_ccv'),
    'PATCH 9: default effort': lookup('_cce', RUNTIME_PATCH_MARKERS.defaultEffort, 'defaultEffort', '_cce'),
    'PATCH 11: catalog picker options': append(RUNTIME_PATCH_MARKERS.catalogPicker),
  };
}

export function captureBuiltInPatchProofs(
  source: string,
  config: PatchScriptModelConfig,
  results: PatchSiteResult[],
  options: { runtime?: boolean } = {},
): BuiltInPatchProof[] {
  const proofs: BuiltInPatchProof[] = [];
  const runtimePatterns = options.runtime ? runtimeSitePatterns() : {};
  const addPattern = (name: string, pattern: RegExp): void => {
    if (runtimePatterns[name]) return;
    if (protectsResult(results, name)) {
      proofs.push(capturePattern(source, name, pattern));
    }
  };

  // Both shapes PATCH 1 writes: the extended inline array, and — from 2.1.314, where the array is
  // a constant passed by name — the spread `model:F([...dmi,"sol"])`. The spread shape is pinned to
  // the Agent tool's description exactly as the transform's anchor is, because the spread alone
  // says nothing about which enum it is. This proof knew only the inline shape until the spread one
  // was added here, so on 2.1.314 and later capture threw and every enabled local patch was dropped.
  addPattern(
    'PATCH 1: Agent tool model enum',
    /(?:\.enum|model:[A-Za-z_$][\w$]*)\(\["sonnet","opus","haiku"(?:,"[^"]+")*\]\)\.optional\(\)\.describe\(|model:[A-Za-z_$][\w$]*\(\[\.\.\.[A-Za-z_$][\w$]*(?:,"[^"]+")*\]\)\.optional\(\)\.describe\(`Optional model override for this agent/,
  );
  addPattern(
    'PATCH 3: known-alias validator list',
    /\["sonnet","opus","haiku","fable"(?:,"[^"]+")*,"opusplan"(?:,"[^"]+")*\]/,
  );
  // Ends at the template's own closing backtick, not at the `)` that used to follow it: Claude
  // Code 2.1.242 started concatenating a conditional sentence onto the same string, and a proof
  // that could no longer find the site turned every local patch into "could not capture built-in
  // postconditions" — the same drift PATCH 4's own anchor had to absorb.
  addPattern(
    'PATCH 4: Agent tool model description',
    /describe\(`Optional model override for this agent(?:[^`\\]|\\.)*?`/,
  );

  const aliases = configuredAliases(config);
  if (protectsResult(results, 'PATCH 6: alias resolver switch')) {
    for (const { alias } of aliases) {
      const value = JSON.stringify(alias);
      proofs.push(captureNeedle(
        source,
        `PATCH 6: alias resolver switch (${alias})`,
        `case${value}:return ${value};`,
      ));
    }
  }
  // Both picker sites emit the SAME row literal — PATCH 5 into the legacy builder, PATCH 11 into
  // the entry point the served-catalog builder returns through — so the row is proof of however
  // many of them applied, and pinning it at one occurrence would fail the moment both do.
  const pickerSites = [
    'PATCH 5: model picker options',
    'PATCH 11: catalog picker options',
  ].filter(name => protectsResult(results, name));
  if (pickerSites.length > 0) {
    for (const { alias, id, entry } of aliases) {
      proofs.push(captureNeedle(
        source,
        `model picker options (${alias})`,
        modelPickerOption(alias, id, entry),
        pickerSites.length,
      ));
    }
  }
  addPattern(
    'PATCH 11: catalog picker options',
    /,_ccpick=\/\*ccpatch:picker\*\/\[[\s\S]*?\]\.forEach\(function\(_o\)\{if\(![\w$]+\.some\(function\(_i\)\{return _i\.value===_o\.value\}\)\)[\w$]+\.push\(_o\)\}\)/,
  );

  addPattern(
    'PATCH 7: per-model context window',
    /\/\*ccpatch:ctx\*\/var _ccw=\(\{[^{}]*\}\)\[[^\]]*\];if\(_ccw!==void 0\)return _ccw;/,
  );
  // PATCH 7 writes this second snippet only on a bundle whose resolver is split (2.1.325+).
  if (protectsResult(results, 'PATCH 7: per-model context window') && source.includes('/*ccpatch:ctx-credits*/')) {
    proofs.push(capturePattern(
      source,
      'PATCH 7: per-model context window (credits clamp)',
      /\/\*ccpatch:ctx-credits\*\/if\(\(\{[^{}]*\}\)\[[^\]]*\]!==void 0\)return!1;/,
    ));
  }
  addPattern(
    'PATCH 8a: effort capability',
    effortProofPattern('/*ccpatch:effort*/'),
  );
  addPattern(
    'PATCH 8b: xhigh effort capability',
    effortProofPattern('/*ccpatch:xhigh-effort*/'),
  );
  addPattern(
    'PATCH 8c: max effort capability',
    effortProofPattern('/*ccpatch:max-effort*/'),
  );
  addPattern(
    'PATCH 9: default effort',
    /\/\*ccpatch:default-effort\*\/var _cce=Object\.assign\(Object\.create\(null\),\{[^{}]*\}\)\[String\([\w$]+\|\|""\)\.trim\(\)\.toLowerCase\(\)\];if\(_cce!==void 0\)return _cce;/,
  );
  // PATCH F1's marker sits at the head of the function it rewrites, so it cannot
  // be the proof — the point of a proof is to say what the patch ADDED. The record
  // literal is that: a local patch could drop `startedAt` and leave the marker
  // standing.
  addPattern(
    'PATCH F1: hook banner start time',
    /\{hookEvent:[\w$]+,hooks:[\w$]+,settled:new Set,agentId:[\w$]+(?:,toolName:[\w$]+)?,startedAt:Date\.now\(\)\};/,
  );
  addPattern(
    'PATCH F2: hook banner delay',
    // Tolerant of what sits between the comparison and the return, so adding the
    // statusMessage exemption did not silently stop this proof matching — which
    // would have made every local patch report "could not capture built-in
    // postconditions" instead of failing anywhere near the cause.
    /\/\*ccpatch:hook-banner-gate\*\/if\(Date\.now\(\)-[\w$]+\.startedAt<\d+[^)]*\)[^;]*return null;/, 
  );
  addPattern(
    'PATCH 10: child network environment',
    /\/\*ccpatch:child-network-env\*\/let _clodexChildEnv=process\.env,[\s\S]*?catch\(_clodexError\)\{\}\}/,
  );

  for (const [name, pattern] of Object.entries(runtimePatterns)) {
    if (protectsResult(results, name)) proofs.push(capturePattern(source, name, pattern));
  }
  // PATCH 7 writes this second lookup only on a bundle whose resolver is split (2.1.325+).
  if (
    options.runtime
    && protectsResult(results, 'PATCH 7: per-model context window')
    && source.includes(RUNTIME_PATCH_MARKERS.contextCredits)
  ) {
    proofs.push(capturePattern(
      source,
      'PATCH 7: per-model context window (credits clamp)',
      new RegExp(
        escapeRegex(RUNTIME_PATCH_MARKERS.contextCredits) + 'if\\(\\(' + escapeRegex(CLAUDE_RUNTIME_EXPRESSION)
        + '\\.contextWindows\\)\\[String\\([\\w$]+\\.model\\|\\|""\\)\\.trim\\(\\)\\.toLowerCase\\(\\)\\]!==void 0\\)return!1;',
      ),
    ));
  }

  return proofs;
}

export function builtInPatchProofsChanged(
  source: string,
  proofs: BuiltInPatchProof[],
): boolean {
  return proofs.some(
    proof => countExactOccurrences(source, proof.protectedText) !== proof.occurrences,
  );
}

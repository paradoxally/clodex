// src/claude-runtime-reader.ts — the JavaScript `clodex patch` injects into Claude Code so each
// patched site reads the clodex model list at startup instead of carrying it as a literal.
//
// Everything here is emitted into the Claude Code bundle, so it is pinned with
// patch-transforms.ts by the source-digest guard in tests/patcher.test.ts. The writer side lives
// in claude-runtime.ts and is not emitted.

/** File name under the clodex home (`$CLODEX_HOME`, else `~/.clodex`). */
export const CLAUDE_RUNTIME_FILE_NAME = 'claude-runtime.json';

/** The schema the injected reader accepts. A file with any other version reads as empty. */
export const CLAUDE_RUNTIME_SCHEMA_VERSION = 1;

/** Native effort ladder values a default may name. */
const DEFAULT_EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The tables the patched binary reads, keyed exactly as the baked transforms keyed their literals:
 * `contextWindows` by lowercased alias and id, the effort maps by lowercased alias and id with and
 * without `[1m]`.
 */
export interface ClaudeRuntimeTables {
  /** Names Claude Code accepts as a model: every alias, or the canonical id of a model with none. */
  identities: string[];
  /** Names the alias resolver returns unchanged. */
  aliases: string[];
  pickerOptions: Array<{ value: string; label: string; description: string }>;
  /** Text appended to the Agent tool's model description; empty when there are no models. */
  agentModelHint: string;
  contextWindows: Record<string, number>;
  effort: Record<string, boolean>;
  xhighEffort: Record<string, boolean>;
  maxEffort: Record<string, boolean>;
  defaultEffort: Record<string, string>;
}

/**
 * One JavaScript expression evaluating to the loaded tables. Every site inlines it, because the
 * modules that hold the sites evaluate in an order nothing here controls; the first one to run
 * reads the file and caches the result on `globalThis`, so a process reads it once.
 *
 * It never throws. A missing, unreadable or malformed file, or one with another schema version,
 * yields the empty tables, which leaves Claude Code with its own models only. Validation is
 * all-or-nothing so a half-valid file cannot list a model in the picker that the Agent tool or the
 * alias resolver then refuses.
 *
 * Pure ASCII: Bun loads Claude Code's modules as Latin-1. Labels with non-ASCII characters come
 * from the file at runtime, decoded as UTF-8, so they need no escaping here.
 */
export const CLAUDE_RUNTIME_EXPRESSION = '(globalThis.__clodexClaudeRuntime||(globalThis.__clodexClaudeRuntime=(function(){'
  + 'var N=function(){return Object.create(null)},'
  + 'E={identities:[],aliases:N(),pickerOptions:[],agentModelHint:"",contextWindows:N(),effort:N(),xhighEffort:N(),maxEffort:N(),defaultEffort:N()};'
  + 'try{'
  + 'var P=globalThis.process,V=P.env,G=P.getBuiltinModule,'
  + 'L=function(m){return typeof G=="function"?G.call(P,m):require(m)},'
  + 'O=(V.CLODEX_HOME||"").trim(),'
  + 'H=O||((V.HOME!==void 0?V.HOME:V.USERPROFILE!==void 0?V.USERPROFILE:L("os").homedir())+"/.clodex"),'
  + 'J=JSON.parse(L("fs").readFileSync(H+"/' + CLAUDE_RUNTIME_FILE_NAME + '","utf8")),'
  + 'C=J&&J.schemaVersion===' + CLAUDE_RUNTIME_SCHEMA_VERSION + '&&J.claude;'
  + 'if(!C||typeof C!="object")return E;'
  + 'var S=function(v){return typeof v=="string"&&v.length>0&&v.length<=256},'
  + 'T=function(v){return typeof v=="string"},'
  + 'B=function(v){return v===!0||v===!1},'
  + 'A=function(v,t){if(!Array.isArray(v)||!v.every(t))throw 0;return v.slice()},'
  + 'M=function(v,t){if(!v||typeof v!="object"||Array.isArray(v))throw 0;var o=N();'
  + 'for(var k in v)if(Object.prototype.hasOwnProperty.call(v,k)){if(!t(v[k]))throw 0;o[k]=v[k]}return o},'
  + 'R={identities:A(C.identities,S),aliases:N(),'
  + 'pickerOptions:A(C.pickerOptions,function(o){return!!o&&S(o.value)&&T(o.label)&&T(o.description)})'
  + '.map(function(o){return{value:o.value,label:o.label,description:o.description}}),'
  + 'agentModelHint:A([C.agentModelHint],T)[0],'
  + 'contextWindows:M(C.contextWindows,function(n){return Number.isInteger(n)&&n>0}),'
  + 'effort:M(C.effort,B),xhighEffort:M(C.xhighEffort,B),maxEffort:M(C.maxEffort,B),'
  + 'defaultEffort:M(C.defaultEffort,function(v){return ' + JSON.stringify(DEFAULT_EFFORT_VALUES) + '.indexOf(v)>=0})};'
  + 'A(C.aliases,S).forEach(function(a){R.aliases[a]=1});'
  + 'return R'
  + '}catch(_){return E}'
  + '})()))';

/** Field access on the loaded tables, as a patch site spells it. */
export function claudeRuntimeField(field: keyof ClaudeRuntimeTables): string {
  return CLAUDE_RUNTIME_EXPRESSION + '.' + field;
}

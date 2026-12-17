/**
 * managed-machines-polish D4, design review M2/M5/M6: the check of a field of the session settings of a pool. Three separate errors (a syntax error with the line
 * and the column found by our own scan of the text, the common mistakes named, not an object, larger than 32 KiB) and, for a given provider, the first key outside its allowlist
 * (`sessionSettingsAllowed` of the descriptor, the same function as the hub's).
 */
import { PROVIDER_SETTINGS_MAX_BYTES, allowedSessionSettings, providerDescriptor, type Provider } from '../../api/types';
import type { useT } from '../../i18n';

type Translator = ReturnType<typeof useT>;

export interface SessionSettingsError {
  key:
    | 'managed.pool.sessionSettingsSyntaxAt'
    | 'managed.pool.sessionSettingsSyntaxUnclosed'
    | 'managed.pool.sessionSettingsSyntaxExpectedKey'
    | 'managed.pool.sessionSettingsSyntaxTrailingComma'
    | 'managed.pool.sessionSettingsSyntaxUnexpectedEnd'
    | 'managed.pool.sessionSettingsNotObject'
    | 'managed.pool.sessionSettingsTooLarge'
    | 'managed.pool.sessionSettingsKeyNotAllowed';
  params: Record<string, string | number>;
}

export type SessionSettingsParse = { value: Record<string, unknown> | null } | { error: SessionSettingsError };

/** The dotted paths a pool may set for the provider; empty — the provider takes no session settings (its field is not shown). */
export function allowedSessionKeys(provider: Provider): string[] {
  return providerDescriptor(provider).sessionSettingsAllowed.map(leaf => leaf.path);
}

/** Does the provider take session settings at all? */
export function takesSessionSettings(provider: Provider): boolean {
  return allowedSessionKeys(provider).length > 0;
}

/** The error «the key is not applied on machines» for a key outside the allowlist of the provider. */
export function keyNotAllowed(provider: Provider, key: string): SessionSettingsError {
  return { key: 'managed.pool.sessionSettingsKeyNotAllowed', params: { key, list: allowedSessionKeys(provider).join(', ') } };
}

/** The typographic quotes a keyboard or a messenger puts in place of `"` become `"` (guillemets, curly double quotes). */
export function normalizeQuotes(text: string): string {
  return text.replace(/[«»“”„‟]/g, '"');
}

function positionOf(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - (before.lastIndexOf('\n') + 1) + 1 };
}

type SyntaxKind = 'Unclosed' | 'ExpectedKey' | 'TrailingComma' | 'UnexpectedEnd' | 'At';

interface SyntaxFound {
  kind: SyntaxKind;
  offset: number;
  bracket?: string;
}

const SYNTAX_DEPTH_MAX = 100;

/**
 * Finds the first syntax error of a JSON text itself (the engines word it differently and not always with a place): the position, and for the common
 * mistakes their kind — an unclosed bracket, a key without double quotes, a comma before the closing bracket, the text ending where a value is expected.
 */
function diagnose(text: string): SyntaxFound {
  const n = text.length;
  let i = 0;
  const stop = (kind: SyntaxKind, offset = i, bracket?: string): never => {
    throw { kind, offset, ...(bracket ? { bracket } : {}) } satisfies SyntaxFound;
  };
  const space = () => {
    while (i < n && /\s/.test(text[i]!)) i++;
  };
  const string = () => {
    i++;
    while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= n) stop('UnexpectedEnd', n);
    i++;
  };
  const value = (depth: number) => {
    space();
    if (i >= n) stop('UnexpectedEnd', n);
    if (depth > SYNTAX_DEPTH_MAX) stop('At');
    const c = text[i]!;
    if (c === '{') return container(depth, '{', '}', true);
    if (c === '[') return container(depth, '[', ']', false);
    if (c === '"') return string();
    const m = /-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null/y;
    m.lastIndex = i;
    const hit = m.exec(text);
    if (!hit) return stop('At');
    i += hit[0].length;
  };
  const container = (depth: number, open: string, close: string, keyed: boolean) => {
    i++;
    space();
    if (text[i] === close) {
      i++;
      return;
    }
    for (;;) {
      space();
      if (i >= n) stop('Unclosed', n, open);
      if (keyed) {
        if (text[i] === close) stop('TrailingComma');
        if (text[i] !== '"') stop('ExpectedKey');
        string();
        space();
        if (i >= n) stop('Unclosed', n, open);
        if (text[i] !== ':') stop('At');
        i++;
      } else if (text[i] === close) {
        stop('TrailingComma');
      }
      value(depth + 1);
      space();
      if (i >= n) stop('Unclosed', n, open);
      if (text[i] === close) {
        i++;
        return;
      }
      if (text[i] !== ',') stop('At');
      i++;
    }
  };
  try {
    value(0);
    space();
    if (i < n) stop('At');
  } catch (found) {
    return found as SyntaxFound;
  }
  return { kind: 'At', offset: 0 };
}

function syntaxError(text: string): SessionSettingsError {
  const found = diagnose(text);
  const { line, column } = positionOf(text, found.offset);
  const params: Record<string, string | number> = { line, column, ...(found.bracket ? { bracket: found.bracket } : {}) };
  return { key: `managed.pool.sessionSettingsSyntax${found.kind}`, params };
}

/**
 * The field of one provider: empty — no settings; else a JSON object of at most `PROVIDER_SETTINGS_MAX_BYTES`. The typographic
 * quotes are replaced first. With a provider the keys are checked against its allowlist too. The depth is checked by the hub alone.
 */
export function parseSessionSettings(text: string, provider?: Provider): SessionSettingsParse {
  if (!text.trim()) return { value: null };
  const source = normalizeQuotes(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { error: syntaxError(source) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: { key: 'managed.pool.sessionSettingsNotObject', params: {} } };
  const bytes = new TextEncoder().encode(JSON.stringify(parsed)).length;
  if (bytes > PROVIDER_SETTINGS_MAX_BYTES) return { error: { key: 'managed.pool.sessionSettingsTooLarge', params: { size: (bytes / 1024).toFixed(1) } } };
  const value = parsed as Record<string, unknown>;
  if (provider) {
    const refused = allowedSessionSettings(provider, value).dropped[0];
    if (refused !== undefined) return { error: keyNotAllowed(provider, refused) };
  }
  return { value };
}

/** The text of the error of the field of a provider; null — the field is fine. */
export function sessionSettingsMessage(t: Translator, text: string, provider?: Provider): string | null {
  const r = parseSessionSettings(text, provider);
  return 'error' in r ? t(r.error.key, r.error.params) : null;
}

/** Does the stored object equal the one of the form (the key order does not matter)? */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(k => k in right && sameJson(left[k], right[k]));
}

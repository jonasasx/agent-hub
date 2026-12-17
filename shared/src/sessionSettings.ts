// Review B2 of managed-machines-polish: the settings of the sessions of a pool pass a per-provider allowlist (`sessionSettingsAllowed` of the descriptor,
// default-deny). One function for both sides: the hub refuses a pool whose settings hold anything else (400 naming the provider and the key), the agent — the
// authority — drops it with a `warn`. A key may be nested (`{"attribution": {"commit": ""}}`) or dotted (`{"attribution.commit": ""}`); only exactly an allowed
// leaf of the allowed JSON type passes, built afresh as nested objects. Requirement: Настройки сессий площадки
import type { ProviderSettings } from './managed.js';
import { PROVIDER_DESCRIPTORS, SESSION_SETTING_STRING_MAX, type Provider, type SessionSettingLeaf } from './providers.js';

export interface AllowedSessionSettings {
  /** The allowed leaves as nested objects; null — nothing to apply. */
  settings: ProviderSettings | null;
  /** The dotted paths that were not taken (not allowed, a wrong type, given twice), in the order of the input. */
  dropped: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Is the value of the type of the leaf, and a string one line within the limit? */
function fits(leaf: SessionSettingLeaf, value: unknown): boolean {
  if (typeof value !== leaf.type) return false;
  if (typeof value !== 'string') return true;
  return value.length <= (leaf.maxLength ?? SESSION_SETTING_STRING_MAX) && !/[\r\n]/.test(value);
}

/** Puts `value` at `segs` of `out`; false — the place is taken (the same leaf twice, or a leaf where an object is, and the other way round). */
function place(out: Record<string, unknown>, segs: string[], value: unknown): boolean {
  let node = out;
  for (const seg of segs.slice(0, -1)) {
    const next = Object.prototype.hasOwnProperty.call(node, seg) ? node[seg] : undefined;
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      node[seg] = created;
      node = created;
      continue;
    }
    if (!isPlainObject(next)) return false;
    node = next;
  }
  const last = segs[segs.length - 1]!;
  if (Object.prototype.hasOwnProperty.call(node, last)) return false;
  node[last] = value;
  return true;
}

/** The settings object of a pool for a provider through an allowlist of leaves. */
export function filterSessionSettings(allowed: readonly SessionSettingLeaf[], settings: ProviderSettings | null | undefined): AllowedSessionSettings {
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  let taken = 0;
  const walk = (obj: Record<string, unknown>, prefix: string[]): void => {
    for (const [key, value] of Object.entries(obj)) {
      const segs = [...prefix, ...key.split('.')];
      const path = segs.join('.');
      if (segs.some(seg => seg === '')) {
        dropped.push(path);
        continue;
      }
      const leaf = allowed.find(a => a.path === path);
      if (leaf && fits(leaf, value)) {
        if (place(out, segs, value)) taken++;
        else dropped.push(path);
        continue;
      }
      // only along an allowed path: nothing else of the object is looked into
      if (isPlainObject(value) && allowed.some(a => a.path.startsWith(`${path}.`))) {
        walk(value, segs);
        continue;
      }
      dropped.push(path);
    }
  };
  if (settings) walk(settings, []);
  return { settings: taken ? out : null, dropped };
}

/** The settings object of a pool for `provider` through the allowlist of its descriptor. */
export function allowedSessionSettings(provider: Provider, settings: ProviderSettings | null | undefined): AllowedSessionSettings {
  return filterSessionSettings(PROVIDER_DESCRIPTORS[provider].sessionSettingsAllowed, settings);
}

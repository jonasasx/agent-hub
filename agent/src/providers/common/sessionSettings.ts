// managed-machines-polish D4: the settings of the sessions of a pool (`providerSettings` of session.start/resume). Each adapter applies the object with the
// mechanism of its vendor. Review B2: the agent is the authority — only the leaves of the allowlist of the provider (`sessionSettingsAllowed` of its
// descriptor, default-deny) pass; every other key is dropped here with a `warn` naming the key, never the value. Requirement: Настройки сессий площадки
import { allowedSessionSettings, type Provider, type ProviderSettings } from '@agent-hub/shared';
import type { Logger } from '../../log.js';

/** The allowed leaves of the settings of the pool for `provider`, as nested objects; null — nothing to apply (no object, or nothing allowed in it). */
export function allowedSettings(provider: Provider, settings: ProviderSettings | undefined, log: Pick<Logger, 'warn'>, sessionId: string): ProviderSettings | null {
  const r = allowedSessionSettings(provider, settings);
  for (const key of r.dropped) log.warn('session setting ignored', { sessionId, key });
  return r.settings;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** A deep merge of two JSON objects: the objects merge key by key, anything else of `over` replaces the value of `base`. Neither argument is changed. */
export function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const prev = out[key];
    out[key] = isPlainObject(prev) && isPlainObject(value) ? deepMerge(prev, value) : value;
  }
  return out;
}

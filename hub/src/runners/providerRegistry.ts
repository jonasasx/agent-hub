// provider-unification D3: the providers of a machine as one list. The only place where «no data» means «as an old agent had it»:
// an agent below 1.23 sends `hello.claude` and `providers` and no `providerRegistry`, its capabilities come from `legacyCapabilities`.
import { MACHINE_LOGIN_PROVIDER, effectiveCapabilities, legacyCapabilities, usesMachineLogin, type Provider, type ProviderCapabilities, type RunnerProviderView } from '@agent-hub/shared';
import type { RunnerRow } from './repo.js';

export type ProviderSource = Pick<RunnerRow, 'provider_registry' | 'providers' | 'claude_login' | 'claude_version' | 'protocol_version'>;

export function runnerProviders(r: ProviderSource): RunnerProviderView[] {
  const out: RunnerProviderView[] = [];
  const fromColumns = (): RunnerProviderView | null =>
    r.claude_login ? { id: MACHINE_LOGIN_PROVIDER, version: r.claude_version, login: r.claude_login, capabilities: legacyCapabilities(MACHINE_LOGIN_PROVIDER, r.protocol_version) } : null;
  if (r.provider_registry) {
    for (const e of r.provider_registry) {
      out.push({
        id: e.id,
        version: e.version,
        login: e.login,
        ...(e.account ? { account: e.account } : {}),
        ...(e.models ? { models: e.models } : {}),
        capabilities: effectiveCapabilities(e.id, e.capabilities),
      });
    }
    if (!out.some(e => e.id === MACHINE_LOGIN_PROVIDER)) {
      const own = fromColumns();
      if (own) out.unshift(own);
    }
    return out;
  }
  const own = fromColumns();
  if (own) out.push(own);
  for (const p of r.providers ?? []) {
    out.push({
      id: p.id,
      version: p.version,
      login: p.login,
      ...(p.account ? { account: p.account } : {}),
      ...(p.models ? { models: p.models } : {}),
      capabilities: legacyCapabilities(p.id, r.protocol_version),
    });
  }
  return out;
}

/** The record of one provider on a machine; undefined — the machine has none (not installed, or an agent that does not know it). */
export function runnerProvider(r: ProviderSource, id: Provider): RunnerProviderView | undefined {
  return runnerProviders(r).find(e => e.id === id);
}

/**
 * The effective capabilities of a provider on a machine; none when the machine has no record of it. The exception is the provider
 * that signs in with the account of the machine: it is never «not installed», so without a record (a hello without `claude`) the
 * capabilities are those of the agent's protocol version.
 */
export function runnerCapabilities(r: ProviderSource, id: Provider): ProviderCapabilities {
  const own = runnerProvider(r, id);
  if (own) return own.capabilities;
  return usesMachineLogin(id) ? legacyCapabilities(id, r.protocol_version) : {};
}

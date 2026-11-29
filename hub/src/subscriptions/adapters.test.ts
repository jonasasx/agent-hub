// provider-unification 8.1: the adapters are chosen by the kind of sign-in of the descriptor, and the registry and the adapters agree.
import { describe, expect, it } from 'vitest';
import { PROVIDER_DESCRIPTORS, SUBSCRIPTION_PROVIDERS, providerDescriptor, type ProviderDescriptor } from '@agent-hub/shared';
import { SUBSCRIPTION_ADAPTERS, assertSubscriptionAdapters, subscriptionAdapter, wireSubscription } from './adapters.js';

const AUTH = (refresh: string, account = 'acc-1111') => JSON.stringify({ last_refresh: refresh, tokens: { account_id: account, access_token: 'a', refresh_token: 'r', id_token: 'i' } });

describe('subscription adapters', () => {
  it('every provider with subscriptions has the adapter of its kind of sign-in', () => {
    expect(() => assertSubscriptionAdapters()).not.toThrow();
    for (const id of SUBSCRIPTION_PROVIDERS) expect(subscriptionAdapter(id)).toBe(SUBSCRIPTION_ADAPTERS[providerDescriptor(id).login]);
  });

  it('a provider with subscriptions whose kind of sign-in has no adapter is an error naming the provider and the kind', () => {
    const fake = { acme: { login: 'endpoint', capabilities: { subscriptions: true } } } as unknown as Record<string, Pick<ProviderDescriptor, 'login' | 'capabilities'>>;
    expect(() => assertSubscriptionAdapters(fake)).toThrow(/"acme".*"endpoint"/);
    // a provider without the capability needs none, whatever its kind of sign-in
    const without = { acme: { login: 'endpoint', capabilities: {} } } as unknown as Record<string, Pick<ProviderDescriptor, 'login' | 'capabilities'>>;
    expect(() => assertSubscriptionAdapters(without)).not.toThrow();
    // no adapters at all: the real registry fails too
    expect(() => assertSubscriptionAdapters(PROVIDER_DESCRIPTORS, {})).toThrow(/no subscription adapter/);
  });

  it('the kinds differ as the credentials do: a pasted token against a sign-in kept by the hub', () => {
    for (const id of SUBSCRIPTION_PROVIDERS) {
      const a = subscriptionAdapter(id);
      const device = providerDescriptor(id).login === 'device-code';
      expect(a.pastedCredential).toBe(!device);
      expect(a.syncsHomes).toBe(device);
      expect(a.authRejectedKey).toBe(device ? 'hub.sessions.subAuthDevice' : 'hub.sessions.subAuthToken');
      expect(a.pushAuthKey).toBe(device ? 'hub.push.bodySubAuthDevice' : 'hub.push.bodySubAuthToken');
      expect(wireSubscription({ id: 'i', token: 't', provider: id })).toEqual(device ? { id: 'i', token: 't', provider: id } : { id: 'i', token: 't' });
      expect(a.probeModel(id, 'm')).toBe(device ? id : 'm');
      expect(!!a.acceptsRefresh).toBe(device);
    }
  });

  it('a device-code credential is checked and a rotated one replaces the stored one only when it is newer and of the same account', () => {
    const id = SUBSCRIPTION_PROVIDERS.find(p => providerDescriptor(p).login === 'device-code')!;
    const a = subscriptionAdapter(id);
    expect(() => a.check('not json')).toThrow();
    expect(() => a.check(AUTH('2026-10-31T12:00:00Z'))).not.toThrow();
    const stored = AUTH('2026-10-31T12:00:00Z');
    expect(a.acceptsRefresh!(stored, AUTH('2026-10-31T13:00:00Z'))).toBe(true);
    expect(a.acceptsRefresh!(stored, AUTH('2026-10-31T11:00:00Z'))).toBe(false);
    expect(a.acceptsRefresh!(stored, AUTH('2026-10-31T12:00:00Z'))).toBe(false);
    expect(a.acceptsRefresh!(stored, AUTH('2026-10-31T13:00:00Z', 'acc-2222'))).toBe(false);
    // an unreadable stored value is healed by any credential
    expect(a.acceptsRefresh!(null, AUTH('2026-10-31T09:00:00Z'))).toBe(true);
  });

  it('the probe machine: the token kind needs the limits protocol, the device-code kind the CLI of the provider on a new enough agent', () => {
    for (const id of SUBSCRIPTION_PROVIDERS) {
      const a = subscriptionAdapter(id);
      const device = providerDescriptor(id).login === 'device-code';
      expect(a.probeCapable(id, { protocol_version: '1.5', providers: null })).toBe(false);
      expect(a.probeCapable(id, { protocol_version: '1.23', providers: null })).toBe(!device);
      expect(a.probeCapable(id, { protocol_version: '1.23', providers: [{ id }] })).toBe(true);
      expect(a.probeCapable(id, { protocol_version: '1.10', providers: [{ id }] })).toBe(!device);
    }
  });
});

// provider-unification D7: what differs between the subscriptions of providers, as one adapter per KIND OF SIGN-IN of the provider
// (its descriptor's `login`), not per name: a token pasted by the user (`machine-login`) and an auth.json of a device-code sign-in
// kept by the hub (`device-code`). The service, the limits and the sessions of the hub call the adapter, they never ask which
// provider it is. A provider with the capability `subscriptions` and a kind of sign-in without an adapter is refused at the start
// of the hub (`assertSubscriptionAdapters`).
import {
  PROVIDER_DESCRIPTORS,
  codexCredentialSchema,
  protocolAtLeast,
  CODEX_SUBSCRIPTIONS_PROTOCOL,
  LIMITS_PROTOCOL,
  providerDescriptor,
  type Provider,
  type ProviderDescriptor,
  type ProviderLoginKind,
} from '@agent-hub/shared';
import { codexAuthInfo, codexHint, tokenHint } from './crypto.js';

/** The machine as the limits probe sees it. */
export interface ProbeMachine {
  protocol_version: string | null;
  providers: Array<{ id: string }> | null;
}

/** The subscription of a command to an agent: `provider` only for the kinds that are not the account of the machine (the wire of 1.4 stays). */
export interface WireSubscription {
  id: string;
  token: string;
  provider?: Provider;
}

export interface SubscriptionProviderAdapter {
  readonly login: ProviderLoginKind;
  /** The credential is a value the user pastes (PUT /token replaces it); otherwise it comes from a sign-in on a machine. */
  readonly pastedCredential: boolean;
  /** The note of a session when the credential is rejected: what to do depends on the kind of the credential. */
  readonly authRejectedKey: 'hub.sessions.subAuthToken' | 'hub.sessions.subAuthDevice';
  /** The push body for the same event. */
  readonly pushAuthKey: 'hub.push.bodySubAuthToken' | 'hub.push.bodySubAuthDevice';
  /** The machines keep a copy of the credential (a home per subscription): the registry tells them which ones may live. */
  readonly syncsHomes: boolean;
  /** Throws when `credential` is not a value of this kind. */
  check(credential: string): void;
  /** What the UI shows of the credential. */
  hint(credential: string): string;
  /**
   * An update of the credential from an agent that rotated it: does `next` replace `stored` (null — unreadable)? Absent — the agent
   * never rotates this kind of credential.
   */
  acceptsRefresh?(stored: string | null, next: string): boolean;
  /** The command subscription for an agent. */
  wire(provider: Provider, cred: { id: string; token: string }): WireSubscription;
  /** Can a probe turn of the limits run on the machine? */
  probeCapable(provider: Provider, machine: ProbeMachine): boolean;
  /** The model of a probe turn; `fallback` is the configured one. */
  probeModel(provider: Provider, fallback: string): string;
}

/** A token the user pastes (the account of the machine of the provider). */
const tokenAdapter: SubscriptionProviderAdapter = {
  login: 'machine-login',
  pastedCredential: true,
  authRejectedKey: 'hub.sessions.subAuthToken',
  pushAuthKey: 'hub.push.bodySubAuthToken',
  syncsHomes: false,
  check: () => undefined,
  hint: tokenHint,
  wire: (_provider, cred) => ({ id: cred.id, token: cred.token }),
  probeCapable: (_provider, m) => protocolAtLeast(m.protocol_version, LIMITS_PROTOCOL),
  probeModel: (_provider, fallback) => fallback,
};

/** An auth.json of a device-code sign-in on a machine of the user, kept by the hub. */
const deviceCodeAdapter: SubscriptionProviderAdapter = {
  login: 'device-code',
  pastedCredential: false,
  authRejectedKey: 'hub.sessions.subAuthDevice',
  pushAuthKey: 'hub.push.bodySubAuthDevice',
  syncsHomes: true,
  check: credential => {
    codexCredentialSchema.parse(credential);
  },
  hint: codexHint,
  // compare-and-swap by the CLI's own last_refresh: a stale write-back (an old process, another machine, a re-login in between)
  // never replaces a newer sign-in; another account never replaces the stored one
  acceptsRefresh: (stored, next) => {
    const was = stored === null ? { accountId: null, refreshedAt: null } : codexAuthInfo(stored);
    const now = codexAuthInfo(next);
    if (was.accountId && now.accountId !== was.accountId) return false;
    return !(was.refreshedAt !== null && (now.refreshedAt === null || now.refreshedAt <= was.refreshedAt));
  },
  wire: (provider, cred) => ({ id: cred.id, token: cred.token, provider }),
  probeCapable: (provider, m) => protocolAtLeast(m.protocol_version, CODEX_SUBSCRIPTIONS_PROTOCOL) && !!m.providers?.some(p => p.id === provider),
  // the probe of an account-read provider names no model: the provider id is the label the agent expects
  probeModel: provider => provider,
};

export const SUBSCRIPTION_ADAPTERS: Partial<Record<ProviderLoginKind, SubscriptionProviderAdapter>> = {
  'machine-login': tokenAdapter,
  'device-code': deviceCodeAdapter,
};

/** The adapter of a provider that has subscriptions; throws for one whose kind of sign-in has none. */
export function subscriptionAdapter(provider: Provider, adapters: Partial<Record<ProviderLoginKind, SubscriptionProviderAdapter>> = SUBSCRIPTION_ADAPTERS): SubscriptionProviderAdapter {
  const a = adapters[providerDescriptor(provider).login];
  if (!a) throw new Error(`no subscription adapter for the kind of sign-in "${providerDescriptor(provider).login}" of provider "${provider}"`);
  return a;
}

/** The registry and the adapters agree: every provider with the capability `subscriptions` has an adapter for its kind of sign-in. */
export function assertSubscriptionAdapters(
  descriptors: Record<string, Pick<ProviderDescriptor, 'login' | 'capabilities'>> = PROVIDER_DESCRIPTORS,
  adapters: Partial<Record<ProviderLoginKind, SubscriptionProviderAdapter>> = SUBSCRIPTION_ADAPTERS,
): void {
  for (const id of Object.keys(descriptors)) {
    const d = descriptors[id]!;
    if ((d.capabilities as { subscriptions?: boolean }).subscriptions !== true) continue;
    if (!adapters[d.login]) throw new Error(`provider "${id}" has subscriptions but no subscription adapter for its kind of sign-in "${d.login}"`);
  }
}

/** The subscription of a command to an agent, by the adapter of the provider of the credential. */
export function wireSubscription(cred: { id: string; token: string; provider: Provider }): WireSubscription {
  return subscriptionAdapter(cred.provider).wire(cred.provider, cred);
}

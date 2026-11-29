/**
 * What the web knows about a provider on a machine (change provider-unification, stage 4B). The forms, the head, the list and
 * «Машины» choose behaviour by the capabilities of the provider's record in `RunnerView.providerRegistry` and by the descriptor in
 * shared/providers.ts, never by the provider's name (AGENTS.md, «равенство провайдеров»). The one place the web reads the registry.
 */
import {
  PROVIDERS,
  PROVIDER_LABELS,
  legacyCapabilities,
  providerDescriptor,
  providerLaunchBlock,
  providerHas,
  usesMachineLogin,
  type CapabilityName,
  type ModelOption,
  type Provider,
  type ProviderBlock,
  type ProviderCapabilities,
  type RunnerProviderView,
  type RunnerView,
} from '../../api/types';
import { t } from '../../i18n';

/** The record of the provider on the machine; undefined — the machine has none (not installed, or an agent that does not know it). */
export function runnerProvider(runner: RunnerView | null | undefined, provider: Provider): RunnerProviderView | undefined {
  return runner?.providerRegistry?.find(e => e.id === provider);
}

/**
 * The effective capabilities of the provider on the machine. No record: the provider that signs in with the account of the machine
 * is never «not installed», its capabilities come from the protocol version of the agent (as the hub reads it, `runnerCapabilities`).
 */
export function runnerCapabilities(runner: RunnerView | null | undefined, provider: Provider): ProviderCapabilities {
  const own = runnerProvider(runner, provider);
  if (own) return own.capabilities;
  return runner && usesMachineLogin(provider) ? legacyCapabilities(provider, runner.protocolVersion) : {};
}

/** Does the provider have the capability on the machine? */
export function providerCan(runner: RunnerView | null | undefined, provider: Provider, name: CapabilityName): boolean {
  const have = runnerCapabilities(runner, provider)[name];
  return have !== undefined && have !== false;
}

/** The text of a refusal to start a provider; the hub refuses with the same answer (`providerLaunchBlock`). */
export function providerBlockText(block: ProviderBlock, provider: Provider): string {
  const label = PROVIDER_LABELS[provider];
  if (block === 'unavailable') return t('newSession.provider.missing', { provider: label });
  if (block === 'endpoint-down') return t('newSession.provider.endpointDown', { provider: label });
  return t('newSession.provider.loginRequired', { provider: label });
}

/**
 * Why a provider is not offered on the machine; null — it is. `underSubscription`: a subscription of the registry will carry the
 * session, the sign-in of the machine is then not needed (the form passes whether the provider has an active subscription).
 */
export function providerUnavailable(runner: RunnerView | undefined, provider: Provider, underSubscription = false): string | null {
  if (!runner) return null;
  const block = providerLaunchBlock(provider, runnerProvider(runner, provider), underSubscription);
  return block ? providerBlockText(block, provider) : null;
}

/**
 * The provider a form starts with: the wanted one when the machine can start it, else the first of the registry that it can
 * (`wanted` null — the user chose none yet). When the machine can start none, the wanted one stays and its reason is shown.
 */
export function resolveProvider(runner: RunnerView | undefined, wanted: Provider | null | undefined, underSubscription: (p: Provider) => boolean): Provider {
  const startable = (p: Provider) => !providerUnavailable(runner, p, underSubscription(p));
  if (wanted && startable(wanted)) return wanted;
  return PROVIDERS.find(startable) ?? wanted ?? PROVIDERS[0];
}

/**
 * The models of a provider on a machine: what the machine reported. The provider that signs in with the account of the machine
 * reports none yet (stage 5): the hub's list stands in for it.
 */
export function providerModels(runner: RunnerView | undefined, provider: Provider, hubModels: ModelOption[]): ModelOption[] {
  const own = runnerProvider(runner, provider)?.models;
  if (own?.length) return own.map(m => ({ ...m, displayName: m.displayName || m.value }));
  return usesMachineLogin(provider) ? hubModels : [];
}

/** «почта · тариф» of the account the provider is signed in with on the machine. */
export function accountLine(runner: RunnerView | undefined, provider: Provider): string | null {
  const a = runnerProvider(runner, provider)?.account;
  if (!a) return null;
  return [a.email, a.plan].filter(Boolean).join(' · ') || null;
}

/** The second line of a provider option: the endpoint of a provider that signs in with one, else the account, else the vendor. */
export function providerSubline(runner: RunnerView | undefined, provider: Provider): string {
  const d = providerDescriptor(provider);
  if (d.login === 'endpoint') return t('newSession.provider.endpointSub');
  return accountLine(runner, provider) ?? d.vendor;
}

/** The effort levels the chip offers: the provider has `effort` on the machine and the model names levels. */
export function effortLevels(runner: RunnerView | undefined, provider: Provider, models: ModelOption[], model: string): string[] {
  if (!providerCan(runner, provider, 'effort')) return [];
  return models.find(m => m.value === model)?.efforts ?? [];
}

/** The provider has no sign-in of its own: the account of the machine, which the agent checks (`login` of the record). */
export function needsMachineLogin(runner: RunnerView | undefined, provider: Provider): boolean {
  if (!usesMachineLogin(provider)) return false;
  const login = runnerProvider(runner, provider)?.login;
  return login === 'missing' || login === 'rejected';
}

/** How the provider signs in on a machine (the kind decides the row on «Машины» and the form of a subscription). */
export const loginKind = (provider: Provider) => providerDescriptor(provider).login;

/** How the limits of the provider's subscriptions are measured: a probe turn of a small model, a read of the account, or not at all (its descriptor). */
export const limitsMechanism = (provider: Provider): ProviderCapabilities['limits'] => providerDescriptor(provider).capabilities.limits;

/** Does the provider offer subscriptions of the registry (its descriptor has the capability)? */
export const hasSubscriptions = (provider: Provider): boolean => providerHas(provider, 'subscriptions');

/** Level of the context window the provider reports: categories (`breakdown`), the fill only (`summary`) or nothing. */
export function contextLevel(runner: RunnerView | undefined, provider: Provider): ProviderCapabilities['contextUsage'] {
  return runnerCapabilities(runner, provider).contextUsage;
}

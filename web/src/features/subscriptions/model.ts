/**
 * Pure helpers of the subscriptions UI (change claude-subscriptions, design P8, P9).
 * Requirements: Реестр подписок; Последний выбор подписки; Выбор подписки при запуске и handoff; Подписка в шапке
 * вкладки и переключение; Поведение без подписок; Агент без поддержки подписок; Исчерпан лимит подписки.
 */
import { PROVIDER_LABELS, SUBSCRIPTION_PROVIDERS, type Provider, type RunnerView, type SessionView, type SubscriptionView, type SubscriptionsResponse } from '../../api/types';
import { fmt, t } from '../../i18n';
import { providerCan } from '../providers/providers';
import { isManaged } from '../managed/model';

/** «Коннекторы claude.ai …» (Requirement: Ограничения сессии под подпиской). */
export const connectorsHint = (): string => t('subscriptions.hint.connectors');
export const machineLogin = (): string => t('subscriptions.machineLogin');

/** Per-provider values of the registry (default choice, connectors hint); none for a provider without subscriptions. */
export function providerSubs(subs: SubscriptionsResponse | null | undefined, provider: Provider): { lastChoiceId: string | null; defaultId: string | null; connectorsHint?: boolean } | undefined {
  return (subs?.byProvider as Partial<Record<Provider, { lastChoiceId: string | null; defaultId: string | null; connectorsHint?: boolean }>> | undefined)?.[provider];
}

/** Active subscriptions of a provider in the order of the registry. */
export function activeSubs(subs: SubscriptionsResponse | null, provider: Provider): SubscriptionView[] {
  return subs ? subs.subscriptions.filter(s => !s.retired && s.provider === provider).sort((a, b) => a.position - b.position) : [];
}

export function retiredSubs(subs: SubscriptionsResponse | null, provider: Provider): SubscriptionView[] {
  return subs ? subs.subscriptions.filter(s => s.retired && s.provider === provider) : [];
}

/** Retired subscriptions of every provider (the usage screen keeps their names). */
export function retiredAllSubs(subs: SubscriptionsResponse | null): SubscriptionView[] {
  return subs ? subs.subscriptions.filter(s => s.retired) : [];
}

/** The hint under the subscription field: the hub says per provider whether a subscription costs the connectors of its own account. */
export const connectorsHintFor = (subs: SubscriptionsResponse | null | undefined, provider: Provider): boolean => !!subs?.connectorsHint && !!providerSubs(subs, provider)?.connectorsHint;

/** Active subscriptions of every provider in the order of the registry (the limits screen). */
export function activeAllSubs(subs: SubscriptionsResponse | null): SubscriptionView[] {
  return subs ? subs.subscriptions.filter(s => !s.retired).sort((a, b) => a.position - b.position) : [];
}

/**
 * The agent of the machine cannot run a session of the provider under a subscription of the registry (no capability `subscriptions`). A managed machine is never
 * outdated (managed-machines-polish D5): the hub picks the version of its agent; a real mismatch is refused by the hub (`managed_mismatch`, `subscription_required`).
 */
export const subscriptionsOutdated = (runner: RunnerView | undefined, provider: Provider): boolean => !!runner && !isManaged(runner) && !providerCan(runner, provider, 'subscriptions');

/** «Claude»/«Codex» — the vendor mark next to the name of a subscription. */
export const providerLabel = (provider: Provider): string => PROVIDER_LABELS[provider];

/** Providers that have anything in the registry or can be added to it (qwen has no subscriptions, qwen-provider D6). */
export const REGISTRY_PROVIDERS: readonly Provider[] = SUBSCRIPTION_PROVIDERS;

/**
 * The full order for PUT /api/subscriptions/order after `next` reordered the active subscriptions of `provider`:
 * the other providers keep their places, the slots of `provider` are filled in the new order.
 */
export function fullOrder(subs: SubscriptionsResponse | null, provider: Provider, next: string[]): string[] {
  const all = activeAllSubs(subs);
  const queue = [...next];
  return all.map(s => (s.provider === provider ? (queue.shift() ?? s.id) : s.id));
}

/**
 * Requirement: Поведение без подписок — no field, no switch while the registry has no active subscription, or while
 * the hub keeps no tokens (`enabled: false`, no SUBSCRIPTION_TOKEN_KEY): every launch runs under the machine login then.
 */
export function hasActive(subs: SubscriptionsResponse | null, provider: Provider): boolean {
  return !!subs?.enabled && activeSubs(subs, provider).length > 0;
}

/** «1.4» ≥ «1.4»: numeric comparison of dotted versions; an unknown version is not enough. */
export function protocolAtLeast(version: string | null | undefined, min: string): boolean {
  if (!version) return false;
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  if (a.some(x => !Number.isFinite(x))) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/** «03:40» for today, «28.10 03:40» for another day, in the browser time zone. */
export function clock(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const time = fmt.time(d);
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? time : `${fmt.dayMonth(d)} ${time}`;
}

/** The limit of a subscription while it has not reset yet; null otherwise. */
export function limitUntil(s: Pick<SubscriptionView, 'limitResetsAt'>, now: Date = new Date()): string | null {
  if (!s.limitResetsAt) return null;
  const at = Date.parse(s.limitResetsAt);
  return Number.isFinite(at) && at > now.getTime() ? t('subscriptions.limitUntil', { time: clock(s.limitResetsAt, now) }) : null;
}

/** An option of a subscription select: the name, a known limit or a rejected token in brackets. */
export function optionLabel(s: SubscriptionView, now: Date = new Date()): string {
  const marks = [limitUntil(s, now), s.tokenRejected ? t('subscriptions.tokenRejected') : null].filter(Boolean);
  return marks.length ? `${s.name} (${marks.join(', ')})` : s.name;
}

/** A short option for the «⋯» menu of the tab head (UI review M5): «Имя · до 13:06», «Имя · токен отклонён». */
export function shortOptionLabel(s: SubscriptionView, now: Date = new Date()): string {
  const until = limitUntil(s, now) ? t('subscriptions.limitUntilShort', { time: clock(s.limitResetsAt!, now) }) : null;
  const marks = [until, s.tokenRejected ? t('subscriptions.tokenRejected') : null].filter(Boolean);
  return [s.name, ...marks].join(' · ');
}

/**
 * The warning under the form field for the chosen subscription (UI review C3: the preselection stays the last choice,
 * but a known limit or a rejected token is said aloud). null — nothing to warn about.
 */
export function choiceWarning(s: SubscriptionView | undefined, now: Date = new Date()): { level: 'warn' | 'bad'; text: string } | null {
  if (!s) return null;
  if (s.tokenRejected) return { level: 'bad', text: t('subscriptions.warn.tokenRejected') };
  const at = s.limitResetsAt ? Date.parse(s.limitResetsAt) : NaN;
  if (Number.isFinite(at) && at > now.getTime()) return { level: 'warn', text: t('subscriptions.warn.limit', { time: clock(s.limitResetsAt!, now) }) };
  return null;
}

/** `…abcd`: the only part of a token the browser ever sees. */
export const tokenMask = (hint: string) => `…${hint}`;

/**
 * What the form field «Подписка» is for the chosen runner: hidden (empty registry or no API), a hint instead of the
 * field (agent older than 1.4) or the select.
 */
export function formField(subs: SubscriptionsResponse | null, runner: RunnerView | undefined, provider: Provider): 'hidden' | 'outdated' | 'select' {
  if (!hasActive(subs, provider)) return 'hidden';
  if (subscriptionsOutdated(runner, provider)) return 'outdated';
  return 'select';
}

export const outdatedText = (runnerName: string) => t('subscriptions.outdated', { runner: runnerName });

/** The subscription a form starts with: the hub's default (the last choice if active, else the first active one). */
export function initialChoice(subs: SubscriptionsResponse | null, provider: Provider): string {
  const active = activeSubs(subs, provider);
  const def = providerSubs(subs, provider)?.defaultId;
  if (def && active.some(s => s.id === def)) return def;
  return active[0]?.id ?? '';
}

/**
 * The subscription of a session in the tab head (Requirement: Подписка в шапке вкладки и переключение):
 * - `hidden` — empty registry / no API. Mode `none` comes from the moment of the view (empty registry then): with
 *   active subscriptions now it is stale and the state is derived from the runner's protocol and the subscription;
 * - `outdated` — the machine's agent is older than 1.4: «вход машины», no switch;
 * - `select` — the select; `value` is the subscription of the live process ('' — the machine login) or, for a session
 *   without a process, the subscription resume will use (`next` — «продолжит под»). «A process» is the hub's own
 *   (`processAlive`), not a terminal writing the transcript (`externalActive`): resume would start a new process.
 */
export type HeadState = { kind: 'hidden' } | { kind: 'outdated' } | { kind: 'select'; value: string; next: boolean };

export function headState(s: SessionView, subs: SubscriptionsResponse | null, runner: RunnerView | undefined): HeadState {
  const provider = s.provider;
  if (!hasActive(subs, provider)) return { kind: 'hidden' };
  if (s.subscriptionMode === 'none') {
    // stale (the view was built while the registry was empty): derive from the runner, unknown runner — nothing to show
    if (!runner) return { kind: 'hidden' };
    if (subscriptionsOutdated(runner, provider)) return { kind: 'outdated' };
  }
  if (s.subscriptionMode === 'agent_outdated' || (runner && runner.protocolVersion && subscriptionsOutdated(runner, provider))) return { kind: 'outdated' };
  if (s.processAlive) return { kind: 'select', value: s.subscription?.id ?? '', next: false };
  return { kind: 'select', value: initialChoice(subs, provider), next: true };
}

/** A name for a subscription id: retired ones too (history); null for an unknown id. */
export function subName(subs: SubscriptionsResponse | null, id: string | null | undefined): string | null {
  if (!id) return null;
  return subs?.subscriptions.find(s => s.id === id)?.name ?? null;
}

// ---------- the usage screen (Requirement: Учёт ходов и расход по подпискам) ----------

export type UsagePeriod = 'today' | '7d' | '30d' | 'dates';
export const usagePeriods = (): Array<{ value: UsagePeriod; label: string }> => [
  { value: 'today', label: t('subscriptions.period.today') },
  { value: '7d', label: t('subscriptions.period.7d') },
  { value: '30d', label: t('subscriptions.period.30d') },
  { value: 'dates', label: t('subscriptions.period.dates') },
];

const DAY = 86_400_000;

/** `YYYY-MM-DD` of a local date. */
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * The interval of a period, ISO. «Сегодня» — from the local midnight; «Даты» — whole local days, `to` inclusive.
 * Returns an error text for a bad pair of dates.
 */
export function usageRange(period: UsagePeriod, now: Date = new Date(), dates?: { from: string; to: string }): { from: string; to: string } | { error: string } {
  if (period === 'today') {
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return { from: from.toISOString(), to: now.toISOString() };
  }
  if (period === '7d' || period === '30d') {
    const days = period === '7d' ? 7 : 30;
    return { from: new Date(now.getTime() - days * DAY).toISOString(), to: now.toISOString() };
  }
  const f = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dates?.from ?? '');
  const e = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dates?.to ?? '');
  if (!f || !e) return { error: t('subscriptions.range.bothDates') };
  const from = new Date(Number(f[1]), Number(f[2]) - 1, Number(f[3]));
  const to = new Date(Number(e[1]), Number(e[2]) - 1, Number(e[3]) + 1);
  if (from >= to) return { error: t('subscriptions.range.startAfterEnd') };
  if (to.getTime() - from.getTime() > 366 * DAY) return { error: t('subscriptions.range.tooLong') };
  return { from: from.toISOString(), to: to.toISOString() };
}

export const fmtInt = (n: number) => fmt.number(n);

/** Moves `id` by `delta` places among the active ids; null when it cannot move. */
export function moved(ids: string[], id: string, delta: number): string[] | null {
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return null;
  const next = [...ids];
  next.splice(i, 1);
  next.splice(j, 0, id);
  return next;
}

/** Puts `id` before `beforeId` (drag and drop); `beforeId` null — to the end. */
export function movedBefore(ids: string[], id: string, beforeId: string | null): string[] | null {
  if (id === beforeId || !ids.includes(id)) return null;
  const rest = ids.filter(x => x !== id);
  const at = beforeId === null ? rest.length : rest.indexOf(beforeId);
  if (at < 0) return null;
  rest.splice(at, 0, id);
  return rest.join() === ids.join() ? null : rest;
}

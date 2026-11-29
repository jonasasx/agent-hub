/**
 * The utility model on the web (change provider-unification, stage 6C, design D4): the user's choice of the provider and the model
 * that name a session, write a handoff draft and detect a project. The hub answers 409 `utility_not_configured` (no choice yet) or
 * 409 `utility_unavailable` (the chosen provider cannot answer now, `reason`); the three places that ask (the title, the handoff
 * form, the project line) read both the same way. The provider is data of the answer (`options`, `provider`), never a name here.
 */
import { create } from 'zustand';
import {
  PROVIDER_LABELS,
  UTILITY_NOT_CONFIGURED,
  UTILITY_UNAVAILABLE,
  UTILITY_UNAVAILABLE_REASONS,
  type Provider,
  type UtilityOption,
  type UtilityPreferences,
  type UtilityUnavailableReason,
} from '../../api/types';
import { api, ApiError, type HandoffDraft } from '../../api/client';
import { t } from '../../i18n';
import { useStore } from '../../store';
import { openSettings } from '../settings/Settings';

export type UtilityProblem =
  | { code: typeof UTILITY_NOT_CONFIGURED; options: UtilityOption[] }
  | { code: typeof UTILITY_UNAVAILABLE; reason: UtilityUnavailableReason | null; providerLabel: string | null; options: UtilityOption[] };

const optionsOf = (v: unknown): UtilityOption[] => (Array.isArray(v) ? (v as UtilityOption[]) : []);

/** The utility error of a failed request (409 with the code), or null for any other error. */
export function utilityProblem(err: unknown): UtilityProblem | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const body = err.body ?? {};
  if (err.code === UTILITY_NOT_CONFIGURED) return { code: UTILITY_NOT_CONFIGURED, options: optionsOf(body.options) };
  if (err.code !== UTILITY_UNAVAILABLE) return null;
  const reason = UTILITY_UNAVAILABLE_REASONS.find(r => r === body.reason) ?? null;
  const provider = typeof body.provider === 'string' ? (body.provider as Provider) : null;
  return { code: UTILITY_UNAVAILABLE, reason, providerLabel: provider ? (PROVIDER_LABELS[provider] ?? provider) : null, options: optionsOf(body.options) };
}

/** The key the hub renders each reason with (`hub.utility.unavailable*`): a failed draft carries the key, not the reason. */
const HUB_KEY_REASON: Record<string, UtilityUnavailableReason> = {
  'hub.utility.unavailableOffline': 'offline',
  'hub.utility.unavailableNotReady': 'not_ready',
  'hub.utility.unavailableLoginRejected': 'login_rejected',
  'hub.utility.unavailableLimit': 'limit',
  'hub.utility.unavailableTimeout': 'timeout',
  'hub.utility.unavailableOutdated': 'agent_outdated',
  'hub.utility.unavailableFailed': 'failed',
};

/** The utility error of a failed handoff draft (`errorCode`, `utilityOptions`, the reason from the key of its text), or null. */
export function draftUtilityProblem(d: HandoffDraft | undefined): UtilityProblem | null {
  if (d?.status !== 'error') return null;
  const options = optionsOf(d.utilityOptions);
  if (d.errorCode === UTILITY_NOT_CONFIGURED) return { code: UTILITY_NOT_CONFIGURED, options };
  if (d.errorCode !== UTILITY_UNAVAILABLE) return null;
  const label = d.errorI18n?.params?.provider;
  return { code: UTILITY_UNAVAILABLE, reason: HUB_KEY_REASON[d.errorI18n?.key ?? ''] ?? null, providerLabel: typeof label === 'string' ? label : null, options };
}

/** «The utility model is unavailable: …» by the reason; the provider is named by its label. */
export function unavailableText(reason: UtilityUnavailableReason | null, providerLabel: string | null): string {
  const provider = providerLabel ?? t('utility.provider.unknown');
  return t(`utility.unavailable.${reason ?? 'failed'}`, { provider });
}

/** The text of a problem for a toast or a note. */
export function problemText(p: UtilityProblem): string {
  return p.code === UTILITY_NOT_CONFIGURED ? t('utility.notConfigured') : unavailableText(p.reason, p.providerLabel);
}

/** The link to the setting: the reason is shown, the way out is the choice in «Настройки → Сессии» (no automatic other provider). */
export const openUtilitySettings = (): void => openSettings('sessions');

// ---------- what the user has seen ----------

const CONFIRMED_KEY = 'agenthub.utility.confirmed.v1';
const NAMES_KEY = 'agenthub.utility.names.v1';

/** The key of the signed-in user: the browser is shared, what a user has seen is not another's. null — nobody signed in, nothing is stored. */
function userKey(base: string): string | null {
  const auth = useStore.getState().auth;
  return auth.kind === 'signed_in' ? `${base}:${auth.me.user.id}` : null;
}
const choiceKey = (provider: Provider, model: string) => `${provider}:${model}`;

/** The user chose (or kept) this model with their own hands: the note «chosen automatically» is not shown for it. */
export function isConfirmed(provider: Provider, model: string): boolean {
  try {
    const key = userKey(CONFIRMED_KEY);
    return key !== null && localStorage.getItem(key) === choiceKey(provider, model);
  } catch {
    return false;
  }
}

export function markConfirmed(provider: Provider, model: string): void {
  try {
    const key = userKey(CONFIRMED_KEY);
    if (key) localStorage.setItem(key, choiceKey(provider, model));
  } catch {
    // no storage: the note shows again
  }
}

/**
 * The hub chose by itself: exactly one provider is offered and the stored model is the first of its list (the hub takes the first
 * model, which may be the most expensive one), and the user has not confirmed it here.
 */
export function chosenAutomatically(prefs: UtilityPreferences): boolean {
  const { provider, model, options } = prefs;
  if (!provider || !model || options.length !== 1) return false;
  const only = options[0]!;
  return only.provider === provider && only.models[0]?.value === model && !isConfirmed(provider, model);
}

// display names the user has seen: a choice whose provider is offline still shows the name of its model, not the raw id
export function rememberNames(options: UtilityOption[]): void {
  try {
    const key = userKey(NAMES_KEY);
    if (!key) return;
    const names = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, string>;
    for (const o of options) for (const m of o.models) names[choiceKey(o.provider, m.value)] = m.displayName;
    localStorage.setItem(key, JSON.stringify(names));
  } catch {
    // no storage: the id is shown
  }
}

export function knownModelName(provider: Provider, model: string): string {
  try {
    const key = userKey(NAMES_KEY);
    return key ? ((JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, string>)[choiceKey(provider, model)] ?? model) : model;
  } catch {
    return model;
  }
}

// ---------- the choice at the first utility turn ----------

export interface UtilityAsk {
  options: UtilityOption[];
  /** Everyone who asked while the question was open: all continue after the one choice. */
  waiters: ((chosen: boolean) => void)[];
}
interface AskState {
  req: UtilityAsk | null;
}
export const useUtilityAsk = create<AskState>()(() => ({ req: null }));

/** Asks the user for the choice; true — the choice is saved, false — cancelled. One question at a time: a second asker joins the open one and gets the same answer. */
export function askUtilityChoice(options: UtilityOption[]): Promise<boolean> {
  return new Promise(resolve => {
    const open = useUtilityAsk.getState().req;
    if (open) {
      open.waiters.push(resolve);
      return;
    }
    useUtilityAsk.setState({ req: { options, waiters: [resolve] } });
  });
}

/** Closes the question `req` (the one the caller was shown); a question that is no longer the current one is left alone. */
export function finishUtilityAsk(chosen: boolean, req: UtilityAsk | null = useUtilityAsk.getState().req): void {
  if (!req || useUtilityAsk.getState().req !== req) return;
  useUtilityAsk.setState({ req: null });
  for (const resolve of req.waiters) resolve(chosen);
}

/** Saves the choice (PUT); remembers it as made by the user. */
export async function saveUtilityChoice(provider: Provider, model: string): Promise<UtilityPreferences> {
  const saved = await api.setUtilityPreferences({ provider, model });
  markConfirmed(provider, model);
  return saved;
}

/** Cancelled at the question of the choice: the action is not done, nothing changes, nothing is shown. */
export class UtilityChoiceCancelled extends Error {
  constructor() {
    super('utility choice cancelled');
  }
}

/**
 * Runs a user action that makes a utility turn. 409 `utility_not_configured`: asks for the choice from the options of the answer and
 * repeats the action once; cancel — `UtilityChoiceCancelled`. Any other error goes to the caller as it is.
 */
export async function withUtilityChoice<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const problem = utilityProblem(err);
    if (problem?.code !== UTILITY_NOT_CONFIGURED) throw err;
    if (!(await askUtilityChoice(problem.options))) throw new UtilityChoiceCancelled();
    return run();
  }
}

/** A toast for a utility error with the way to the setting; false — not a utility error. */
export function toastUtilityProblem(title: string, err: unknown): boolean {
  const problem = utilityProblem(err);
  if (!problem) return false;
  useStore.getState().pushToast({ title, text: problemText(problem), color: 'var(--bad)', action: { label: t('utility.changeLink'), run: openUtilitySettings } });
  return true;
}

// The utility model of the user (change provider-unification, design D4): one place where the hub runs a one-off turn of a model —
// the session title, the handoff draft, the project classifier. The provider and the model are the user's choice (user_preferences),
// the turn goes to an online machine of the user that has the provider ready, and a provider that cannot answer is an error with a
// reason: the hub never moves the turn to another provider.
import type { FastifyBaseLogger } from 'fastify';
import {
  IMAGES_PROTOCOL,
  UTILITY_NOT_CONFIGURED,
  UTILITY_UNAVAILABLE,
  utilityReasonCode,
  PROVIDERS,
  PROVIDER_LABELS,
  isSubscriptionProvider,
  providerHas,
  providerLaunchBlock,
  protocolAtLeast,
  usesMachineLogin,
  type Provider,
  type TurnFailure,
  type UtilityOption,
  type UtilityPreferences,
  type UtilityUnavailableReason,
} from '@agent-hub/shared';
import type { Db } from '../db/db.js';
import type { AgentGateway } from '../runners/agentGateway.js';
import { CommandError } from '../runners/agentGateway.js';
import { runnerCapabilities, runnerProvider } from '../runners/providerRegistry.js';
import type { RunnerRow } from '../runners/repo.js';
import { redactSecrets } from '../projects/haiku.js';
import { HttpError } from '../sessions/service.js';
import { wireSubscription } from '../subscriptions/adapters.js';
import type { SubscriptionCredFull, SubscriptionService } from '../subscriptions/service.js';

/** A user action (title, handoff) with no choice made asks for it; the background classifier never chooses for the user. */
export type UtilityPurpose = 'user-action' | 'background';

const DEFAULT_TIMEOUT_MS = 120_000;
/** The text of an agent's error that reaches the 409 body, the logs and `handoff_drafts.error`. */
const ERROR_TEXT_MAX = 300;

/**
 * A machine has the provider when it reports a record. The provider that signs in with the account of the machine is never «not installed» on an agent
 * that sends no registry (a hello below 1.23 without `claude`, as in `runnerCapabilities`); a registry is complete, what is not in it is not there.
 */
const hasProvider = (m: MachineRow, provider: Provider): boolean => runnerProvider(m, provider) !== undefined || (usesMachineLogin(provider) && m.provider_registry == null);

/** 409 utility_not_configured: no choice yet; `options` — what the user can choose from. */
export class UtilityNotConfiguredError extends HttpError {
  constructor(readonly options: UtilityOption[]) {
    super(409, UTILITY_NOT_CONFIGURED, { key: 'hub.utility.notConfigured' }, { options });
  }
}

const UNAVAILABLE_KEYS: Record<UtilityUnavailableReason, string> = {
  offline: 'hub.utility.unavailableOffline',
  not_ready: 'hub.utility.unavailableNotReady',
  login_rejected: 'hub.utility.unavailableLoginRejected',
  limit: 'hub.utility.unavailableLimit',
  timeout: 'hub.utility.unavailableTimeout',
  agent_outdated: 'hub.utility.unavailableOutdated',
  failed: 'hub.utility.unavailableFailed',
};

/** 409 utility_unavailable: the chosen provider cannot run the turn now; `reason` says why, `options` lets the user choose another one. */
export class UtilityUnavailableError extends HttpError {
  constructor(
    readonly reason: UtilityUnavailableReason,
    readonly provider: Provider,
    options: UtilityOption[],
    error?: string,
  ) {
    super(409, UTILITY_UNAVAILABLE, { key: UNAVAILABLE_KEYS[reason], params: { provider: PROVIDER_LABELS[provider], ...(error ? { error } : {}) } }, { reason, provider, options });
  }
}

export interface UtilityServiceOptions {
  db: Db;
  agents: AgentGateway;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
  /** Subscriptions of the registry: the turn of a provider that has them runs under one (the default, else the first without a limit). */
  subscriptions?: SubscriptionService | undefined;
  /** The models the user's machines list for a provider (empty — unknown). */
  models: (userId: string, provider: Provider) => Promise<Array<{ value: string; displayName: string }>>;
  timeoutMs?: number | undefined;
}

type MachineRow = Pick<RunnerRow, 'id' | 'name' | 'is_utility' | 'online' | 'protocol_version' | 'providers' | 'provider_registry' | 'claude_login' | 'claude_version'>;

/** The answer and where it came from. */
export interface UtilityResult {
  text: string;
  runnerId: string;
  provider: Provider;
  model: string;
}

export interface UtilityRun {
  prompt: string;
  systemPrompt: string;
  purpose: UtilityPurpose;
  timeoutMs?: number | undefined;
}

const COLUMNS = ['id', 'name', 'is_utility', 'online', 'protocol_version', 'providers', 'provider_registry', 'claude_login', 'claude_version'] as const;

export class UtilityService {
  constructor(private readonly o: UtilityServiceOptions) {}

  /** The stored choice; both null — not made. */
  async preferences(userId: string): Promise<UtilityPreferences> {
    const choice = (await this.stored(userId)) ?? { provider: null, model: null };
    return { ...choice, options: await this.options(userId) };
  }

  /** PUT: 400 for a provider without the capability or a model outside the list the machines give for it (an unknown list takes any model). */
  async choose(userId: string, provider: Provider, model: string): Promise<UtilityPreferences> {
    if (!providerHas(provider, 'utilityTurn')) throw new HttpError(400, 'invalid_provider', { key: 'hub.utility.invalidProvider', params: { provider: PROVIDER_LABELS[provider] } });
    const known = await this.o.models(userId, provider);
    // the value already stored is accepted even when no machine lists it now (a machine offline, a list that changed)
    const stored = await this.stored(userId);
    const isStored = stored?.provider === provider && stored.model === model;
    if (known.length && !isStored && !known.some(m => m.value === model))
      throw new HttpError(400, 'invalid_model', { key: 'hub.utility.invalidModel', params: { provider: PROVIDER_LABELS[provider] } });
    await this.store(userId, provider, model);
    return this.preferences(userId);
  }

  private async stored(userId: string): Promise<{ provider: Provider; model: string } | null> {
    const pref = await this.o.db.selectFrom('user_preferences').select(['utility_provider', 'utility_model']).where('user_id', '=', userId).executeTakeFirst();
    return pref?.utility_provider && pref.utility_model ? { provider: pref.utility_provider, model: pref.utility_model } : null;
  }

  /** The automatic choice: written only while nothing is chosen, so a choice made at the same moment (PUT) is never overwritten. */
  private async storeIfUnset(userId: string, provider: Provider, model: string): Promise<void> {
    await this.o.db
      .insertInto('user_preferences')
      .values({ user_id: userId, last_runner_id: null, last_provider: null, utility_provider: provider, utility_model: model })
      .onConflict(oc =>
        oc
          .column('user_id')
          .doUpdateSet({ utility_provider: provider, utility_model: model })
          .where(eb => eb.or([eb('user_preferences.utility_provider', 'is', null), eb('user_preferences.utility_model', 'is', null)])),
      )
      .execute();
  }

  private async store(userId: string, provider: Provider, model: string): Promise<void> {
    await this.o.db
      .insertInto('user_preferences')
      .values({ user_id: userId, last_runner_id: null, last_provider: null, utility_provider: provider, utility_model: model })
      .onConflict(oc => oc.column('user_id').doUpdateSet({ utility_provider: provider, utility_model: model }))
      .execute();
  }

  /**
   * The providers a utility turn can run on among the user's machines, each with its models. By the capability `utilityTurn` of the
   * machine's record, or, for the provider that signs in with the account of the machine on an agent without the command, by
   * `handoff.generate`. `onlineOnly` — only machines online now (the automatic choice), else every active machine (the settings).
   */
  async options(userId: string, o: { onlineOnly?: boolean } = {}): Promise<UtilityOption[]> {
    const all = await this.o.db.selectFrom('runners').select(COLUMNS).where('user_id', '=', userId).where('state', '=', 'active').execute();
    const machines = o.onlineOnly ? all.filter(m => this.o.agents.isOnline(m.id)) : all;
    const out: UtilityOption[] = [];
    for (const provider of PROVIDERS) {
      if (!providerHas(provider, 'utilityTurn')) continue;
      const hasSubscription = await this.hasSubscription(userId, provider);
      // a machine without any record of the provider does not offer it (the machine-login provider needs none)
      const usable = machines.some(m => {
        return hasProvider(m, provider) && this.route(m, provider) !== null && providerLaunchBlock(provider, runnerProvider(m, provider), hasSubscription) === null;
      });
      if (usable) out.push({ provider, label: PROVIDER_LABELS[provider], models: await this.o.models(userId, provider) });
    }
    return out;
  }

  private async hasSubscription(userId: string, provider: Provider): Promise<boolean> {
    const subs = this.o.subscriptions;
    return !!subs && providerHas(provider, 'subscriptions') && isSubscriptionProvider(provider) && (await subs.active(userId, provider)).length > 0;
  }

  /** `utility` — the command of the capability; `handoff` — the older command, for the machine-login provider on an agent without it; null — none. */
  private route(m: MachineRow, provider: Provider): 'utility' | 'handoff' | null {
    if (runnerCapabilities(m, provider).utilityTurn) return 'utility';
    if (usesMachineLogin(provider) && protocolAtLeast(m.protocol_version, IMAGES_PROTOCOL)) return 'handoff';
    return null;
  }

  /**
   * One turn of the user's utility model; the text of the answer. No choice yet: a user action with exactly one usable provider
   * chooses it (and stores it, the settings show it), else 409 utility_not_configured with the options; the background caller never
   * chooses. Nothing moves to another provider: 409 utility_unavailable with the reason.
   */
  async runUtility(userId: string, run: UtilityRun): Promise<UtilityResult> {
    // everything that goes to the model is redacted here, whoever the caller is: the endpoint may be one the user chose (Qwen)
    const r = { ...run, prompt: redactSecrets(run.prompt), systemPrompt: redactSecrets(run.systemPrompt) };
    const { provider, model } = await this.resolve(userId, r.purpose);
    const machines = (await this.o.db.selectFrom('runners').select(COLUMNS).where('user_id', '=', userId).where('state', '=', 'active').execute())
      .filter(m => this.o.agents.isOnline(m.id))
      .sort((a, b) => Number(b.is_utility) - Number(a.is_utility) || a.id.localeCompare(b.id));
    const unavailable = async (reason: UtilityUnavailableReason, error?: string) =>
      new UtilityUnavailableError(reason, provider, r.purpose === 'background' ? [] : await this.options(userId), error === undefined ? undefined : redactSecrets(error).slice(0, ERROR_TEXT_MAX));
    let reason: UtilityUnavailableReason = 'offline';
    let lastError: string | undefined;
    for (const m of machines) {
      const conn = this.o.agents.get(m.id);
      if (!conn) continue;
      // a machine with no record of the provider is not one of its machines: it neither runs the turn nor explains the failure
      // (the machine-login provider has no «not installed»: a hello without its record still counts)
      if (!hasProvider(m, provider)) continue;
      const record = runnerProvider(m, provider);
      // the model was chosen from the lists of all machines: a machine whose own list lacks it cannot answer
      if (record?.models?.length && !record.models.some(x => x.value === model)) continue;
      const cred = await this.cred(userId, m, provider);
      if (providerLaunchBlock(provider, record, !!cred) !== null) {
        if (reason === 'offline') reason = 'not_ready';
        continue;
      }
      const route = this.route(m, provider);
      if (!route) {
        reason = 'agent_outdated';
        continue;
      }
      const timeoutMs = r.timeoutMs ?? this.o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const subscription = cred ? wireSubscription(cred) : undefined;
      // the system prompt rides in the text: the command has one field for the request, a title or a classifier answer is the same turn
      const payload =
        route === 'utility'
          ? { provider, model, prompt: `${r.systemPrompt}\n\n---\n\n${r.prompt}`, ...(subscription ? { subscription } : {}) }
          : { transcript: r.prompt, model, systemPrompt: r.systemPrompt, ...(subscription ? { subscription } : {}) };
      try {
        const res = (await conn.request(route === 'utility' ? 'utility.generate' : 'handoff.generate', payload as never, timeoutMs)) as { text?: unknown } | undefined;
        if (typeof res?.text !== 'string' || !res.text.trim()) throw new Error('empty answer');
        return { text: res.text, runnerId: m.id, provider, model };
      } catch (err) {
        if (err instanceof CommandError && err.code === 'not_implemented') {
          reason = 'agent_outdated';
          continue;
        }
        if (err instanceof CommandError && err.failure) {
          const failed = await this.failureReason(userId, cred, err.failure);
          throw await unavailable(failed.reason, failed.error);
        }
        if (err instanceof CommandError && err.code === 'timeout') throw await unavailable('timeout');
        // not the account's or the subscription's: the next machine that can run the turn gets it
        lastError = redactSecrets((err as Error).message).slice(0, ERROR_TEXT_MAX);
        this.o.log.warn({ provider, runnerId: m.id, err: lastError }, 'utility turn failed');
      }
    }
    if (lastError !== undefined) throw await unavailable('failed', lastError);
    throw await unavailable(reason);
  }

  private async resolve(userId: string, purpose: UtilityPurpose): Promise<{ provider: Provider; model: string }> {
    const chosen = await this.stored(userId);
    if (chosen) return chosen;
    // the background caller only records why it skipped: the options of the settings are not worth three queries and a model list per provider
    if (purpose === 'background') throw new UtilityNotConfiguredError([]);
    const options = await this.options(userId, { onlineOnly: true });
    const only = options.length === 1 ? options[0] : undefined;
    const model = only?.models[0]?.value;
    if (purpose === 'user-action' && only && model) {
      await this.storeIfUnset(userId, only.provider, model);
      // what is stored now: a choice made by the user between the read above and the write wins
      const now = await this.stored(userId);
      if (now && (now.provider !== only.provider || now.model !== model)) return now;
      this.o.log.info({ provider: only.provider, model }, 'utility model chosen automatically');
      return { provider: only.provider, model };
    }
    throw new UtilityNotConfiguredError(options.length ? options : await this.options(userId));
  }

  /** The subscription the turn runs under: only for a provider that has them, the default one unless it has a limit or a rejected token. */
  private async cred(userId: string, m: MachineRow, provider: Provider): Promise<SubscriptionCredFull | null> {
    const subs = this.o.subscriptions;
    if (!subs || !providerHas(provider, 'subscriptions') || !isSubscriptionProvider(provider)) return null;
    return subs.credForGeneration(userId, m, undefined, provider);
  }

  /** A failure that is the subscription's or the account's marks the subscription as a session turn would; the reason goes to the user. */
  private async failureReason(userId: string, cred: SubscriptionCredFull | null, f: TurnFailure): Promise<{ reason: UtilityUnavailableReason; error?: string }> {
    const subs = this.o.subscriptions;
    if (f.kind === 'subscription_limit') {
      if (cred && subs) await subs.markLimit(cred.id, userId, f.resetsAt ? new Date(f.resetsAt) : null, f.limitType ?? null);
      return { reason: 'limit' };
    }
    if (f.kind === 'auth_rejected') {
      if (cred && subs) await subs.markRejected(cred.id, userId, cred.tokenUpdatedAt);
      return { reason: 'login_rejected' };
    }
    return { reason: 'failed', error: 'the account is unavailable (billing, block or organization)' };
  }
}

/** The `reason_code` of the skip row of the project classifier for an error of the utility model. */
export function skipReasonCode(err: UtilityNotConfiguredError | UtilityUnavailableError): string {
  return err instanceof UtilityUnavailableError ? utilityReasonCode(UTILITY_UNAVAILABLE, err.reason) : utilityReasonCode(UTILITY_NOT_CONFIGURED);
}

// Managed machines (change `compute-providers`, design D3-D5, D9, D10): the machine of a user in a pool and its one state machine of phases
// `absent → starting → running → stopping → asleep`, `failed` from any, `deleting` while it is destroyed. Every start issues a new agent token (the old
// one stops working) and waits for the hello of the managed agent up to MANAGED_START_TIMEOUT_SEC; several actions on a machine that is not running
// share one start (single-flight). The hub counts the wake reasons (activity.ts), puts an idle machine to sleep after the agent agrees, compares the
// phases with the providers (reconcile), recreates an outdated idle machine on the new agent build, stops the machine of a deactivated user and
// destroys its disk after the retention of the pool.
// Requirements: Создание машины при первой сессии; Пробуждение машины; Управляемый режим агента; Обновление версии машины; Деактивация пользователя;
// Сверка с провайдером; Активность управляемой машины; Засыпание машины по простою; Ручное усыпление машины; Клон домашнего репозитория.
import { randomUUID } from 'node:crypto';
import type { Selectable } from 'kysely';
import {
  PROTOCOL_VERSION,
  WORKSPACE_CLONE_CAPABILITY,
  expectedProviders,
  machineSleepCheckResultSchema,
  platformOfHome,
  projectDir,
  type I18nText,
  type ManagedMachineEvent,
  type ManagedDeniedPool,
  type ManagedMachineView,
  type Provider,
  type ProviderSettings,
  type RunnerView,
  type WakeReason,
  type WelcomeManaged,
} from '@agent-hub/shared';
import type { Db, ManagedMachinesTable } from '../db/db.js';
import type { HubBus } from '../bus.js';
import { CommandError, type AgentConnection, type AgentGateway } from '../runners/agentGateway.js';
import type { UiGateway } from '../ui/uiGateway.js';
import { getRunner, toRunnerView, versionLess, type RunnerRow } from '../runners/repo.js';
import { agentWsUrl, type AgentBuildInfo } from '../runners/agentBuild.js';
import { hashSecret, newSecret } from '../auth/secrets.js';
import { HttpError } from '../sessions/service.js';
import { KeyedSerial } from '../util/serial.js';
import { ensureMachineRows, ownerKeyOf, poolAllows } from './access.js';
import { machineSleepsAt, nextIdleSince, sameReasons, wakeReasons } from './activity.js';
import { keyed } from '../texts.js';
import { MANAGED_NOTES, accessDenied, managedError, startTimeoutReason } from './messages.js';
import { PROVIDER_CALL_TIMEOUT_MS, ProviderTimeoutError, withDeadline } from './deadline.js';

import { providerSettingsOf, type PoolRow, type PoolService } from './pools.js';
import type { MachineSpec, ManagedLog, ManagedProvider, PoolContext } from './provider.js';
import type { ManagedProviderRegistry } from './registry.js';

export type MachineRow = Selectable<ManagedMachinesTable>;

/** What the managed machines need of the sessions (set by app.ts: the services do not import each other). */
export interface ManagedSessionsPort {
  /** Puts every live session of the runner to sleep (session.stop); `note` — a note in each feed. Returns how many. */
  sleepLive(runnerId: string, note?: I18nText): Promise<number>;
  /** A note in the feed of a session. */
  note(sessionId: string, kind: string, text: I18nText): Promise<void>;
}

/** The terminals of the machines (terminal.ts): open ones keep a machine awake, a sleep or a deletion closes them. */
export interface ManagedTerminalsPort {
  count(runnerId: string): number;
  closeAll(runnerId: string, code: number, reason: string): void;
}

export interface ManagedServiceOptions {
  db: Db;
  bus: HubBus;
  agents: AgentGateway;
  ui: UiGateway;
  log: ManagedLog;
  registry: ManagedProviderRegistry;
  pools: PoolService;
  /** PUBLIC_URL: the agents connect to its /ws/agent unless the pool names another address. */
  publicUrl: string;
  /** The key of the owner hash of the provider (COOKIE_SECRET). */
  ownerSecret: string;
  /** The agent build the hub serves: the version of the machines (D4 «Обновление версии»). */
  latestAgent: () => AgentBuildInfo | null;
  startTimeoutMs: number;
  /** How long an agent may be away from a machine its provider runs before the machine fails (D4, reconcile: 5 min). */
  helloGraceMs?: number;
  /**
   * D4, D14 MANAGED_RECONNECT_GRACE_SEC: an action on a running machine whose agent is away waits this long for the agent to come back with its token
   * before the machine is started again (60 s).
   */
  reconnectGraceMs?: number;
  /** D14 MANAGED_PROVIDER_CALL_TIMEOUT_SEC: list, stop, destroy (120 s); the start has `startTimeoutMs`. */
  providerCallTimeoutMs?: number;
  /** Tests: the follow-up look after a start past its deadline (START_FOLLOW_UP_MS). */
  startFollowUpMs?: number;
  /** How long a machine.sleep.check may take (D5: 30 s). */
  sleepCheckTimeoutMs?: number;
  /** A sleep check without an answer is retried after this long (D5: 5 min). */
  sleepRetryMs?: number;
  /** How long a clone may take: not shorter than the agent's own limit (agent CLONE_TIMEOUT_MS, 30 min), so the agent ends a clone first. */
  cloneTimeoutMs?: number;
  now?: () => Date;
}

/** The wait of the hub for a clone by the agent: a minute past the agent's own limit (agent CLONE_TIMEOUT_MS). */
export const CLONE_WAIT_MS = 31 * 60_000;
/** The outcome of a sleep attempt as a refused launch sees it (`failed` — the attempt threw). */
type SleepOutcome = 'slept' | 'refused' | 'deferred' | 'not_running' | 'failed';

/** After a start past its deadline the provider is asked once more this much later (final review, A2). */
export const START_FOLLOW_UP_MS = 30_000;

/** D14 MANAGED_RECONNECT_GRACE_SEC by default. */
export const RECONNECT_GRACE_MS = 60_000;

/**
 * A failure that came from the provider (an exception of `start`, `stop`, `destroy`): stored with this prefix and with the secrets of the pool replaced.
 * The administrator sees the text, the owner a general localized reason (the text may describe the installation).
 */
export const PROVIDER_FAILURE_PREFIX = 'provider: ';

/** Is this stored reason one of the provider (not shown to the owner)? */
export function isProviderFailure(reason: string | null): boolean {
  return !!reason && reason.startsWith(PROVIDER_FAILURE_PREFIX);
}

/**
 * Statuses of a pool that start no machine (D13 `pool_unavailable`): the reason the user hears. The text of a failed check of the provider is the
 * administrator's (the pool card): the user hears the general text.
 */
function poolBlock(pool: PoolRow, provider: ManagedProvider | undefined): { reason: string | null } | null {
  if (pool.status === 'disabled') return { reason: 'the pool is disabled' };
  if (!provider) return { reason: 'the provider of the pool is not installed' };
  if (pool.status === 'error') return { reason: null };
  return null;
}

/**
 * B4 of the review: the machine was recreated for the build `update_target` and came back on the same old build it had (`update_from`): the provider
 * cannot deliver the build (its image is behind the hub). The hub does not recreate it again for the same target while the reported version is unchanged.
 */
export function updateNotApplied(m: Pick<MachineRow, 'update_target' | 'update_from'>, runnerVersion: string | null): boolean {
  return !!m.update_target && !!runnerVersion && m.update_from === runnerVersion && versionLess(runnerVersion, m.update_target);
}

/** The answer of a waiting action when the start of the machine failed; a reason of the provider — the general text. */
export function machineFailed(reason: string): HttpError {
  if (isProviderFailure(reason)) return new HttpError(502, 'machine_failed', keyed('hub.managed.machineFailedProvider'));
  return managedError(502, 'machine_failed', reason);
}

export class ManagedService {
  private readonly now: () => Date;
  /** One start of a machine at a time: every action waits for the same promise. */
  private readonly flights = new Map<string, Promise<void>>();
  /** The stop of a machine in progress: an action waits for it and wakes the machine again. */
  private readonly stopping = new Map<string, Promise<void>>();
  /** A sleep of the hub in progress, from before the agent is asked to its end (A7, review 2). */
  private readonly sleepAttempts = new Map<string, Promise<SleepOutcome>>();
  /** When the agent of a managed machine said hello last (ms, this process): a reconcile listed before it does not judge the machine gone. */
  private readonly helloAt = new Map<string, number>();
  /** The destruction of a machine in progress (one at a time). */

  private readonly destroying = new Map<string, Promise<void>>();
  /** Actions waiting for the agent of a running machine to come back (B2 of the review): resolved with true at its hello. */
  private readonly reconnectWaiters = new Map<string, Set<(back: boolean) => void>>();
  /** When the agent of a managed machine went away (ms, this process): the grace of a reconnect counts from it. */
  private readonly awaySince = new Map<string, number>();
  /** Starts waiting for the hello of the agent. */
  private readonly helloWaiters = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  /** The clone of the home repository of a connected machine: sessions wait for it. */
  private readonly homeClones = new Map<string, Promise<void>>();
  /** Per machine: the remote being cloned and the failure of the home repository (the card shows them). */
  private readonly cloning = new Map<string, string>();
  private readonly homeErrors = new Map<string, string>();
  /** Recounts of the wake reasons, one at a time per machine. */
  private readonly recount = new KeyedSerial();
  private readonly dirty = new Set<string>();
  private readonly managedRunners = new Set<string>();
  private sessions: ManagedSessionsPort | null = null;
  private terminals: ManagedTerminalsPort | null = null;
  private readonly helloGraceMs: number;
  /** D14 MANAGED_PROVIDER_CALL_TIMEOUT_SEC: the deadline of a call of a provider other than the start. */
  private readonly callMs: number;
  private readonly reconnectGraceMs: number;

  constructor(private readonly o: ManagedServiceOptions) {
    this.now = o.now ?? (() => new Date());
    this.helloGraceMs = o.helloGraceMs ?? 5 * 60_000;
    this.reconnectGraceMs = o.reconnectGraceMs ?? RECONNECT_GRACE_MS;
    this.callMs = o.providerCallTimeoutMs ?? PROVIDER_CALL_TIMEOUT_MS;
    o.bus.on('agent.hello', (runnerId, userId) => {
      if (!this.managedRunners.has(runnerId)) return;
      this.awaySince.delete(runnerId);
      void this.onHello(runnerId, userId).catch((err: unknown) => o.log.error({ err, runnerId }, 'managed hello handling failed'));
    });
    o.bus.on('runner.status', (_userId, r) => {
      if (r.kind !== 'managed' || r.online) return;
      if (!this.awaySince.has(r.id)) this.awaySince.set(r.id, Date.now());
      this.markDirty(r.id);
    });
  }

  /** Wires the sessions and the terminals (app.ts), then loads the ids of the managed runners. */
  async init(sessions: ManagedSessionsPort, terminals: ManagedTerminalsPort): Promise<void> {
    this.sessions = sessions;
    this.terminals = terminals;
    const rows = await this.o.db.selectFrom('runners').select('id').where('kind', '=', 'managed').execute();
    for (const r of rows) this.managedRunners.add(r.id);
  }

  get registry(): ManagedProviderRegistry {
    return this.o.registry;
  }

  get pools(): PoolService {
    return this.o.pools;
  }

  isManagedId(runnerId: string): boolean {
    return this.managedRunners.has(runnerId);
  }

  // ---------- rows and views ----------

  async machine(runnerId: string): Promise<MachineRow | undefined> {
    return this.o.db.selectFrom('managed_machines').selectAll().where('runner_id', '=', runnerId).executeTakeFirst();
  }

  private async pool(id: string): Promise<PoolRow> {
    const p = await this.o.pools.get(id);
    if (!p) throw managedError(409, 'pool_unavailable', 'the pool is gone');
    return p;
  }

  private async userAccess(userId: string, pool: PoolRow): Promise<boolean> {
    const u = await this.o.db.selectFrom('users').select(['status', 'groups', 'email']).where('id', '=', userId).executeTakeFirst();
    return !!u && u.status === 'active' && poolAllows(pool, u);
  }

  /** The machine rows of the pools the user may use, created when missing (D3). */
  async ensureRows(userId: string): Promise<void> {
    if ((await ensureMachineRows(this.o.db, userId)) === 0) return;
    const rows = await this.o.db.selectFrom('managed_machines').select('runner_id').where('user_id', '=', userId).execute();
    for (const r of rows) this.managedRunners.add(r.runner_id);
  }

  /** The managed machines the user sees: his own, on pools that still admit him (a user who lost the access does not see the row). */
  async runnerViews(userId: string): Promise<RunnerView[]> {
    await this.ensureRows(userId);
    const machines = await this.o.db.selectFrom('managed_machines').selectAll().where('user_id', '=', userId).orderBy('created_at').execute();
    if (!machines.length) return [];
    // the user and each pool are read once
    const u = await this.o.db.selectFrom('users').select(['status', 'groups', 'email']).where('id', '=', userId).executeTakeFirst();
    if (!u || u.status !== 'active') return [];
    const pools = new Map<string, PoolRow | undefined>();
    const out: RunnerView[] = [];
    for (const m of machines) {
      if (!pools.has(m.pool_id)) pools.set(m.pool_id, await this.o.pools.get(m.pool_id));
      const pool = pools.get(m.pool_id);
      if (!pool || !poolAllows(pool, u)) continue;
      const r = await getRunner(this.o.db, m.runner_id);
      if (r) out.push(await this.viewOf(r, m, pool));
    }
    return out;
  }

  /** The name of a managed machine: the name of its pool (null — not a managed machine). */
  async poolName(runnerId: string): Promise<string | null> {
    const m = await this.machine(runnerId);
    const pool = m ? await this.o.pools.get(m.pool_id) : undefined;
    return pool?.name ?? null;
  }

  /** managed-open-access D3: the text of the pool of a managed machine for a user without a subscription (null — none). */
  async subscriptionHint(runnerId: string): Promise<string | null> {
    const m = await this.machine(runnerId);
    const pool = m ? await this.o.pools.get(m.pool_id) : undefined;
    return pool?.subscription_hint ?? null;
  }

  /**
   * managed-open-access D2: the pools the user has no access to and whose administrator set a hint for him; a pool without a hint is not named (its existence
   * is not told), a disabled one is not shown.
   */
  async deniedPools(userId: string): Promise<ManagedDeniedPool[]> {
    const u = await this.o.db.selectFrom('users').select(['status', 'groups', 'email']).where('id', '=', userId).executeTakeFirst();
    if (!u || u.status !== 'active') return [];
    const pools = await this.o.pools.list();
    return pools.filter(p => !!p.access_hint && p.status !== 'disabled' && !poolAllows(p, u)).map(p => ({ id: p.id, name: p.name, hint: p.access_hint! }));
  }

  /**
   * managed-machines-polish D4: the settings object of the pool of a managed machine for a provider, read at the moment of a start or a resume (a change of the
   * pool reaches the next one). Null — not a managed machine, or the pool has none for this provider.
   */
  async sessionSettings(runnerId: string, provider: Provider): Promise<ProviderSettings | null> {
    const m = await this.machine(runnerId);
    const pool = m ? await this.o.pools.get(m.pool_id) : undefined;
    return pool ? providerSettingsOf(pool, provider) : null;
  }

  /** May the user use this managed runner now (own machine, the pool admits him)? */
  async visible(userId: string, runnerId: string): Promise<boolean> {
    const m = await this.machine(runnerId);
    if (!m || m.user_id !== userId) return false;
    const pool = await this.o.pools.get(m.pool_id);
    return !!pool && (await this.userAccess(userId, pool));
  }

  /** The runner view of a managed runner: the name of the pool, the default folder the hub computes, the managed part (D3, D12). */
  async viewOf(r: RunnerRow, m?: MachineRow, pool?: PoolRow): Promise<RunnerView> {
    const machine = m ?? (await this.machine(r.id));
    const base = toRunnerView(r, this.o.latestAgent()?.version ?? null);
    if (!machine) return base;
    const p = pool ?? (await this.o.pools.get(machine.pool_id));
    return {
      ...base,
      name: p?.name ?? base.name,
      online: this.o.agents.isOnline(r.id),
      defaultDir: await this.defaultDir(r),
      // D5: an agent that never connected reported no providers; the build the hub starts has the providers of its own protocol (an endpoint one after hello)
      ...(r.provider_registry || r.claude_login ? {} : { providerRegistry: expectedProviders(PROTOCOL_VERSION) }),
      // the hub recreates a managed machine on the new build; it never offers agent.update
      outdated: false,
      update: null,
      managed: this.machineView(machine, p, r.agent_version),
    };
  }

  /**
   * The managed part of a runner view. `admin` — the pool list of the administrator: the failure of the provider as it is (its secrets replaced); the
   * owner gets null for it, and the card shows the general localized «Сбой».
   */
  machineView(m: MachineRow, pool: PoolRow | undefined, runnerVersion: string | null, o: { admin?: boolean } = {}): ManagedMachineView {
    const latest = this.o.latestAgent()?.version ?? null;
    const reason = m.phase_reason ?? 'unknown failure';
    const failure = isProviderFailure(reason) ? (o.admin ? reason.slice(PROVIDER_FAILURE_PREFIX.length) : null) : reason;
    return {
      poolId: m.pool_id,
      phase: m.phase,
      reasons: m.phase === 'running' ? m.wake_reasons : [],
      sleepsAt: m.phase === 'running' && pool ? (machineSleepsAt(m.idle_since, pool.sleep_after_min, m.sleep_deferred_until)?.toISOString() ?? null) : null,
      updateTo: latest && runnerVersion && versionLess(runnerVersion, latest) ? latest : null,
      updateFailedTo: m.phase === 'running' && updateNotApplied(m, runnerVersion) ? m.update_target : null,
      failure: m.phase === 'failed' ? failure : null,
      diskDeleteAfter: m.disk_delete_after ? m.disk_delete_after.toISOString() : null,
      poolStatus: pool ? this.o.pools.statusOf(pool) : 'provider_missing',
      cloning: this.cloning.get(m.runner_id) ?? null,
      homeRepoError: this.homeErrors.get(m.runner_id) ?? null,
      subscriptionHint: pool?.subscription_hint ?? null,
    };
  }

  /** `managed.machine` to the windows of the owner and `runner.status` with the new view. */
  async emit(runnerId: string): Promise<void> {
    const r = await getRunner(this.o.db, runnerId);
    const m = await this.machine(runnerId);
    if (!r) return;
    const view = await this.viewOf(r, m);
    if (m && view.managed) {
      const event: ManagedMachineEvent = { type: 'managed.machine', runnerId, machine: view.managed };
      this.o.ui.broadcast(r.user_id, event);
    }
    this.o.ui.broadcast(r.user_id, { type: 'runner.status', runner: view });
  }

  // ---------- the home repository and the default folder (D9, session-folder) ----------

  /** The home repository of the user: `{remote, folder}` or null. */
  async homeRepo(userId: string): Promise<{ remote: string; folder: string } | null> {
    const p = await this.o.db.selectFrom('user_preferences').select(['home_repo_remote', 'home_repo_folder']).where('user_id', '=', userId).executeTakeFirst();
    if (!p?.home_repo_remote || !p.home_repo_folder) return null;
    return { remote: p.home_repo_remote, folder: p.home_repo_folder };
  }

  /**
   * The default folder of a managed machine: the folder of the home repository (`~/<folder>`) when one is set and its clone did not fail on the machine,
   * else the home folder.
   */
  async defaultDir(r: RunnerRow): Promise<string | null> {
    if (!r.home_dir) return null;
    if (this.homeErrors.has(r.id)) return r.home_dir;
    const repo = await this.homeRepo(r.user_id);
    return repo ? projectDir(r.home_dir, repo.folder, platformOfHome(r.home_dir) === 'windows') : r.home_dir;
  }

  /** `welcome.managed`: the author of the commits from the profile and the home repository (D8, D9). */
  async welcome(_runnerId: string, userId: string): Promise<WelcomeManaged> {
    const u = await this.o.db.selectFrom('users').select(['email', 'name']).where('id', '=', userId).executeTakeFirst();
    const name = u?.name?.trim() || u?.email.split('@')[0] || '';
    return {
      gitIdentity: u && name ? { name: name.slice(0, 200), email: u.email.slice(0, 320) } : null,
      homeRepo: await this.homeRepo(userId),
    };
  }

  // ---------- starting (D4) ----------

  /** Access and the pool before anything starts: 403 `managed_access_denied`, 409 `pool_unavailable`. */
  async assertLaunchable(userId: string, runnerId: string): Promise<{ machine: MachineRow; pool: PoolRow; provider: ManagedProvider }> {
    const m = await this.machine(runnerId);
    if (!m || m.user_id !== userId) throw new HttpError(404, 'runner_not_found', 'Runner not found');
    const pool = await this.pool(m.pool_id);
    if (!(await this.userAccess(userId, pool))) throw accessDenied(pool.access_hint);
    const provider = this.o.registry.get(pool.provider_id);
    const block = poolBlock(pool, provider);
    if (block) throw managedError(409, 'pool_unavailable', block.reason);
    return { machine: m, pool, provider: provider! };
  }

  /** The connection of a running machine, or null. */
  async connected(runnerId: string): Promise<AgentConnection | null> {
    const m = await this.machine(runnerId);
    const conn = this.o.agents.get(runnerId);
    if (!m || m.phase !== 'running' || !conn) return null;
    return conn;
  }

  /**
   * A launch on a managed machine: a running one answers with its connection (after its home clone); one that does not run starts in the background
   * and the answer is null (the caller answers 202 `machine_starting`). Access and the pool are checked first.
   */
  async readyOrStart(userId: string, runnerId: string): Promise<AgentConnection | null> {
    await this.assertLaunchable(userId, runnerId);
    if (await this.connected(runnerId)) return this.ensureRunning(userId, runnerId);
    this.kick(userId, runnerId);
    return null;
  }

  /**
   * The machine runs and its agent is connected (the home clone done): at once when it is so, else after one start shared by every caller. A running
   * machine whose agent is away waits for it to come back with its token up to the reconnect grace (a restart of the agent, a lost connection): only then
   * the machine starts again. Throws `pool_unavailable`, `managed_access_denied`, or `machine_failed` with the reason (a provider error, no hello in time).
   */
  async ensureRunning(userId: string, runnerId: string): Promise<AgentConnection> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const m = await this.machine(runnerId);
      if (!m) throw new HttpError(404, 'runner_not_found', 'Runner not found');
      const conn = this.o.agents.get(runnerId);
      if (m.phase === 'running' && conn) {
        await this.homeClones.get(runnerId)?.catch(() => undefined);
        return this.o.agents.get(runnerId) ?? conn;
      }
      if (m.phase === 'running' && !this.flights.has(runnerId) && !this.stopping.has(runnerId) && (await this.waitReconnect(runnerId))) continue;
      await this.startShared(userId, runnerId);
    }
    throw machineFailed('the machine stopped right after it started');
  }

  /** Waits for the hello of the agent of a running machine for what is left of the reconnect grace; true — it came back. */
  private waitReconnect(runnerId: string): Promise<boolean> {
    if (!this.awaySince.has(runnerId)) this.awaySince.set(runnerId, Date.now());
    const left = this.reconnectGraceMs - (Date.now() - this.awaySince.get(runnerId)!);
    if (left <= 0) return Promise.resolve(false);
    this.o.log.info({ runnerId, waitMs: left }, 'managed machine agent away, waiting for it to reconnect');
    return new Promise<boolean>(resolve => {
      const set = this.reconnectWaiters.get(runnerId) ?? new Set<(back: boolean) => void>();
      this.reconnectWaiters.set(runnerId, set);
      const done = (back: boolean) => {
        clearTimeout(timer);
        set.delete(done);
        if (!set.size && this.reconnectWaiters.get(runnerId) === set) this.reconnectWaiters.delete(runnerId);
        resolve(back);
      };
      const timer = setTimeout(() => done(false), left);
      timer.unref();
      set.add(done);
    });
  }

  /** Starts the machine in the background (a draft repeats its launch on `managed.machine`); a failure shows on the card. */
  kick(userId: string, runnerId: string): void {
    void this.ensureRunning(userId, runnerId).catch((err: unknown) => this.o.log.warn({ runnerId, err: (err as Error).message }, 'managed machine start failed'));
  }

  private startShared(userId: string, runnerId: string): Promise<void> {
    let flight = this.flights.get(runnerId);
    if (!flight) {
      flight = this.startOnce(userId, runnerId).finally(() => this.flights.delete(runnerId));
      this.flights.set(runnerId, flight);
    }
    return flight;
  }

  private async startOnce(userId: string, runnerId: string): Promise<void> {
    // an action during a stop waits for it, then wakes the machine again
    await this.stopping.get(runnerId)?.catch(() => undefined);
    const { pool, provider } = await this.assertLaunchable(userId, runnerId);
    const token = newSecret();
    const now = this.now();
    await this.o.db.transaction().execute(async tx => {
      await tx.selectFrom('managed_machines').select('runner_id').where('runner_id', '=', runnerId).forUpdate().executeTakeFirst();
      // the token of the previous start stops working before the provider is asked
      await tx
        .updateTable('runners')
        .set({ token_hash: hashSecret(token), token_hash_next: null, state: 'active' })
        .where('id', '=', runnerId)
        .execute();
      await tx
        .updateTable('managed_machines')
        .set({ phase: 'starting', phase_reason: null, started_at: now, stopped_at: null, idle_since: null, wake_reasons: '[]', sleep_deferred_until: null, updated_at: now })
        .where('runner_id', '=', runnerId)
        .execute();
    });
    this.o.agents.revoke(runnerId);
    this.homeErrors.delete(runnerId);
    await this.emit(runnerId);
    const hello = this.waitHello(runnerId);
    // a provider that throws leaves the wait unused: its timer must not end in a rejection nobody handles
    hello.catch(() => undefined);
    const env = {
      ...this.o.pools.agentEnvOf(pool),
      AGENT_HUB_MANAGED: '1',
      HUB_URL: agentWsUrl(pool.hub_url ?? this.o.publicUrl),
      AGENT_TOKEN: token,
      AGENT_HUB_MANAGED_MACHINE_ID: runnerId,
    };
    try {
      // the start has the deadline of the start of the machine: past it no hello can come in time anyway
      await this.call(pool, 'start', this.o.startTimeoutMs, ctx => provider.start(ctx, this.spec(runnerId, userId), env));
    } catch (err) {
      this.helloWaiters.get(runnerId)?.reject(new Error('the provider refused to start the machine'));
      this.helloWaiters.delete(runnerId);
      if (err instanceof ProviderTimeoutError) {
        // the start may still succeed after its deadline: stop now (best effort) and look once more a little later
        const reason = err.message;
        await this.fail(runnerId, reason, true);
        this.followUpStop(pool, runnerId);
        throw machineFailed(reason);
      }
      const reason = this.providerReason(pool, err, [token], 'the provider refused to start the machine');
      await this.fail(runnerId, reason, false);
      throw machineFailed(reason);
    }
    this.o.log.info({ runnerId, poolId: pool.id }, 'managed machine started');
    try {
      await hello;
    } catch (err) {
      const reason = (err as Error).message;
      await this.fail(runnerId, reason, true);
      throw machineFailed(reason);
    }
  }

  private waitHello(runnerId: string): Promise<void> {
    const ms = this.o.startTimeoutMs;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.helloWaiters.get(runnerId)?.resolve === done) this.helloWaiters.delete(runnerId);
        reject(new Error(startTimeoutReason(Math.round(ms / 1000))));
      }, ms);
      timer.unref();
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.helloWaiters.set(runnerId, {
        resolve: done,
        reject: e => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  context(pool: PoolRow): PoolContext {
    return { poolId: pool.id, config: this.o.pools.configOf(pool), log: this.o.log };
  }

  spec(runnerId: string, userId: string): MachineSpec {
    return { machineId: runnerId, ownerKey: ownerKeyOf(this.o.ownerSecret, userId), agentVersion: this.o.latestAgent()?.version ?? '0.0.0' };
  }

  /**
   * The text of an exception of the provider as it is stored (`provider: …`, at most 500 characters): every secret of the pool (settings, variables of the
   * agent) and the token of the start are replaced with `***`.
   */
  private providerReason(pool: PoolRow, err: unknown, extra: string[], fallback: string): string {
    const text = (err instanceof Error ? err.message : String(err)) || fallback;
    return PROVIDER_FAILURE_PREFIX + this.o.pools.redact(pool, text, extra).slice(0, 500);
  }

  /**
   * `failed` with the reason; the compute is stopped when asked (a machine that never said hello). The token of the start is revoked: an agent that says
   * hello late does not bring the failed machine back (the next action starts it with a new token).
   */
  private async fail(runnerId: string, reason: string, stop: boolean): Promise<void> {
    const m = await this.machine(runnerId);
    if (!m) return;
    await this.o.db.transaction().execute(async tx => {
      await tx.updateTable('managed_machines').set({ phase: 'failed', phase_reason: reason, idle_since: null, updated_at: this.now() }).where('runner_id', '=', runnerId).execute();
      await tx.updateTable('runners').set({ token_hash: null, token_hash_next: null }).where('id', '=', runnerId).execute();
    });
    this.o.agents.revoke(runnerId);
    this.o.log.warn({ runnerId, reason }, 'managed machine failed');
    await this.emit(runnerId);
    if (stop) await this.stopCompute(m).catch((err: unknown) => this.o.log.warn({ runnerId, err: (err as Error).message }, 'managed machine stop after a failure failed'));
  }

  private async stopCompute(m: MachineRow): Promise<void> {
    const pool = await this.o.pools.get(m.pool_id);
    const provider = pool ? this.o.registry.get(pool.provider_id) : undefined;
    if (!pool || !provider) return;
    await this.call(pool, 'stop', this.callMs, ctx => provider.stop(ctx, this.spec(m.runner_id, m.user_id)));
  }

  /**
   * The hello of a managed agent (the gateway checked the kind and the protocol). A starting or running machine runs: the start ends here (its timer
   * stops), the actions waiting for a reconnect go on, the home repository is cloned when missing in the background (ensureRunning waits for that clone).
   * A stopping machine keeps its phase (the stop finishes); any other phase (failed, asleep, deleting) does not take an agent: it is disconnected.
   */
  private async onHello(runnerId: string, userId: string): Promise<void> {
    this.helloAt.set(runnerId, Date.now());
    const m = await this.machine(runnerId);
    if (!m) return;
    if (m.phase === 'stopping') {
      this.o.log.info({ runnerId }, 'managed machine agent connected while the machine stops');
      return;
    }
    if (m.phase !== 'starting' && m.phase !== 'running') {
      this.o.log.warn({ runnerId, phase: m.phase }, 'hello of a managed machine that does not run, disconnected');
      this.o.agents.revoke(runnerId);
      return;
    }
    const now = this.now();
    await this.o.db
      .updateTable('managed_machines')
      .set({ phase: 'running', phase_reason: null, idle_since: now, wake_reasons: '[]', sleep_deferred_until: null, updated_at: now })
      .where('runner_id', '=', runnerId)
      .where('phase', 'in', ['starting', 'running'])
      .execute();
    this.o.log.info({ runnerId }, 'managed machine connected');
    await this.checkUpdate(m, runnerId);
    const clone = this.cloneHome(runnerId, userId).finally(() => {
      if (this.homeClones.get(runnerId) === clone) this.homeClones.delete(runnerId);
    });
    this.homeClones.set(runnerId, clone);
    void clone.catch(() => undefined);
    // the start ends at the hello, not after the clone: a slow clone does not fail a healthy machine
    const w = this.helloWaiters.get(runnerId);
    this.helloWaiters.delete(runnerId);
    w?.resolve();
    for (const done of [...(this.reconnectWaiters.get(runnerId) ?? [])]) done(true);
    await this.emit(runnerId);
    this.markDirty(runnerId);
  }

  /** B4 of the review: after a recreate for a new build, the version the agent reports — on the target the mark goes, still old a warning stays. */
  private async checkUpdate(m: MachineRow, runnerId: string): Promise<void> {
    if (!m.update_target) return;
    const r = await getRunner(this.o.db, runnerId);
    if (r?.agent_version && !versionLess(r.agent_version, m.update_target)) {
      await this.o.db.updateTable('managed_machines').set({ update_target: null, update_from: null }).where('runner_id', '=', runnerId).execute();
      return;
    }
    if (updateNotApplied(m, r?.agent_version ?? null)) {
      this.o.log.warn({ runnerId, target: m.update_target, version: r?.agent_version }, 'managed machine came back on the old build: the image of the provider is behind the hub');
    }
  }

  // ---------- clones (D9) ----------

  /** Clones the home repository of the user into `~/<folder>` when it is missing; a failure shows on the card, sessions start in the home folder. */
  async cloneHome(runnerId: string, userId: string): Promise<void> {
    const repo = await this.homeRepo(userId);
    const r = await getRunner(this.o.db, runnerId);
    const conn = this.o.agents.get(runnerId);
    if (!repo || !r?.home_dir || !conn) {
      this.homeErrors.delete(runnerId);
      return;
    }
    const dir = projectDir(r.home_dir, repo.folder, platformOfHome(r.home_dir) === 'windows');
    try {
      await this.clone(conn, runnerId, repo.remote, dir);
      this.homeErrors.delete(runnerId);
    } catch (err) {
      this.homeErrors.set(runnerId, (err as Error).message);
      this.o.log.warn({ runnerId, err: (err as Error).message }, 'home repository not cloned');
    }
    await this.emit(runnerId);
  }

  /**
   * The home repository of the user changed: every running managed machine of his clones it now (in the background, the card shows the progress), and
   * the default folder of each changes for the next sessions.
   */
  async homeRepoChanged(userId: string): Promise<void> {
    const rows = await this.o.db.selectFrom('managed_machines').select('runner_id').where('user_id', '=', userId).where('phase', '=', 'running').execute();
    for (const m of rows) {
      if (!this.o.agents.get(m.runner_id)) continue;
      const clone = this.cloneHome(m.runner_id, userId).finally(() => {
        if (this.homeClones.get(m.runner_id) === clone) this.homeClones.delete(m.runner_id);
      });
      this.homeClones.set(m.runner_id, clone);
      void clone.catch(() => undefined);
    }
    const all = await this.o.db.selectFrom('managed_machines').select('runner_id').where('user_id', '=', userId).execute();
    for (const m of all) await this.emit(m.runner_id);
  }

  /** Tests: the clone of the home repository of a machine, if one runs. */
  homeClone(runnerId: string): Promise<void> | undefined {
    return this.homeClones.get(runnerId);
  }

  /** A clone by the agent (workspace.clone); an existing folder is left alone. Throws an Error whose message is the reason the user sees. */
  async clone(conn: AgentConnection, runnerId: string, remote: string, dir: string): Promise<{ cloned: boolean }> {
    if (!conn.capabilities.includes(WORKSPACE_CLONE_CAPABILITY)) throw new Error('the agent of the machine cannot clone repositories');
    this.cloning.set(runnerId, remote);
    this.markDirty(runnerId);
    await this.emit(runnerId);
    try {
      const r = (await conn.request('workspace.clone', { remote, dir }, this.o.cloneTimeoutMs ?? CLONE_WAIT_MS)) as { cloned?: unknown } | undefined;
      return { cloned: r?.cloned === true };
    } catch (err) {
      throw new Error(await this.cloneReason(err, conn.userId, remote), { cause: err });
    } finally {
      this.cloning.delete(runnerId);
      this.markDirty(runnerId);
      await this.emit(runnerId);
    }
  }

  /** The reason of a failed clone in words: no credentials for the host — «sign in to <host> in Settings → Git». */
  private async cloneReason(err: unknown, userId: string, remote: string): Promise<string> {
    const text = err instanceof CommandError ? err.message || err.code : (err as Error).message;
    const host = (() => {
      try {
        return new URL(remote).host.toLowerCase();
      } catch {
        return null;
      }
    })();
    const auth = err instanceof CommandError && /auth|credential|denied|403|401/i.test(`${err.code} ${err.message}`);
    if (host && auth) {
      const cred = await this.o.db
        .selectFrom('git_credentials as c')
        .innerJoin('git_hosts as h', 'h.id', 'c.host_id')
        .select('c.state')
        .where('c.user_id', '=', userId)
        .where('h.host', '=', host)
        .executeTakeFirst();
      if (!cred || cred.state === 'relogin') return `sign in to ${host} in «Settings → Git»`;
    }
    return text.slice(0, 500) || 'the clone failed';
  }

  // ---------- waking existing sessions (D4) ----------

  /** Sessions waiting for the machine: their actions run after the hello, in order; a failed start leaves a note in each. */
  private readonly pendingWake = new Map<string, Array<{ sessionId: string; run: () => Promise<void> }>>();

  /** A message (or a resume) to a session of a machine that does not run: the note «Бужу машину», the action after the hello. */
  async wakeFor(userId: string, runnerId: string, sessionId: string, run: () => Promise<void>): Promise<void> {
    await this.assertLaunchable(userId, runnerId);
    const list = this.pendingWake.get(runnerId) ?? [];
    list.push({ sessionId, run });
    this.pendingWake.set(runnerId, list);
    await this.sessions?.note(sessionId, 'managed_waking', MANAGED_NOTES.waking);
    void this.ensureRunning(userId, runnerId).then(
      () => this.drainWake(runnerId),
      (err: unknown) => this.failWake(runnerId, err),
    );
  }

  private async drainWake(runnerId: string): Promise<void> {
    const list = this.pendingWake.get(runnerId) ?? [];
    this.pendingWake.delete(runnerId);
    const homeError = this.homeErrors.get(runnerId);
    for (const a of list) {
      // the sessions that waited for the home repository hear why they start in the home folder
      if (homeError) await this.sessions?.note(a.sessionId, 'managed_home_clone_failed', MANAGED_NOTES.homeCloneFailed(homeError));
      try {
        await a.run();
      } catch (err) {
        this.o.log.warn({ runnerId, sessionId: a.sessionId, err: (err as Error).message }, 'action after the wake failed');
        await this.sessions?.note(a.sessionId, 'managed_wake_failed', MANAGED_NOTES.wakeFailed((err as Error).message));
      }
    }
  }

  private async failWake(runnerId: string, err: unknown): Promise<void> {
    const list = this.pendingWake.get(runnerId) ?? [];
    this.pendingWake.delete(runnerId);
    // a failure of the provider is the general text in the feed too (its details are the administrator's)
    const general = err instanceof HttpError && err.i18n?.key === 'hub.managed.machineFailedProvider' ? err.i18n : null;
    const text = general ?? MANAGED_NOTES.wakeFailed((err as Error).message.replace(/^The machine did not start: /, ''));
    for (const a of list) await this.sessions?.note(a.sessionId, 'managed_wake_failed', text);
  }

  /**
   * After a restart of the hub: the actions that waited for a machine starting then are lost with the memory of the hub; their sessions get the note
   * «Машина запускалась во время перезапуска хаба» (the note «Бужу машину» is after the start of the machine, no later note of the wake).
   */
  async recoverLostWakes(): Promise<number> {
    const starting = await this.o.db.selectFrom('managed_machines').select(['runner_id', 'started_at']).where('phase', '=', 'starting').execute();
    let n = 0;
    for (const m of starting) {
      if (!m.started_at) continue;
      const notes = await this.o.db
        .selectFrom('session_notes as n')
        .innerJoin('sessions as s', 's.id', 'n.session_id')
        .select(['n.session_id', 'n.kind'])
        .where('s.runner_id', '=', m.runner_id)
        .where('n.kind', 'in', ['managed_waking', 'managed_wake_lost', 'managed_wake_failed'])
        .where('n.ts', '>=', m.started_at)
        .orderBy('n.ts')
        .execute();
      const last = new Map<string, string>();
      for (const x of notes) last.set(x.session_id, x.kind);
      for (const [sessionId, kind] of last) {
        if (kind !== 'managed_waking') continue;
        await this.sessions?.note(sessionId, 'managed_wake_lost', MANAGED_NOTES.wakeLost);
        n++;
      }
    }
    return n;
  }

  // ---------- activity and sleep (D5) ----------

  /** A session of the machine or a terminal changed: the reasons are counted again (coalesced per machine). */
  markDirty(runnerId: string): void {
    if (!this.managedRunners.has(runnerId) || this.dirty.has(runnerId)) return;
    this.dirty.add(runnerId);
    void this.recount
      .run(runnerId, async () => {
        this.dirty.delete(runnerId);
        await this.count(runnerId);
      })
      .catch((err: unknown) => this.o.log.warn({ runnerId, err: (err as Error).message }, 'wake reasons recount failed'));
  }

  /**
   * Counts the reasons of a running machine, stores them with the start of the idle time, tells the windows when they changed. One count at a time per
   * machine, in the queue of the recounts: a count that read the sessions before a change never stores its reasons and idle time over a later count.
   */
  async refresh(runnerId: string): Promise<WakeReason[]> {
    return this.recount.run(runnerId, () => this.count(runnerId));
  }

  /** One count of `refresh`, inside the queue of the machine. */
  private async count(runnerId: string): Promise<WakeReason[]> {
    const m = await this.machine(runnerId);
    const r = await getRunner(this.o.db, runnerId);
    if (!m || !r) return [];
    if (m.phase !== 'running') return [];
    const reasons = await wakeReasons(this.o.db, r, this.terminals?.count(runnerId) ?? 0);
    // a clone in progress keeps the machine awake (review 2): a sleep would cut it
    const cloning = this.cloning.get(runnerId);
    if (cloning) reasons.push({ kind: 'cloning', detail: cloning.slice(0, 500) });
    const now = this.now();
    const idle = nextIdleSince(reasons, m.idle_since, now);
    // the reasons the agent found at a refused sleep stay on the card until the deferral ends (the hub does not see them itself)
    const shown = reasons.length === 0 && m.sleep_deferred_until && m.sleep_deferred_until > now ? m.wake_reasons : reasons;
    if (sameReasons(shown, m.wake_reasons) && (idle?.getTime() ?? null) === (m.idle_since?.getTime() ?? null)) return reasons;
    await this.o.db
      .updateTable('managed_machines')
      .set({ wake_reasons: JSON.stringify(shown), idle_since: idle, ...(reasons.length ? { sleep_deferred_until: null } : {}), updated_at: now })
      .where('runner_id', '=', runnerId)
      .execute();
    await this.emit(runnerId);
    return reasons;
  }

  /**
   * One pass of the sleep timer (MANAGED_IDLE_CHECK_SEC): a running machine idle for the sleep time of its pool asks its agent and falls asleep; an
   * outdated idle machine is recreated on the new build (D4). Returns the ids put to sleep.
   */
  async tick(): Promise<string[]> {
    // the runner of each machine comes with it (its version): one query instead of one per machine
    const rows = await this.o.db
      .selectFrom('managed_machines as m')
      .innerJoin('runners as r', 'r.id', 'm.runner_id')
      .selectAll('m')
      .select('r.agent_version')
      .where('m.phase', '=', 'running')
      .execute();
    const slept: string[] = [];
    const latest = this.o.latestAgent()?.version ?? null;
    const pools = new Map<string, PoolRow | undefined>();
    for (const m of rows) {
      if (this.flights.has(m.runner_id) || this.stopping.has(m.runner_id)) continue;
      const reasons = await this.refresh(m.runner_id);
      if (reasons.length || (this.terminals?.count(m.runner_id) ?? 0) > 0) continue;
      const fresh = await this.machine(m.runner_id);
      if (fresh && !pools.has(fresh.pool_id)) pools.set(fresh.pool_id, await this.o.pools.get(fresh.pool_id));
      const pool = fresh ? pools.get(fresh.pool_id) : undefined;
      if (!fresh || !pool || fresh.phase !== 'running') continue;
      const now = this.now();
      if (fresh.sleep_deferred_until && fresh.sleep_deferred_until > now) continue;
      // B4 of the review: a machine already recreated for this build that came back on the same old one is not recreated again (no loop)
      const outdated = !!(latest && m.agent_version && versionLess(m.agent_version, latest)) && !(fresh.update_target === latest && updateNotApplied(fresh, m.agent_version));
      const at = machineSleepsAt(fresh.idle_since, pool.sleep_after_min, null);
      if (!outdated && (!at || at > now)) continue;
      try {
        const result = await this.sleep(m.runner_id, { force: false, manual: false });
        if (result !== 'slept') continue;
        slept.push(m.runner_id);
        if (!outdated) continue;
        // D4: an outdated machine comes back at once on the build of the hub, with the same disk; the target is kept to tell a provider behind the hub
        await this.o.db.updateTable('managed_machines').set({ update_target: latest, update_from: m.agent_version }).where('runner_id', '=', m.runner_id).execute();
        this.o.log.info({ runnerId: m.runner_id, from: m.agent_version, to: latest }, 'managed machine recreated on the new build');
        this.kick(m.user_id, m.runner_id);
      } catch (err) {
        this.o.log.warn({ runnerId: m.runner_id, err: (err as Error).message }, 'managed machine sleep failed');
      }
    }
    return slept;
  }

  /**
   * Puts a machine to sleep (D5). Without `force` the terminals must be closed and the hub must see no reason; the agent then checks its sessions again
   * (machine.sleep.check, 30 s): a refusal stores its reasons and defers the sleep by the sleep time of the pool, silence defers it by 5 min. `manual` —
   * «Усыпить машину»: reasons and a refusal answer 409 `machine_busy`. `force` interrupts turns, ends background work and closes the terminals.
   */
  async sleep(runnerId: string, o: { force: boolean; manual: boolean }): Promise<'slept' | 'refused' | 'deferred' | 'not_running'> {
    // one attempt per machine at a time (a mutex: the check and the set have no await between them); the attempt is known from before the agent is asked
    // to its end, with its outcome: a session the agent refuses meanwhile waits for it (wakeAfterSleepRefusal)
    while (this.sleepAttempts.has(runnerId)) await this.sleepAttempts.get(runnerId);
    const run = this.sleepOnce(runnerId, o);
    const tracked: Promise<SleepOutcome> = run.catch((err: unknown) => {
      const code = (err as { code?: string }).code;
      return code === 'machine_busy' ? 'refused' : code === 'agent_timeout' ? 'deferred' : 'failed';
    });
    this.sleepAttempts.set(runnerId, tracked);
    try {
      return await run;
    } finally {
      if (this.sleepAttempts.get(runnerId) === tracked) this.sleepAttempts.delete(runnerId);
    }
  }

  private async sleepOnce(runnerId: string, o: { force: boolean; manual: boolean }): Promise<'slept' | 'refused' | 'deferred' | 'not_running'> {
    const m = await this.machine(runnerId);
    if (!m || m.phase !== 'running') return 'not_running';
    const pool = await this.o.pools.get(m.pool_id);
    if (!o.force) {
      const reasons = await this.refresh(runnerId);
      if (reasons.length) {
        if (o.manual) throw managedError(409, 'machine_busy', null, { reasons });
        return 'refused';
      }
      const conn = this.o.agents.get(runnerId);
      if (conn) {
        const verdict = await this.askAgent(conn);
        if (verdict === 'silent') {
          await this.defer(runnerId, this.o.sleepRetryMs ?? 5 * 60_000, null);
          if (o.manual) throw new HttpError(504, 'agent_timeout', 'The agent of the machine did not answer');
          return 'deferred';
        }
        if (!verdict.ok) {
          await this.defer(runnerId, (pool?.sleep_after_min ?? 120) * 60_000, verdict.reasons);
          if (o.manual) throw managedError(409, 'machine_busy', null, { reasons: verdict.reasons });
          return 'refused';
        }
        // the agent agreed and refuses new sessions now; work that began meanwhile (a terminal, a turn) keeps the machine: the agent is told
        const late = await this.refresh(runnerId);
        const terminals = this.terminals?.count(runnerId) ?? 0;
        if (late.length || terminals > 0) {
          await this.cancelSleep(conn);
          if (o.manual) throw managedError(409, 'machine_busy', null, { reasons: late });
          return 'refused';
        }
      }
    }
    await this.stopMachine(runnerId, { note: undefined });
    return 'slept';
  }

  /** `machine.sleep.cancel`: the agent takes sessions again after a sleep it agreed to did not happen (A7 of the review). */
  private async cancelSleep(conn: AgentConnection): Promise<void> {
    try {
      await conn.request('machine.sleep.cancel', {}, this.o.sleepCheckTimeoutMs ?? 30_000);
      this.o.log.info({ runnerId: conn.runnerId }, 'managed machine sleep cancelled');
    } catch (err) {
      this.o.log.warn({ runnerId: conn.runnerId, err: (err as Error).message }, 'managed machine sleep cancel failed');
    }
  }

  /**
   * The agent answered `machine_sleeping` to session.start/resume: it agreed to a sleep. A stop in progress finishes and the action wakes the machine; a
   * machine that still runs (the sleep did not happen) is told to take sessions again first. Then the action runs as a wake (note «Бужу машину»).
   */
  async wakeAfterSleepRefusal(userId: string, runnerId: string, sessionId: string, run: () => Promise<void>): Promise<void> {
    // a sleep of the hub in progress (review 2): it ends as it decides (asleep, or refused with its own cancel), the action wakes the machine after it
    const attempt = this.sleepAttempts.get(runnerId);
    const outcome = attempt ? await attempt : null;
    await this.stopping.get(runnerId)?.catch(() => undefined);
    // the attempt slept the machine or refused (and cancelled itself): nothing to cancel; otherwise (none, deferred, failed) the flag of the agent is stale
    const conn = await this.connected(runnerId);
    if (outcome !== 'slept' && outcome !== 'refused' && conn && !this.stopping.has(runnerId)) await this.cancelSleep(conn);
    await this.wakeFor(userId, runnerId, sessionId, run);
  }

  private async askAgent(conn: AgentConnection): Promise<{ ok: boolean; reasons: WakeReason[] } | 'silent'> {
    try {
      const raw = await conn.request('machine.sleep.check', {}, this.o.sleepCheckTimeoutMs ?? 30_000);
      const parsed = machineSleepCheckResultSchema.safeParse(raw);
      if (!parsed.success) return 'silent';
      return parsed.data;
    } catch (err) {
      if (err instanceof CommandError && err.code !== 'timeout' && err.code !== 'disconnected') {
        // an agent without the command: the hub's own count decides
        if (err.code === 'not_implemented' || err.code === 'unknown_command') return { ok: true, reasons: [] };
      }
      return 'silent';
    }
  }

  private async defer(runnerId: string, ms: number, reasons: WakeReason[] | null): Promise<void> {
    const until = new Date(this.now().getTime() + ms);
    await this.o.db
      .updateTable('managed_machines')
      .set({ sleep_deferred_until: until, ...(reasons ? { wake_reasons: JSON.stringify(reasons) } : {}), updated_at: this.now() })
      .where('runner_id', '=', runnerId)
      .execute();
    await this.emit(runnerId);
  }

  /** The sessions sleep, the terminals close, the provider stops the compute (the disk stays): `asleep`. A failure of the provider — `failed`. */
  /**
   * `onlyIf` — the stop goes only while the machine is still in this phase (checked and changed in one statement): the reconcile finishes a stop cut by
   * a restart, and a machine woken since must not be stopped.
   */
  private async stopMachine(runnerId: string, o: { note: I18nText | undefined; onlyIf?: MachineRow['phase'] }): Promise<void> {
    const prev = this.stopping.get(runnerId);
    if (prev) return prev;
    if (o.onlyIf && this.flights.has(runnerId)) return;
    const run = (async () => {
      const m = await this.machine(runnerId);
      if (!m) return;
      let q = this.o.db.updateTable('managed_machines').set({ phase: 'stopping', updated_at: this.now() }).where('runner_id', '=', runnerId);
      if (o.onlyIf) q = q.where('phase', '=', o.onlyIf);
      const changed = await q.executeTakeFirst();
      if (Number(changed.numUpdatedRows) === 0) return;
      await this.emit(runnerId);
      this.terminals?.closeAll(runnerId, 4001, 'machine_asleep');
      await this.sessions?.sleepLive(runnerId, o.note);
      try {
        await this.stopCompute(m);
      } catch (err) {
        // the agent agreed to sleep and refuses sessions: it takes them again (the machine is `failed`, its next action starts it)
        const conn = this.o.agents.get(runnerId);
        if (conn) await this.cancelSleep(conn);
        const pool = await this.o.pools.get(m.pool_id);
        // without the pool its secrets are unknown: the text of the provider is not stored
        await this.fail(runnerId, pool ? this.providerReason(pool, err, [], 'the provider did not stop the machine') : PROVIDER_FAILURE_PREFIX + 'the provider did not stop the machine', false);

        return;
      }
      const now = this.now();
      await this.o.db.transaction().execute(async tx => {
        // the token of the stopped machine is gone: a process that outlived the stop cannot come back
        await tx.updateTable('runners').set({ token_hash: null, token_hash_next: null }).where('id', '=', runnerId).execute();
        await tx
          .updateTable('managed_machines')
          .set({ phase: 'asleep', phase_reason: null, stopped_at: now, idle_since: null, wake_reasons: '[]', sleep_deferred_until: null, updated_at: now })
          .where('runner_id', '=', runnerId)
          .execute();
      });
      this.o.agents.revoke(runnerId);
      this.o.log.info({ runnerId }, 'managed machine asleep');
      await this.emit(runnerId);
    })().finally(() => this.stopping.delete(runnerId));
    this.stopping.set(runnerId, run);
    return run;
  }

  /** «Усыпить машину» (owner or administrator): 409 `machine_busy` with the reasons unless `force`. */
  async sleepByUser(runnerId: string, force: boolean): Promise<void> {
    const r = await this.sleep(runnerId, { force, manual: true });
    if (r === 'not_running') throw new HttpError(409, 'not_running', 'The machine is not running');
  }

  // ---------- reconcile with the providers (D4) ----------

  /**
   * Once at the start and every MANAGED_RECONCILE_SEC: a machine the provider runs while the hub has it asleep, deleted or unknown is stopped; a
   * running machine whose agent is away longer than 5 min fails and stops; a machine gone from the provider while running falls asleep, its live
   * sessions with the note «Машина остановилась вне хаба».
   */
  async reconcile(): Promise<void> {
    const pools = await this.o.pools.list();
    // each pool on its own: a provider that hangs or fails does not hold the others (its calls end at their deadline)
    const results = await Promise.allSettled(pools.map(pool => this.reconcilePool(pool)));
    results.forEach((r, i) => {
      if (r.status === 'rejected') this.o.log.warn({ poolId: pools[i]!.id, err: this.o.pools.redact(pools[i]!, (r.reason as Error).message) }, 'managed reconcile of a pool failed');
    });
  }

  private async reconcilePool(pool: PoolRow): Promise<void> {
    const provider = this.o.registry.get(pool.provider_id);
    if (!provider) return;
    const now = this.now().getTime();
    const listedAt = this.now().getTime();
    const listedReal = Date.now();
    let listed: Array<{ machineId: string; phase: string }>;
    try {
      listed = await this.call(pool, 'list', this.callMs, ctx => provider.list(ctx));
    } catch (err) {
      this.o.log.warn({ poolId: pool.id, err: this.o.pools.redact(pool, (err as Error).message) }, 'managed provider list failed');
      return;
    }
    const machines = await this.o.db.selectFrom('managed_machines').selectAll().where('pool_id', '=', pool.id).execute();
    const byId = new Map(machines.map(m => [m.runner_id, m]));
    const live = new Set(listed.filter(l => l.phase !== 'absent').map(l => l.machineId));
    for (const l of listed) {
      if (l.phase === 'absent') continue;
      // the row as it is now (final review): stops of other machines took time, and a machine woken meanwhile is not stopped
      const m = byId.has(l.machineId) ? await this.machine(l.machineId) : undefined;
      if (m && (m.phase === 'running' || m.phase === 'starting' || m.phase === 'stopping')) continue;
      if (this.flights.has(l.machineId) || this.stopping.has(l.machineId) || this.destroying.has(l.machineId)) continue;
      this.o.log.warn({ poolId: pool.id, machineId: l.machineId, phase: m?.phase ?? 'unknown' }, 'managed machine runs outside the hub, stopping');
      const spec = m ? this.spec(m.runner_id, m.user_id) : { machineId: l.machineId, ownerKey: '', agentVersion: '' };
      await this.call(pool, 'stop', this.callMs, ctx => provider.stop(ctx, spec)).catch(() => undefined);
    }
    for (const listedRow of machines) {
      // the row as it is now (review 2): the passes above took time, and a machine woken or stopped meanwhile is not judged by the old snapshot
      const m = await this.machine(listedRow.runner_id);
      if (!m) continue;
      if (this.flights.has(m.runner_id) || this.stopping.has(m.runner_id) || this.destroying.has(m.runner_id)) continue;
      // B3 of the review: a stop or a deletion with no operation of this process behind it was cut by a restart of the hub: it is finished now
      if (m.phase === 'stopping') {
        this.o.log.warn({ runnerId: m.runner_id }, 'unfinished stop of a managed machine, finishing it');
        await this.stopMachine(m.runner_id, { note: undefined, onlyIf: 'stopping' }).catch((err: unknown) =>
          this.o.log.warn({ runnerId: m.runner_id, err: (err as Error).message }, 'managed machine stop failed'),
        );
        continue;
      }
      if (m.phase === 'deleting') {
        this.o.log.warn({ runnerId: m.runner_id }, 'unfinished deletion of a managed machine, finishing it');
        await this.destroy(m.runner_id).catch((err: unknown) => this.o.log.warn({ runnerId: m.runner_id, err: (err as Error).message }, 'managed machine destroy failed'));
        continue;
      }
      const online = this.o.agents.isOnline(m.runner_id);
      // a machine started after the list was taken is not in it yet
      const startedLater = (m.started_at?.getTime() ?? 0) >= listedAt || (this.helloAt.get(m.runner_id) ?? 0) >= listedReal;
      if (m.phase === 'running' && !live.has(m.runner_id) && !startedLater) {
        await this.goneOutside(m);
        continue;
      }
      if ((m.phase === 'running' || m.phase === 'starting') && !online) {
        const r = await getRunner(this.o.db, m.runner_id);
        const since = Math.max(r?.last_seen_at?.getTime() ?? 0, m.started_at?.getTime() ?? 0, m.updated_at.getTime());
        if (now - since > Math.max(this.helloGraceMs, m.phase === 'starting' ? this.o.startTimeoutMs : 0)) await this.fail(m.runner_id, 'the agent of the machine is not connected', true);
      }
    }
  }

  /**
   * After a start past its deadline (final review, A2): in START_FOLLOW_UP_MS the provider is asked once more whether it runs the machine; a compute that
   * came up late is stopped unless the machine was started again meanwhile. Providers make start and stop idempotent per machineId (D1).
   */
  private followUpStop(pool: PoolRow, runnerId: string): void {
    const timer = setTimeout(() => {
      void (async () => {
        const provider = this.o.registry.get(pool.provider_id);
        if (!provider) return;
        const listed = await this.call(pool, 'list', this.callMs, ctx => provider.list(ctx));
        if (!listed.some(l => l.machineId === runnerId && l.phase !== 'absent')) return;
        const m = await this.machine(runnerId);
        if (!m || this.flights.has(runnerId) || this.stopping.has(runnerId) || this.destroying.has(runnerId)) return;
        if (m.phase === 'running' || m.phase === 'starting' || m.phase === 'stopping') return;
        this.o.log.warn({ runnerId, poolId: pool.id }, 'managed machine came up after its start deadline, stopping');
        await this.call(pool, 'stop', this.callMs, ctx => provider.stop(ctx, this.spec(m.runner_id, m.user_id)));
      })().catch((err: unknown) => this.o.log.warn({ runnerId, err: this.o.pools.redact(pool, (err as Error).message) }, 'managed machine follow-up stop failed'));
    }, this.o.startFollowUpMs ?? START_FOLLOW_UP_MS);
    timer.unref();
  }

  /** A call of the provider of `pool` with a deadline: the context carries the signal that is aborted when it passes (blocker 1 of review 2). */
  private call<T>(pool: PoolRow, what: string, ms: number, fn: (ctx: PoolContext) => Promise<T>): Promise<T> {
    return withDeadline(what, ms, signal => fn({ ...this.context(pool), signal }));
  }

  private async goneOutside(m: MachineRow): Promise<void> {
    this.terminals?.closeAll(m.runner_id, 4003, 'machine_gone');
    await this.sessions?.sleepLive(m.runner_id, MANAGED_NOTES.stoppedOutside);
    const now = this.now();
    await this.o.db.updateTable('managed_machines').set({ phase: 'asleep', stopped_at: now, idle_since: null, wake_reasons: '[]', updated_at: now }).where('runner_id', '=', m.runner_id).execute();
    await this.o.db.updateTable('runners').set({ token_hash: null, token_hash_next: null }).where('id', '=', m.runner_id).execute();
    this.o.agents.revoke(m.runner_id);
    this.o.log.warn({ runnerId: m.runner_id }, 'managed machine stopped outside the hub');
    await this.emit(m.runner_id);
  }

  // ---------- deactivation and deletion (D10) ----------

  /**
   * Every 5 min: the machine of a disabled user (or one who lost the access to the pool) stops and gets the date its disk is destroyed (retention of
   * the pool); a user back before it — the date is dropped; past it — the provider destroys the machine with its disk and the row goes, the runner is
   * revoked (its sessions stay read-only).
   */
  async lifecycle(): Promise<void> {
    const rows = await this.o.db
      .selectFrom('managed_machines as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .innerJoin('managed_pools as p', 'p.id', 'm.pool_id')
      .selectAll('m')
      .select(['u.status as user_status', 'u.groups as user_groups', 'u.email as user_email', 'p.access_groups', 'p.access_users', 'p.disk_retention_days'])
      .execute();
    const now = this.now();
    for (const m of rows) {
      if (this.flights.has(m.runner_id) || this.stopping.has(m.runner_id) || this.destroying.has(m.runner_id) || m.phase === 'deleting') continue;
      const allowed = m.user_status === 'active' && poolAllows(m, { groups: m.user_groups, email: m.user_email });
      if (allowed) {
        if (m.disk_delete_after) {
          await this.o.db.updateTable('managed_machines').set({ disk_delete_after: null, updated_at: now }).where('runner_id', '=', m.runner_id).execute();
          this.o.log.info({ runnerId: m.runner_id }, 'managed machine disk deletion cancelled');
          await this.emit(m.runner_id);
        }
        continue;
      }
      if (m.disk_delete_after && m.disk_delete_after <= now) {
        await this.destroy(m.runner_id).catch((err: unknown) => this.o.log.warn({ runnerId: m.runner_id, err: (err as Error).message }, 'managed machine destroy failed'));
        continue;
      }
      if (m.phase === 'running' || m.phase === 'starting' || m.phase === 'failed') await this.stopMachine(m.runner_id, { note: undefined });
      if (!m.disk_delete_after) {
        const at = new Date(now.getTime() + m.disk_retention_days * 24 * 60 * 60_000);
        await this.o.db.updateTable('managed_machines').set({ disk_delete_after: at, updated_at: now }).where('runner_id', '=', m.runner_id).execute();
        this.o.log.info({ runnerId: m.runner_id, at: at.toISOString() }, 'managed machine disk deletion scheduled');
        await this.emit(m.runner_id);
      }
    }
  }

  /**
   * The machine and its disk are destroyed by the provider; the row goes, the runner is revoked (state `disabled` without a token). One destruction at a
   * time per machine; a repeated one is harmless (the provider destroys a missing machine without an error).
   */
  destroy(runnerId: string): Promise<void> {
    const prev = this.destroying.get(runnerId);
    if (prev) return prev;
    const run = this.destroyOnce(runnerId).finally(() => this.destroying.delete(runnerId));
    this.destroying.set(runnerId, run);
    return run;
  }

  private async destroyOnce(runnerId: string): Promise<void> {
    const m = await this.machine(runnerId);
    if (!m) return;
    await this.o.db.updateTable('managed_machines').set({ phase: 'deleting', updated_at: this.now() }).where('runner_id', '=', runnerId).execute();
    await this.emit(runnerId);
    this.terminals?.closeAll(runnerId, 4003, 'machine_gone');
    await this.sessions?.sleepLive(runnerId);
    const pool = await this.o.pools.get(m.pool_id);
    const provider = pool ? this.o.registry.get(pool.provider_id) : undefined;
    if (!pool || !provider) {
      await this.fail(runnerId, 'the provider of the pool is not installed: the disk cannot be deleted', false);
      throw managedError(409, 'pool_unavailable', 'the provider of the pool is not installed');
    }
    try {
      await this.call(pool, 'destroy', this.callMs, ctx => provider.destroy(ctx, this.spec(runnerId, m.user_id)));
    } catch (err) {
      const reason = this.providerReason(pool, err, [], 'the provider did not delete the machine');
      await this.fail(runnerId, reason, false);
      // the deletion is the administrator's: the details of the provider are his
      throw managedError(502, 'machine_failed', reason.slice(PROVIDER_FAILURE_PREFIX.length));
    }

    await this.o.db.transaction().execute(async tx => {
      await tx.deleteFrom('managed_machines').where('runner_id', '=', runnerId).execute();
      await tx.updateTable('runners').set({ state: 'disabled', token_hash: null, token_hash_next: null, online: false }).where('id', '=', runnerId).execute();
    });
    this.o.agents.revoke(runnerId);
    // the revoked runner is an ordinary read-only one from now on: its sessions are not woken
    this.managedRunners.delete(runnerId);
    this.cloning.delete(runnerId);
    this.homeErrors.delete(runnerId);
    this.o.log.info({ runnerId, poolId: pool.id }, 'managed machine destroyed');
    const r = await getRunner(this.o.db, runnerId);
    if (r) this.o.ui.broadcast(r.user_id, { type: 'runner.status', runner: toRunnerView(r, null) });
  }

  /** «Удалить машину и диск» (administrator): 409 `machine_busy` while something keeps the machine awake, unless `force`. */
  async deleteByAdmin(runnerId: string, force: boolean): Promise<void> {
    const m = await this.machine(runnerId);
    if (!m) throw new HttpError(404, 'not_found', 'Machine not found');
    if (!force && m.phase === 'running') {
      const reasons = await this.refresh(runnerId);
      if (reasons.length) throw managedError(409, 'machine_busy', null, { reasons });
    }
    await this.destroy(runnerId);
  }

  /** The machines of a pool with their owners (administrator). */
  async poolMachines(poolId: string): Promise<Array<{ machine: MachineRow; email: string; agentVersion: string | null; lastSeenAt: Date | null }>> {
    const rows = await this.o.db
      .selectFrom('managed_machines as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .innerJoin('runners as r', 'r.id', 'm.runner_id')
      .selectAll('m')
      .select(['u.email', 'r.agent_version', 'r.last_seen_at'])
      .where('m.pool_id', '=', poolId)
      .orderBy('u.email')
      .execute();
    return rows.map(x => ({ machine: x, email: x.email, agentVersion: x.agent_version, lastSeenAt: x.last_seen_at }));
  }

  /** A short id for logs of a terminal (no content is ever logged). */
  newTermId(): string {
    return randomUUID();
  }
}

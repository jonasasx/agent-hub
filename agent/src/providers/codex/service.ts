// The service app-server of the Codex provider (change agent-providers, design D10, D11): the machine's ChatGPT
// sign-in (status, device-code sign-in, sign-out), the model list and thread forks. Started on demand, closed after
// 5 minutes without requests or a sign-in in progress. Tokens stay inside the CLI (CODEX_HOME of the machine).
import { EFFORT_LEVELS, type EffortLevel, type ProviderLogin, type ProviderLoginStart, type ProviderStatus } from '@agent-hub/shared';
import type { Logger } from '../../log.js';
import type { CodexBin } from './bin.js';
import { TurnLimiter } from '../common/limiter.js';
import type { CodexHomes } from './homes.js';
import type { RateLimitsResponse } from './limits.js';
import { initialize, RpcClient, RpcError, spawnAppServer, type RpcTransport } from './rpc.js';

const IDLE_MS = 5 * 60_000;
/** A device code is valid about 15 minutes; the hub shows the time left. */
const DEVICE_CODE_TTL_MS = 15 * 60_000;
/** provider-parity R6: a sign-in nobody finished is cancelled after this time (the hub forgets it after the same). */
export const LOGIN_TTL_MS = 20 * 60_000;
/** provider-unification M6: utility turns of the provider running at once (each is a process of its own). */
const UTILITY_CONCURRENCY = 2;
/** provider-unification M5: how long a process gets to end after its stdin was closed before it is killed. */
const UTILITY_CLOSE_GRACE_MS = 2_000;

export interface CodexModel {
  value: string;
  displayName: string;
  /** `supportedReasoningEfforts[].reasoningEffort` of `model/list` (the names are Codex's own, not renamed; a name the protocol does not list is left out). Empty: the model reported a list with no level the protocol knows (no choice); absent: the model reported no list (not known). */
  efforts?: EffortLevel[];
}

/** How a utility turn ended (the answer is the last agent message). */
export interface UtilityTurnResult {
  status: string;
  text: string;
  error: { message?: unknown; codexErrorInfo?: unknown } | null;
}

/** The utility turn did not end in time. */
export class UtilityTimeout extends Error {
  constructor() {
    super('the utility turn took too long');
  }
}

export interface CodexServiceDeps {
  bin: CodexBin;
  log: Logger;
  agentVersion: string;
  /** The end of a device-code sign-in (provider.login.done). */
  onLoginDone: (loginId: string, ok: boolean, error?: string, credential?: string) => void;
  /** provider-parity: homes of the subscriptions (a sign-in for the registry, limits). Absent — only the machine's sign-in. */
  homes?: CodexHomes;
  /** The status changed (after a sign-in, a sign-out, a refresh). */
  onStatus: (s: ProviderStatus) => void;
  /** Tests: a fake transport instead of a process; `home` is the CODEX_HOME a utility turn runs under. */
  transport?: (home?: string) => RpcTransport;
  now?: () => number;
  /** Tests: LOGIN_TTL_MS. */
  loginTtlMs?: number;
}

export class CodexService {
  private client: RpcClient | null = null;
  private starting: Promise<RpcClient> | null = null;
  private idle: NodeJS.Timeout | null = null;
  private loginId: string | null = null;
  private loginTimer: NodeJS.Timeout | null = null;
  /** provider-parity D3: sign-ins for the registry, each in its own app-server and temporary CODEX_HOME. */
  private readonly subLogins = new Map<string, { client: RpcClient; home: string; timer: NodeJS.Timeout }>();
  private readonly utilityLimiter = new TurnLimiter(UTILITY_CONCURRENCY);
  private models: CodexModel[] | null = null;
  private subscriptionModels: CodexModel[] | null = null;
  /** `defaultReasoningEffort` of the models of the last model/list, by model: the level a reset to «default» sends. */
  private readonly defaultEfforts = new Map<string, string>();
  status: ProviderStatus;

  constructor(private readonly d: CodexServiceDeps) {
    this.status = { id: 'codex', version: d.bin.version, login: 'unknown' };
  }

  /** The app-server of the service, started if needed. */
  private async rpc(): Promise<RpcClient> {
    this.touch();
    if (this.client?.alive) return this.client;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const t = this.d.transport ? this.d.transport() : spawnAppServer(this.d.bin, this.d.log);
      const c = new RpcClient(t, {
        log: this.d.log,
        onNotification: (method, params) => this.onNotification(method, params),
        onRequest: async method => {
          throw new RpcError(-32601, `${method} is not handled by the service process`);
        },
      });
      void c.exited.then(() => {
        if (this.client === c) this.client = null;
      });
      await initialize(c, this.d.agentVersion);
      this.client = c;
      return c;
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.loginId) return this.touch();
      this.client?.close();
      this.client = null;
    }, IDLE_MS);
    this.idle.unref?.();
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'account/login/completed') {
      const id = typeof params.loginId === 'string' ? params.loginId : this.loginId;
      const ok = params.success === true;
      const error = typeof params.error === 'string' ? params.error.slice(0, 500) : undefined;
      if (id && id === this.loginId) {
        this.setMachineLogin(null);
        this.d.log.info('codex sign-in ended', { ok });
        this.d.onLoginDone(id, ok, ok ? undefined : (error ?? 'sign-in did not complete'));
      }
      void this.refresh();
    } else if (method === 'account/updated') {
      void this.refresh();
    }
  }

  /** account/read → the status of the machine's sign-in (email and plan; never a token). */
  async refresh(): Promise<ProviderStatus> {
    let login: ProviderLogin = 'unknown';
    let account: ProviderStatus['account'];
    try {
      const c = await this.rpc();
      const r = await c.request<{ account: { type?: string; email?: string | null; planType?: string | null } | null; requiresOpenaiAuth?: boolean }>('account/read', { refreshToken: false }, 30_000);
      if (r.account) {
        login = 'ok';
        account = { email: r.account.email ?? null, plan: r.account.planType ?? r.account.type ?? null };
      } else login = 'missing';
    } catch (err) {
      this.d.log.warn('codex account status failed', { error: (err as Error).message });
    }
    const models = await (login === 'ok' ? this.listModels() : this.modelsFromSubscription()).catch(() => [] as CodexModel[]);
    const next: ProviderStatus = { id: 'codex', version: this.d.bin.version, login, ...(account ? { account } : {}), ...(models.length ? { models: models.slice(0, 50) } : {}) };
    const changed = JSON.stringify(next) !== JSON.stringify(this.status);
    this.status = next;
    if (changed) this.d.onStatus(next);
    return next;
  }

  /** After a turn failed with an authorization error: the sign-in is no longer valid. */
  markRejected(): void {
    if (this.status.login === 'rejected') return;
    this.status = { id: 'codex', version: this.d.bin.version, login: 'rejected' };
    this.d.onStatus(this.status);
  }

  async loginStart(): Promise<ProviderLoginStart> {
    const c = await this.rpc();
    if (this.loginId) await c.request('account/login/cancel', { loginId: this.loginId }, 15_000).catch(() => undefined);
    const r = await c.request<{ type: string; loginId?: string; verificationUrl?: string; userCode?: string }>('account/login/start', { type: 'chatgptDeviceCode' }, 60_000);
    if (r.type !== 'chatgptDeviceCode' || !r.loginId || !r.verificationUrl || !r.userCode) throw new Error('the CLI returned no device code');
    this.setMachineLogin(r.loginId);
    this.d.log.info('codex sign-in started');
    return { loginId: r.loginId, verificationUrl: r.verificationUrl, userCode: r.userCode, expiresAt: (this.d.now?.() ?? Date.now()) + DEVICE_CODE_TTL_MS };
  }

  /** A device-code sign-in in a temporary CODEX_HOME: the machine's own sign-in is not touched; the auth.json goes to the hub. */
  async loginStartForSubscription(): Promise<ProviderLoginStart> {
    const homes = this.d.homes;
    if (!homes) throw new Error('subscriptions are not supported by this agent');
    const home = await homes.tempHome();
    let c: RpcClient | null = null;
    try {
      const t = this.d.transport ? this.d.transport() : spawnAppServer(this.d.bin, this.d.log, [], home);
      let loginId: string | null = null;
      const client = new RpcClient(t, {
        log: this.d.log,
        onNotification: (method, params) => {
          if (method !== 'account/login/completed') return;
          const id = typeof params.loginId === 'string' ? params.loginId : loginId;
          if (!id || id !== loginId) return;
          const ok = params.success === true;
          const error = typeof params.error === 'string' ? params.error.slice(0, 500) : undefined;
          void this.finishSubscriptionLogin(id, ok, error);
        },
        onRequest: async method => {
          throw new RpcError(-32601, `${method} is not handled by the sign-in process`);
        },
      });
      c = client;
      await initialize(client, this.d.agentVersion);
      const r = await client.request<{ type: string; loginId?: string; verificationUrl?: string; userCode?: string }>('account/login/start', { type: 'chatgptDeviceCode' }, 60_000);
      if (r.type !== 'chatgptDeviceCode' || !r.loginId || !r.verificationUrl || !r.userCode) throw new Error('the CLI returned no device code');
      loginId = r.loginId;
      const id = loginId;
      this.subLogins.set(id, { client, home, timer: this.expireAfter(() => this.expireSubscriptionLogin(id)) });
      this.d.log.info('codex subscription sign-in started');
      return { loginId, verificationUrl: r.verificationUrl, userCode: r.userCode, expiresAt: (this.d.now?.() ?? Date.now()) + DEVICE_CODE_TTL_MS };
    } catch (err) {
      c?.close();
      await homes.dropTemp(home);
      throw err;
    }
  }

  private async finishSubscriptionLogin(loginId: string, ok: boolean, error?: string): Promise<void> {
    const entry = this.subLogins.get(loginId);
    if (!entry) return;
    this.subLogins.delete(loginId);
    clearTimeout(entry.timer);
    const credential = ok ? await this.d.homes!.takeLogin(entry.home) : (await this.d.homes!.dropTemp(entry.home), null);
    entry.client.close();
    this.d.log.info('codex subscription sign-in ended', { ok });
    if (ok && !credential) this.d.onLoginDone(loginId, false, 'sign-in finished but no credentials were found');
    else this.d.onLoginDone(loginId, ok, ok ? undefined : (error ?? 'sign-in did not complete'), credential ?? undefined);
  }

  async loginCancel(loginId: string): Promise<void> {
    const sub = this.subLogins.get(loginId);
    if (sub) {
      this.subLogins.delete(loginId);
      clearTimeout(sub.timer);
      await sub.client.request('account/login/cancel', { loginId }, 15_000).catch(() => undefined);
      sub.client.close();
      await this.d.homes?.dropTemp(sub.home);
      return;
    }
    if (this.loginId !== loginId) return;
    const c = await this.rpc();
    await c.request('account/login/cancel', { loginId }, 15_000).catch(() => undefined);
    this.setMachineLogin(null);
  }

  /** The machine's sign-in in progress, with its TTL (R6). */
  private setMachineLogin(loginId: string | null): void {
    if (this.loginTimer) clearTimeout(this.loginTimer);
    this.loginTimer = null;
    this.loginId = loginId;
    if (loginId) this.loginTimer = this.expireAfter(() => this.expireMachineLogin(loginId));
  }

  private expireAfter(fn: () => Promise<void>): NodeJS.Timeout {
    const t = setTimeout(() => void fn().catch((err: unknown) => this.d.log.warn('codex sign-in expiry failed', { error: (err as Error).message })), this.d.loginTtlMs ?? LOGIN_TTL_MS);
    t.unref?.();
    return t;
  }

  /** R6: nobody confirmed the device code — the sign-in is cancelled and reported as failed. */
  private async expireMachineLogin(loginId: string): Promise<void> {
    if (this.loginId !== loginId) return;
    this.setMachineLogin(null);
    this.d.log.info('codex sign-in expired');
    await this.client?.request('account/login/cancel', { loginId }, 15_000).catch(() => undefined);
    this.d.onLoginDone(loginId, false, 'sign-in expired');
  }

  private async expireSubscriptionLogin(loginId: string): Promise<void> {
    const entry = this.subLogins.get(loginId);
    if (!entry) return;
    this.subLogins.delete(loginId);
    this.d.log.info('codex subscription sign-in expired');
    await entry.client.request('account/login/cancel', { loginId }, 15_000).catch(() => undefined);
    entry.client.close();
    await this.d.homes?.dropTemp(entry.home);
    this.d.onLoginDone(loginId, false, 'sign-in expired');
  }

  async logout(): Promise<ProviderStatus> {
    const c = await this.rpc();
    await c.request('account/logout', undefined, 30_000);
    this.d.log.info('codex signed out');
    return this.refresh();
  }

  /** model/list without hidden models; cached for the life of the agent. */
  async listModels(): Promise<CodexModel[]> {
    if (this.models) return this.models;
    const out = await this.pageModels(await this.rpc());
    if (out.length) this.models = out;
    return out;
  }

  private async pageModels(c: RpcClient): Promise<CodexModel[]> {
    const out: CodexModel[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const r: {
        data: Array<{ model?: string; id?: string; displayName?: string; hidden?: boolean; supportedReasoningEfforts?: Array<{ reasoningEffort?: unknown }>; defaultReasoningEffort?: unknown }>;
        nextCursor: string | null;
      } = await c.request('model/list', cursor ? { cursor } : {}, 30_000);
      for (const m of r.data) {
        if (m.hidden || !(m.model ?? m.id)) continue;
        const reported = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.map(e => e.reasoningEffort) : null;
        const efforts = reported ? EFFORT_LEVELS.filter(l => reported.includes(l)) : null;
        if (typeof m.defaultReasoningEffort === 'string' && m.defaultReasoningEffort) this.defaultEfforts.set((m.model ?? m.id)!, m.defaultReasoningEffort);
        out.push({ value: (m.model ?? m.id)!, displayName: m.displayName ?? (m.model ?? m.id)!, ...(efforts ? { efforts } : {}) });
      }
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  /** The default reasoning effort Codex reported for the model (listModels or modelsFromSubscription ran before), or null. */
  defaultEffort(model: string): string | null {
    return this.defaultEfforts.get(model) ?? null;
  }

  /** No sign-in on the machine: the model list from the sign-in of a subscription (its own short-lived app-server); `login` stays as it is. */
  async modelsFromSubscription(): Promise<CodexModel[]> {
    if (this.subscriptionModels) return this.subscriptionModels;
    const home = await this.d.homes?.usableHome();
    if (!home) return [];
    const t = this.d.transport ? this.d.transport() : spawnAppServer(this.d.bin, this.d.log, [], home);
    const c = new RpcClient(t, {
      log: this.d.log,
      onNotification: () => undefined,
      onRequest: async method => {
        throw new RpcError(-32601, `${method} is not handled by the model list process`);
      },
    });
    try {
      await initialize(c, this.d.agentVersion);
      const out = await this.pageModels(c);
      if (out.length) this.subscriptionModels = out;
      return out;
    } finally {
      c.close();
    }
  }

  /** The rate limits of the sign-in in `home` (a subscription): its own short-lived app-server. */
  async rateLimitsIn(home: string): Promise<RateLimitsResponse> {
    const t = this.d.transport ? this.d.transport() : spawnAppServer(this.d.bin, this.d.log, [], home);
    const c = new RpcClient(t, {
      log: this.d.log,
      onNotification: () => undefined,
      onRequest: async method => {
        throw new RpcError(-32601, `${method} is not handled by the limits process`);
      },
    });
    try {
      await initialize(c, this.d.agentVersion);
      return await c.request<RateLimitsResponse>('account/rateLimits/read', undefined, 30_000);
    } finally {
      c.close();
    }
  }

  /**
   * provider-unification D4: one turn on an ephemeral thread of its own short-lived app-server (under `home` — a subscription's
   * CODEX_HOME, else the machine's sign-in). No environments (no shell, no files), a read-only sandbox, no approvals; nothing is written
   * to the sessions folder. Resolves with the last agent message and how the turn ended; rejects on a transport or request error.
   */
  async utilityTurn(o: { home?: string; lockKey?: string; model: string; prompt: string; cwd: string; timeoutMs: number; closeGraceMs?: number }): Promise<UtilityTurnResult> {
    return this.utilityLimiter.run(o.lockKey ?? o.home ?? 'machine', () => this.runUtilityTurn(o));
  }

  private async runUtilityTurn(o: { home?: string; model: string; prompt: string; cwd: string; timeoutMs: number; closeGraceMs?: number }): Promise<UtilityTurnResult> {
    const t = this.d.transport ? this.d.transport(o.home) : spawnAppServer(this.d.bin, this.d.log, [], o.home);
    let threadId = '';
    let turnId = '';
    let text = '';
    let turnError: UtilityTurnResult['error'] = null;
    let done!: (r: UtilityTurnResult) => void;
    const completed = new Promise<UtilityTurnResult>(resolve => (done = resolve));
    const c = new RpcClient(t, {
      log: this.d.log,
      onNotification: (method, p) => {
        if (!threadId || p.threadId !== threadId) return;
        if (method === 'item/completed') {
          const item = p.item as { type?: string; text?: unknown } | undefined;
          if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) text = item.text;
        } else if (method === 'error') {
          if (p.willRetry !== true) turnError = (p.error ?? null) as UtilityTurnResult['error'];
        } else if (method === 'turn/completed') {
          const turn = p.turn as { status?: string; error?: UtilityTurnResult['error'] } | undefined;
          done({ status: turn?.status ?? 'unknown', text, error: turn?.error ?? turnError });
        }
      },
      // an ephemeral turn has no tools and approves nothing: whatever the server asks, it is refused
      onRequest: async method => {
        throw new RpcError(-32601, `${method} is not handled by the utility turn`);
      },
    });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new UtilityTimeout()), o.timeoutMs);
    });
    // the process died before the turn ended: that is an error now, not a timeout after the whole budget
    const died = c.exited.then(r => {
      throw new RpcError(-1, r.error ?? 'codex app-server ended before the turn did');
    });
    died.catch(() => undefined);
    // a failure of the work after the timeout won: nobody awaits it any more
    const work = (async () => {
      await initialize(c, this.d.agentVersion);
      const started = await c.request<{ thread: { id: string } }>(
        'thread/start',
        { ephemeral: true, environments: [], sandbox: 'read-only', approvalPolicy: 'never', model: o.model, cwd: o.cwd, config: { mcp_servers: {} } },
        60_000,
      );
      threadId = started.thread.id;
      const turn = await c.request<{ turn: { id: string } }>('turn/start', { threadId, input: [{ type: 'text', text: o.prompt, text_elements: [] }] }, 60_000);
      turnId = turn.turn.id;
      return Promise.race([completed, died]);
    })();
    work.catch(() => undefined);
    try {
      return await Promise.race([work, timedOut]);
    } catch (err) {
      if (err instanceof UtilityTimeout && threadId && turnId) await c.request('turn/interrupt', { threadId, turnId }, 5_000).catch(() => undefined);
      throw err;
    } finally {
      clearTimeout(timer);
      await this.endProcess(c, o.closeGraceMs ?? UTILITY_CLOSE_GRACE_MS);
    }
  }

  /** Closing stdin is a request: a process that is busy (after a timeout, in the middle of a turn) does not end by it, so it is killed after a grace and awaited. */
  private async endProcess(c: RpcClient, graceMs: number): Promise<void> {
    c.close();
    let grace: NodeJS.Timeout | undefined;
    const ended = await Promise.race([
      c.exited.then(() => true),
      new Promise<boolean>(resolve => {
        grace = setTimeout(() => resolve(false), graceMs);
      }),
    ]);
    clearTimeout(grace);
    if (ended) return;
    c.kill();
    // the caller removes the folders the process worked in: not before it has let go of them
    let wait: NodeJS.Timeout | undefined;
    await Promise.race([
      c.exited,
      new Promise<void>(resolve => {
        wait = setTimeout(resolve, 5_000);
      }),
    ]);
    clearTimeout(wait);
  }

  /** thread/fork (design D11): a new thread with the history of the source; nothing runs. */
  async fork(threadId: string, cwd: string): Promise<string> {
    const c = await this.rpc();
    const r = await c.request<{ thread: { id: string } }>('thread/fork', { threadId, cwd, excludeTurns: true }, 60_000);
    return r.thread.id;
  }

  stop(): void {
    for (const [id, e] of this.subLogins) {
      clearTimeout(e.timer);
      e.client.close();
      void this.d.homes?.dropTemp(e.home);
      this.subLogins.delete(id);
    }
    if (this.idle) clearTimeout(this.idle);
    if (this.loginTimer) clearTimeout(this.loginTimer);
    this.client?.close();
    this.client = null;
  }
}

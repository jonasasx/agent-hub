// Git hosts and the credentials of users (change `compute-providers`, design D8): the administrator lists the hosts (a GitLab OAuth application or
// tokens only); a user signs in through OAuth (authorization code with PKCE S256) or gives a personal token. The tokens are AES-256-GCM ciphertexts of
// SUBSCRIPTION_TOKEN_KEY with an AAD bound to the record and the kind of token; an OAuth token is refreshed 5 min before it expires (one refresh per
// record at a time). The credential helper of a managed machine asks through its agent (git.credential.request): only the owner of the machine, only a
// listed host, only https, at most GIT_CREDENTIAL_RATE_PER_MIN a minute per machine. No token ever reaches a log line or an API answer.
// Requirements: Git-хосты; Вход через OAuth; Личный токен; Хранение и обновление учётных данных; Выдача учётных данных git на управляемой машине
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Selectable } from 'kysely';
import { z } from 'zod';
import { GIT_DEFAULT_SCOPES, type GitCredentialView, type GitHostView, type I18nText } from '@agent-hub/shared';
import type { Db, GitCredentialsTable, GitHostsTable } from '../db/db.js';
import type { HubBus } from '../bus.js';
import type { AgentGateway } from '../runners/agentGateway.js';
import { getRunner } from '../runners/repo.js';
import { decryptToken, encryptToken } from '../subscriptions/crypto.js';
import { HttpError } from '../sessions/service.js';
import { managedError } from '../managed/messages.js';
import { render } from '../i18n.js';
import { keyed } from '../texts.js';
import { envFetch } from '../util/envFetch.js';
import type { ManagedLog } from '../managed/provider.js';

export type GitHostRow = Selectable<GitHostsTable>;
export type GitCredentialRow = Selectable<GitCredentialsTable>;

/** An OAuth token refreshed this long before it expires (D8). */
export const REFRESH_AHEAD_MS = 5 * 60_000;
/** A sign-in started and not finished within this time is forgotten (D8: `state` lives 10 min). */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;

const hostName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/, 'a host is a name with an optional port, no scheme or path')
  .max(255);

export const createHostSchema = z
  .object({
    host: hostName,
    kind: z.enum(['gitlab', 'token']),
    oauthClientId: z.string().trim().min(1).max(500).nullable().optional(),
    oauthSecret: z.string().max(2000).optional(),
    scopes: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const patchHostSchema = z
  .object({
    oauthClientId: z.string().trim().min(1).max(500).nullable().optional(),
    oauthSecret: z.string().max(2000).optional(),
    scopes: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const putCredentialSchema = z.object({ username: z.string().trim().min(1).max(255), token: z.string().min(1).max(4096) }).strict();

const hostAad = (id: string) => `git-host:${id}:secret`;
const accessAad = (id: string) => `git-cred:${id}:access`;
const refreshAad = (id: string) => `git-cred:${id}:refresh`;
const stateAad = (hash: Buffer) => `git-oauth:${hash.toString('hex')}`;

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

export interface GitServiceOptions {
  db: Db;
  bus: HubBus;
  agents: AgentGateway;
  log: ManagedLog;
  /** SUBSCRIPTION_TOKEN_KEY (decoded); null — nothing secret is stored. */
  key: Buffer | null;
  publicUrl: string;
  ratePerMin: number;
  /** The base address of a host (tests: a mock server); default `https://<host>`. */
  hostUrl?: (host: string) => string;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** What an OAuth token endpoint answers. */
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});

/** The `error` of an OAuth error answer (RFC 6749 5.2), read safely: at most 100 characters of a known shape; null — none. */
async function errorCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body.error === 'string' && /^[\w.-]{1,100}$/.test(body.error) ? body.error : null;
  } catch {
    return null;
  }
}

export type CredentialAnswer = { username: string; password: string } | { reason: string };

export class GitService {
  private readonly now: () => Date;
  private readonly fetch: typeof fetch;
  private readonly refreshing = new Map<string, Promise<GitCredentialRow | null | 'transient'>>();
  /** Requests of each machine in the last minute (the limit of D8). */
  private readonly requests = new Map<string, number[]>();

  constructor(private readonly o: GitServiceOptions) {
    this.now = o.now ?? (() => new Date());
    // The OAuth token requests go to the git host through the egress proxy of the environment (a PaaS opens
    // internal hosts only there); without HTTPS_PROXY — plain fetch.
    this.fetch = o.fetch ?? envFetch();
    o.bus.on('agent.message', (runnerId, m) => {
      if (m.type === 'git.credential.request') {
        void this.onRequest(runnerId, m.id, m.payload).catch((err: unknown) => o.log.error({ runnerId, err: (err as Error).message }, 'git credential request failed'));
      } else if (m.type === 'git.credential.reject') {
        void this.onReject(runnerId, m.payload.host).catch((err: unknown) => o.log.error({ runnerId, err: (err as Error).message }, 'git credential reject failed'));
      }
    });
  }

  get redirectUri(): string {
    return `${this.o.publicUrl}/git/oauth/callback`;
  }

  private base(host: string): string {
    return this.o.hostUrl ? this.o.hostUrl(host) : `https://${host}`;
  }

  private requireKey(): Buffer {
    if (!this.o.key) throw managedError(503, 'encryption_key_missing');
    return this.o.key;
  }

  // ---------- hosts (administrator) ----------

  async hosts(): Promise<GitHostRow[]> {
    return this.o.db.selectFrom('git_hosts').selectAll().orderBy('host').execute();
  }

  hostView(h: GitHostRow): GitHostView {
    return {
      id: h.id,
      host: h.host,
      kind: h.kind,
      oauthClientId: h.oauth_client_id,
      hasSecret: h.oauth_secret_enc !== null,
      scopes: h.scopes,
      redirectUri: this.redirectUri,
      createdAt: h.created_at.toISOString(),
    };
  }

  async host(id: string): Promise<GitHostRow | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return this.o.db.selectFrom('git_hosts').selectAll().where('id', '=', id).executeTakeFirst();
  }

  async createHost(b: z.infer<typeof createHostSchema>): Promise<GitHostRow> {
    const id = randomUUID();
    if (b.kind === 'gitlab' && (!b.oauthClientId || !b.oauthSecret)) throw new HttpError(400, 'invalid_request', 'a GitLab host needs the id and the secret of its OAuth application');
    const secret = b.kind === 'gitlab' && b.oauthSecret ? encryptToken(this.requireKey(), hostAad(id), b.oauthSecret) : null;
    try {
      return await this.o.db
        .insertInto('git_hosts')
        .values({
          id,
          host: b.host,
          kind: b.kind,
          oauth_client_id: b.kind === 'gitlab' ? (b.oauthClientId ?? null) : null,
          oauth_secret_enc: secret,
          scopes: b.scopes ?? GIT_DEFAULT_SCOPES,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new HttpError(409, 'host_exists', 'The host is already listed');
      throw err;
    }
  }

  async patchHost(id: string, b: z.infer<typeof patchHostSchema>): Promise<GitHostRow> {
    const h = await this.host(id);
    if (!h) throw new HttpError(404, 'not_found', 'Host not found');
    const set: Partial<Record<keyof GitHostRow, unknown>> = { updated_at: this.now() };
    if (b.oauthClientId !== undefined) set.oauth_client_id = b.oauthClientId;
    // an empty secret keeps the stored one
    if (b.oauthSecret) set.oauth_secret_enc = encryptToken(this.requireKey(), hostAad(h.id), b.oauthSecret);
    if (b.scopes !== undefined) set.scopes = b.scopes;
    return this.o.db
      .updateTable('git_hosts')
      .set(set as never)
      .where('id', '=', h.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** The credentials of the users for the host go with it (ON DELETE CASCADE). */
  async deleteHost(id: string): Promise<void> {
    const r = await this.o.db.deleteFrom('git_hosts').where('id', '=', id).executeTakeFirst();
    if (Number(r.numDeletedRows) !== 1) throw new HttpError(404, 'not_found', 'Host not found');
  }

  // ---------- credentials of a user ----------

  async credentials(userId: string): Promise<GitCredentialView[]> {
    const rows = await this.o.db
      .selectFrom('git_credentials as c')
      .innerJoin('git_hosts as h', 'h.id', 'c.host_id')
      .selectAll('c')
      .select(['h.host', 'h.kind as host_kind'])
      .where('c.user_id', '=', userId)
      .orderBy('h.host')
      .execute();
    return rows.map(c => ({
      hostId: c.host_id,
      host: c.host,
      hostKind: c.host_kind,
      kind: c.kind,
      username: c.username,
      state: c.state,
      createdAt: c.created_at.toISOString(),
      lastUsedAt: c.last_used_at ? c.last_used_at.toISOString() : null,
      rejectedAt: c.rejected_at ? c.rejected_at.toISOString() : null,
    }));
  }

  /**
   * Stores the credential of the user for the host (one per pair: a new sign-in replaces it). The ciphertexts are bound to the id of the row (AAD): the
   * row of the pair is locked and its id read before they are made, so two saves at once never leave a ciphertext bound to an id the row does not have.
   */
  private async store(userId: string, hostId: string, c: { kind: 'oauth' | 'token'; username: string; access: string; refresh: string | null; expiresAt: Date | null }): Promise<void> {
    const key = this.requireKey();
    const now = this.now();
    // the row of the pair may vanish between the insert that found it and its lock («Выйти» at that moment): once more, then the insert wins
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await this.storeOnce(userId, hostId, c, key, now)) return;
    }
    throw new HttpError(409, 'conflict', 'The credential changed at the same time, try again');
  }

  /** One attempt of store(); false — the row of the pair vanished before its lock (nothing written). */
  private async storeOnce(
    userId: string,
    hostId: string,
    c: { kind: 'oauth' | 'token'; username: string; access: string; refresh: string | null; expiresAt: Date | null },
    key: Buffer,
    now: Date,
  ): Promise<boolean> {
    return this.o.db.transaction().execute(async tx => {
      const fresh = randomUUID();
      const seal = (id: string) => ({
        kind: c.kind,
        username: c.username,
        access_enc: encryptToken(key, accessAad(id), c.access),
        refresh_enc: c.refresh ? encryptToken(key, refreshAad(id), c.refresh) : null,
        expires_at: c.expiresAt,
        state: 'ok' as const,
        rejected_at: null,
        // the date of the sign-in the settings show: a new sign-in replaces the credential
        created_at: now,
        updated_at: now,
      });
      // a new pair: inserted with its own id; a pair that exists (or another save inserted it first — this waits for its commit) keeps its id
      const inserted = await tx
        .insertInto('git_credentials')
        .values({ id: fresh, user_id: userId, host_id: hostId, ...seal(fresh) })
        .onConflict(oc => oc.columns(['user_id', 'host_id']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted) return true;
      const row = await tx.selectFrom('git_credentials').select('id').where('user_id', '=', userId).where('host_id', '=', hostId).forUpdate().executeTakeFirst();
      if (!row) return false;
      await tx.updateTable('git_credentials').set(seal(row.id)).where('id', '=', row.id).execute();
      return true;
    });
  }

  /** «Указать токен»: the personal token and the user name on the host. */
  async putToken(userId: string, hostId: string, b: z.infer<typeof putCredentialSchema>): Promise<void> {
    const h = await this.host(hostId);
    if (!h) throw new HttpError(404, 'not_found', 'Host not found');
    await this.store(userId, h.id, { kind: 'token', username: b.username, access: b.token, refresh: null, expiresAt: null });
    this.o.log.info({ userId, hostId: h.id }, 'git token stored');
  }

  /** «Выйти». */
  async signOut(userId: string, hostId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(hostId)) throw new HttpError(404, 'not_found', 'Not signed in to this host');
    const r = await this.o.db.deleteFrom('git_credentials').where('user_id', '=', userId).where('host_id', '=', hostId).executeTakeFirst();
    if (Number(r.numDeletedRows) === 0) throw new HttpError(404, 'not_found', 'Not signed in to this host');
  }

  // ---------- OAuth (D8) ----------

  /** `/git/oauth/start?hostId`: a one-time `state` (its hash in the base), the PKCE verifier as a ciphertext; the address of the authorization. */
  async oauthStart(userId: string, hostId: string): Promise<string> {
    const h = await this.host(hostId);
    if (!h || h.kind !== 'gitlab' || !h.oauth_client_id) throw new HttpError(404, 'not_found', 'The host has no OAuth sign-in');
    const key = this.requireKey();
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const hash = sha256(state);
    const now = this.now();
    await this.o.db.deleteFrom('git_oauth_states').where('expires_at', '<', now).execute();
    await this.o.db
      .insertInto('git_oauth_states')
      .values({ state_hash: hash, user_id: userId, host_id: h.id, verifier_enc: encryptToken(key, stateAad(hash), verifier), expires_at: new Date(now.getTime() + OAUTH_STATE_TTL_MS) })
      .execute();
    const q = new URLSearchParams({
      client_id: h.oauth_client_id,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      state,
      scope: h.scopes,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return `${this.base(h.host)}/oauth/authorize?${q.toString()}`;
  }

  /**
   * `/git/oauth/callback`: the `state` is taken once (deleted as it is read), checked against the user and its time; the code is exchanged, the user
   * name read from the host, the credential stored. Any failure throws an Error with the text of the page; the credentials do not change then.
   */
  async oauthCallback(userId: string, q: { state?: string; code?: string; error?: string; error_description?: string }): Promise<{ host: string }> {
    if (!q.state) throw new OAuthPageError(keyed('hub.page.gitFailed.linkExpired'));
    const hash = sha256(q.state);
    const row = await this.o.db.deleteFrom('git_oauth_states').where('state_hash', '=', hash).returningAll().executeTakeFirst();
    if (!row || row.user_id !== userId || new Date(row.expires_at) <= this.now()) throw new OAuthPageError(keyed('hub.page.gitFailed.linkExpired'));
    const h = await this.host(row.host_id);
    if (!h || !h.oauth_client_id || !h.oauth_secret_enc) throw new OAuthPageError(keyed('hub.page.gitFailed.hostGone'));
    if (q.error) throw new OAuthPageError(keyed('hub.page.gitFailed.refused', { host: h.host, reason: String(q.error_description || q.error).slice(0, 300) }));
    if (!q.code) throw new OAuthPageError(keyed('hub.page.gitFailed.noCode'));
    const key = this.requireKey();
    const verifier = decryptToken(key, stateAad(hash), row.verifier_enc);
    const tokens = await this.tokenRequest(h, key, { grant_type: 'authorization_code', code: q.code, redirect_uri: this.redirectUri, code_verifier: verifier });
    if (!tokens) throw new OAuthPageError(keyed('hub.page.gitFailed.exchange', { host: h.host }));
    const username = await this.username(h, tokens.access_token);
    if (!username) throw new OAuthPageError(keyed('hub.page.gitFailed.noUser', { host: h.host }));
    await this.store(userId, h.id, {
      kind: 'oauth',
      username,
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? null,
      expiresAt: tokens.expires_in ? new Date(this.now().getTime() + tokens.expires_in * 1000) : null,
    });
    this.o.log.info({ userId, hostId: h.id }, 'git oauth sign-in stored');
    return { host: h.host };
  }

  /** POST <host>/oauth/token; null on any failure (the body of a failure is not logged: it may echo a token). */
  private async tokenRequest(h: GitHostRow, key: Buffer, form: Record<string, string>): Promise<z.infer<typeof tokenResponse> | null> {
    const r = await this.tokenCall(h, key, form);
    return 'tokens' in r ? r.tokens : null;
  }

  /**
   * POST <host>/oauth/token with the kind of a failure: `refused` — the host answered 4xx (invalid_grant, a revoked application: a new sign-in is
   * needed), `transient` — 5xx, 408, 429, no connection or an unreadable answer (the credential stays, a later request tries again).
   */
  private async tokenCall(h: GitHostRow, key: Buffer, form: Record<string, string>): Promise<{ tokens: z.infer<typeof tokenResponse> } | { failure: 'refused' | 'transient' }> {
    const secret = decryptToken(key, hostAad(h.id), h.oauth_secret_enc!);
    try {
      const res = await this.fetch(`${this.base(h.host)}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ ...form, client_id: h.oauth_client_id!, client_secret: secret }).toString(),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        // only `400 invalid_grant` says the grant itself is gone (revoked, expired refresh); anything else may be the host, the network or our client
        const code = await errorCode(res);
        const refused = res.status === 400 && code === 'invalid_grant';
        this.o.log.warn({ hostId: h.id, host: h.host, status: res.status, error: code, grant: form.grant_type }, 'git oauth token request refused');
        return { failure: refused ? 'refused' : 'transient' };
      }
      const parsed = tokenResponse.safeParse(await res.json());
      return parsed.success ? { tokens: parsed.data } : { failure: 'transient' };
    } catch (err) {
      this.o.log.warn({ hostId: h.id, err: (err as Error).name }, 'git oauth token request failed');
      return { failure: 'transient' };
    }
  }

  private async username(h: GitHostRow, access: string): Promise<string | null> {
    try {
      const res = await this.fetch(`${this.base(h.host)}/api/v4/user`, { headers: { authorization: `Bearer ${access}`, accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return null;
      const u = (await res.json()) as { username?: unknown };
      return typeof u.username === 'string' && u.username ? u.username.slice(0, 255) : null;
    } catch {
      return null;
    }
  }

  /**
   * The credential ready to give out: an OAuth token that expires within 5 min is refreshed first (one refresh per record at a time; the row is
   * updated only if nobody changed it meanwhile). A refresh the host refuses (4xx) makes the state `relogin`; one that fails on its side or on the way
   * (5xx, no connection) leaves the credential as it is — `transient`. Null — nothing to give.
   */
  async fresh(c: GitCredentialRow): Promise<GitCredentialRow | null | 'transient'> {
    if (c.kind !== 'oauth' || !c.expires_at || c.expires_at.getTime() - this.now().getTime() > REFRESH_AHEAD_MS) return c;
    let flight = this.refreshing.get(c.id);
    if (!flight) {
      flight = this.refresh(c).finally(() => this.refreshing.delete(c.id));
      this.refreshing.set(c.id, flight);
    }
    return flight;
  }

  private async refresh(c: GitCredentialRow): Promise<GitCredentialRow | null | 'transient'> {
    const key = this.requireKey();
    const h = await this.host(c.host_id);
    const relogin = async () => {
      await this.o.db.updateTable('git_credentials').set({ state: 'relogin', updated_at: this.now() }).where('id', '=', c.id).execute();
      this.o.log.warn({ userId: c.user_id, hostId: c.host_id }, 'git oauth refresh failed, sign-in needed');
      return null;
    };
    if (!h || !c.refresh_enc || !h.oauth_secret_enc) return relogin();
    const r = await this.tokenCall(h, key, { grant_type: 'refresh_token', refresh_token: decryptToken(key, refreshAad(c.id), c.refresh_enc), redirect_uri: this.redirectUri });
    if ('failure' in r) {
      if (r.failure === 'refused') return relogin();
      this.o.log.warn({ userId: c.user_id, hostId: c.host_id, host: h.host }, 'git oauth refresh failed for now, the credential is kept');
      // the access token still works for a few minutes: git gets it
      if (c.expires_at && c.expires_at.getTime() > this.now().getTime()) return c;
      return 'transient';
    }

    const tokens = r.tokens;
    const updated = await this.o.db
      .updateTable('git_credentials')
      .set({
        access_enc: encryptToken(key, accessAad(c.id), tokens.access_token),
        refresh_enc: tokens.refresh_token ? encryptToken(key, refreshAad(c.id), tokens.refresh_token) : c.refresh_enc,
        expires_at: tokens.expires_in ? new Date(this.now().getTime() + tokens.expires_in * 1000) : null,
        state: 'ok',
        updated_at: this.now(),
      })
      .where('id', '=', c.id)
      .where('updated_at', '=', c.updated_at)
      .returningAll()
      .executeTakeFirst();
    // another writer won (a new sign-in): its row is the current one
    return updated ?? (await this.o.db.selectFrom('git_credentials').selectAll().where('id', '=', c.id).executeTakeFirst()) ?? null;
  }

  // ---------- the credential helper of a managed machine (D8) ----------

  private limited(runnerId: string): boolean {
    const now = this.now().getTime();
    const list = (this.requests.get(runnerId) ?? []).filter(t => now - t < 60_000);
    if (list.length >= this.o.ratePerMin) {
      this.requests.set(runnerId, list);
      return true;
    }
    list.push(now);
    this.requests.set(runnerId, list);
    return false;
  }

  /** The answer to a request of the agent of `runnerId`: the credential of the owner of the machine for a listed https host, or a refusal reason. */
  async answer(runnerId: string, req: { protocol: string; host: string }): Promise<CredentialAnswer> {
    const runner = await getRunner(this.o.db, runnerId);
    // only a managed machine gets credentials; its owner is the only user whose credentials it may get
    if (!runner || runner.kind !== 'managed') return { reason: 'unavailable' };
    if (this.limited(runnerId)) return { reason: 'rate_limited' };
    if (req.protocol.toLowerCase() !== 'https') return { reason: 'insecure' };
    const h = await this.o.db.selectFrom('git_hosts').selectAll().where('host', '=', req.host.toLowerCase()).executeTakeFirst();
    if (!h) return { reason: 'host_unknown' };
    const c = await this.o.db.selectFrom('git_credentials').selectAll().where('user_id', '=', runner.user_id).where('host_id', '=', h.id).executeTakeFirst();
    if (!c) return { reason: 'not_signed_in' };
    if (c.state === 'relogin') return { reason: 'relogin' };
    if (!this.o.key) return { reason: 'encryption_key_missing' };
    const ready = await this.fresh(c);
    if (ready === 'transient') return { reason: 'unavailable' };
    if (!ready || ready.state === 'relogin') return { reason: 'relogin' };

    let password: string;
    try {
      password = decryptToken(this.o.key, accessAad(ready.id), ready.access_enc);
    } catch {
      return { reason: 'encryption_key_missing' };
    }
    await this.o.db.updateTable('git_credentials').set({ last_used_at: this.now() }).where('id', '=', ready.id).execute();
    return { username: ready.username, password };
  }

  private async onRequest(runnerId: string, id: string, p: { protocol: string; host: string; path?: string | undefined }): Promise<void> {
    const conn = this.o.agents.get(runnerId);
    if (!conn) return;
    let a: CredentialAnswer;
    try {
      a = await this.answer(runnerId, p);
    } catch (err) {
      this.o.log.warn({ runnerId, err: (err as Error).message }, 'git credential answer failed');
      a = { reason: 'unavailable' };
    }
    // the host and the outcome only: never the token
    this.o.log.info({ runnerId, host: p.host.toLowerCase(), given: 'password' in a, reason: 'reason' in a ? a.reason : undefined }, 'git credential request');
    conn.send('git.credential.reply', a, { re: id });
  }

  /** git erased the credential (it did not work): marked «git получил отказ», not deleted. */
  private async onReject(runnerId: string, host: string): Promise<void> {
    const runner = await getRunner(this.o.db, runnerId);
    if (!runner || runner.kind !== 'managed') return;
    const h = await this.o.db.selectFrom('git_hosts').select('id').where('host', '=', host.toLowerCase()).executeTakeFirst();
    if (!h) return;
    const now = this.now();
    await this.o.db
      .updateTable('git_credentials')
      .set({ state: 'rejected', rejected_at: now, updated_at: now })
      .where('user_id', '=', runner.user_id)
      .where('host_id', '=', h.id)
      .where('state', '=', 'ok')
      .execute();
    this.o.log.info({ runnerId, host: host.toLowerCase() }, 'git rejected a credential');
  }
}

/** A failure of the OAuth sign-in shown as a page (in the language of the request) with a link back to the settings. */
export class OAuthPageError extends Error {
  constructor(readonly i18n: I18nText) {
    super(render(i18n, 'en'));
  }
}

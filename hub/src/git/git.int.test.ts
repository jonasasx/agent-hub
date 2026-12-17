// compute-providers 5.1-5.4 (design D8): git hosts (administrator only, the secret of the OAuth application never returned, a deleted host takes the
// credentials with it), the OAuth sign-in with PKCE against a mock GitLab (success, a repeated `state`, a refusal, a failed exchange), the personal token
// (stored encrypted, 503 without the key, never in a log line), the refresh 5 minutes ahead (two requests — one refresh; a refused refresh — relogin).
// Requirements: Git-хосты; Вход через OAuth; Личный токен; Хранение и обновление учётных данных
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GitCredentialView, GitHostView } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';

/** A GitLab with `/oauth/token` (authorization code with PKCE, refresh) and `/api/v4/user`. */
async function mockGitlab() {
  const codes = new Map<string, { challenge: string }>();
  const state = { refreshCalls: 0, refuseRefresh: false, refuseExchange: false, tokenN: 0, refreshStatus: 0, refreshError: 'temporarily_unavailable', refreshDrop: false };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/v4/user') {
      if (!(req.headers.authorization ?? '').startsWith('Bearer access-')) return json(401, { message: '401 Unauthorized' });
      return json(200, { username: 'alice' });
    }
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        const p = new URLSearchParams(body);
        if (p.get('client_id') !== 'app-id' || p.get('client_secret') !== 'app-secret') return json(401, { error: 'invalid_client' });
        if (p.get('grant_type') === 'authorization_code') {
          const grant = codes.get(p.get('code') ?? '');
          if (state.refuseExchange || !grant) return json(400, { error: 'invalid_grant', echo: p.get('code') });
          const challenge = createHash('sha256')
            .update(p.get('code_verifier') ?? '')
            .digest('base64url');
          if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant' });
          state.tokenN++;
          return json(200, { access_token: `access-${state.tokenN}`, refresh_token: `refresh-${state.tokenN}`, expires_in: 7200, token_type: 'Bearer' });
        }
        if (p.get('grant_type') === 'refresh_token') {
          state.refreshCalls++;
          if (state.refuseRefresh) return json(400, { error: 'invalid_grant' });
          if (state.refreshStatus) return json(state.refreshStatus, { error: state.refreshError });
          if (state.refreshDrop) return void req.socket.destroy();
          state.tokenN++;
          return json(200, { access_token: `access-${state.tokenN}`, refresh_token: `refresh-${state.tokenN}`, expires_in: 7200 });
        }
        json(400, { error: 'unsupported_grant_type' });
      });
      return;
    }
    json(404, {});
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    state,
    /** The user approves the access on the host: a code bound to the challenge of the authorization address. */
    approve(authUrl: string): { code: string; state: string } {
      const u = new URL(authUrl);
      const code = `code-${codes.size + 1}`;
      codes.set(code, { challenge: u.searchParams.get('code_challenge')! });
      return { code, state: u.searchParams.get('state')! };
    },
    close: () => new Promise<void>(r => server.close(() => r())),
  };
}

describe('git hosts and credentials (integration)', () => {
  let t: ManagedTestHub;
  let gl: Awaited<ReturnType<typeof mockGitlab>>;
  let user: string;
  let hostId: string;
  const logs: string[] = [];
  let clock = Date.now();

  beforeAll(async () => {
    gl = await mockGitlab();
    t = await startManagedHub({ logStream: { write: line => void logs.push(line) }, managed: { gitHostUrl: () => gl.base, now: () => new Date(clock) } });
    user = await t.loginAs('alice@corp.example');
  });
  afterAll(async () => {
    await t.close();
    await gl.close();
  });

  const signIn = async (cookie: string) => {
    const start = await t.api(cookie, 'GET', `/git/oauth/start?hostId=${hostId}`);
    expect(start.statusCode).toBe(302);
    const auth = new URL(start.headers.location as string);
    expect(auth.pathname).toBe('/oauth/authorize');
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('redirect_uri')).toBe('https://agents.test.example/git/oauth/callback');
    return gl.approve(start.headers.location as string);
  };

  it('hosts: 403 for a user; created by the administrator without the secret in the answer; listed for everybody', async () => {
    const denied = await t.api(user, 'POST', '/api/git/hosts', { host: 'gitlab.example.com', kind: 'gitlab', oauthClientId: 'app-id', oauthSecret: 'app-secret' });
    expect(denied.statusCode).toBe(403);
    const res = await t.api(t.admin, 'POST', '/api/git/hosts', { host: 'GitLab.Example.com', kind: 'gitlab', oauthClientId: 'app-id', oauthSecret: 'app-secret' });
    expect(res.statusCode).toBe(201);
    const h = res.json() as GitHostView;
    hostId = h.id;
    expect(h).toMatchObject({
      host: 'gitlab.example.com',
      kind: 'gitlab',
      oauthClientId: 'app-id',
      hasSecret: true,
      scopes: 'read_user read_repository write_repository',
      redirectUri: 'https://agents.test.example/git/oauth/callback',
    });
    expect(res.body).not.toContain('app-secret');
    const list = await t.api(user, 'GET', '/api/git/hosts');
    expect(list.json().hosts.map((x: GitHostView) => x.host)).toEqual(['gitlab.example.com']);
    expect(list.body).not.toContain('app-secret');
    expect((await t.api(user, 'PATCH', `/api/git/hosts/${hostId}`, { scopes: 'x' })).statusCode).toBe(403);
    expect((await t.api(user, 'DELETE', `/api/git/hosts/${hostId}`)).statusCode).toBe(403);
  });

  it('OAuth: success stores the credential (user name of the host); the same state again is out of date', async () => {
    const { code, state } = await signIn(user);
    const cb = await t.api(user, 'GET', `/git/oauth/callback?code=${code}&state=${state}`);
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe('/settings/git');
    const creds = (await t.api(user, 'GET', '/api/git/credentials')).json().credentials as GitCredentialView[];
    expect(creds).toEqual([expect.objectContaining({ hostId, host: 'gitlab.example.com', kind: 'oauth', username: 'alice', state: 'ok' })]);
    const repeat = await t.api(user, 'GET', `/git/oauth/callback?code=${code}&state=${state}`);
    expect(repeat.statusCode).toBe(400);
    // the page speaks the language of the request (the harness: ru)
    expect(repeat.body).toContain('Ссылка входа устарела');
    expect(repeat.body).toContain('Вернуться в «Настройки → Git»');
    const row = (await t.tdb.pool.query(`SELECT access_enc, refresh_enc FROM git_credentials`)).rows[0];
    expect(row.access_enc.includes('access-1')).toBe(false);
    // the code and the state of the callback are not in the log
    expect(logs.join('\n')).not.toContain(state);
  });

  it('OAuth: a refusal and a failed exchange show a page; the credential does not change', async () => {
    const before = (await t.tdb.pool.query(`SELECT updated_at FROM git_credentials`)).rows[0].updated_at;
    const refused = await signIn(user);
    const r1 = await t.api(user, 'GET', `/git/oauth/callback?error=access_denied&state=${refused.state}`);
    expect(r1.statusCode).toBe(400);
    expect(r1.body).toContain('отклонил вход');
    gl.state.refuseExchange = true;
    const failed = await signIn(user);
    const r2 = await t.api(user, 'GET', `/git/oauth/callback?code=${failed.code}&state=${failed.state}`);
    gl.state.refuseExchange = false;
    expect(r2.statusCode).toBe(400);
    expect(r2.body).toContain('не обменял код');
    // another user cannot finish the sign-in of this one
    const other = await t.loginAs('mallory@corp.example');
    const stolen = await signIn(user);
    expect((await t.api(other, 'GET', `/git/oauth/callback?code=${stolen.code}&state=${stolen.state}`)).statusCode).toBe(400);
    expect((await t.tdb.pool.query(`SELECT updated_at FROM git_credentials`)).rows[0].updated_at).toEqual(before);
  });

  it('refresh 5 minutes ahead: two requests at once refresh once; a refused refresh needs a new sign-in', async () => {
    const userId = await t.userId('alice@corp.example');
    await t.tdb.pool.query(`UPDATE git_credentials SET expires_at = $1 WHERE user_id = $2`, [new Date(clock + 2 * 60_000), userId]);
    // a managed runner of the user to ask from
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ('m-git', $1, 'managed:git', 'managed', 'active')`, [userId]);
    const before = gl.state.refreshCalls;
    const [a, b] = await Promise.all([t.hub.git.answer('m-git', { protocol: 'https', host: 'gitlab.example.com' }), t.hub.git.answer('m-git', { protocol: 'https', host: 'gitlab.example.com' })]);
    expect(gl.state.refreshCalls - before).toBe(1);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ username: 'alice', password: expect.stringMatching(/^access-\d+$/) });
    const row = (await t.tdb.pool.query(`SELECT expires_at, last_used_at FROM git_credentials WHERE user_id = $1`, [userId])).rows[0];
    expect(new Date(row.expires_at).getTime()).toBe(clock + 7200 * 1000);
    expect(row.last_used_at).not.toBeNull();
    // the access of the application was revoked on the host
    gl.state.refuseRefresh = true;
    clock += 7200 * 1000;
    expect(await t.hub.git.answer('m-git', { protocol: 'https', host: 'gitlab.example.com' })).toEqual({ reason: 'relogin' });
    const creds = (await t.api(user, 'GET', '/api/git/credentials')).json().credentials as GitCredentialView[];
    expect(creds[0]?.state).toBe('relogin');
    gl.state.refuseRefresh = false;
  });

  it('a refresh that fails on the side of the host or with another refusal keeps the credential: the token while it lasts, then `unavailable`', async () => {
    const userId = await t.userId('alice@corp.example');
    const { code, state } = await signIn(user);
    expect((await t.api(user, 'GET', `/git/oauth/callback?code=${code}&state=${state}`)).statusCode).toBe(302);
    const ask = () => t.hub.git.answer('m-git', { protocol: 'https', host: 'gitlab.example.com' });
    const stateOf = async () => (await t.tdb.pool.query(`SELECT state FROM git_credentials WHERE user_id = $1`, [userId])).rows[0].state as string;
    const expires = (ms: number) => t.tdb.pool.query(`UPDATE git_credentials SET expires_at = $1 WHERE user_id = $2`, [new Date(clock + ms), userId]);
    // the access token still lasts a minute: git gets it, the refresh is tried again next time
    await expires(60_000);
    gl.state.refreshStatus = 503;
    expect(await ask()).toMatchObject({ username: 'alice', password: expect.stringMatching(/^access-\d+$/) });
    expect(await stateOf()).toBe('ok');
    // expired: nothing to give, the credential stays
    await expires(-60_000);
    expect(await ask()).toEqual({ reason: 'unavailable' });
    gl.state.refreshStatus = 0;
    gl.state.refreshDrop = true;
    expect(await ask()).toEqual({ reason: 'unavailable' });
    gl.state.refreshDrop = false;
    // a 4xx other than invalid_grant (our client, the host) does not end the sign-in either
    gl.state.refreshStatus = 401;
    gl.state.refreshError = 'invalid_client';
    expect(await ask()).toEqual({ reason: 'unavailable' });
    gl.state.refreshStatus = 400;
    gl.state.refreshError = 'invalid_request';
    expect(await ask()).toEqual({ reason: 'unavailable' });
    expect(await stateOf()).toBe('ok');
    gl.state.refreshStatus = 0;
    gl.state.refreshError = 'temporarily_unavailable';
    expect(await ask()).toMatchObject({ username: 'alice', password: expect.stringMatching(/^access-\d+$/) });
  });

  it('the row of the pair vanishes between the insert and its lock: the save is tried once more and stores the token', async () => {
    const email = 'vanish@corp.example';
    const cookie = await t.loginAs(email);
    const id = await t.userId(email);
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ('m-vanish', $1, 'managed:vanish', 'managed', 'active')`, [id]);
    const once = vi.spyOn(t.hub.git as unknown as { storeOnce: () => Promise<boolean> }, 'storeOnce').mockResolvedValueOnce(false);
    expect((await t.api(cookie, 'PUT', `/api/git/credentials/${hostId}`, { username: 'u', token: 'tok-vanish' })).statusCode).toBe(204);
    expect(once).toHaveBeenCalledTimes(2);
    once.mockRestore();
    expect(await t.hub.git.answer('m-vanish', { protocol: 'https', host: 'gitlab.example.com' })).toEqual({ username: 'u', password: 'tok-vanish' });
  });

  it('two saves of a token at once for a new pair: the stored token decrypts', async () => {
    for (let i = 0; i < 5; i++) {
      const email = `pair${i}@corp.example`;
      const cookie = await t.loginAs(email);
      const id = await t.userId(email);
      await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ($1, $2, 'managed:pair', 'managed', 'active')`, [`m-pair${i}`, id]);
      const [a, b] = await Promise.all([
        t.api(cookie, 'PUT', `/api/git/credentials/${hostId}`, { username: 'u', token: `tok-a-${i}` }),
        t.api(cookie, 'PUT', `/api/git/credentials/${hostId}`, { username: 'u', token: `tok-b-${i}` }),
      ]);
      expect([a.statusCode, b.statusCode]).toEqual([204, 204]);
      const answer = await t.hub.git.answer(`m-pair${i}`, { protocol: 'https', host: 'gitlab.example.com' });
      expect([`tok-a-${i}`, `tok-b-${i}`]).toContain((answer as { password?: string }).password);
    }
  });

  it('a personal token replaces the sign-in, is not returned or logged; «Выйти» removes it', async () => {
    const put = await t.api(user, 'PUT', `/api/git/credentials/${hostId}`, { username: 'alice-bot', token: 'glpat-personal-SECRET' });
    expect(put.statusCode).toBe(204);
    const creds = await t.api(user, 'GET', '/api/git/credentials');
    expect(creds.json().credentials).toEqual([expect.objectContaining({ kind: 'token', username: 'alice-bot', state: 'ok' })]);
    expect(creds.body).not.toContain('glpat-personal-SECRET');
    expect(await t.hub.git.answer('m-git', { protocol: 'https', host: 'gitlab.example.com' })).toEqual({ username: 'alice-bot', password: 'glpat-personal-SECRET' });
    expect(logs.join('\n')).not.toContain('glpat-personal-SECRET');
    expect(logs.join('\n')).not.toMatch(/access-\d/);
    expect((await t.api(user, 'DELETE', `/api/git/credentials/${hostId}`)).statusCode).toBe(204);
    expect((await t.api(user, 'GET', '/api/git/credentials')).json().credentials).toEqual([]);
  });

  it('deleting a host deletes the credentials of the users', async () => {
    await t.api(user, 'PUT', `/api/git/credentials/${hostId}`, { username: 'alice', token: 't' });
    expect((await t.api(t.admin, 'DELETE', `/api/git/hosts/${hostId}`)).statusCode).toBe(204);
    expect((await t.tdb.pool.query(`SELECT count(*)::int AS n FROM git_credentials`)).rows[0].n).toBe(0);
  });
});

describe('git credentials without the encryption key (integration)', () => {
  let t: ManagedTestHub;

  beforeAll(async () => {
    t = await startManagedHub({ env: { SUBSCRIPTION_TOKEN_KEY: '' } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('a token host is listed; a token cannot be stored: 503 encryption_key_missing', async () => {
    const h = await t.api(t.admin, 'POST', '/api/git/hosts', { host: 'git.example.org', kind: 'token' });
    expect(h.statusCode).toBe(201);
    const user = await t.loginAs('u@example.org');
    const put = await t.api(user, 'PUT', `/api/git/credentials/${h.json().id}`, { username: 'u', token: 'x' });
    expect(put.statusCode).toBe(503);
    expect(put.json().error).toBe('encryption_key_missing');
    const gitlab = await t.api(t.admin, 'POST', '/api/git/hosts', { host: 'gitlab.example.org', kind: 'gitlab', oauthClientId: 'a', oauthSecret: 's' });
    expect(gitlab.statusCode).toBe(503);
  });
});

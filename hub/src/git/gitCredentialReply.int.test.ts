// compute-providers 5.5 (design D8): the answer to `git.credential.request` of a managed agent over its connection — only the credentials of the owner of
// the machine, only a listed host, only https, at most GIT_CREDENTIAL_RATE_PER_MIN a minute per machine, `last_used_at`; `git.credential.reject` marks
// the credential. Requirement: Выдача учётных данных git на управляемой машине
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { agentSend, connectFakeAgent, waitFor, type FakeAgent } from '../test/harness.js';
import { issueRunnerToken } from '../runners/repo.js';

describe('git credential requests of managed machines (integration)', () => {
  let t: ManagedTestHub;
  let hostId: string;
  const agents: FakeAgent[] = [];

  /** A managed runner of the user with a connected scripted agent. */
  async function machine(email: string, id: string): Promise<FakeAgent> {
    const cookie = await t.loginAs(email);
    const userId = await t.userId(email);
    await t.api(cookie, 'PUT', `/api/git/credentials/${hostId}`, { username: email.split('@')[0], token: `token-of-${email}` });
    const pool = (await t.tdb.pool.query(`INSERT INTO managed_pools (name, provider_id) VALUES ($1, 'process') RETURNING id`, [`P ${id}`])).rows[0].id;
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ($1, $2, $3, 'managed', 'active')`, [id, userId, `managed:${pool}`]);
    await t.tdb.pool.query(`INSERT INTO managed_machines (runner_id, pool_id, user_id, phase) VALUES ($1, $2, $3, 'running')`, [id, pool, userId]);
    const a = connectFakeAgent(t.wsBase, await issueRunnerToken(t.tdb.db, id, { notify: false }), { hostname: `${id}-host`, homeDir: '/home/agent', managed: { machineId: id } });
    await a.next('welcome');
    agents.push(a);
    return a;
  }

  async function ask(a: FakeAgent, protocol: string, host: string): Promise<Record<string, unknown>> {
    const id = randomUUID();
    agentSend(a, 'git.credential.request', { protocol, host, path: 'team/app.git' }, { id });
    const reply = await waitFor(() => a.messages.find(m => m.type === 'git.credential.reply' && (m as { re?: string }).re === id));
    return reply.payload;
  }

  beforeAll(async () => {
    t = await startManagedHub({ env: { GIT_CREDENTIAL_RATE_PER_MIN: '5' } });
    hostId = (await t.api(t.admin, 'POST', '/api/git/hosts', { host: 'gitlab.example.com', kind: 'token' })).json().id;
  });
  afterAll(async () => {
    for (const a of agents) a.ws.close();
    await t.close();
  });

  it('the owner of the machine gets his own credential; another machine gets the credential of its own owner only', async () => {
    const alice = await machine('alice@example.com', 'm-alice');
    const bob = await machine('bob@example.com', 'm-bob');
    expect(await ask(alice, 'https', 'GitLab.example.com')).toEqual({ username: 'alice', password: 'token-of-alice@example.com' });
    expect(await ask(bob, 'https', 'gitlab.example.com')).toEqual({ username: 'bob', password: 'token-of-bob@example.com' });
    const used = (await t.tdb.pool.query(`SELECT c.last_used_at FROM git_credentials c JOIN users u ON u.id = c.user_id WHERE u.email = 'alice@example.com'`)).rows[0];
    expect(used.last_used_at).not.toBeNull();
  });

  it('a host outside the list, http and a user without a credential get no password', async () => {
    const alice = agents[0]!;
    expect(await ask(alice, 'https', 'github.com')).toEqual({ reason: 'host_unknown' });
    expect(await ask(alice, 'http', 'gitlab.example.com')).toEqual({ reason: 'insecure' });
    const carolCookie = await t.loginAs('carol@example.com');
    const carolId = await t.userId('carol@example.com');
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ('m-carol', $1, 'managed:c', 'managed', 'active')`, [carolId]);
    const carol = connectFakeAgent(t.wsBase, await issueRunnerToken(t.tdb.db, 'm-carol', { notify: false }), { hostname: 'm-carol-host', managed: { machineId: 'm-carol' } });
    await carol.next('welcome');
    agents.push(carol);
    expect(await ask(carol, 'https', 'gitlab.example.com')).toEqual({ reason: 'not_signed_in' });
    expect(carolCookie).toBeTruthy();
  });

  it('more than the limit a minute is refused; erase marks the credential rejected without deleting it', async () => {
    const bob = agents[1]!;
    const answers = [];
    for (let i = 0; i < 6; i++) answers.push(await ask(bob, 'https', 'gitlab.example.com'));
    expect(answers.filter(a => a.reason === 'rate_limited')).toHaveLength(2);
    agentSend(bob, 'git.credential.reject', { host: 'gitlab.example.com' });
    const row = await waitFor(async () => {
      const r = (await t.tdb.pool.query(`SELECT c.state, c.rejected_at FROM git_credentials c JOIN users u ON u.id = c.user_id WHERE u.email = 'bob@example.com'`)).rows[0];
      return r.state === 'rejected' ? r : null;
    });
    expect(row.rejected_at).not.toBeNull();
  });

  it('an ordinary machine gets no credential', async () => {
    const token = await t.addRunner('plain');
    const plain = connectFakeAgent(t.wsBase, token, { hostname: 'plain-host' });
    await plain.next('welcome');
    agents.push(plain);
    expect(await ask(plain, 'https', 'gitlab.example.com')).toEqual({ reason: 'unavailable' });
  });
});

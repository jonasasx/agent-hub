// compute-providers 12.1 (AGENTS.md «равенство провайдеров», п. 7): the scenarios of the managed machines that the hub promises for every provider, run
// over PROVIDERS on the `process` provider with the scripted agent — a launch on a machine in phase `absent`, a turn keeps the machine awake, the machine
// falls asleep after the turn, a message wakes the sleeping machine and the session goes on, the first session of a project with a remote clones it,
// `home_repo_get` answers alike. What differs (a subscription of a provider with subscriptions) follows the descriptor, never the name.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVIDERS, providerDescriptor, providerHas, type Provider } from '@agent-hub/shared';
import { startManagedHub, TEST_KEY, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';
import { encryptToken, tokenKey } from '../subscriptions/crypto.js';

const MIN = 60_000;

describe.each(PROVIDERS.map(p => [p]))('managed machine with sessions of %s (integration)', provider => {
  let t: ManagedTestHub;
  let clock = Date.now();
  let cookie: string;
  let userId: string;
  let machineId: string;
  let poolId: string;

  const launch = (prompt: string, projectId?: string) =>
    t.api(cookie, 'POST', '/api/sessions', { runnerId: machineId, model: 'm1', prompt, permissionMode: 'default', provider: provider as Provider, ...(projectId ? { projectId } : {}) });
  const row = async (id: string) =>
    (await t.tdb.pool.query(`SELECT status, process_alive, provider FROM sessions WHERE id = $1`, [id])).rows[0] as { status: string; process_alive: boolean; provider: string };

  beforeAll(async () => {
    t = await startManagedHub({ managed: { now: () => new Date(clock) } });
    poolId = (await t.createPool({ sleepAfterMin: 15 })).id;
    cookie = await t.loginAs(`${provider}-user@example.com`);
    userId = await t.userId(`${provider}-user@example.com`);
    machineId = (await t.machineOf(cookie, poolId)).id;
    if (providerHas(provider, 'subscriptions')) {
      const id = (
        await t.tdb.pool.query(`INSERT INTO subscriptions (user_id, name, token_enc, token_hint, position, provider) VALUES ($1, 'work', '\\x00', '1234', 0, $2) RETURNING id`, [userId, provider])
      ).rows[0].id as string;
      const secret = providerDescriptor(provider).login === 'device-code' ? JSON.stringify({ tokens: { account_id: 'acct-1234' } }) : 'sk-test-token-1234';
      await t.tdb.pool.query(`UPDATE subscriptions SET token_enc = $1 WHERE id = $2`, [encryptToken(tokenKey(TEST_KEY), id, secret), id]);
    }
  });
  afterAll(async () => {
    await t.close();
  });

  it('a launch on a machine in phase absent starts it (202), then the session runs on it', async () => {
    expect((await t.machineOf(cookie, poolId)).managed?.phase).toBe('absent');
    const first = await launch('hello');
    expect(first.statusCode).toBe(202);
    expect(first.json().error).toBe('machine_starting');
    await t.phase(machineId, 'running');
    await waitFor(() => t.hub.agents.isOnline(machineId));
    const created = await launch('hello');
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ provider, runnerId: machineId });
  });

  it('a turn keeps the machine awake; after the turn it falls asleep by the sleep time', async () => {
    const sid = (await launch('long [hold]')).json().id as string;
    await waitFor(async () => (await t.hub.managed.refresh(machineId)).some(r => r.kind === 'turn' && r.sessionId === sid), 15_000);
    clock += 60 * MIN;
    expect(await t.hub.managed.tick()).toEqual([]);
    await t.api(cookie, 'POST', `/api/sessions/${sid}/interrupt`, {});
    await waitFor(async () => (await t.hub.managed.refresh(machineId)).length === 0, 15_000);
    // the sleep counts from the stored start of the idle time: it is the time the turn ended, before the clock moves on
    const idle = (await t.tdb.pool.query(`SELECT idle_since FROM managed_machines WHERE runner_id = $1`, [machineId])).rows[0].idle_since as Date;
    expect(idle.getTime()).toBe(clock);
    clock += 16 * MIN;
    expect(await t.hub.managed.tick()).toEqual([machineId]);
    expect(await row(sid)).toMatchObject({ status: 'sleeping', process_alive: false, provider });
  });

  it('a message wakes the sleeping machine and the session goes on', async () => {
    const sid = (await t.tdb.pool.query(`SELECT id FROM sessions WHERE runner_id = $1 ORDER BY created_at LIMIT 1`, [machineId])).rows[0].id as string;
    const res = await t.api(cookie, 'POST', `/api/sessions/${sid}/messages`, { text: 'again', clientUuid: randomUUID() });
    expect(res.statusCode).toBe(202);
    expect(res.json().status).toBe('waking');
    await t.phase(machineId, 'running');
    await waitFor(async () => (await row(sid)).process_alive, 15_000);
  });

  it('the first session of a project with a remote clones it; home_repo_get answers like for every provider', async () => {
    const project = (await t.api(cookie, 'POST', '/api/catalog/projects', { name: 'App', remote: 'https://gitlab.example.com/team/app.git' })).json();
    const created = await launch('work', project.id);
    expect(created.statusCode).toBe(201);
    expect(created.json().cwd).toBe(join(t.home(machineId), 'app'));
    expect(existsSync(join(t.home(machineId), 'app', 'README.md'))).toBe(true);
    await t.api(cookie, 'PUT', '/api/preferences/home-repo', { remote: 'https://gitlab.example.com/me/notes.git' });
    expect((await t.api(cookie, 'GET', '/api/preferences/home-repo')).json()).toEqual({ remote: 'https://gitlab.example.com/me/notes.git', folder: 'notes' });
  });
});

// compute-providers 3.5 (design D3, D10): the access to a pool by the groups of the sign-in and the row of the machine in `GET /api/runners` (phase
// `absent` before the first session) — in the group, outside it, an empty list; another user's machine is 404; a user who lost the group loses the files
// of the machine too.
// Requirements: Допуск к площадке; Личная машина пользователя в списке машин
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunnerView } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { MemoryProvider } from './fixtures/memoryProvider.js';
import { poolAllows } from './access.js';

describe('poolAllows', () => {
  const pool = (groups: string[], users: string[] = []) => ({ access_groups: groups, access_users: users });
  const user = (groups: string[], email = 'u@example.org') => ({ groups, email });

  it('empty lists admit everybody; else one group, without case', () => {
    expect(poolAllows(pool([]), user([]))).toBe(true);
    expect(poolAllows(pool(['agents-pilot']), user(['staff', 'Agents-Pilot']))).toBe(true);
    expect(poolAllows(pool(['agents-pilot']), user(['staff']))).toBe(false);
    expect(poolAllows(pool(['agents-pilot']), user([]))).toBe(false);
  });

  // managed-open-access, «Допуск на площадку по группам и пользователям»
  it('an address of the list admits without a group, without case; the lists are alternatives', () => {
    expect(poolAllows(pool(['IT'], ['a@example.org']), user([], 'A@Example.ORG'))).toBe(true);
    expect(poolAllows(pool(['IT'], ['a@example.org']), user(['it'], 'b@example.org'))).toBe(true);
    expect(poolAllows(pool(['IT'], ['a@example.org']), user(['staff'], 'b@example.org'))).toBe(false);
    expect(poolAllows(pool([], ['a@example.org']), user(['staff'], 'b@example.org'))).toBe(false);
  });
});

describe('access to managed pools (integration)', () => {
  let t: ManagedTestHub;
  let open: string;
  let pilot: string;

  const managedRows = async (cookie: string) => ((await t.api(cookie, 'GET', '/api/runners')).json().runners as RunnerView[]).filter(r => r.kind === 'managed');

  beforeAll(async () => {
    t = await startManagedHub({ managed: { providers: [new MemoryProvider()] } });
    open = (await t.createPool({ name: 'Everybody', providerId: 'memory', config: { endpoint: 'https://x' } })).id;
    pilot = (await t.createPool({ name: 'Pilot machines', providerId: 'memory', config: { endpoint: 'https://x' }, accessGroups: ['agents-pilot'] })).id;
  });
  afterAll(async () => {
    await t.close();
  });

  it('a user in the group sees both pools as one row each, «will be created at the first session»', async () => {
    const alice = await t.loginAs('alice.pilot@example.com', ['/staff', '/staff/agents-pilot']);
    const rows = await managedRows(alice);
    expect(rows.map(r => r.name).sort()).toEqual(['Everybody', 'Pilot machines']);
    for (const r of rows) {
      expect(r.managed).toMatchObject({ phase: 'absent', reasons: [], sleepsAt: null, failure: null, diskDeleteAfter: null, poolStatus: 'ok' });
      expect(r.online).toBe(false);
    }
    // the list is idempotent: one machine per pool and user
    await managedRows(alice);
    const n = (await t.tdb.pool.query(`SELECT count(*)::int AS n FROM managed_machines m JOIN users u ON u.id = m.user_id WHERE u.email = 'alice.pilot@example.com'`)).rows[0].n;
    expect(n).toBe(2);
  });

  it('a user outside the group sees only the open pool; the rows of the sidebar match', async () => {
    const bob = await t.loginAs('bob@example.com', ['staff']);
    expect((await managedRows(bob)).map(r => r.name)).toEqual(['Everybody']);
    const sidebar = (await t.api(bob, 'GET', '/api/sidebar')).json() as { runners: RunnerView[] };
    expect(sidebar.runners.filter(r => r.kind === 'managed').map(r => r.name)).toEqual(['Everybody']);
  });

  it('another user’s machine answers as a missing one', async () => {
    const alice = await t.loginAs('alice.pilot@example.com', ['agents-pilot']);
    const bob = await t.loginAs('bob@example.com', ['staff']);
    const aliceMachine = (await managedRows(alice)).find(r => r.managed?.poolId === pilot)!;
    expect((await t.api(bob, 'GET', `/api/runners/${aliceMachine.id}`)).statusCode).toBe(404);
    expect((await t.api(bob, 'POST', '/api/managed/machines/' + aliceMachine.id + '/sleep', {})).statusCode).toBe(404);
    const own = await t.api(alice, 'GET', `/api/runners/${aliceMachine.id}`);
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ name: 'Pilot machines', kind: 'managed', managed: { poolId: pilot, phase: 'absent' } });
  });

  it('a user who lost the group no longer sees the row, a launch on it is 403 managed_access_denied', async () => {
    const carol = await t.loginAs('carol@example.com', ['agents-pilot']);
    const machine = (await managedRows(carol)).find(r => r.managed?.poolId === pilot)!;
    const again = await t.loginAs('carol@example.com', ['staff']);
    expect((await managedRows(again)).map(r => r.managed?.poolId)).toEqual([open]);
    const res = await t.api(again, 'POST', '/api/sessions', { runnerId: machine.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('managed_access_denied');
    expect((await t.api(again, 'GET', `/api/runners/${machine.id}`)).statusCode).toBe(404);
    // the files of the machine: the access is checked on each request (A10 of the review)
    const files = await t.api(again, 'GET', `/api/runners/${machine.id}/fs/list`);
    expect(files.statusCode).toBe(404);
    expect(files.json().error).toBe('runner_not_found');
  });

  it('a managed machine refuses the actions of an ordinary one (409 managed_machine)', async () => {
    const alice = await t.loginAs('alice.pilot@example.com', ['agents-pilot']);
    const m = (await managedRows(alice))[0]!;
    const patch = await t.api(alice, 'PATCH', `/api/runners/${m.id}`, { defaultDir: '/home/agent/x' });
    expect(patch.statusCode).toBe(409);
    expect(patch.json().error).toBe('managed_machine');
    expect((await t.api(alice, 'POST', `/api/runners/${m.id}/enroll-code`, {})).json().error).toBe('managed_machine');
    expect((await t.api(alice, 'POST', `/api/runners/${m.id}/disable`, {})).json().error).toBe('managed_machine');
  });
});

// managed-open-access 1.3-1.6 (spec managed-pool-access): the users of a pool, the hint of a refusal, the hint of a subscription
describe('open access of a pool (integration)', () => {
  let t: ManagedTestHub;
  let guarded: string;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { providers: [new MemoryProvider()] } });
    guarded = (
      await t.createPool({
        name: 'Guarded machines',
        providerId: 'memory',
        config: { endpoint: 'https://x' },
        accessGroups: ['it'],
        accessUsers: ['Dave@Example.com'],
        accessHint: 'Ask the office for access',
        subscriptionHint: 'The office hands out subscriptions',
      })
    ).id;
    // a pool without a hint: not told to a user without access
    await t.createPool({ name: 'Hidden machines', providerId: 'memory', config: { endpoint: 'https://x' }, accessGroups: ['secret'] });
  });
  afterAll(async () => {
    await t.close();
  });

  const denied = async (cookie: string) => (await t.api(cookie, 'GET', '/api/managed/denied')).json().pools as Array<{ id: string; name: string; hint: string }>;

  it('stores the addresses in lower case without duplicates and shows the hints to the administrator', async () => {
    const res = await t.api(t.admin, 'GET', '/api/managed/pools');
    const pool = (res.json().pools as Array<Record<string, unknown>>).find(p => p.id === guarded)!;
    expect(pool).toMatchObject({ accessUsers: ['dave@example.com'], accessHint: 'Ask the office for access', subscriptionHint: 'The office hands out subscriptions' });
  });

  it('refuses an address that is not an address, a hint over 500 characters, and a list over 500 addresses', async () => {
    const bad = (body: Record<string, unknown>) => t.api(t.admin, 'PATCH', `/api/managed/pools/${guarded}`, body);
    expect((await bad({ accessUsers: ['not-an-address'] })).statusCode).toBe(400);
    expect((await bad({ accessHint: 'x'.repeat(501) })).statusCode).toBe(400);
    expect((await bad({ accessUsers: Array.from({ length: 501 }, (_, i) => `u${i}@example.com`) })).statusCode).toBe(400);
    // an empty hint is no hint
    expect((await bad({ subscriptionHint: '   ' })).json()).toMatchObject({ subscriptionHint: null });
    expect((await bad({ subscriptionHint: 'The office hands out subscriptions' })).statusCode).toBe(200);
  });

  it('a user named by address gets the machine without the group', async () => {
    const dave = await t.loginAs('dave@example.com', ['staff']);
    const rows = ((await t.api(dave, 'GET', '/api/runners')).json().runners as RunnerView[]).filter(r => r.kind === 'managed');
    expect(rows.map(r => r.name)).toEqual(['Guarded machines']);
    expect(await denied(dave)).toEqual([]);
  });

  it('a user without access sees the pool that has a hint, and not the one that has none', async () => {
    const erin = await t.loginAs('erin@example.com', ['staff']);
    expect(((await t.api(erin, 'GET', '/api/runners')).json().runners as RunnerView[]).filter(r => r.kind === 'managed')).toEqual([]);
    expect(await denied(erin)).toEqual([{ id: guarded, name: 'Guarded machines', hint: 'Ask the office for access' }]);
  });

  it('a disabled pool is not shown to a user without access', async () => {
    const frank = await t.loginAs('frank@example.com', ['staff']);
    expect((await t.api(t.admin, 'PATCH', `/api/managed/pools/${guarded}`, { disabled: true })).statusCode).toBe(200);
    expect(await denied(frank)).toEqual([]);
    expect((await t.api(t.admin, 'PATCH', `/api/managed/pools/${guarded}`, { disabled: false })).statusCode).toBe(200);
    expect(await denied(frank)).toHaveLength(1);
  });

  it('the refusal of a launch carries the hint of the administrator', async () => {
    const gina = await t.loginAs('gina@example.com', ['it']);
    const machine = ((await t.api(gina, 'GET', '/api/runners')).json().runners as RunnerView[]).find(r => r.managed?.poolId === guarded)!;
    expect(machine.managed?.subscriptionHint).toBe('The office hands out subscriptions');
    const lost = await t.loginAs('gina@example.com', ['staff']);
    const res = await t.api(lost, 'POST', '/api/sessions', { runnerId: machine.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'managed_access_denied' });
    expect(res.json().message ?? res.json().text ?? JSON.stringify(res.json())).toContain('Ask the office for access');
  });
});

// managed-open-access 1.4: the lists of a pool are cleared by empty values; its own hub — a pool open to everybody must not appear in the rows of the other cases
describe('clearing the lists of a pool (integration)', () => {
  let t: ManagedTestHub;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { providers: [new MemoryProvider()] } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('an empty list of users and an empty hint clear the fields; both lists empty — everybody', async () => {
    const own = (await t.createPool({ name: 'Clearing', providerId: 'memory', config: { endpoint: 'https://x' }, accessUsers: ['clear@example.com'], accessHint: 'Ask', subscriptionHint: 'Hint' })).id;
    const anybody = await t.loginAs('anybody@example.com', ['staff']);
    const machines = async () => ((await t.api(anybody, 'GET', '/api/runners')).json().runners as RunnerView[]).filter(r => r.managed?.poolId === own);
    expect(await machines()).toHaveLength(0);
    const cleared = await t.api(t.admin, 'PATCH', `/api/managed/pools/${own}`, { accessUsers: [], accessHint: '', subscriptionHint: null });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toMatchObject({ accessUsers: [], accessHint: null, subscriptionHint: null });
    expect(await machines()).toHaveLength(1);
  });
});

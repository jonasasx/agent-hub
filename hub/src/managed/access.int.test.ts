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
  it('an empty list admits everybody; else one group, without case', () => {
    expect(poolAllows([], [])).toBe(true);
    expect(poolAllows(['agents-pilot'], ['staff', 'Agents-Pilot'])).toBe(true);
    expect(poolAllows(['agents-pilot'], ['staff'])).toBe(false);
    expect(poolAllows(['agents-pilot'], [])).toBe(false);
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

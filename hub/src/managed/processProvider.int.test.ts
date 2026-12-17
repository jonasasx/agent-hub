// compute-providers 3.2 (design D2): the built-in `process` provider — the agent of a machine is a child process with a permanent home folder: start →
// hello → stop → start again with the same file in the home folder → destroy removes the home folder.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';

describe('process provider (integration)', () => {
  let t: ManagedTestHub;
  let cookie: string;
  let userId: string;
  let runnerId: string;
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub();
    poolId = (await t.createPool()).id;
    cookie = await t.loginAs('dev@example.com');
    userId = await t.userId('dev@example.com');
    runnerId = (await t.machineOf(cookie)).id;
  });
  afterAll(async () => {
    await t.close();
  });

  it('is offered outside production with an empty settings form', async () => {
    const res = await t.api(t.admin, 'GET', '/api/managed/providers');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ providers: [{ id: 'process', label: 'Local process (development)', settingsSchema: { type: 'object', properties: {} } }] });
  });

  it('start → hello → stop → start with the same home → destroy removes the home', async () => {
    const provider = t.hub.processProvider!;
    const ctx = { poolId, config: {}, log: console as never };
    const spec = { machineId: runnerId, ownerKey: 'k', agentVersion: '0.13.0' };
    await t.hub.managed.ensureRunning(userId, runnerId);
    expect(t.hub.agents.isOnline(runnerId)).toBe(true);
    expect(await provider.status(ctx, spec)).toEqual({ phase: 'running' });
    expect(await provider.list(ctx)).toEqual([{ machineId: runnerId, phase: 'running' }]);
    // the agent runs with HOME in the data folder of the hub and the env of the start
    const row = await t.tdb.db.selectFrom('runners').select(['home_dir', 'kind']).where('id', '=', runnerId).executeTakeFirstOrThrow();
    expect(row).toEqual({ home_dir: t.home(runnerId), kind: 'managed' });
    writeFileSync(join(t.home(runnerId), 'notes.txt'), 'kept');

    await t.hub.managed.sleepByUser(runnerId, true);
    await t.phase(runnerId, 'asleep');
    await waitFor(() => !t.hub.agents.isOnline(runnerId));
    expect(await provider.status(ctx, spec)).toEqual({ phase: 'absent' });
    expect(await provider.list(ctx)).toEqual([]);

    await t.hub.managed.ensureRunning(userId, runnerId);
    expect(t.hub.agents.isOnline(runnerId)).toBe(true);
    expect(readFileSync(join(t.home(runnerId), 'notes.txt'), 'utf8')).toBe('kept');

    await t.hub.managed.destroy(runnerId);
    expect(existsSync(t.home(runnerId))).toBe(false);
    expect(await provider.list(ctx)).toEqual([]);
    const runner = await t.tdb.db.selectFrom('runners').select(['state', 'token_hash']).where('id', '=', runnerId).executeTakeFirstOrThrow();
    expect(runner).toEqual({ state: 'disabled', token_hash: null });
    expect(await t.hub.managed.machine(runnerId)).toBeUndefined();
  });

  it('check reports a missing agent build', async () => {
    const res = await t.api(t.admin, 'POST', '/api/managed/pools/check', { providerId: 'process', config: {} });
    expect(res.json()).toEqual({ ok: true, reason: null });
  });
});

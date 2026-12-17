// compute-providers 3.9 (design D4): an outdated managed machine is recreated on the build of the hub as soon as nothing keeps it awake (stopped with its
// disk, started again); while a turn runs it waits and the card shows «Обновится до <версия>»; a provider whose image is still the old build gets one
// recreate per target version, not a loop. Requirement: Обновление версии машины
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';

describe('update of a managed machine (integration, process provider)', () => {
  let t: ManagedTestHub;
  let dist: string;

  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), 'agent-hub-dist-'));
    writeFileSync(join(dist, 'agent-0.13.1.tgz'), 'build');
    t = await startManagedHub({ env: { AGENT_DIST_DIR: dist } });
  });
  afterAll(async () => {
    await t.close();
    rmSync(dist, { recursive: true, force: true });
  });

  it('waits for the turn, then comes back on the new build with the same disk', async () => {
    const pool = await t.createPool({ agentEnv: [{ name: 'FAKE_AGENT_VERSION', secret: false, value: '0.13.0' }] });
    const cookie = await t.loginAs('upd@example.com');
    const userId = await t.userId('upd@example.com');
    const m = await t.machineOf(cookie, pool.id);
    const start = vi.spyOn(t.hub.processProvider!, 'start');
    await t.hub.managed.ensureRunning(userId, m.id);
    expect(start.mock.calls[0]![1].agentVersion).toBe('0.13.1');
    writeFileSync(join(t.home(m.id), 'work.txt'), 'kept');
    const created = await t.api(cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'build it [hold]', permissionMode: 'default', provider: 'qwen' });
    const sid = created.json().id as string;
    await waitFor(async () => (await t.tdb.pool.query(`SELECT status FROM sessions WHERE id = $1`, [sid])).rows[0].status === 'working');
    expect((await t.machineOf(cookie, pool.id)).managed).toMatchObject({ phase: 'running', updateTo: '0.13.1' });
    // a turn runs: not recreated
    expect(await t.hub.managed.tick()).toEqual([]);
    expect(start).toHaveBeenCalledTimes(1);
    // the turn ends; the new image of the provider is the new build (here: the variable of the scripted agent)
    await t.api(cookie, 'POST', `/api/sessions/${sid}/interrupt`, {});
    await t.api(t.admin, 'PATCH', `/api/managed/pools/${pool.id}`, { agentEnv: [{ name: 'FAKE_AGENT_VERSION', secret: false, value: '0.13.1' }] });
    await waitFor(async () => (await t.hub.managed.refresh(m.id)).length === 0);
    expect(await t.hub.managed.tick()).toEqual([m.id]);
    await waitFor(async () => (await t.hub.managed.machine(m.id))?.phase === 'running' && t.hub.agents.isOnline(m.id), 15_000);
    expect(start).toHaveBeenCalledTimes(2);
    await waitFor(async () => (await t.tdb.pool.query(`SELECT agent_version FROM runners WHERE id = $1`, [m.id])).rows[0].agent_version === '0.13.1');
    expect((await t.machineOf(cookie, pool.id)).managed?.updateTo).toBeNull();
    expect(readFileSync(join(t.home(m.id), 'work.txt'), 'utf8')).toBe('kept');
    start.mockRestore();
  });

  it('the provider still runs the old build: one recreate for the target, the card shows that the update did not apply', async () => {
    const pool = await t.createPool({ name: 'Old image', agentEnv: [{ name: 'FAKE_AGENT_VERSION', secret: false, value: '0.13.0' }] });
    const cookie = await t.loginAs('old-image@example.com');
    const userId = await t.userId('old-image@example.com');
    const m = await t.machineOf(cookie, pool.id);
    await t.hub.managed.ensureRunning(userId, m.id);
    const start = vi.spyOn(t.hub.processProvider!, 'start');
    await waitFor(async () => (await t.hub.managed.refresh(m.id)).length === 0);
    expect(await t.hub.managed.tick()).toContain(m.id);
    await waitFor(async () => (await t.hub.managed.machine(m.id))?.phase === 'running' && t.hub.agents.isOnline(m.id), 15_000);
    expect(start).toHaveBeenCalledTimes(1);
    // the machine came back on 0.13.0 again: the next passes do not recreate it for 0.13.1
    expect(await t.hub.managed.tick()).not.toContain(m.id);
    expect(await t.hub.managed.tick()).not.toContain(m.id);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('running');
    expect((await t.machineOf(cookie, pool.id)).managed).toMatchObject({ updateTo: '0.13.1', updateFailedTo: '0.13.1' });
    start.mockRestore();
  });
});

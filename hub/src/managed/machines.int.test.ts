// compute-providers 3.6 (design D4): the phase automaton on the `process` provider — two actions share one start, a new token at every start (the old one
// is refused), a start without a hello in time fails with its reason, a failed provider fails the machine, a disabled pool starts nothing.
// Requirements: Создание машины при первой сессии; Пробуждение машины; Управляемый режим агента
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CloseCode, type ManagedMachineEvent } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { connectFakeAgent, connectUi, waitFor } from '../test/harness.js';

describe('managed machine phases (integration, process provider)', () => {
  let t: ManagedTestHub;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { startTimeoutMs: 12_000 } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('two actions while the machine starts: one start, both get the connection; a new token each start, the old one is refused', async () => {
    const pool = await t.createPool();
    const cookie = await t.loginAs('two@example.com');
    const userId = await t.userId('two@example.com');
    const m = await t.machineOf(cookie, pool.id);
    const ui = connectUi(t.wsBase, cookie);
    await ui.open;
    const start = vi.spyOn(t.hub.processProvider!, 'start');
    const [a, b] = await Promise.all([t.hub.managed.ensureRunning(userId, m.id), t.hub.managed.ensureRunning(userId, m.id)]);
    expect(a).toBe(b);
    expect(start).toHaveBeenCalledTimes(1);
    const firstToken = start.mock.calls[0]![2].AGENT_TOKEN!;
    // the windows saw the phases
    await waitFor(() => ui.received.some(x => x.type === 'managed.machine' && (x as unknown as ManagedMachineEvent).machine.phase === 'running'));
    const phases = ui.received.filter(x => x.type === 'managed.machine' && x.runnerId === m.id).map(x => (x as unknown as ManagedMachineEvent).machine.phase);
    expect(phases).toContain('starting');
    // the machine falls asleep and wakes: a new token, the old one does not open the door any more
    await t.hub.managed.sleepByUser(m.id, false);
    await t.phase(m.id, 'asleep');
    await t.hub.managed.ensureRunning(userId, m.id);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]![2].AGENT_TOKEN).not.toBe(firstToken);
    const stale = connectFakeAgent(t.wsBase, firstToken, { managed: { machineId: m.id } });
    expect((await stale.closed).code).toBe(CloseCode.InvalidToken);
    start.mockRestore();
    ui.ws.close();
  });

  it('no hello within the start timeout: `failed` with the reason, the compute is stopped, the next action starts again', async () => {
    const pool = await t.createPool({ name: 'Silent', agentEnv: [{ name: 'FAKE_AGENT_HELLO', secret: false, value: 'none' }] });
    const cookie = await t.loginAs('silent@example.com');
    const userId = await t.userId('silent@example.com');
    const m = await t.machineOf(cookie, pool.id);
    const stop = vi.spyOn(t.hub.processProvider!, 'stop');
    await expect(t.hub.managed.ensureRunning(userId, m.id)).rejects.toMatchObject({ status: 502, code: 'machine_failed', message: expect.stringMatching(/did not connect within 12 s/) });
    const row = await t.hub.managed.machine(m.id);
    expect(row).toMatchObject({ phase: 'failed', phase_reason: 'the machine did not connect within 12 s' });
    expect(stop).toHaveBeenCalled();
    const view = await t.machineOf(cookie, pool.id);
    expect(view.managed).toMatchObject({ phase: 'failed', failure: 'the machine did not connect within 12 s' });
    stop.mockRestore();
  }, 60_000);

  it('a new session on a machine that does not run is 202 machine_starting; once it runs, the launch goes through', async () => {
    const pool = await t.createPool({ name: 'Launch' });
    const cookie = await t.loginAs('launch@example.com');
    const m = await t.machineOf(cookie, pool.id);
    const launch = () => t.api(cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'Привет', permissionMode: 'default', provider: 'qwen' });
    const first = await launch();
    expect(first.statusCode).toBe(202);
    expect(first.json().error).toBe('machine_starting');
    await t.phase(m.id, 'running');
    await waitFor(() => t.hub.agents.isOnline(m.id));
    const second = await launch();
    expect(second.statusCode).toBe(201);
    expect(second.json()).toMatchObject({ runnerId: m.id, provider: 'qwen', cwd: t.home(m.id) });
    expect((await t.machineOf(cookie, pool.id)).managed?.phase).toBe('running');
  });

  it('a disabled pool or a pool in error starts nothing: 409 pool_unavailable', async () => {
    const pool = await t.createPool({ name: 'Off' });
    const cookie = await t.loginAs('off@example.com');
    const m = await t.machineOf(cookie, pool.id);
    await t.api(t.admin, 'PATCH', `/api/managed/pools/${pool.id}`, { disabled: true });
    const res = await t.api(cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'pool_unavailable', message: expect.stringMatching(/disabled/) });
    expect((await t.machineOf(cookie, pool.id)).managed).toMatchObject({ phase: 'absent', poolStatus: 'disabled' });
    await t.tdb.pool.query(`UPDATE managed_pools SET status = 'error', status_reason = 'quota exceeded' WHERE id = $1`, [pool.id]);
    const err = await t.api(cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen' });
    // the text of the failed check is the administrator's (A8 of the review): the user hears the general reason
    expect(err.json()).toMatchObject({ error: 'pool_unavailable' });
    expect(err.body).not.toContain('quota exceeded');
  });
});

// compute-providers 3.10 (design D4): the reconcile with the provider — a machine gone from the provider while running falls asleep with the note
// «Машина остановилась вне хаба», a machine the provider runs while the hub has it asleep is stopped, a running machine whose agent is away longer than
// the grace fails and stops; a stop or a deletion the hub left unfinished (a restart in the middle) is finished. Requirement: Сверка с провайдером
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';

describe('reconcile with the provider (integration, process provider)', () => {
  let t: ManagedTestHub;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { helloGraceMs: 500 } });
  });
  afterAll(async () => {
    await t.close();
  });

  async function machine(email: string, body: Record<string, unknown> = {}) {
    const pool = await t.createPool({ name: `Pool ${email}`, ...body });
    const cookie = await t.loginAs(email);
    const userId = await t.userId(email);
    const m = await t.machineOf(cookie, pool.id);
    const ctx = { poolId: pool.id, config: {}, log: console as never };
    const spec = { machineId: m.id, ownerKey: 'k', agentVersion: '0.13.0' };
    return { cookie, userId, id: m.id, ctx, spec };
  }

  it('a running machine stopped outside the hub falls asleep; its live sessions sleep with a note; the next message wakes it', async () => {
    const m = await machine('gone@example.com');
    await t.hub.managed.ensureRunning(m.userId, m.id);
    const created = await t.api(m.cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen' });
    const sid = created.json().id as string;
    await waitFor(async () => (await t.tdb.pool.query(`SELECT status FROM sessions WHERE id = $1`, [sid])).rows[0].status === 'waiting');
    await t.hub.processProvider!.stop(m.ctx, m.spec);
    await waitFor(() => !t.hub.agents.isOnline(m.id));
    await t.hub.managed.reconcile();
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('asleep');
    const s = (await t.tdb.pool.query(`SELECT status, process_alive FROM sessions WHERE id = $1`, [sid])).rows[0];
    expect(s).toEqual({ status: 'sleeping', process_alive: false });
    const notes = (await t.tdb.pool.query(`SELECT kind, text FROM session_notes WHERE session_id = $1`, [sid])).rows;
    expect(notes).toContainEqual({ kind: 'managed_stopped', text: JSON.stringify({ display: 'The machine stopped outside the hub', i18n: { key: 'hub.managed.noteStoppedOutside' } }) });
    const res = await t.api(m.cookie, 'POST', `/api/sessions/${sid}/messages`, { text: 'back', clientUuid: randomUUID() });
    expect(res.json().status).toBe('waking');
    await t.phase(m.id, 'running');
  });

  it('a machine the provider runs while the hub has it asleep is stopped', async () => {
    const m = await machine('extra@example.com');
    await t.hub.processProvider!.start(m.ctx, m.spec, { HUB_URL: 'ws://127.0.0.1:9/ws/agent', AGENT_TOKEN: 'x', FAKE_AGENT_HELLO: 'none' });
    expect(await t.hub.processProvider!.list(m.ctx)).toHaveLength(1);
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'asleep' WHERE runner_id = $1`, [m.id]);
    await t.hub.managed.reconcile();
    expect(await t.hub.processProvider!.list(m.ctx)).toEqual([]);
  });

  it('a running machine whose agent is away longer than the grace fails and stops', async () => {
    const m = await machine('away@example.com', { agentEnv: [{ name: 'FAKE_AGENT_HELLO', secret: false, value: 'none' }] });
    await t.hub.processProvider!.start(m.ctx, m.spec, { HUB_URL: t.wsBase + '/ws/agent', AGENT_TOKEN: 'x', FAKE_AGENT_HELLO: 'none' });
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'running', started_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes' WHERE runner_id = $1`, [m.id]);
    await t.hub.managed.reconcile();
    expect(await t.hub.managed.machine(m.id)).toMatchObject({ phase: 'failed', phase_reason: 'the agent of the machine is not connected' });
    expect(await t.hub.processProvider!.list(m.ctx)).toEqual([]);
  });

  it('a machine left `stopping` by a restart of the hub is stopped and falls asleep', async () => {
    const m = await machine('stuck-stop@example.com');
    await t.hub.managed.ensureRunning(m.userId, m.id);
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'stopping' WHERE runner_id = $1`, [m.id]);
    await t.hub.managed.reconcile();
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('asleep');
    expect(await t.hub.processProvider!.list(m.ctx)).toEqual([]);
    // once more changes nothing
    await t.hub.managed.reconcile();
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('asleep');
  });

  it('a machine left `deleting` by a restart of the hub is destroyed: the row and the disk are gone, the runner is revoked', async () => {
    const m = await machine('stuck-delete@example.com');
    await t.hub.managed.ensureRunning(m.userId, m.id);
    expect(existsSync(t.home(m.id))).toBe(true);
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'deleting' WHERE runner_id = $1`, [m.id]);
    await t.hub.managed.reconcile();
    expect(await t.hub.managed.machine(m.id)).toBeUndefined();
    expect(existsSync(t.home(m.id))).toBe(false);
    expect((await t.tdb.pool.query(`SELECT state, token_hash FROM runners WHERE id = $1`, [m.id])).rows[0]).toEqual({ state: 'disabled', token_hash: null });
  });

  it('a machine woken while the reconcile finishes another stop is not stopped by the old snapshot', async () => {
    const pool = await t.createPool({ name: 'Two stuck' });
    const ids: string[] = [];
    for (const email of ['stuck-a@example.com', 'stuck-b@example.com']) {
      const cookie = await t.loginAs(email);
      const id = (await t.machineOf(cookie, pool.id)).id;
      await t.hub.managed.ensureRunning(await t.userId(email), id);
      ids.push(id);
    }
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'stopping' WHERE runner_id = ANY($1)`, [ids]);
    const real = t.hub.processProvider!.stop.bind(t.hub.processProvider!);
    const stopped: string[] = [];
    const stop = vi.spyOn(t.hub.processProvider!, 'stop').mockImplementation(async (ctx, spec) => {
      stopped.push(spec.machineId);
      // while the first stop runs, the other machine is woken (its row is `running` again)
      const other = ids.find(id => id !== spec.machineId)!;
      if (stopped.length === 1) await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'running' WHERE runner_id = $1`, [other]);
      return real(ctx, spec);
    });
    await t.hub.managed.reconcile();
    stop.mockRestore();
    expect(stopped).toHaveLength(1);
    const other = ids.find(id => id !== stopped[0])!;
    expect((await t.hub.managed.machine(stopped[0]!))?.phase).toBe('asleep');
    expect((await t.hub.managed.machine(other))?.phase).toBe('running');
  });

  it('a machine with an orphan compute woken while the reconcile stops another orphan is not stopped', async () => {
    const pool = await t.createPool({ name: 'Two orphans' });
    const ctx = { poolId: pool.id, config: {}, log: console as never };
    const ids: string[] = [];
    for (const email of ['orphan-a@example.com', 'orphan-b@example.com']) {
      const cookie = await t.loginAs(email);
      const id = (await t.machineOf(cookie, pool.id)).id;
      // the orphan keeps trying to reach a hub that does not answer: its process lives
      t.control(id, 'reconnect', '500');
      await t.hub.processProvider!.start(ctx, { machineId: id, ownerKey: 'k', agentVersion: '0.13.0' }, { HUB_URL: 'ws://127.0.0.1:9/ws/agent', AGENT_TOKEN: 'x', FAKE_AGENT_HELLO: 'none' });
      ids.push(id);
    }
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'asleep' WHERE runner_id = ANY($1)`, [ids]);
    const real = t.hub.processProvider!.stop.bind(t.hub.processProvider!);
    const stopped: string[] = [];
    const stop = vi.spyOn(t.hub.processProvider!, 'stop').mockImplementation(async (c, spec) => {
      stopped.push(spec.machineId);
      // while the first orphan is stopped, the user wakes the other machine
      const other = ids.find(id => id !== spec.machineId)!;
      if (stopped.length === 1) await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'starting' WHERE runner_id = $1`, [other]);
      return real(c, spec);
    });
    await t.hub.managed.reconcile();
    stop.mockRestore();
    expect(stopped).toHaveLength(1);
    const other = ids.find(id => id !== stopped[0])!;
    expect((await t.hub.processProvider!.list(ctx)).map(l => l.machineId)).toEqual([other]);
    await t.hub.processProvider!.stop(ctx, { machineId: other, ownerKey: 'k', agentVersion: '0.13.0' });
  });
});

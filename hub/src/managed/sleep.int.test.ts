// compute-providers 4.2, 4.3 (design D5): the sleep of an idle managed machine after the sleep time of its pool — the agent agrees: the sessions sleep and
// the provider stops the compute; the agent refuses: its reasons on the card and a deferral; the agent is silent: 5 min; «Усыпить машину»: 409
// `machine_busy` with the reasons, `force` interrupts the turn; a sleep the agent agreed to that does not happen is cancelled on the agent, and a session
// the falling-asleep agent refused goes as a wake. Requirements: Засыпание машины по простою; Ручное усыпление машины
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';

const MIN = 60_000;

describe('sleep of a managed machine (integration, process provider)', () => {
  let t: ManagedTestHub;
  let clock = Date.now();
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { now: () => new Date(clock), sleepCheckTimeoutMs: 5000 } });
    poolId = (await t.createPool({ sleepAfterMin: 15 })).id;
  });
  afterAll(async () => {
    await t.close();
  });

  async function running(email: string) {
    const cookie = await t.loginAs(email);
    const userId = await t.userId(email);
    const m = await t.machineOf(cookie, poolId);
    await t.hub.managed.ensureRunning(userId, m.id);
    return { cookie, userId, id: m.id };
  }

  const launch = (cookie: string, runnerId: string, prompt: string) =>
    t.api(cookie, 'POST', '/api/sessions', { runnerId, model: 'm1', prompt, permissionMode: 'default', provider: 'qwen' }).then(r => r.json().id as string);
  const status = async (sid: string) => (await t.tdb.pool.query(`SELECT status, process_alive FROM sessions WHERE id = $1`, [sid])).rows[0] as { status: string; process_alive: boolean };

  it('after the sleep time without reasons the agent agrees: the sessions sleep, the compute stops, the disk stays', async () => {
    const m = await running('idle@example.com');
    const sid = await launch(m.cookie, m.id, 'short');
    await waitFor(async () => (await status(sid)).status === 'waiting');
    await t.hub.managed.refresh(m.id);
    const view = await t.machineOf(m.cookie, poolId);
    expect(view.managed?.reasons).toEqual([]);
    const sleepsAt = Date.parse(view.managed!.sleepsAt!);
    expect(sleepsAt - clock).toBeLessThanOrEqual(15 * MIN);
    // 14 minutes: not yet
    clock += 14 * MIN;
    expect(await t.hub.managed.tick()).toEqual([]);
    clock += 2 * MIN;
    expect(await t.hub.managed.tick()).toEqual([m.id]);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('asleep');
    expect(await status(sid)).toEqual({ status: 'sleeping', process_alive: false });
    expect((await t.machineOf(m.cookie, poolId)).managed).toMatchObject({ phase: 'asleep', reasons: [], sleepsAt: null });
    expect(await t.hub.processProvider!.list({ poolId, config: {}, log: console as never })).toEqual([]);
  });

  it('a turn keeps the machine awake: the reason shows, the countdown stops', async () => {
    const m = await running('turn@example.com');
    const sid = await launch(m.cookie, m.id, 'long [hold]');
    await waitFor(async () => (await t.hub.managed.refresh(m.id)).length > 0);
    const view = await t.machineOf(m.cookie, poolId);
    expect(view.managed).toMatchObject({ reasons: [{ kind: 'turn', sessionId: sid }], sleepsAt: null });
    clock += 60 * MIN;
    expect(await t.hub.managed.tick()).toEqual([]);
    // «Усыпить машину»: 409 machine_busy with the list; force interrupts the turn
    const busy = await t.api(m.cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ error: 'machine_busy', reasons: [{ kind: 'turn', sessionId: sid }] });
    const forced = await t.api(m.cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, { force: true });
    expect(forced.statusCode).toBe(202);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('asleep');
    expect(await status(sid)).toEqual({ status: 'sleeping', process_alive: false });
  });

  it('the agent finds work the hub did not see: no sleep, its reason on the card, the sleep deferred by the sleep time', async () => {
    const m = await running('refuse@example.com');
    t.control(m.id, 'sleep', 'refuse');
    clock += 16 * MIN;
    expect(await t.hub.managed.tick()).toEqual([]);
    const row = await t.hub.managed.machine(m.id);
    expect(row?.phase).toBe('running');
    expect(row?.sleep_deferred_until?.getTime()).toBe(clock + 15 * MIN);
    const view = await t.machineOf(m.cookie, poolId);
    expect(view.managed?.reasons).toEqual([{ kind: 'background', detail: 'a process started from a session' }]);
    expect(view.managed?.sleepsAt).toBe(new Date(clock + 15 * MIN).toISOString());
    // a manual sleep hears the same refusal
    const manual = await t.api(m.cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    expect(manual.statusCode).toBe(409);
    expect(manual.json().reasons).toEqual([{ kind: 'background', detail: 'a process started from a session' }]);
    // the work ended: after the deferral the machine falls asleep
    t.control(m.id, 'sleep', null);
    clock += 16 * MIN;
    expect(await t.hub.managed.tick()).toEqual([m.id]);
  });

  it('the agent does not answer: the sleep is deferred by 5 minutes', async () => {
    const m = await running('silent@example.com');
    t.control(m.id, 'sleep', 'silent');
    clock += 16 * MIN;
    expect(await t.hub.managed.tick()).toEqual([]);
    expect((await t.hub.managed.machine(m.id))?.sleep_deferred_until?.getTime()).toBe(clock + 5 * MIN);
    t.control(m.id, 'sleep', null);
  });

  const sentTypes = (runnerId: string) => {
    const conn = t.hub.agents.get(runnerId)!;
    const spy = vi.spyOn(conn, 'request');
    return { types: () => spy.mock.calls.map(c => c[0]), restore: () => spy.mockRestore() };
  };

  it('work that starts after the agent agreed: the sleep is cancelled on the agent, the machine runs and takes sessions', async () => {
    const m = await running('late-work@example.com');
    const sent = sentTypes(m.id);
    // the hub sees a terminal open right after the agent agreed (not before: a recount of another moment sees nothing)
    const real = t.hub.managed.refresh.bind(t.hub.managed);
    const refresh = vi.spyOn(t.hub.managed, 'refresh').mockImplementation(async id => (id === m.id && sent.types().includes('machine.sleep.check') ? [{ kind: 'terminal', detail: '1' }] : real(id)));
    const res = await t.api(m.cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    refresh.mockRestore();
    expect(res.statusCode).toBe(409);
    expect(sent.types()).toEqual(['machine.sleep.check', 'machine.sleep.cancel']);
    sent.restore();
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('running');
    const sid = await launch(m.cookie, m.id, 'after');
    await waitFor(async () => (await status(sid)).status === 'waiting');
  });

  it('the provider fails to stop the compute: the agent is told to take sessions again before the machine fails', async () => {
    const m = await running('stop-fails@example.com');
    const sent = sentTypes(m.id);
    const stop = vi.spyOn(t.hub.processProvider!, 'stop').mockRejectedValueOnce(new Error('the api is down'));
    await t.api(m.cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    expect(sent.types()).toEqual(['machine.sleep.check', 'machine.sleep.cancel']);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('failed');
    stop.mockRestore();
    sent.restore();
  });

  it('a session start refused by an agent that agreed to sleep goes as a wake: the sleep is cancelled, the session starts', async () => {
    const m = await running('refused-start@example.com');
    // the agent agreed to a sleep the hub then did not carry out
    await t.hub.agents.get(m.id)!.request('machine.sleep.check', {}, 5000);
    const sid = await launch(m.cookie, m.id, 'go');
    await waitFor(async () => (await status(sid)).status === 'waiting' && (await status(sid)).process_alive, 15_000);
    const kinds = (await t.tdb.pool.query(`SELECT kind FROM session_notes WHERE session_id = $1`, [sid])).rows.map(r => r.kind as string);
    expect(kinds).toContain('managed_waking');
    expect(kinds).not.toContain('launch_failed');
  });

  it('a session refused while the hub carries out a sleep the agent agreed to waits for that sleep to end: one decision, one cancel, the session starts', async () => {
    const m = await running('race@example.com');
    const sent = sentTypes(m.id);
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    const real = t.hub.managed.refresh.bind(t.hub.managed);
    let held = false;
    const refresh = vi.spyOn(t.hub.managed, 'refresh').mockImplementation(async id => {
      if (id === m.id && !held && sent.types().includes('machine.sleep.check')) {
        held = true;
        await gate;
      }
      return real(id);
    });
    const sleeping = t.api(m.cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    await waitFor(() => held);
    // the agent agreed: a new session now hears machine_sleeping
    const sid = await launch(m.cookie, m.id, 'during the sleep');
    await new Promise(r => setTimeout(r, 1000));
    release();
    // the launched session is a reason: the sleep itself is refused and cancels once; the refused launch waited for it and did not cancel on its own
    expect((await sleeping).statusCode).toBe(409);
    refresh.mockRestore();
    await waitFor(async () => (await status(sid)).status === 'waiting' && (await status(sid)).process_alive, 20_000);
    expect(sent.types().filter(x => x === 'machine.sleep.cancel')).toHaveLength(1);
    sent.restore();
    await waitFor(async () => (await status(sid)).status === 'waiting' && (await status(sid)).process_alive, 20_000);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('running');
    const kinds = (await t.tdb.pool.query(`SELECT kind FROM session_notes WHERE session_id = $1`, [sid])).rows.map(r => r.kind as string);
    expect(kinds).toContain('managed_waking');
    expect(kinds).not.toContain('launch_failed');
  });

  it('two sleeps at once: one asks the agent, the other sees the machine asleep', async () => {
    const m = await running('twice@example.com');
    const sent = sentTypes(m.id);
    const [a, b] = await Promise.all([t.hub.managed.sleep(m.id, { force: false, manual: false }), t.hub.managed.sleep(m.id, { force: false, manual: false })]);
    expect([a, b].sort()).toEqual(['not_running', 'slept']);
    expect(sent.types().filter(x => x === 'machine.sleep.check')).toHaveLength(1);
    sent.restore();
  });

  it('a refused launch after a sleep attempt: no cancel after `slept`/`refused`, a cancel after `deferred`', async () => {
    const m = await running('outcome@example.com');
    const sid = await launch(m.cookie, m.id, 'here');
    await waitFor(async () => (await status(sid)).status === 'waiting');
    const attempts = (t.hub.managed as unknown as { sleepAttempts: Map<string, Promise<string>> }).sleepAttempts;
    const cancels = async (outcome: string) => {
      const sent = sentTypes(m.id);
      attempts.set(m.id, Promise.resolve(outcome));
      await t.hub.managed.wakeAfterSleepRefusal(m.userId, m.id, sid, async () => undefined);
      attempts.delete(m.id);
      const n = sent.types().filter(x => x === 'machine.sleep.cancel').length;
      sent.restore();
      return n;
    };
    expect(await cancels('refused')).toBe(0);
    expect(await cancels('deferred')).toBe(1);
  });
});

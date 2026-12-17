// compute-providers 4.4 (D5): the verdict of a managed agent on falling asleep — a turn, a permission request, an active background task, the
// scheduled work of a session or an open terminal refuse with the reasons; nothing — consent, after which the agent refuses to start sessions
// (`machine_sleeping`) until `machine.sleep.cancel` or a new welcome.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { machineSleepCheckResultSchema, type WakeReason } from '@agent-hub/shared';
import { createLogger } from '../log.js';
import { TurnTracker } from '../turns.js';
import { startFakeHub, startManagedAgent, type FakeHub } from './fakeHub.js';
import { SleepGuard } from './sleep.js';

const log = createLogger({ level: 'error', write: () => undefined });
const S1 = '00000000-0000-4000-8000-000000000001';
const S2 = '00000000-0000-4000-8000-000000000002';

function guard(extra: WakeReason[] = []) {
  let now = 1_000_000;
  const turns = new TurnTracker({ now: () => now });
  const g = new SleepGuard({ sources: [() => turns.wakeReasons(), () => extra], log });
  return { turns, g, advance: (ms: number) => (now += ms) };
}

describe('SleepGuard', () => {
  it('nothing runs: consent, then session.start and session.resume are refused with machine_sleeping, a message to a session is not', () => {
    const { g } = guard();
    const r = g.check();
    expect(r).toEqual({ ok: true, reasons: [] });
    expect(machineSleepCheckResultSchema.safeParse(r).success).toBe(true);
    expect(g.sleeping).toBe(true);
    expect(() => g.assertAwake('session.start')).toThrow(expect.objectContaining({ code: 'machine_sleeping' }));
    expect(() => g.assertAwake('session.resume')).toThrow(expect.objectContaining({ code: 'machine_sleeping' }));
    expect(() => g.assertAwake('session.send')).not.toThrow();
    g.cancel();
    expect(g.sleeping).toBe(false);
    expect(() => g.assertAwake('session.start')).not.toThrow();
  });

  it('a running turn and a permission request of any session refuse', () => {
    const { g, turns } = guard();
    turns.observe('session.state', { sessionId: S1, state: 'working' });
    turns.observe('session.state', { sessionId: S2, state: 'permission' });
    expect(g.check()).toEqual({
      ok: false,
      reasons: [
        { kind: 'turn', sessionId: S1 },
        { kind: 'permission', sessionId: S2 },
      ],
    });
    expect(g.sleeping).toBe(false);
    turns.observe('session.state', { sessionId: S1, state: 'waiting' });
    turns.observe('session.exited', { sessionId: S2 });
    expect(g.check().ok).toBe(true);
  });

  it('an active background task refuses (the SDK level, before the hub knows it); an ambient one does not; the 120-min guard applies', () => {
    const { g, turns, advance } = guard();
    turns.setBackground(S1, [{ taskId: 'w', taskType: 'local_bash', ambient: true }], 1_000_000);
    expect(g.check().ok).toBe(true);
    g.cancel();
    turns.setBackground(S1, [{ taskId: 'b', taskType: 'local_bash', ambient: false }], 1_000_000);
    expect(g.check()).toEqual({ ok: false, reasons: [{ kind: 'background', sessionId: S1, detail: '1 × local_bash' }] });
    // no SDK message for more than 120 min: the task does not keep the machine (as the busy state of the agent)
    advance(121 * 60_000);
    expect(g.check().ok).toBe(true);
  });

  it('scheduled work of a session refuses until the list is empty or the process ends', () => {
    const { g, turns } = guard();
    turns.observe('session.scheduled', { sessionId: S1, items: [{ id: 'c', cron: '0 * * * *', recurring: true, prompt: 'p' }] });
    expect(g.check()).toEqual({ ok: false, reasons: [{ kind: 'scheduled', sessionId: S1, detail: '0 * * * *' }] });
    turns.observe('session.exited', { sessionId: S1 });
    expect(g.check().ok).toBe(true);
  });

  it('a refusal takes an earlier consent back; an extra source (open terminals) refuses too', () => {
    const extra: WakeReason[] = [];
    const { g } = guard(extra);
    expect(g.check().ok).toBe(true);
    extra.push({ kind: 'terminal', detail: '1 open' });
    expect(g.check()).toEqual({ ok: false, reasons: [{ kind: 'terminal', detail: '1 open' }] });
    expect(g.sleeping).toBe(false);
  });
});

describe('machine.sleep.check over the connection', () => {
  let hub: FakeHub | null = null;
  let dispose: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await dispose?.();
    await hub?.close();
    dispose = null;
    hub = null;
  });

  it('answers by its own state, refuses session.start after consent, starts again after machine.sleep.cancel and after a new welcome', async () => {
    hub = await startFakeHub();
    const a = await startManagedAgent(hub, { managed: { machineId: 'm-1', runDir: `${process.env.AGENT_STATE_DIR ?? '.'}/run-${randomUUID().slice(0, 8)}` }, ptyLoad: async () => null });
    dispose = a.dispose;
    // a turn of a session the hub does not know about yet: the agent sees it in what it sends
    a.agent.turns.observe('session.state', { sessionId: S1, state: 'working' });
    const busy = await hub.command('machine.sleep.check', {});
    expect(busy).toMatchObject({ type: 'cmd.ok', payload: { result: { ok: false, reasons: [{ kind: 'turn', sessionId: S1 }] } } });
    a.agent.turns.observe('session.state', { sessionId: S1, state: 'waiting' });
    const ok = await hub.command('machine.sleep.check', {});
    expect(ok).toMatchObject({ type: 'cmd.ok', payload: { result: { ok: true, reasons: [] } } });
    const resume = { sessionId: S2, cwd: process.cwd(), permissionMode: 'default', provider: 'claude' };
    const start = { ...resume, model: 'haiku', prompt: 'hello', promptUuid: randomUUID() };
    expect(await hub.command('session.start', start)).toMatchObject({ type: 'cmd.error', payload: { code: 'machine_sleeping' } });
    expect(await hub.command('session.resume', resume)).toMatchObject({ type: 'cmd.error', payload: { code: 'machine_sleeping' } });
    expect(await hub.command('machine.sleep.cancel', {})).toMatchObject({ type: 'cmd.ok' });
    expect(a.agent.sleep?.sleeping).toBe(false);
    await hub.command('machine.sleep.check', {});
    expect(a.agent.sleep?.sleeping).toBe(true);
    // a welcome after a reconnect: the hub decides again
    hub.message('welcome', { runnerId: 'machine-1', protocol: '1.27', cursors: [] });
    await expect.poll(() => a.agent.sleep?.sleeping).toBe(false);
  });
});

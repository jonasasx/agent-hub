// compute-providers (design D1, D14; blocker 1 of review 2): a provider that never answers does not freeze the hub — its call ends at the deadline with an
// aborted signal, and the reconcile of the other pools goes on; the next pass runs again. Requirements: Сверка с провайдером
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';
import { MemoryProvider } from './fixtures/memoryProvider.js';
import { ProviderTimeoutError, withDeadline } from './deadline.js';
import type { MachineSpec, PoolContext } from './provider.js';

/** A provider whose list never answers (a lost connection to its API); it keeps the signals it got. */
class HangingProvider extends MemoryProvider {
  readonly signals: AbortSignal[] = [];
  constructor() {
    super('hang');
  }
  override list(pool: PoolContext): Promise<Array<{ machineId: string; phase: string }>> {
    if (pool.signal) this.signals.push(pool.signal);
    return new Promise(() => undefined);
  }
}

/** A provider whose start answers only after the deadline of the start, and then runs the machine. */
class LateStartProvider extends MemoryProvider {
  constructor() {
    super('late');
  }
  override async start(pool: PoolContext, m: MachineSpec, env: Record<string, string>): Promise<{ ref: string }> {
    await new Promise(r => setTimeout(r, 2500));
    return super.start(pool, m, env);
  }
}

describe('withDeadline', () => {
  it('answers in time — the result; never — ProviderTimeoutError and an aborted signal', async () => {
    expect(await withDeadline('list', 1000, async () => 7)).toBe(7);
    let seen: AbortSignal | undefined;
    await expect(
      withDeadline('list', 50, signal => {
        seen = signal;
        return new Promise(() => undefined);
      }),
    ).rejects.toBeInstanceOf(ProviderTimeoutError);
    expect(seen?.aborted).toBe(true);
  });

  it('a provider that throws at once fails the call; no rejection is left without a handler', async () => {
    const stray: unknown[] = [];
    const onStray = (reason: unknown) => void stray.push(reason);
    process.on('unhandledRejection', onStray);
    await expect(
      withDeadline('stop', 100, () => {
        throw new Error('bad settings');
      }),
    ).rejects.toThrow('bad settings');
    await new Promise(r => setTimeout(r, 300));
    process.off('unhandledRejection', onStray);
    expect(stray).toEqual([]);
  });
});

describe('a provider that never answers (integration)', () => {
  let t: ManagedTestHub;
  const hang = new HangingProvider();
  const memory = new MemoryProvider();
  const late = new LateStartProvider();

  beforeAll(async () => {
    t = await startManagedHub({ managed: { providers: [hang, memory, late], providerCallTimeoutMs: 1000, startTimeoutMs: 1500, startFollowUpMs: 2000 } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('the reconcile ends at the deadline, the other pool is reconciled, the next pass runs again', async () => {
    await t.createPool({ name: 'Hanging', providerId: 'hang', config: { endpoint: 'https://x' } });
    const ok = await t.createPool({ name: 'Healthy', providerId: 'memory', config: { endpoint: 'https://x' } });
    const cookie = await t.loginAs('two-pools@example.com');
    const m = await t.machineOf(cookie, ok.id);
    // the healthy provider runs no machine while the hub has it running: the reconcile puts it to sleep
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'running' WHERE runner_id = $1`, [m.id]);
    const at = Date.now();
    await t.hub.managed.reconcile();
    expect(Date.now() - at).toBeLessThan(10_000);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('asleep');
    expect(hang.signals.at(-1)?.aborted).toBe(true);
    await t.hub.managed.reconcile();
    expect(hang.signals).toHaveLength(2);
  });

  it('a start that answers after its deadline: failed at once, and the compute that came up late is stopped by the follow-up look, not 5 min later', async () => {
    const pool = await t.createPool({ name: 'Late start', providerId: 'late', config: { endpoint: 'https://x' } });
    const cookie = await t.loginAs('late-start@example.com');
    const userId = await t.userId('late-start@example.com');
    const m = await t.machineOf(cookie, pool.id);
    await expect(t.hub.managed.ensureRunning(userId, m.id)).rejects.toMatchObject({ code: 'machine_failed' });
    expect(await t.hub.managed.machine(m.id)).toMatchObject({ phase: 'failed', phase_reason: 'the provider did not answer start within 2 s' });
    // the start answers at 2.5 s and runs the machine; the follow-up at +2 s finds and stops it
    await waitFor(() => late.running.has(m.id), 5000);
    await waitFor(() => !late.running.has(m.id), 8000);
    expect(late.calls.filter(c => c.method === 'stop' && c.machineId === m.id).length).toBeGreaterThanOrEqual(2);
  });
});

// A provider of the hub tests (change compute-providers D1): keeps its machines in memory and records every call with the settings and the env it got;
// it never starts an agent. `failCheck`/`failStart` make the next call fail.
import type { MachineSpec, ManagedProvider, PoolConfig, PoolContext } from '../provider.js';

export interface MemoryCall {
  method: 'check' | 'start' | 'stop' | 'destroy';
  poolId?: string;
  machineId?: string;
  config?: PoolConfig;
  env?: Record<string, string>;
}

export class MemoryProvider implements ManagedProvider {
  readonly id: string;
  readonly label = 'Memory';
  readonly settingsSchema = {
    type: 'object' as const,
    properties: {
      endpoint: { type: 'string' as const, title: 'Endpoint' },
      size: { type: 'integer' as const, minimum: 1, maximum: 8 },
      apiKey: { type: 'string' as const, 'x-secret': true },
    },
    required: ['endpoint'],
  };
  readonly calls: MemoryCall[] = [];
  readonly running = new Map<string, string>();
  failCheck: string | null = null;
  failStart: string | null = null;

  constructor(id = 'memory') {
    this.id = id;
  }

  async check(config: PoolConfig) {
    this.calls.push({ method: 'check', config });
    if (this.failCheck) return { ok: false as const, reason: this.failCheck };
    return { ok: true as const };
  }

  async start(pool: PoolContext, m: MachineSpec, env: Record<string, string>) {
    this.calls.push({ method: 'start', poolId: pool.poolId, machineId: m.machineId, config: pool.config, env });
    if (this.failStart) throw new Error(this.failStart);
    this.running.set(m.machineId, pool.poolId);
    return { ref: `mem-${m.machineId}` };
  }

  async stop(pool: PoolContext, m: MachineSpec) {
    this.calls.push({ method: 'stop', poolId: pool.poolId, machineId: m.machineId });
    this.running.delete(m.machineId);
  }

  async destroy(pool: PoolContext, m: MachineSpec) {
    this.calls.push({ method: 'destroy', poolId: pool.poolId, machineId: m.machineId });
    this.running.delete(m.machineId);
  }

  async status(_pool: PoolContext, m: MachineSpec) {
    return { phase: this.running.has(m.machineId) ? ('running' as const) : ('absent' as const) };
  }

  async list(pool: PoolContext) {
    return [...this.running.entries()].filter(([, p]) => p === pool.poolId).map(([machineId]) => ({ machineId, phase: 'running' }));
  }
}

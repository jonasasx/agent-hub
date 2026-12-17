// A provider module for the registry tests (compute-providers D1): contract 1, one complete provider `example`.
export const contract = 1;

const machines = new Map();

export const providers = [
  {
    id: 'example',
    label: 'Example',
    settingsSchema: { type: 'object', properties: { endpoint: { type: 'string' }, apiKey: { type: 'string', 'x-secret': true } }, required: ['endpoint'] },
    async check() {
      return { ok: true };
    },
    async start(pool, machine) {
      machines.set(machine.machineId, pool.poolId);
      return { ref: `ex-${machine.machineId}` };
    },
    async stop(_pool, machine) {
      machines.delete(machine.machineId);
    },
    async destroy(_pool, machine) {
      machines.delete(machine.machineId);
    },
    async status(_pool, machine) {
      return { phase: machines.has(machine.machineId) ? 'running' : 'absent' };
    },
    async list(pool) {
      return [...machines.entries()].filter(([, p]) => p === pool.poolId).map(([machineId]) => ({ machineId, phase: 'running' }));
    },
  },
];

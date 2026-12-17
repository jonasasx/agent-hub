// A provider module whose provider has no `destroy` (compute-providers D1).
export const contract = 1;
export const providers = [
  {
    id: 'partial',
    label: 'Partial',
    settingsSchema: { type: 'object', properties: {} },
    async check() {
      return { ok: true };
    },
    async start() {
      return { ref: 'x' };
    },
    async stop() {},
    async status() {
      return { phase: 'absent' };
    },
    async list() {
      return [];
    },
  },
];

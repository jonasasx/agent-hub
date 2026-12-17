// Test data of managed machines (change compute-providers): a runner of a pool in a given phase, a pool, a provider with a schema of every field kind.
import type { ManagedMachineView, ManagedPoolView, ManagedProviderView, RunnerView } from '../../api/types';
import { runner } from '../../test/factories';

export const MANAGED_ID = 'mm-1';

export const machineView = (over: Partial<ManagedMachineView> = {}): ManagedMachineView => ({
  poolId: 'pool-1',
  phase: 'running',
  reasons: [],
  sleepsAt: null,
  updateTo: null,
  failure: null,
  diskDeleteAfter: null,
  ...over,
});

/** The managed machine «Корпоративные машины» of the user; `online` follows the phase unless given. */
export function managedRunner(m: Partial<ManagedMachineView> = {}, over: Partial<RunnerView> = {}): RunnerView {
  const view = machineView(m);
  return runner({
    id: MANAGED_ID,
    name: 'Корпоративные машины',
    kind: 'managed',
    os: 'Debian 12',
    online: view.phase === 'running',
    state: 'active',
    agentVersion: view.phase === 'absent' ? null : '0.13.0',
    protocolVersion: view.phase === 'absent' ? null : '1.27',
    homeDir: '/home/agent',
    defaultDir: '/home/agent/notes',
    managed: view,
    ...over,
  });
}

export const SID_CI = '11111111-2222-4333-8444-555555555555';
export const SID_DEPLOY = '66666666-7777-4888-8999-aaaaaaaaaaaa';

export const pool = (over: Partial<ManagedPoolView> = {}): ManagedPoolView => ({
  id: 'pool-1',
  name: 'Корпоративные машины',
  providerId: 'example',
  config: { region: 'eu-1', size: 4, flavor: 'standard', public: false, notes: '' },
  secretsSet: ['apiKey'],
  agentEnv: [
    { name: 'QWEN_OPENAI_BASE_URL', secret: false, value: 'https://llm.example.com/v1', set: true },
    { name: 'QWEN_OPENAI_API_KEY', secret: true, set: true },
  ],
  accessGroups: ['agents-pilot'],
  sleepAfterMin: 120,
  diskRetentionDays: 30,
  hubUrl: null,
  status: 'ok',
  statusReason: null,
  checkedAt: '2026-12-16T10:00:00Z',
  machineCount: 2,
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-16T10:00:00Z',
  ...over,
});

/** A provider whose schema has every kind of field the form supports. */
export const PROVIDER: ManagedProviderView = {
  id: 'example',
  label: 'Example cloud',
  settingsSchema: {
    type: 'object',
    required: ['region', 'apiKey'],
    properties: {
      region: { type: 'string', title: 'Регион', description: 'Например eu-1' },
      size: { type: 'integer', title: 'Ядра', minimum: 1, maximum: 16, default: 2 },
      flavor: { type: 'string', title: 'Тип', enum: ['standard', 'gpu'] },
      public: { type: 'boolean', title: 'Публичный адрес' },
      notes: { type: 'string', title: 'Заметки', format: 'textarea' },
      apiKey: { type: 'string', title: 'Ключ API', 'x-secret': true },
    },
  },
};

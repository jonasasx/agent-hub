// compute-providers (design D13, A8 of the review): the texts of a provider (a failed check of the pool, an exception of `start`) may describe the
// installation and echo its secrets: they are stored with every secret of the pool and the token of the start replaced, the administrator sees them,
// the user hears the general localized reason. Requirements: Площадка управляемых машин; Создание машины при первой сессии
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ManagedPoolMachineView, ManagedPoolView } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { MemoryProvider } from './fixtures/memoryProvider.js';
import { redactValues } from './pools.js';
import type { MachineSpec, PoolContext } from './provider.js';

const KEY = 'sk-SECRET-1234';
const ENV = 'env-SECRET-5678';

/** A provider whose start fails with a text that echoes the settings and the env it got. */
class EchoingProvider extends MemoryProvider {
  constructor() {
    super('echo');
  }
  override async start(pool: PoolContext, _m: MachineSpec, env: Record<string, string>): Promise<{ ref: string }> {
    throw new Error(`quota exceeded for key ${String(pool.config.apiKey)}, env ${env.API_TOKEN}, agent ${env.AGENT_TOKEN}`);
  }
}

describe('redactValues', () => {
  const secret = 'p@ss/w0rd+x';
  it('cuts the value as it is, URL-encoded, JSON-escaped, base64 and base64 of user:value', () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const text = [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), b64(secret), b64(`svc:${secret}`)].join(' | ');
    expect(redactValues(text, [secret], ['svc'])).toBe('*** | *** | *** | *** | ***');
    const quoted = 'a "quoted" one';
    expect(redactValues(JSON.stringify({ e: quoted }), [quoted])).toBe('{"e":"***"}');
  });
  it('a short secret only as the value of its own name; other text stays', () => {
    expect(redactValues('pin=42 and the answer is 42', [{ name: 'pin', value: '42' }])).toBe('pin=*** and the answer is 42');
    expect(redactValues('{"pin": "42"}', [{ name: 'pin', value: '42' }])).toBe('{"pin": "***"}');
    expect(redactValues('the box 4', ['box'])).toBe('the box 4');
  });
});

describe('texts of a provider (integration)', () => {
  let t: ManagedTestHub;
  const memory = new MemoryProvider();

  beforeAll(async () => {
    t = await startManagedHub({ managed: { providers: [memory, new EchoingProvider()] } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('a failed check: the administrator sees the reason without the secret, the user hears the general text', async () => {
    memory.failCheck = `denied for ${KEY}`;
    const res = await t.api(t.admin, 'POST', '/api/managed/pools', { name: 'Checked', providerId: 'memory', config: { endpoint: 'https://x', apiKey: KEY } });
    memory.failCheck = null;
    expect(res.statusCode).toBe(201);
    const pool = res.json() as ManagedPoolView;
    expect(pool).toMatchObject({ status: 'error', statusReason: 'denied for ***' });
    const cookie = await t.loginAs('checked@example.com');
    const m = await t.machineOf(cookie, pool.id);
    const launch = await t.api(cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen' });
    expect(launch.statusCode).toBe(409);
    expect(launch.json().error).toBe('pool_unavailable');
    expect(launch.body).not.toContain('denied');
    expect(launch.body).not.toContain(KEY);
  });

  it('a failed start: stored without the secrets and the token; the owner gets the general reason, the administrator the details', async () => {
    const res = await t.api(t.admin, 'POST', '/api/managed/pools', {
      name: 'Echo',
      providerId: 'echo',
      config: { endpoint: 'https://x', apiKey: KEY },
      agentEnv: [{ name: 'API_TOKEN', secret: true, value: ENV }],
    });
    const pool = res.json() as ManagedPoolView;
    const cookie = await t.loginAs('echo@example.com');
    const userId = await t.userId('echo@example.com');
    const m = await t.machineOf(cookie, pool.id);
    const err = (await t.hub.managed.ensureRunning(userId, m.id).catch((e: unknown) => e)) as { code: string; message: string };
    expect(err.code).toBe('machine_failed');
    expect(err.message).not.toContain('quota');
    const row = await t.hub.managed.machine(m.id);
    expect(row?.phase).toBe('failed');
    expect(row?.phase_reason).toBe('provider: quota exceeded for key ***, env ***, agent ***');
    expect((await t.machineOf(cookie, pool.id)).managed).toMatchObject({ phase: 'failed', failure: null });
    const admin = (await t.api(t.admin, 'GET', `/api/managed/pools/${pool.id}/machines`)).json().machines as ManagedPoolMachineView[];
    expect(admin.find(x => x.runnerId === m.id)?.failure).toBe('quota exceeded for key ***, env ***, agent ***');
  });
});

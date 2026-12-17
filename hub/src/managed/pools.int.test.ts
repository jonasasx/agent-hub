// compute-providers 3.4 (design D11, D13): the pools — administrator only (403 for a user), secrets never returned, an empty secret field keeps the stored
// value, 503 without the encryption key, 409 `pool_has_machines`, forbidden names of agent variables 400, `provider_missing`, settings and variables reach
// the provider at the start. Requirement: Площадка управляемых машин
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ManagedPoolView } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { MemoryProvider } from './fixtures/memoryProvider.js';

describe('managed pools (integration)', () => {
  let t: ManagedTestHub;
  const memory = new MemoryProvider();
  let user: string;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { providers: [memory] } });
    user = await t.loginAs('user@example.com');
  });
  afterAll(async () => {
    await t.close();
  });

  const body = (over: Record<string, unknown> = {}) => ({
    name: 'Team machines',
    providerId: 'memory',
    config: { endpoint: 'https://compute.example.com', size: 2, apiKey: 'sk-secret-1' },
    agentEnv: [
      { name: 'QWEN_OPENAI_BASE_URL', secret: false, value: 'https://llm.example.com/v1' },
      { name: 'QWEN_OPENAI_API_KEY', secret: true, value: 'llm-secret-1' },
    ],
    ...over,
  });

  it('a user gets 403 on every pool route; nothing is created', async () => {
    expect((await t.api(user, 'POST', '/api/managed/pools', body())).statusCode).toBe(403);
    expect((await t.api(user, 'GET', '/api/managed/pools')).statusCode).toBe(403);
    expect((await t.api(user, 'GET', '/api/managed/providers')).statusCode).toBe(403);
    expect((await t.api(user, 'POST', '/api/managed/pools/check', { providerId: 'memory', config: { endpoint: 'x' } })).statusCode).toBe(403);
    expect((await t.tdb.pool.query('SELECT count(*)::int AS n FROM managed_pools')).rows[0].n).toBe(0);
  });

  it('creates a pool after a check; the answer has no secret, the base has ciphertexts', async () => {
    const check = await t.api(t.admin, 'POST', '/api/managed/pools/check', { providerId: 'memory', config: body().config });
    expect(check.json()).toEqual({ ok: true, reason: null });
    const res = await t.api(t.admin, 'POST', '/api/managed/pools', body());
    expect(res.statusCode).toBe(201);
    const p = res.json() as ManagedPoolView;
    expect(p).toMatchObject({
      name: 'Team machines',
      providerId: 'memory',
      config: { endpoint: 'https://compute.example.com', size: 2 },
      secretsSet: ['apiKey'],
      agentEnv: [
        { name: 'QWEN_OPENAI_BASE_URL', secret: false, value: 'https://llm.example.com/v1', set: true },
        { name: 'QWEN_OPENAI_API_KEY', secret: true, set: true },
      ],
      accessGroups: [],
      sleepAfterMin: 120,
      diskRetentionDays: 30,
      status: 'ok',
      machineCount: 0,
    });
    expect(res.body).not.toContain('sk-secret-1');
    expect(res.body).not.toContain('llm-secret-1');
    const row = (await t.tdb.pool.query('SELECT config, agent_env, secrets_enc, agent_env_enc FROM managed_pools WHERE id = $1', [p.id])).rows[0];
    expect(JSON.stringify(row.config)).not.toContain('sk-secret-1');
    expect(JSON.stringify(row.agent_env)).not.toContain('llm-secret-1');
    expect(Buffer.isBuffer(row.secrets_enc) && !row.secrets_enc.includes('sk-secret-1')).toBe(true);
    expect(Buffer.isBuffer(row.agent_env_enc)).toBe(true);
    const list = await t.api(t.admin, 'GET', '/api/managed/pools');
    expect(list.body).not.toContain('secret-1');
  });

  it('a change with empty secret fields keeps them; the provider gets the stored values at the next start', async () => {
    const p = (await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools[0] as ManagedPoolView;
    const res = await t.api(t.admin, 'PATCH', `/api/managed/pools/${p.id}`, {
      config: { endpoint: 'https://compute2.example.com', apiKey: '' },
      agentEnv: [
        { name: 'QWEN_OPENAI_BASE_URL', secret: false, value: 'https://llm2.example.com/v1' },
        { name: 'QWEN_OPENAI_API_KEY', secret: true, value: '' },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ config: { endpoint: 'https://compute2.example.com' }, secretsSet: ['apiKey'] });
    // a machine starts with the settings and the variables, the secret ones decrypted, plus the hub's own variables
    const cookie = await t.loginAs('starter@example.com');
    const machine = await t.machineOf(cookie, p.id);
    const userId = await t.userId('starter@example.com');
    t.hub.managed.kick(userId, machine.id);
    const start = await (async () => {
      for (let i = 0; i < 100; i++) {
        const c = memory.calls.find(x => x.method === 'start' && x.machineId === machine.id);
        if (c) return c;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error('no start');
    })();
    expect(start.config).toEqual({ endpoint: 'https://compute2.example.com', apiKey: 'sk-secret-1' });
    expect(start.env).toMatchObject({
      QWEN_OPENAI_BASE_URL: 'https://llm2.example.com/v1',
      QWEN_OPENAI_API_KEY: 'llm-secret-1',
      AGENT_HUB_MANAGED: '1',
      AGENT_HUB_MANAGED_MACHINE_ID: machine.id,
      HUB_URL: 'wss://agents.test.example/ws/agent',
    });
    expect(start.env?.AGENT_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('refuses the names of the hub variables and unknown settings with 400', async () => {
    for (const name of ['AGENT_TOKEN', 'HUB_URL', 'AGENT_HUB_MANAGED', 'AGENT_HUB_X']) {
      const res = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: `P ${name}`, agentEnv: [{ name, secret: false, value: '1' }] }));
      expect({ name, status: res.statusCode, error: res.json().error }).toEqual({ name, status: 400, error: 'invalid_request' });
    }
    const bad = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: 'Bad', config: { endpoint: 'x', size: 99 } }));
    expect(bad.statusCode).toBe(400);
    const missing = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: 'Missing', config: { size: 1 } }));
    expect(missing.statusCode).toBe(400);
  });

  it('a failed check is saved as status error with its reason', async () => {
    memory.failCheck = 'the endpoint refused the key';
    const res = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: 'Broken' }));
    memory.failCheck = null;
    expect(res.json()).toMatchObject({ status: 'error', statusReason: 'the endpoint refused the key' });
    const check = await t.api(t.admin, 'POST', '/api/managed/pools/check', { id: res.json().id, providerId: 'memory', config: { endpoint: 'https://x' } });
    expect(check.json()).toEqual({ ok: true, reason: null });
  });

  it('a pool of a provider that is not loaded is provider_missing', async () => {
    await t.tdb.pool.query(`INSERT INTO managed_pools (name, provider_id) VALUES ('Old', 'gone')`);
    const pools = (await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools as ManagedPoolView[];
    expect(pools.find(p => p.name === 'Old')?.status).toBe('provider_missing');
  });

  it('deleting a pool with a machine is 409 pool_has_machines; a pool whose rows never started goes', async () => {
    const pools = (await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools as ManagedPoolView[];
    const used = pools.find(p => p.name === 'Team machines')!;
    const res = await t.api(t.admin, 'DELETE', `/api/managed/pools/${used.id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('pool_has_machines');
    expect((await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools.some((p: ManagedPoolView) => p.id === used.id)).toBe(true);
    const broken = pools.find(p => p.name === 'Broken')!;
    // the user saw it in the list: a row in phase absent that never started
    await t.machineOf(user, broken.id).catch(() => undefined);
    const del = await t.api(t.admin, 'DELETE', `/api/managed/pools/${broken.id}`);
    expect(del.statusCode).toBe(204);
    const left = (await t.tdb.pool.query(`SELECT count(*)::int AS n FROM runners WHERE name = $1`, [`managed:${broken.id}`])).rows[0].n;
    expect(left).toBe(0);
  });
});

describe('managed pools without the encryption key (integration)', () => {
  let t: ManagedTestHub;

  beforeAll(async () => {
    t = await startManagedHub({ env: { SUBSCRIPTION_TOKEN_KEY: '' }, managed: { providers: [new MemoryProvider()] } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('a pool with a secret field or a secret variable is 503 encryption_key_missing; without secrets it is saved', async () => {
    const secret = await t.api(t.admin, 'POST', '/api/managed/pools', { name: 'A', providerId: 'memory', config: { endpoint: 'https://x', apiKey: 'k' } });
    expect(secret.statusCode).toBe(503);
    expect(secret.json().error).toBe('encryption_key_missing');
    const env = await t.api(t.admin, 'POST', '/api/managed/pools', {
      name: 'B',
      providerId: 'memory',
      config: { endpoint: 'https://x' },
      agentEnv: [{ name: 'KEY', secret: true, value: 'v' }],
    });
    expect(env.statusCode).toBe(503);
    const plain = await t.api(t.admin, 'POST', '/api/managed/pools', { name: 'C', providerId: 'memory', config: { endpoint: 'https://x' } });
    expect(plain.statusCode).toBe(201);
    expect((await t.tdb.pool.query('SELECT count(*)::int AS n FROM managed_pools')).rows[0].n).toBe(1);
  });
});

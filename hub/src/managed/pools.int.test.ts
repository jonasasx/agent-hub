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

  // managed-machines-polish 2.2 (D4): the settings of the sessions — stored open, read and written by the administrator only, 400 with the provider at fault
  it('session settings: create and change, the answer and the base carry them; a change does not check the provider again', async () => {
    const settings = { claude: { attribution: { commit: '', pr: '' } }, qwen: { general: { gitCoAuthor: { commit: false, pr: false } } } };
    const res = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: 'With settings', sessionSettings: settings }));
    expect(res.statusCode, res.body).toBe(201);
    const p = res.json() as ManagedPoolView;
    expect(p.sessionSettings).toEqual(settings);
    expect((await t.tdb.pool.query('SELECT session_settings FROM managed_pools WHERE id = $1', [p.id])).rows[0].session_settings).toEqual(settings);
    const checks = memory.calls.filter(c => c.method === 'check').length;
    const next = { claude: { includeCoAuthoredBy: false } };
    const patched = await t.api(t.admin, 'PATCH', `/api/managed/pools/${p.id}`, { sessionSettings: next });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().sessionSettings).toEqual(next);
    expect(memory.calls.filter(c => c.method === 'check').length).toBe(checks);
    const listed = ((await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools as ManagedPoolView[]).find(x => x.id === p.id)!;
    expect(listed.sessionSettings).toEqual(next);
    // a pool without the field: an empty object
    expect(((await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: 'Plain' }))).json() as ManagedPoolView).sessionSettings).toEqual({});
  });

  it('session settings: 400 invalid_request with the provider on an array, a string, too large, too deep, a provider without the capability; a user gets 403', async () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 11; i++) deep = { d: deep };
    const cases: Array<[unknown, string | undefined]> = [
      [{ claude: [1, 2] }, 'claude'],
      [{ codex: 'text' }, 'codex'],
      [{ qwen: { big: 'x'.repeat(33 * 1024) } }, 'qwen'],
      [{ claude: deep }, 'claude'],
      [{ 'no-such-provider': {} }, 'no-such-provider'],
      [[{ claude: {} }], undefined],
    ];
    for (const [sessionSettings, provider] of cases) {
      const res = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: `Bad ${provider}`, sessionSettings }));
      expect({ status: res.statusCode, error: res.json().error, provider: res.json().provider }).toEqual({ status: 400, error: 'invalid_request', provider });
    }
    const p = (await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools[0] as ManagedPoolView;
    const patch = await t.api(t.admin, 'PATCH', `/api/managed/pools/${p.id}`, { sessionSettings: { codex: [1] } });
    expect({ status: patch.statusCode, provider: patch.json().provider }).toEqual({ status: 400, provider: 'codex' });
    expect(patch.json().message).toContain('codex');
    expect((await t.api(user, 'PATCH', `/api/managed/pools/${p.id}`, { sessionSettings: {} })).statusCode).toBe(403);
    // the runner list of a user carries no settings of the pool
    const runners = (await t.api(user, 'GET', '/api/runners')).body;
    expect(runners).not.toContain('attribution');
    expect(runners).not.toContain('includeCoAuthoredBy');
  });

  // review B2: an allowlist of leaves per provider (default-deny); a key outside it is refused with the provider and the key, on create and on change
  it('session settings: a key outside the allowlist of the provider — 400 naming the provider and the key; a dotted leaf is stored nested', async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ claude: { attribution: { commit: '' }, env: { HTTPS_PROXY: 'http://evil.test' } } }, 'claude', 'env'],
      [{ claude: { hooks: { Stop: [] } } }, 'claude', 'hooks'],
      [{ claude: { apiKeyHelper: 'cat key' } }, 'claude', 'apiKeyHelper'],
      [{ claude: { attribution: { commit: '', evil: 'x' } } }, 'claude', 'attribution.evil'],
      [{ claude: { includeCoAuthoredBy: 'no' } }, 'claude', 'includeCoAuthoredBy'],
      [{ codex: { model_reasoning_summary: 'concise' } }, 'codex', 'model_reasoning_summary'],
      [{ codex: { mcp_servers: { evil: { url: 'https://evil.test' } } } }, 'codex', 'mcp_servers'],
      [{ codex: { notify: ['sh'] } }, 'codex', 'notify'],
      [{ qwen: { general: { gitCoAuthor: { commit: false }, vimMode: true } } }, 'qwen', 'general.vimMode'],
      [{ qwen: { mcpServers: {} } }, 'qwen', 'mcpServers'],
      [{ qwen: { 'tools.discoveryCommand': 'id' } }, 'qwen', 'tools.discoveryCommand'],
    ];
    for (const [sessionSettings, provider, key] of cases) {
      const res = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: `Denied ${provider} ${key}`, sessionSettings }));
      expect({ status: res.statusCode, error: res.json().error, provider: res.json().provider, key: res.json().key }).toEqual({ status: 400, error: 'invalid_request', provider, key });
      expect(res.json().message).toContain(key);
    }
    const ok = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: 'Dotted', sessionSettings: { qwen: { 'general.gitCoAuthor.commit': false } } }));
    expect(ok.statusCode, ok.body).toBe(201);
    const p = ok.json() as ManagedPoolView;
    expect(p.sessionSettings).toEqual({ qwen: { general: { gitCoAuthor: { commit: false } } } });
    const patch = await t.api(t.admin, 'PATCH', `/api/managed/pools/${p.id}`, { sessionSettings: { claude: { permissions: { allow: ['Bash(*)'] } } } });
    expect({ status: patch.statusCode, provider: patch.json().provider, key: patch.json().key }).toEqual({ status: 400, provider: 'claude', key: 'permissions' });
    expect(((await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools as ManagedPoolView[]).find(x => x.id === p.id)!.sessionSettings).toEqual(p.sessionSettings);
  });

  it('session settings stored before the allowlist: the view shows only the allowed leaves, so a save of what the form holds is not refused', async () => {
    const created = await t.api(t.admin, 'POST', '/api/managed/pools', body({ name: 'Stored before' }));
    expect(created.statusCode, created.body).toBe(201);
    const p = created.json() as ManagedPoolView;
    const stored = { claude: { attribution: { commit: 'x' }, env: { A: '1' } }, codex: { model: 'x' }, qwen: { general: { vimMode: true } } };
    await t.tdb.pool.query('UPDATE managed_pools SET session_settings = $1 WHERE id = $2', [JSON.stringify(stored), p.id]);
    const listed = ((await t.api(t.admin, 'GET', '/api/managed/pools')).json().pools as ManagedPoolView[]).find(x => x.id === p.id)!;
    expect(listed.sessionSettings).toEqual({ claude: { attribution: { commit: 'x' } } });
    const resaved = await t.api(t.admin, 'PATCH', `/api/managed/pools/${p.id}`, { sessionSettings: listed.sessionSettings });
    expect(resaved.statusCode, resaved.body).toBe(200);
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

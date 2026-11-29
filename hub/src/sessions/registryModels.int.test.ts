// provider-unification 5.5: the models and the effort levels of a provider come from its record in the registry of an agent of 1.23+,
// before any session; an agent without a registry keeps the older sources (claude_models of its sessions, the hub's list).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVIDERS, providerHas, usesMachineLogin, type Provider } from '@agent-hub/shared';
import { autoReply, connectFakeAgent, PUBLIC_URL, startTestHub, type FakeAgent, type TestHub } from '../test/harness.js';

const models = [
  { value: 'model-a', displayName: 'Model A', efforts: ['low', 'high'] },
  // [] — the model has no levels; `model-c` leaves the field out: the provider does not say (how Codex reports its models)
  { value: 'model-b', displayName: 'Model B', efforts: [] },
  { value: 'model-c', displayName: 'Model C' },
];
const entry = (id: Provider) => ({ id, version: '1.0.0', login: 'ok', models, capabilities: { effort: true } });

describe('models from the provider registry (integration)', () => {
  let t: TestHub;
  let cookie: string;
  const agents: FakeAgent[] = [];
  const api = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    t.hub.app.inject({ method, url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const create = (runnerId: string, provider: Provider, extra: Record<string, unknown>) => api('POST', '/api/sessions', { runnerId, cwd: 'C:\\work', provider, prompt: 'x', ...extra });

  async function connect(runner: string, hello: Record<string, unknown>) {
    const token = await t.addRunner(runner, runner);
    const a = connectFakeAgent(t.wsBase, token, { hostname: runner, ...hello });
    agents.push(a);
    autoReply(a, type => (type === 'fs.stat' ? { exists: true, isDir: true } : type === 'session.start' || type === 'session.resume' ? { models: [] } : {}));
    await a.next('welcome');
  }

  beforeAll(async () => {
    t = await startTestHub({ sessions: { idleCheckMs: 0, initTimeoutMs: 1500 } });
    cookie = await t.login();
  }, 60_000);
  afterAll(async () => {
    for (const a of agents) a.ws.close();
    await t.close();
  });

  describe('a machine without a session', () => {
    beforeAll(async () => {
      await connect('reg', { protocol: '1.23', claude: { login: 'ok', version: '2.1.311' }, providerRegistry: PROVIDERS.map(entry) });
    });

    for (const id of PROVIDERS) {
      it(`${id}: GET /api/models gives the models of its record with their levels`, async () => {
        const list = (await api('GET', `/api/models?provider=${id}`)).json() as Array<{ value: string; efforts?: string[] }>;
        expect(list.map(m => m.value)).toEqual(['model-a', 'model-b', 'model-c']);
        expect(list[0]?.efforts).toEqual(['low', 'high']);
        expect(list[1]?.efforts).toEqual([]);
        expect(list[2]?.efforts).toBeUndefined();
      });

      // a provider without the capability `effort` refuses every level (its descriptor), the models do not matter
      it.skipIf(!providerHas(id, 'effort'))(`${id}: a level the model lists is accepted, one it lacks and a model without levels are refused with 400`, async () => {
        const ok = await create('reg', id, { model: 'model-a', effort: 'low' });
        expect(ok.statusCode, ok.body).toBe(201);
        expect((await create('reg', id, { model: 'model-a', effort: 'max' })).statusCode).toBe(400);
        expect((await create('reg', id, { model: 'model-b', effort: 'low' })).statusCode).toBe(400);
        // levels not known for the model: any known level goes, as it did before the registry carried models
        expect((await create('reg', id, { model: 'model-c', effort: 'low' })).statusCode).toBe(201);
      });
    }
  });

  describe('an unknown level in the record', () => {
    it('is dropped: the record stays valid and the known levels remain', async () => {
      await connect('soft', {
        protocol: '1.23',
        claude: { login: 'ok', version: '2.1.311' },
        providerRegistry: [{ ...entry(PROVIDERS.find(usesMachineLogin)!), models: [{ value: 'soft-model', displayName: 'S', efforts: ['high', 'turbo'] }] }],
      });
      const list = (await api('GET', '/api/models')).json() as Array<{ value: string; efforts?: string[] }>;
      expect(list.find(m => m.value === 'soft-model')?.efforts).toEqual(['high']);
    });
  });
});

describe('an agent without a registry (integration)', () => {
  let t: TestHub;
  let cookie: string;
  let agent: FakeAgent | undefined;
  const api = (url: string) => t.hub.app.inject({ method: 'GET', url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL } });

  beforeAll(async () => {
    t = await startTestHub();
    cookie = await t.login();
    const token = await t.addRunner('old', 'old');
    agent = connectFakeAgent(t.wsBase, token, { protocol: '1.22', claude: { login: 'ok', version: '2.1.311' } });
    await agent.next('welcome');
  }, 60_000);
  afterAll(async () => {
    agent?.ws.close();
    await t.close();
  });

  it("GET /api/models is the hub's default list of the machine-login provider, as before", async () => {
    const values = ((await api('/api/models')).json() as Array<{ value: string }>).map(m => m.value);
    expect(values).toEqual(['opus', 'sonnet', 'haiku']);
  });
});

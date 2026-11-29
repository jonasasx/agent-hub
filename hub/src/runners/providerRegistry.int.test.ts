// provider-unification 3.4: the hub stores the `providerRegistry` of an agent and shows every provider of the machine with the effective
// capabilities; an agent below 1.23 gets the capabilities of its protocol version (`legacyCapabilities`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MACHINE_LOGIN_PROVIDER, PROVIDERS, providerDescriptor, type RunnerView } from '@agent-hub/shared';
import { PUBLIC_URL, agentSend, connectFakeAgent, helloPayload, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';

const MACHINE = MACHINE_LOGIN_PROVIDER;
// a provider with a device-code sign-in: reported in `hello.providers` of agents below 1.23
const OTHER = PROVIDERS.find(id => providerDescriptor(id).login === 'device-code')!;

describe('provider registry of a runner (integration)', () => {
  let t: TestHub;
  let cookie: string;
  const agents: FakeAgent[] = [];
  const tokens = new Map<string, string>();
  const runner = async (id: string): Promise<RunnerView> =>
    ((await t.hub.app.inject({ method: 'GET', url: '/api/runners', cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL } })).json() as { runners: RunnerView[] }).runners.find(
      r => r.id === id,
    )!;
  // the hello goes raw (not through a schema), so an unknown provider and a broken entry reach the hub as an agent of the future sends them
  const connect = async (id: string, hello: Record<string, unknown>, registry?: unknown[]) => {
    const token = tokens.get(id) ?? (await t.addRunner(id, id));
    tokens.set(id, token);
    const a = connectFakeAgent(t.wsBase, token, false);
    agents.push(a);
    const payload = { ...helloPayload({ hostname: id, ...hello }), ...(registry ? { providerRegistry: registry } : {}) };
    a.ws.on('open', () => a.ws.send(JSON.stringify({ v: 1, id: `hello-${id}`, type: 'hello', ts: Date.now(), payload })));
    await a.next('welcome');
    return a;
  };

  beforeAll(async () => {
    t = await startTestHub({ sessions: { idleCheckMs: 0 } });
    cookie = await t.login();
  });
  afterAll(async () => {
    for (const a of agents) a.ws.close();
    await t.close();
  });

  const claude = {
    id: MACHINE,
    version: '2.1.311',
    login: 'ok',
    capabilities: { effort: true, contextUsage: 'breakdown', mcpRegistry: true, mcpActions: 'live', limits: 'probe-turn', subscriptions: true },
  };
  const other = {
    id: OTHER,
    version: '0.166.0',
    login: 'ok',
    account: { email: 'a@b.c', plan: 'pro' },
    capabilities: { contextUsage: 'summary', mcpRegistry: true, subscriptions: true, deviceLogin: true },
  };

  it('an agent of 1.23: both entries with the effective capabilities', async () => {
    await connect('new', { protocol: '1.23', claude: { login: 'ok', version: '2.1.311' }, providers: [{ id: OTHER, version: '0.166.0', login: 'ok' }] }, [claude, other]);
    const view = await runner('new');
    expect(view.providerRegistry).toEqual([
      { id: MACHINE, version: '2.1.311', login: 'ok', capabilities: claude.capabilities },
      { id: OTHER, version: '0.166.0', login: 'ok', account: other.account, capabilities: other.capabilities },
    ]);
    expect(view.claudeLogin).toBe('ok');
    expect(view.providers?.map(p => p.id)).toEqual([OTHER]);
  });

  it('the effective set is the descriptor ∩ the reported one', async () => {
    await connect('narrow', { protocol: '1.23' }, [{ ...claude, capabilities: { effort: true, teleport: true } }]);
    expect((await runner('narrow')).providerRegistry).toEqual([{ id: MACHINE, version: '2.1.311', login: 'ok', capabilities: { effort: true } }]);
  });

  it('an agent of 1.20 with claude and providers: Claude and the others with the capabilities of 1.20', async () => {
    await connect('old20', { protocol: '1.20', claudeCodeVersion: '2.1.300', claude: { login: 'ok', version: '2.1.300' }, providers: [{ id: OTHER, version: '0.166.0', login: 'missing' }] });
    expect((await runner('old20')).providerRegistry).toEqual([
      {
        id: MACHINE,
        version: '2.1.300',
        login: 'ok',
        capabilities: { contextUsage: 'breakdown', contextCompact: true, mcpRegistry: true, mcpActions: 'live', limits: 'probe-turn', subscriptions: true },
      },
      { id: OTHER, version: '0.166.0', login: 'missing', capabilities: { contextUsage: 'summary', mcpRegistry: true, limits: 'account-read', subscriptions: true, deviceLogin: true } },
    ]);
  });

  it('an agent of 1.22 has the effort of Claude, an agent of 1.20 has not', async () => {
    await connect('old22', { protocol: '1.22', claude: { login: 'ok', version: '2.1.300' } });
    expect((await runner('old22')).providerRegistry?.[0]?.capabilities.effort).toBe(true);
    expect((await runner('old20')).providerRegistry?.[0]?.capabilities.effort).toBeUndefined();
  });

  it('an agent without the claude field has no Claude entry', async () => {
    await connect('bare', { protocol: '1.12' });
    expect((await runner('bare')).providerRegistry).toEqual([]);
  });

  it('a registry without Claude, hello.claude known: Claude comes from the columns', async () => {
    await connect('noclaude', { protocol: '1.23', claudeCodeVersion: '2.1.311', claude: { login: 'rejected', version: '2.1.311' } }, [other]);
    const view = await runner('noclaude');
    expect(view.providerRegistry?.map(e => e.id)).toEqual([MACHINE, OTHER]);
    expect(view.providerRegistry?.[0]).toMatchObject({ login: 'rejected', version: '2.1.311' });
  });

  it('agent.status with providerRegistry updates it, one without leaves it', async () => {
    const a = await connect('status', { protocol: '1.23' }, [claude]);
    agentSend(a, 'agent.status', { providerRegistry: [{ ...claude, login: 'rejected' }, other] });
    await waitFor(async () => (await runner('status')).providerRegistry?.length === 2);
    expect((await runner('status')).providerRegistry?.[0]?.login).toBe('rejected');
    agentSend(a, 'agent.status', { claude: { login: 'ok', version: '2.1.311' } });
    await waitFor(async () => (await runner('status')).claudeLogin === 'ok');
    expect((await runner('status')).providerRegistry).toHaveLength(2);
    expect((await runner('status')).providerRegistry?.[0]?.login).toBe('rejected');
  });

  it('a hello without the field clears a stored registry (an agent that went back)', async () => {
    const a = await connect('back', { protocol: '1.23', claude: { login: 'ok', version: '2.1.311' } }, [claude, other]);
    expect((await runner('back')).providerRegistry).toHaveLength(2);
    a.ws.close();
    await a.closed;
    await connect('back', { protocol: '1.20', claude: { login: 'ok', version: '2.1.300' } });
    await waitFor(async () => (await runner('back')).providerRegistry?.length === 1);
    expect((await runner('back')).providerRegistry?.[0]?.capabilities.effort).toBeUndefined();
  });

  it('an unknown provider in the registry does not break the connection and is absent from the view', async () => {
    await connect('future', { protocol: '1.23' }, [claude, { id: 'future', version: '1', login: 'ok', capabilities: { effort: true } }, { broken: true }, other]);
    const view = await runner('future');
    expect(view.providerRegistry?.map(e => e.id)).toEqual([MACHINE, OTHER]);
    expect(view.online).toBe(true);
  });
});

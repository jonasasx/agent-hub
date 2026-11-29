// provider-unification 4.1, 4.2: the hub follows the capabilities and the kind of sign-in of a provider, not its name. Every
// test runs over PROVIDERS and takes the expectation from the descriptor, so a new provider is covered without a new test.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MACHINE_LOGIN_PROVIDER, PROVIDERS, providerDescriptor, providerHas, usesMachineLogin, type Provider, type SessionView } from '@agent-hub/shared';
import { PUBLIC_URL, agentSend, autoReply, connectFakeAgent, helloPayload, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';
import { providerOfRelPath, providerOfTranscript } from '../replication/ingest.js';
import { SubscriptionService } from '../subscriptions/service.js';

const VAULT = 'C:\\Users\\alice\\vault';
const KEY = randomBytes(32).toString('base64');
const CODEX_AUTH = JSON.stringify({ last_refresh: '2026-10-31T11:00:00Z', n: 1, tokens: { account_id: 'acc-1111' } });
const ALL_CAPABILITIES = { effort: true, contextUsage: 'breakdown', mcpRegistry: true, mcpActions: 'live', limits: 'probe-turn', subscriptions: true, deviceLogin: true };

describe('provider capabilities (integration)', () => {
  let t: TestHub;
  let cookie: string;
  let userId: string;
  const agents: FakeAgent[] = [];
  const got: Array<{ runner: string; type: string; payload: Record<string, unknown> }> = [];
  const api = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    t.hub.app.inject({ method, url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const lastCmd = (runner: string, type: string, sessionId?: string) =>
    [...got].reverse().find(m => m.runner === runner && m.type === type && (!sessionId || m.payload.sessionId === sessionId))?.payload;

  /** An agent of protocol 1.23 that reports `entries` as its providerRegistry; `claude` is the hello.claude of the machine-login provider. */
  async function connect(runner: string, entries: unknown[], claude?: { login: string; version: string }) {
    const token = await t.addRunner(runner, runner);
    const a = connectFakeAgent(t.wsBase, token, false);
    agents.push(a);
    a.ws.on('message', d => got.push({ runner, ...(JSON.parse(d.toString()) as { type: string; payload: Record<string, unknown> }) }));
    autoReply(a, (type, p) => {
      if (type === 'fs.stat') return { exists: true, isDir: true };
      if (type === 'session.start' || type === 'session.resume') return { models: [] };
      if (type === 'session.stop') agentSend(a, 'session.exited', { sessionId: p.sessionId, code: 0, reason: 'stopped' });
      return {};
    });
    const payload = { ...helloPayload({ hostname: runner, protocol: '1.23', ...(claude ? { claude } : {}) }), providerRegistry: entries };
    a.ws.on('open', () => a.ws.send(JSON.stringify({ v: 1, id: `hello-${runner}`, type: 'hello', ts: Date.now(), payload })));
    await a.next('welcome');
    return a;
  }
  const entry = (id: Provider, login: string, capabilities: Record<string, unknown>) => ({
    id,
    version: '1.0.0',
    login,
    ...(usesMachineLogin(id) ? {} : { models: [{ value: 'm1', displayName: 'M1' }] }),
    capabilities,
  });
  const registry = (login: string, capabilities: Record<string, unknown>) => PROVIDERS.map(id => entry(id, login, capabilities));
  const create = (runnerId: string, provider: Provider, extra: Record<string, unknown> = {}) => api('POST', '/api/sessions', { runnerId, cwd: VAULT, model: 'm1', prompt: 'x', provider, ...extra });

  beforeAll(async () => {
    t = await startTestHub({ env: { SUBSCRIPTION_TOKEN_KEY: KEY }, sessions: { idleCheckMs: 0, initTimeoutMs: 1500 } });
    cookie = await t.login();
    userId = ((await api('GET', '/api/me')).json() as { user: { id: string } }).user.id;
    await connect('cap-all', registry('ok', ALL_CAPABILITIES), { login: 'ok', version: '2.1.311' });
    await connect('cap-none', registry('ok', {}), { login: 'ok', version: '2.1.311' });
    await connect('login-missing', registry('missing', ALL_CAPABILITIES), { login: 'missing', version: '2.1.311' });
    // the machine-login provider is not on the list and has no `claude` in hello: the machine has no record of it at all
    await connect(
      'no-machine-login',
      registry('ok', ALL_CAPABILITIES).filter(e => !usesMachineLogin(e.id)),
    );
  }, 60_000);
  afterAll(async () => {
    for (const a of agents) a.ws.close();
    await t.close();
  });

  describe('effort (session-effort D5)', () => {
    for (const id of PROVIDERS) {
      const has = providerHas(id, 'effort');
      it(`${id}: a level is ${has ? 'accepted and sent' : 'refused with 400 effort_invalid'} when the descriptor ${has ? 'has' : 'lacks'} the capability`, async () => {
        const r = await create('cap-all', id, { effort: 'low' });
        if (!has) {
          expect(r.statusCode).toBe(400);
          expect(r.json()).toMatchObject({ error: 'effort_invalid' });
          return;
        }
        expect(r.statusCode, r.body).toBe(201);
        const s = r.json() as SessionView;
        await waitFor(() => lastCmd('cap-all', 'session.start', s.id));
        expect(lastCmd('cap-all', 'session.start', s.id)).toMatchObject({ effort: 'low' });
      });

      it(`${id}: the machine that reports no effort refuses the level (the agent is not older than the capability)`, async () => {
        const r = await create('cap-none', id, { effort: 'low' });
        expect(r.statusCode).toBe(400);
        expect(r.json()).toMatchObject({ error: 'effort_invalid' });
      });

      it(`${id}: a session without a level starts without one`, async () => {
        const r = await create('cap-all', id);
        expect(r.statusCode, r.body).toBe(201);
        const s = r.json() as SessionView;
        await waitFor(() => lastCmd('cap-all', 'session.start', s.id));
        expect(lastCmd('cap-all', 'session.start', s.id)).not.toHaveProperty('effort');
      });
    }
  });

  describe('subscriptions (provider-parity, provider-unification D7)', () => {
    let subs: SubscriptionService;
    const subOf: Partial<Record<Provider, string>> = {};
    beforeAll(async () => {
      subs = new SubscriptionService({ db: t.tdb.db, ui: { broadcast: () => undefined } as never, log: { info: () => undefined, warn: () => undefined } as never, key: KEY, connectorsHint: false });
      const claude = await api('POST', '/api/subscriptions', { name: 'machine-login sub', token: `sk-ant-oat01-${randomBytes(30).toString('hex')}ABCD` });
      expect(claude.statusCode, claude.body).toBe(201);
      subOf[MACHINE_LOGIN_PROVIDER] = (claude.json() as { id: string }).id;
      for (const id of PROVIDERS)
        if (providerDescriptor(id).login === 'device-code' && providerHas(id, 'subscriptions')) subOf[id] = (await subs.createFromLogin(userId, `device ${id}`, CODEX_AUTH)).id;
    });

    for (const id of PROVIDERS) {
      const has = providerHas(id, 'subscriptions');
      it(`${id}: switching to a subscription is ${has ? 'taken' : 'refused with 422 subscription_unavailable'}`, async () => {
        const r = await create('cap-all', id);
        expect(r.statusCode, r.body).toBe(201);
        const s = r.json() as SessionView;
        await waitFor(() => lastCmd('cap-all', 'session.start', s.id));
        agentSend(agents[0]!, 'session.exited', { sessionId: s.id, code: 0, reason: 'stopped' });
        await waitFor(async () => !((await api('GET', `/api/sessions/${s.id}`)).json() as SessionView).processAlive);
        const subscriptionId = subOf[id] ?? subOf[MACHINE_LOGIN_PROVIDER]!;
        const sw = await api('POST', `/api/sessions/${s.id}/subscription`, { subscriptionId });
        if (has) {
          expect(sw.statusCode, sw.body).toBe(202);
        } else {
          expect(sw.statusCode).toBe(422);
          expect(sw.json()).toMatchObject({ error: 'subscription_unavailable' });
        }
      });

      it(`${id}: a subscription in the launch request is ${has ? 'sent to the agent' : 'not sent'}`, async () => {
        const r = await create('cap-all', id, { subscriptionId: subOf[id] ?? subOf[MACHINE_LOGIN_PROVIDER] });
        if (!has) {
          // the registry belongs to a provider that has the capability; the others start with the sign-in of the machine
          expect(r.statusCode, r.body).toBe(201);
          const s = r.json() as SessionView;
          await waitFor(() => lastCmd('cap-all', 'session.start', s.id));
          expect(lastCmd('cap-all', 'session.start', s.id)).not.toHaveProperty('subscription');
          return;
        }
        expect(r.statusCode, r.body).toBe(201);
        const s = r.json() as SessionView;
        await waitFor(() => lastCmd('cap-all', 'session.start', s.id));
        const cmd = lastCmd('cap-all', 'session.start', s.id) as { subscription?: { id: string; provider?: string } };
        expect(cmd.subscription?.id).toBe(subOf[id] ?? subOf[MACHINE_LOGIN_PROVIDER]);
        // the machine-login provider's cred stays as before 1.11, the others name their provider
        expect(cmd.subscription?.provider).toBe(usesMachineLogin(id) ? undefined : id);
      });
    }
  });

  describe('readiness by the kind of sign-in (agent-providers D3, qwen-provider D2)', () => {
    for (const id of PROVIDERS) {
      const kind = providerDescriptor(id).login;
      it(`${id} (${kind}): a machine where it is not signed in ${kind === 'machine-login' ? 'does not block the launch' : 'refuses with 422 provider_login_required'}`, async () => {
        const r = await create('login-missing', id, { subscriptionId: null });
        if (kind === 'machine-login') {
          expect(r.statusCode, r.body).toBe(201);
          return;
        }
        expect(r.statusCode).toBe(422);
        expect(r.json()).toMatchObject({ error: 'provider_login_required' });
        // an endpoint says it is the endpoint that does not answer; a device-code provider asks for a sign-in or a subscription
        if (kind === 'endpoint') expect((r.json() as { message: string }).message).toContain('agent.env');
      });

      it(`${id} (${kind}): signed in launches`, async () => {
        const r = await create('cap-all', id, { subscriptionId: null });
        expect(r.statusCode, r.body).toBe(201);
      });

      if (kind === 'machine-login') {
        it(`${id} (${kind}): a machine without a record of it still launches`, async () => {
          const r = await create('no-machine-login', id, { subscriptionId: null });
          expect(r.statusCode, r.body).toBe(201);
        });
      }
    }

    it('a provider that is on no machine is unavailable', async () => {
      const token = await t.addRunner('bare', 'bare');
      const a = connectFakeAgent(t.wsBase, token, { protocol: '1.23', providerRegistry: [] });
      agents.push(a);
      autoReply(a, type => (type === 'fs.stat' ? { exists: true, isDir: true } : {}));
      await a.next('welcome');
      for (const id of PROVIDERS.filter(p => !usesMachineLogin(p))) {
        const r = await create('bare', id, { subscriptionId: null });
        expect(r.statusCode).toBe(422);
        expect(r.json()).toMatchObject({ error: 'provider_unavailable' });
      }
    });
  });

  describe('the provider of a replicated transcript (provider-unification D8)', () => {
    it('the mark of the mirror wins over its folder', () => {
      for (const id of PROVIDERS) {
        for (const other of PROVIDERS) {
          const header = { type: 'system', subtype: 'agent_provider', provider: id };
          expect(providerOfTranscript(`agent-hub-${other}/x.jsonl`, [header])).toBe(id);
        }
      }
    });

    it('without a mark the folder agent-hub-<id> names any provider of the registry', () => {
      for (const id of PROVIDERS) {
        expect(providerOfRelPath(`agent-hub-${id}/x.jsonl`)).toBe(id);
        expect(providerOfRelPath(`agent-hub-${id}\\x.jsonl`)).toBe(id);
        expect(providerOfTranscript(`agent-hub-${id}/x.jsonl`, [{ type: 'user' }])).toBe(id);
      }
    });

    it('without a mark and without such a folder: the machine-login provider', () => {
      expect(providerOfRelPath('C--Users-alice-vault/x.jsonl')).toBe(MACHINE_LOGIN_PROVIDER);
      expect(providerOfRelPath('agent-hub-unknown/x.jsonl')).toBe(MACHINE_LOGIN_PROVIDER);
      expect(providerOfTranscript('C--Users-alice-vault/x.jsonl', [{ type: 'user' }])).toBe(MACHINE_LOGIN_PROVIDER);
      // a mark with a name that is not a provider of this hub is no mark
      expect(providerOfTranscript('C--Users-alice-vault/x.jsonl', [{ type: 'system', subtype: 'agent_provider', provider: 'nobody' }])).toBe(MACHINE_LOGIN_PROVIDER);
    });

    for (const id of PROVIDERS) {
      it(`${id}: a session first seen by replication gets the provider of the mark, in a folder of another provider`, async () => {
        const folder = PROVIDERS.find(p => p !== id)!;
        const sid = randomUUID();
        const rel = `agent-hub-${folder}/${sid}.jsonl`;
        const line = JSON.stringify({ type: 'system', subtype: 'agent_provider', provider: id, threadId: 't', cwd: VAULT, sessionId: sid, uuid: randomUUID(), timestamp: new Date().toISOString() });
        agentSend(agents[0]!, 'repl.chunk', { relPath: rel, kind: 'main', sessionId: sid, generation: 0, fromLine: 0, fromByte: 0, lines: [line], endByte: line.length + 1 });
        await waitFor(() => got.some(m => m.type === 'repl.ack' && m.payload.relPath === rel));
        const row = await t.tdb.db.selectFrom('sessions').select(['provider']).where('provider_session_id', '=', sid).executeTakeFirst();
        expect(row?.provider).toBe(id);
      });
    }
  });
});

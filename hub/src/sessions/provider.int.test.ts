// provider-unification 5.7 (AGENTS.md, «равенство провайдеров», п. 7): the scenarios of a session that the hub promises for every
// provider, run over PROVIDERS against scripted agents of protocol 1.23 — a session records its provider, the refusals by the kind of
// sign-in (providerLaunchBlock), resume and a full copy carry the provider, the provider of a replicated transcript, a child session of
// a given provider on another machine. The expectation comes from the descriptor, never from the name. The vendors' own mechanics stay
// in providers.int.test.ts (the device-code sign-in, the fields of protocol 1.10) and qwen.int.test.ts (the endpoint).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MACHINE_LOGIN_PROVIDER,
  PROVIDERS,
  envelope,
  parsePeerMessage,
  providerHas,
  providerLaunchBlock,
  usesMachineLogin,
  type Provider,
  type ProviderBlock,
  type SessionView,
} from '@agent-hub/shared';
import { PUBLIC_URL, agentSend, autoReply, connectFakeAgent, helloPayload, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';
import { providerOfRelPath } from '../replication/ingest.js';

const VAULT = 'C:\\Users\\alice\\vault';
const MODEL = 'm1';
/** The model the machine of a child session reports: not the hub's default list of any provider, so the child's model shows where it came from. */
const CHILD_MODEL = 'm2-of-the-machine';

/** The provider field of a start/resume/fork command: the machine-login provider's command has none (as before 1.10), the agent reads its absence as that provider. */
const wire = (id: Provider): Provider | undefined => (usesMachineLogin(id) ? undefined : id);

/** The answer of the hub to a launch the shared rule blocks (assertProviderReady). */
const refusal = (block: ProviderBlock | null): string | null => (block === null ? null : block === 'unavailable' ? 'provider_unavailable' : 'provider_login_required');

interface Cmd {
  runner: string;
  type: string;
  payload: Record<string, unknown>;
}

describe('provider scenarios (integration, every provider)', () => {
  let t: TestHub;
  let cookie: string;
  const agents = new Map<string, FakeAgent>();
  const got: Cmd[] = [];
  const api = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    t.hub.app.inject({ method, url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const lastCmd = (runner: string, type: string, sessionId?: string) =>
    [...got].reverse().find(m => m.runner === runner && m.type === type && (!sessionId || m.payload.sessionId === sessionId))?.payload;
  const row = async (id: string) => (await t.tdb.pool.query(`SELECT * FROM sessions WHERE id = $1`, [id])).rows[0] as Record<string, unknown>;

  const entry = (id: Provider, login: string, models: Array<{ value: string; displayName: string }>) => ({ id, version: '1.0.0', login, models, capabilities: {} });
  const registry = (login: string, models = [{ value: MODEL, displayName: 'M1' }]) => PROVIDERS.map(id => entry(id, login, models));

  /** An agent of protocol 1.23 that reports `entries` as its providerRegistry (and the same sign-in in hello.claude of the machine-login provider). */
  async function connect(runner: string, entries: unknown[], machineLogin?: string) {
    const token = await t.addRunner(runner, runner.toUpperCase());
    const a = connectFakeAgent(t.wsBase, token, false);
    agents.set(runner, a);
    a.ws.on('message', d => {
      const m = JSON.parse(d.toString()) as { type: string; id?: string; payload: Record<string, unknown> };
      if (m.id && m.type !== 'peers.reply') got.push({ runner, type: m.type, payload: m.payload });
    });
    autoReply(a, type => {
      if (type === 'fs.stat') return { exists: true, isDir: true };
      if (type === 'session.start' || type === 'session.resume') return { models: [] };
      if (type === 'session.fork') return { newSessionId: randomUUID() };
      return {};
    });
    const payload = { ...helloPayload({ hostname: `${runner}-host`, protocol: '1.23', ...(machineLogin ? { claude: { login: machineLogin, version: '2.1.311' } } : {}) }), providerRegistry: entries };
    a.ws.on('open', () => a.ws.send(JSON.stringify({ v: 1, id: `hello-${runner}`, type: 'hello', ts: Date.now(), payload })));
    await a.next('welcome');
    return a;
  }

  beforeAll(async () => {
    t = await startTestHub({ sessions: { idleCheckMs: 0, initTimeoutMs: 3000 }, peers: { pairLimit: 100, senderLimit: 100 } });
    cookie = await t.login();
    await connect('ready', registry('ok'), 'ok');
    await connect('child', registry('ok', [{ value: CHILD_MODEL, displayName: 'M2' }]), 'ok');
    // no record of any provider: neither the registry nor hello.claude
    await connect('absent', []);
    await connect('signed-out', registry('rejected'), 'rejected');
  }, 120_000);
  afterAll(async () => {
    for (const a of agents.values()) a.ws.close();
    await t.close();
  });

  const create = (runnerId: string, provider: Provider, extra: Record<string, unknown> = {}) =>
    api('POST', '/api/sessions', { runnerId, cwd: VAULT, model: MODEL, prompt: 'привет', provider, ...extra });
  const started = async (provider: Provider, prompt = 'привет') => {
    const r = await create('ready', provider, { prompt });
    expect(r.statusCode, r.body).toBe(201);
    const s = r.json() as SessionView;
    await waitFor(() => lastCmd('ready', 'session.start', s.id));
    return s;
  };

  for (const id of PROVIDERS) {
    describe(id, () => {
      it('a session records its provider: the view, the row and the start command; no subscription unless it is one', async () => {
        // a provider without subscriptions ignores one in the request; one that has them starts on the machine's sign-in without one
        const r = await create('ready', id, { subscriptionId: providerHas(id, 'subscriptions') ? null : randomUUID() });
        expect(r.statusCode, r.body).toBe(201);
        const s = r.json() as SessionView;
        expect(s.provider).toBe(id);
        expect((await row(s.id)).provider).toBe(id);
        const cmd = await waitFor(() => lastCmd('ready', 'session.start', s.id));
        expect(cmd).toMatchObject({ model: MODEL, prompt: 'привет' });
        expect(cmd.provider).toBe(wire(id));
        expect(cmd).not.toHaveProperty('subscription');
      });

      const absent = providerLaunchBlock(id, undefined);
      it(`a machine without a record of it: ${refusal(absent) ?? 'launches'}`, async () => {
        const r = await create('absent', id, { subscriptionId: null });
        if (!refusal(absent)) return expect(r.statusCode, r.body).toBe(201);
        expect(r.statusCode).toBe(422);
        expect(r.json()).toMatchObject({ error: refusal(absent) });
      });

      const signedOut = providerLaunchBlock(id, { login: 'rejected' });
      it(`a machine where it is not signed in: ${refusal(signedOut) ?? 'launches'}`, async () => {
        const r = await create('signed-out', id, { subscriptionId: null });
        if (!refusal(signedOut)) return expect(r.statusCode, r.body).toBe(201);
        expect(r.statusCode).toBe(422);
        expect(r.json()).toMatchObject({ error: refusal(signedOut) });
      });

      it('resume carries the provider in session.resume', async () => {
        const s = await started(id, 'первое');
        agentSend(agents.get('ready')!, 'session.exited', { sessionId: s.id, code: 0, reason: 'stopped' });
        await waitFor(async () => !((await api('GET', `/api/sessions/${s.id}`)).json() as SessionView).processAlive);
        const before = got.length;
        expect((await api('POST', `/api/sessions/${s.id}/messages`, { text: 'второе', clientUuid: randomUUID() })).statusCode).toBe(202);
        const cmd = await waitFor(() => lastCmd('ready', 'session.resume', s.id));
        expect(cmd).toMatchObject({ prompt: 'второе' });
        expect(cmd.provider).toBe(wire(id));
        // the transcript is on the machine (fs.stat says so): nothing is restored from the hub's copy
        expect(got.slice(before).some(m => m.type === 'file.restore')).toBe(false);
      });

      it('a full copy keeps the provider and sends it in session.fork', async () => {
        const s = await started(id, 'для копии');
        const before = got.length;
        const r = await api('POST', `/api/sessions/${s.id}/fork`, { mode: 'copy' });
        expect(r.statusCode, r.body).toBe(201);
        const copy = r.json() as SessionView;
        expect(copy.provider).toBe(id);
        expect((await row(copy.id)).provider).toBe(id);
        const fork = got.slice(before).find(m => m.type === 'session.fork')!.payload;
        expect(fork).toMatchObject({ sourceSessionId: (await row(s.id)).provider_session_id });
        expect(fork.provider).toBe(wire(id));
      });

      it('a transcript seen first by replication: the mark of the mirror, else the folder agent-hub-<id>', async () => {
        expect(providerOfRelPath(`agent-hub-${id}/x.jsonl`)).toBe(id);
        expect(providerOfRelPath(`agent-hub-${id}\\x.jsonl`)).toBe(id);
        const replicate = async (rel: string, sid: string, line: Record<string, unknown>) => {
          const text = JSON.stringify(line);
          agentSend(agents.get('ready')!, 'repl.chunk', { relPath: rel, kind: 'main', sessionId: sid, generation: 0, fromLine: 0, fromByte: 0, lines: [text], endByte: text.length + 1 });
          await waitFor(() => agents.get('ready')!.messages.some(m => m.type === 'repl.ack' && (m.payload as { relPath?: string }).relPath === rel));
          return (await t.tdb.db.selectFrom('sessions').select(['provider']).where('provider_session_id', '=', sid).executeTakeFirst())?.provider;
        };
        const meta = (sid: string) => ({ cwd: VAULT, sessionId: sid, uuid: randomUUID(), timestamp: new Date().toISOString() });
        const marked = randomUUID();
        expect(await replicate(`agent-hub-${id}/${marked}.jsonl`, marked, { type: 'system', subtype: 'agent_provider', provider: id, threadId: 't', ...meta(marked) })).toBe(id);
        const unmarked = randomUUID();
        expect(await replicate(`agent-hub-${id}/${unmarked}.jsonl`, unmarked, { type: 'user', message: { role: 'user', content: 'привет' }, ...meta(unmarked) })).toBe(id);
      });

      it('a child session of this provider on another machine: started there, its report goes to the parent', async () => {
        // the parent is of another provider, so the child's model is the default of its provider on its machine
        const parentProvider = PROVIDERS.find(p => p !== id)!;
        const parent = await started(parentProvider, 'hi');
        const parentSid = (await row(parent.id)).provider_session_id as string;
        agentSend(agents.get('ready')!, 'session.result', { sessionId: parentSid, subtype: 'success', isError: false, durationMs: 1, costUsd: 0 });
        await waitFor(async () => (await row(parent.id)).status === 'waiting');
        const a = agents.get('ready')!;
        const reqId = randomUUID();
        a.ws.send(JSON.stringify(envelope('peers.request', { sessionId: parentSid, op: 'spawn', task: 'посчитай строки', provider: id, machine: 'CHILD' }, { id: reqId })));
        const m = await waitFor(() => a.messages.find(x => x.type === 'peers.reply' && (x as unknown as { re?: string }).re === reqId), 10_000);
        const reply = m.payload as unknown as { ok: boolean; result?: { sessionId: string; provider: string; model: string | null; machine: string } };
        expect(reply.ok, JSON.stringify(reply)).toBe(true);
        expect(reply.result).toMatchObject({ provider: id, machine: 'CHILD', model: CHILD_MODEL });
        const childId = reply.result!.sessionId;
        const childSid = (await row(childId)).provider_session_id as string;
        const start = await waitFor(() => lastCmd('child', 'session.start', childSid));
        expect(start.provider).toBe(wire(id));
        expect(start).not.toHaveProperty('subscription');
        expect((await row(childId)).provider).toBe(id);
        agentSend(agents.get('child')!, 'session.result', { sessionId: childSid, subtype: 'success', isError: false, durationMs: 1, costUsd: 0, resultText: 'Строк: 42' });
        const report = await waitFor(() =>
          got
            .filter(c => c.runner === 'ready' && c.type === 'session.send' && c.payload.sessionId === parentSid)
            .map(c => parsePeerMessage(c.payload.text as string))
            .find(x => x && x.envelope.kind === 'report' && x.envelope.from === childId),
        );
        expect(report!.text).toBe('Строк: 42');
      });
    });
  }

  // provider-unification 8.3: the database no longer lists providers (migration 064), the registry of the application does
  it('a provider the registry does not know is refused with 400 and nothing is written', async () => {
    const count = async () => (await t.tdb.pool.query(`SELECT count(*)::int AS n FROM sessions`)).rows[0].n as number;
    const before = await count();
    const r = await api('POST', '/api/sessions', { runnerId: 'ready', cwd: VAULT, model: MODEL, prompt: 'привет', provider: 'newvendor' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('invalid_request');
    expect(await count()).toBe(before);
  });

  it('a transcript without a mark and outside agent-hub-<id>: the machine-login provider (Claude Code writes its own)', () => {
    expect(providerOfRelPath('C--Users-alice-vault/x.jsonl')).toBe(MACHINE_LOGIN_PROVIDER);
  });
});

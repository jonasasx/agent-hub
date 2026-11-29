// provider-unification 9.1: the effort of a Codex session goes by the capability and the levels of the model the machine reported
// (the providerRegistry of the hello, protocol 1.23), not by the name of the provider: a level of the model is taken, any other is 400, a model without levels refuses effort.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { autoReply, connectFakeAgent, helloPayload, PUBLIC_URL, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';

const CODEX = {
  id: 'codex',
  version: '0.166.0',
  login: 'ok',
  account: { email: 'ivan@example.com', plan: 'pro' },
  models: [
    { value: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', efforts: ['low', 'medium', 'high', 'ultra'] },
    { value: 'gpt-plain', displayName: 'GPT Plain', efforts: [] },
  ],
};

describe('Codex session effort (integration)', () => {
  let t: TestHub;
  let cookie: string;
  let agent: FakeAgent;
  const commands: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const api = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
    t.hub.app.inject({ method, url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const last = (type: string) => [...commands].reverse().find(c => c.type === type)?.payload;
  const launch = (extra: Record<string, unknown> = {}) => api('POST', '/api/sessions', { runnerId: 'hp', cwd: 'C:\\work', provider: 'codex', prompt: 'hi', model: 'gpt-6.1-sol', ...extra });

  beforeAll(async () => {
    t = await startTestHub({ sessions: { idleCheckMs: 0, initTimeoutMs: 1500 } });
    const token = await t.addRunner('hp', 'HP');
    cookie = await t.login();
    agent = connectFakeAgent(t.wsBase, token, false);
    agent.ws.on('message', d => commands.push(JSON.parse(d.toString()) as { type: string; payload: Record<string, unknown> }));
    autoReply(agent, (type, p) => {
      if (type === 'fs.stat') return { exists: true, isDir: true };
      return type === 'session.start' || type === 'session.resume' ? { models: p.provider === 'codex' ? CODEX.models : [] } : {};
    });
    const payload = { ...helloPayload({ protocol: '1.23' }), providerRegistry: [{ ...CODEX, capabilities: { effort: true } }] };
    agent.ws.on('open', () => agent.ws.send(JSON.stringify({ v: 1, id: 'hello-hp', type: 'hello', ts: Date.now(), payload })));
    await agent.next('welcome');
  });
  afterAll(async () => {
    agent?.ws.close();
    await t.close();
  });

  it('a level of the model is taken at the start and sent in session.start, including one the protocol added for Codex (ultra)', async () => {
    const r = await launch({ effort: 'ultra' });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ effort: 'ultra' });
    const start = await waitFor(() => commands.find(c => c.type === 'session.start' && c.payload.effort === 'ultra'));
    expect(start.payload).toMatchObject({ provider: 'codex', effort: 'ultra' });
  });

  it('a level the model does not have, or a model without levels → 400, no session', async () => {
    expect((await launch({ effort: 'max' })).statusCode).toBe(400);
    expect((await launch({ model: 'gpt-plain', effort: 'low' })).statusCode).toBe(400);
  });

  it('PATCH effort on a live session reaches Codex as session.set_effort; null goes back to the default; a level the model lacks → 400', async () => {
    const s = await launch();
    expect(s.statusCode, s.body).toBe(201);
    const id = s.json<{ id: string }>().id;
    await waitFor(() => last('session.start'));
    const r = await api('PATCH', `/api/sessions/${id}`, { effort: 'low' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ effort: 'low' });
    expect(last('session.set_effort')).toEqual({ sessionId: id, effort: 'low' });
    expect((await api('PATCH', `/api/sessions/${id}`, { effort: null })).json()).toMatchObject({ effort: null });
    expect(last('session.set_effort')).toEqual({ sessionId: id, effort: null });
    expect((await api('PATCH', `/api/sessions/${id}`, { effort: 'max' })).statusCode).toBe(400);
  });
});

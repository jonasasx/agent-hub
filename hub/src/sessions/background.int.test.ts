// change background-foreground-command: POST /api/sessions/:id/background — a Claude session on an agent 1.23 gets
// session.background and the answer says whether anything moved; Codex and Qwen sessions and an agent older than 1.24 get
// 409 not_supported and no command; an idle session — 409 not_running; the turn's status stays as it was (no note, no interrupt).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { autoReply, connectFakeAgent, PUBLIC_URL, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';

const CODEX_OK = { id: 'codex', version: '0.166.0', login: 'ok', models: [{ value: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol' }] };
const QWEN_OK = { id: 'qwen', version: '0.27.4', login: 'ok', models: [{ value: 'qwen3.8-flash-next', displayName: 'qwen3.8-flash-next' }] };

describe('move a running command to the background (integration)', () => {
  let t: TestHub;
  let cookie: string;
  let fresh: FakeAgent;
  let old: FakeAgent;
  const commands: Array<{ runner: string; type: string; payload: Record<string, unknown> }> = [];
  let backgroundAnswer: { backgrounded: boolean } | { error: string } = { backgrounded: true };
  const api = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    t.hub.app.inject({ method, url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const reply = (runner: string) => (type: string, payload: Record<string, unknown>) => {
    commands.push({ runner, type, payload });
    if (type === 'fs.stat') return { exists: true, isDir: true };
    if (type === 'session.background') {
      if ('error' in backgroundAnswer) throw Object.assign(new Error('Background tasks are disabled'), { code: backgroundAnswer.error });
      return backgroundAnswer;
    }
    if (type === 'session.start' || type === 'session.resume') {
      const models = payload.provider === 'codex' ? CODEX_OK.models : payload.provider === 'qwen' ? QWEN_OK.models : [{ value: 'haiku', displayName: 'Haiku' }];
      return { models };
    }
    return {};
  };
  const sent = (runner: string) => commands.filter(c => c.runner === runner && c.type === 'session.background');

  beforeAll(async () => {
    t = await startTestHub();
    const freshToken = await t.addRunner('fresh', 'X1');
    const oldToken = await t.addRunner('old', 'HP');
    cookie = await t.login();
    fresh = connectFakeAgent(t.wsBase, freshToken, { protocol: '1.24', providers: [CODEX_OK, QWEN_OK] });
    autoReply(fresh, reply('fresh'));
    await fresh.next('welcome');
    old = connectFakeAgent(t.wsBase, oldToken, { protocol: '1.23' });
    autoReply(old, reply('old'));
    await old.next('welcome');
  });
  afterAll(async () => {
    fresh?.ws.close();
    old?.ws.close();
    await t.close();
  });

  const launch = async (runnerId: string, provider: string, model: string) => {
    const r = await api('POST', '/api/sessions', { runnerId, cwd: 'C:\\work', provider, prompt: 'привет', model, ...(provider === 'claude' ? {} : { subscriptionId: null }) });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json<{ id: string }>().id;
    await waitFor(() => commands.find(c => c.runner === runnerId && c.type === 'session.start' && c.payload.sessionId !== undefined));
    return id;
  };
  const setStatus = (id: string, status: string) => t.tdb.pool.query(`UPDATE sessions SET status = $2 WHERE id = $1`, [id, status]);

  it('one call: the agent gets toolUseId and the answer carries its result; the status and the notes stay', async () => {
    const id = await launch('fresh', 'claude', 'haiku');
    await setStatus(id, 'working');
    backgroundAnswer = { backgrounded: true };
    const events = async () => (await t.tdb.pool.query(`SELECT count(*)::int AS n FROM events WHERE session_id = $1`, [id])).rows[0].n as number;
    const eventsBefore = await events();
    const r = await api('POST', `/api/sessions/${id}/background`, { toolUseId: 'toolu_1' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ backgrounded: true });
    const cmd = await waitFor(() => sent('fresh').at(-1));
    expect(cmd.payload).toMatchObject({ toolUseId: 'toolu_1' });
    expect(cmd.payload.sessionId).toBeTruthy();
    const after = await t.tdb.pool.query(`SELECT status FROM sessions WHERE id = $1`, [id]);
    expect(after.rows[0].status).toBe('working');
    expect(await events()).toBe(eventsBefore);
  });

  it('without a body: every foreground task, no toolUseId in the command; false is a normal answer', async () => {
    const id = await launch('fresh', 'claude', 'haiku');
    await setStatus(id, 'working');
    backgroundAnswer = { backgrounded: false };
    const before = sent('fresh').length;
    const r = await api('POST', `/api/sessions/${id}/background`, {});
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ backgrounded: false });
    const cmd = sent('fresh')[before]!;
    expect('toolUseId' in cmd.payload).toBe(false);
  });

  it('a permission wait counts as a running turn', async () => {
    const id = await launch('fresh', 'claude', 'haiku');
    await setStatus(id, 'permission');
    backgroundAnswer = { backgrounded: true };
    expect((await api('POST', `/api/sessions/${id}/background`, {})).statusCode).toBe(200);
  });

  it('an idle session → 409 not_running, nothing is sent', async () => {
    const id = await launch('fresh', 'claude', 'haiku');
    await setStatus(id, 'waiting');
    const before = sent('fresh').length;
    const r = await api('POST', `/api/sessions/${id}/background`, {});
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'not_running' });
    expect(sent('fresh').length).toBe(before);
  });

  it('the process went away before the agent looked: 409 not_running, not 502', async () => {
    const id = await launch('fresh', 'claude', 'haiku');
    await setStatus(id, 'working');
    backgroundAnswer = { error: 'not_running' };
    const r = await api('POST', `/api/sessions/${id}/background`, {});
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ error: 'not_running' });
    backgroundAnswer = { backgrounded: true };
  });

  it('the agent says background tasks are off → 409 background_disabled', async () => {
    const id = await launch('fresh', 'claude', 'haiku');
    await setStatus(id, 'working');
    backgroundAnswer = { error: 'background_disabled' };
    const r = await api('POST', `/api/sessions/${id}/background`, {});
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ error: 'background_disabled' });
    backgroundAnswer = { backgrounded: true };
  });

  // one parametrised set over the providers (AGENTS.md, rule 7): the ability decides, not the name
  it.each([
    ['codex', 'gpt-6.1-sol'],
    ['qwen', 'qwen3.8-flash-next'],
  ])('a %s session → 409 not_supported, no command', async (provider, model) => {
    const id = await launch('fresh', provider, model);
    await setStatus(id, 'working');
    const before = sent('fresh').length;
    const r = await api('POST', `/api/sessions/${id}/background`, {});
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ error: 'not_supported' });
    expect(sent('fresh').length).toBe(before);
  });

  it('an agent older than 1.24 → 409 not_supported, no command', async () => {
    const id = await launch('old', 'claude', 'haiku');
    await setStatus(id, 'working');
    const r = await api('POST', `/api/sessions/${id}/background`, {});
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ error: 'not_supported' });
    expect(sent('old').length).toBe(0);
  });

  it('a bad body → 400', async () => {
    const id = await launch('fresh', 'claude', 'haiku');
    await setStatus(id, 'working');
    expect((await api('POST', `/api/sessions/${id}/background`, { toolUseId: '' })).statusCode).toBe(400);
  });
});

// provider-unification 7.3: the panel's MCP actions of a provider that cannot act on a live process (descriptor `mcpActions: 'restart'`) restart the
// session with the changed set of servers; a `live` provider gets the command as before. Every test runs over PROVIDERS and takes the mode from the
// descriptor, so a new provider is covered without a new test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVIDERS, providerDescriptor, usesMachineLogin, type McpServerSnapshot, type McpSessionView, type Provider, type SessionView } from '@agent-hub/shared';
import { PUBLIC_URL, agentSend, autoReply, connectFakeAgent, helloPayload, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';

const VAULT = 'C:\\Users\\alice\\vault';
const REPORTED = { mcpRegistry: true, mcpActions: 'live' };
const srv = (name: string): McpServerSnapshot => ({ name, status: 'connected', transport: 'stdio', scope: 'user', toolCount: 1 });

describe('MCP panel actions by restart (integration)', () => {
  let t: TestHub;
  let cookie: string;
  const agents = new Map<string, FakeAgent>();
  const got: Array<{ runner: string; type: string; payload: Record<string, unknown> }> = [];
  const api = (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    t.hub.app.inject({ method, url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const modeOf = (id: Provider) => (providerDescriptor(id).capabilities as { mcpActions?: 'live' | 'restart' }).mcpActions;
  const typesFor = (runner: string, sid: string, from = 0) =>
    got
      .slice(from)
      .filter(m => m.runner === runner && m.payload.sessionId === sid)
      .map(m => m.type);
  const cmdsFor = (runner: string, type: string, sid: string, from = 0) => got.slice(from).filter(m => m.runner === runner && m.type === type && m.payload.sessionId === sid);
  const disabledRows = async (sessionId: string) =>
    (await t.tdb.pool.query(`SELECT server_name FROM session_mcp_disabled WHERE session_id = $1 ORDER BY 1`, [sessionId])).rows.map(r => r.server_name as string);
  const stopResume = (runner: string, sid: string, from: number) => typesFor(runner, sid, from).filter(x => x === 'session.stop' || x === 'session.resume');

  async function connect(runner: string, capabilities: Record<string, unknown>) {
    const token = await t.addRunner(runner, runner);
    const a = connectFakeAgent(t.wsBase, token, false);
    agents.set(runner, a);
    a.ws.on('message', d => got.push({ runner, ...(JSON.parse(d.toString()) as { type: string; payload: Record<string, unknown> }) }));
    autoReply(a, (type, p) => {
      if (type === 'fs.stat') return { exists: true, isDir: true };
      if (type === 'session.start' || type === 'session.resume') return { models: [] };
      if (type === 'session.stop') agentSend(a, 'session.exited', { sessionId: p.sessionId, code: 0, reason: 'stopped' });
      if (type === 'mcp.action') return { snapshot: { servers: [srv('git'), srv('fs')], observedAt: Date.now() + 5000 } };
      return {};
    });
    const registry = PROVIDERS.map(id => ({ id, version: '1.0.0', login: 'ok', ...(usesMachineLogin(id) ? {} : { models: [{ value: 'm1', displayName: 'M1' }] }), capabilities }));
    const payload = { ...helloPayload({ hostname: runner, protocol: '1.23', claude: { login: 'ok', version: '2.1.311' } }), providerRegistry: registry };
    a.ws.on('open', () => a.ws.send(JSON.stringify({ v: 1, id: `hello-${runner}`, type: 'hello', ts: Date.now(), payload })));
    await a.next('welcome');
    return a;
  }

  /** A session of `provider` that finished its first turn, with a snapshot of two servers. */
  async function session(runner: string, provider: Provider): Promise<{ id: string; sid: string }> {
    const r = await api('POST', '/api/sessions', { runnerId: runner, cwd: VAULT, model: 'm1', prompt: 'x', provider });
    expect(r.statusCode, r.body).toBe(201);
    const id = (r.json() as SessionView).id;
    const sid = (await t.tdb.pool.query(`SELECT provider_session_id FROM sessions WHERE id = $1`, [id])).rows[0].provider_session_id as string;
    const agent = agents.get(runner)!;
    agentSend(agent, 'session.result', { sessionId: sid, subtype: 'success', isError: false, durationMs: 1, costUsd: 0 });
    await waitFor(async () => (await t.tdb.pool.query(`SELECT status FROM sessions WHERE id = $1`, [id])).rows[0].status === 'waiting');
    agentSend(agent, 'mcp.status', { sessionId: sid, snapshot: { servers: [srv('git'), srv('fs')], observedAt: Date.now() } });
    await waitFor(async () => (await t.tdb.pool.query(`SELECT mcp_servers FROM sessions WHERE id = $1`, [id])).rows[0].mcp_servers !== null);
    return { id, sid };
  }
  const view = async (id: string) => (await api('GET', `/api/sessions/${id}/mcp`)).json() as McpSessionView;
  const act = (id: string, server: string, action: string, extra: Record<string, unknown> = {}) => api('POST', `/api/sessions/${id}/mcp/actions`, { server, action, ...extra });
  const status = (v: McpSessionView, name: string) => v.servers.find(s => s.name === name)?.status;

  beforeAll(async () => {
    t = await startTestHub({ sessions: { idleCheckMs: 0, initTimeoutMs: 3000 }, mcp: { timeouts: { status: 3000, action: 3000 }, sweepMs: 0 } });
    cookie = await t.login();
    await connect('rs-all', REPORTED);
    await connect('rs-none', {});
  }, 60_000);
  afterAll(async () => {
    for (const a of agents.values()) a.ws.close();
    await t.close();
  });

  for (const id of PROVIDERS) {
    const mode = modeOf(id);
    if (mode === 'restart') {
      describe(`${id}: mcpActions restart`, () => {
        it('the panel says how actions are carried out', async () => {
          const s = await session('rs-all', id);
          expect(await view(s.id)).toMatchObject({ actionMode: 'restart' });
        });

        it('«Выключить» writes the server, restarts the session (stop, then resume with mcpDisabled), the panel shows it disabled; «Включить» takes it back', async () => {
          const s = await session('rs-all', id);
          const from = got.length;
          const r = await act(s.id, 'git', 'disable');
          expect(r.statusCode, r.body).toBe(202);
          expect(r.json()).toMatchObject({ restarted: true, actionMode: 'restart' });
          expect(stopResume('rs-all', s.sid, from)).toEqual(['session.stop', 'session.resume']);
          expect(typesFor('rs-all', s.sid, from)).not.toContain('mcp.action');
          expect(cmdsFor('rs-all', 'session.resume', s.sid, from)[0]!.payload).toMatchObject({ mcpDisabled: ['git'] });
          expect(await disabledRows(s.id)).toEqual(['git']);
          const v = await view(s.id);
          expect(status(v, 'git')).toBe('disabled');
          expect(status(v, 'fs')).toBe('connected');
          // «Переподключить» of a disabled server is refused, the way Claude's panel does
          expect((await act(s.id, 'git', 'reconnect')).statusCode).toBe(422);

          const from2 = got.length;
          const on = await act(s.id, 'git', 'enable');
          expect(on.statusCode, on.body).toBe(202);
          expect(on.json()).toMatchObject({ restarted: true });
          expect(await disabledRows(s.id)).toEqual([]);
          // an empty set sends no field
          expect(cmdsFor('rs-all', 'session.resume', s.sid, from2)[0]!.payload).not.toHaveProperty('mcpDisabled');
          expect(status(await view(s.id), 'git')).toBe('connected');
        });

        it('«Переподключить» restarts the session and changes nothing in the set', async () => {
          const s = await session('rs-all', id);
          await act(s.id, 'fs', 'disable');
          const from = got.length;
          const r = await act(s.id, 'git', 'reconnect');
          expect(r.statusCode, r.body).toBe(202);
          expect(r.json()).toMatchObject({ restarted: true });
          expect(stopResume('rs-all', s.sid, from)).toEqual(['session.stop', 'session.resume']);
          expect(typesFor('rs-all', s.sid, from)).not.toContain('mcp.action');
          expect(await disabledRows(s.id)).toEqual(['fs']);
          expect(cmdsFor('rs-all', 'session.resume', s.sid, from)[0]!.payload).toMatchObject({ mcpDisabled: ['fs'] });
        });

        it('a running turn: 409 turn_in_progress, nothing stops and the set is not changed; with interrupt it goes through', async () => {
          const s = await session('rs-all', id);
          await t.tdb.pool.query(`UPDATE sessions SET status = 'working' WHERE id = $1`, [s.id]);
          const from = got.length;
          const r = await act(s.id, 'git', 'disable');
          expect(r.statusCode).toBe(409);
          expect(r.json()).toMatchObject({ error: 'turn_in_progress' });
          expect(typesFor('rs-all', s.sid, from)).not.toContain('session.stop');
          expect(await disabledRows(s.id)).toEqual([]);
          expect(status(await view(s.id), 'git')).toBe('connected');
          const again = await act(s.id, 'git', 'disable', { interrupt: true });
          expect(again.statusCode, again.body).toBe(202);
          expect(await disabledRows(s.id)).toEqual(['git']);
        });

        it('disabling a disabled server, or enabling an enabled one, changes nothing: no restart, even on a busy session', async () => {
          const s = await session('rs-all', id);
          await act(s.id, 'git', 'disable');
          // a running turn would be a 409 for a real restart
          await t.tdb.pool.query(`UPDATE sessions SET status = 'working' WHERE id = $1`, [s.id]);
          const from = got.length;
          const again = await act(s.id, 'git', 'disable');
          expect(again.statusCode, again.body).toBe(202);
          expect(again.json()).not.toHaveProperty('restarted');
          expect(status(again.json() as McpSessionView, 'git')).toBe('disabled');
          const noop = await act(s.id, 'fs', 'enable');
          expect(noop.statusCode, noop.body).toBe(202);
          expect(noop.json()).not.toHaveProperty('restarted');
          expect(stopResume('rs-all', s.sid, from)).toEqual([]);
          expect(await disabledRows(s.id)).toEqual(['git']);
        });

        it('at most 200 servers are disabled in a session: the 201st is refused before the session stops', async () => {
          const s = await session('rs-all', id);
          await t.tdb.pool.query(`INSERT INTO session_mcp_disabled(session_id, server_name) SELECT $1::uuid, 'srv' || g FROM generate_series(1, 199) g UNION ALL SELECT $1::uuid, 'git'`, [s.id]);
          const from = got.length;
          const r = await act(s.id, 'fs', 'disable');
          expect(r.statusCode).toBe(422);
          expect(typesFor('rs-all', s.sid, from)).not.toContain('session.stop');
          expect(await disabledRows(s.id)).toHaveLength(200);
          // a server already in the full set is still a no-op, and a resume sends exactly the 200 the protocol allows
          expect((await act(s.id, 'git', 'disable')).statusCode).toBe(202);
          const resume = await api('POST', `/api/sessions/${s.id}/restart`, {});
          expect(resume.statusCode, resume.body).toBe(202);
          expect((cmdsFor('rs-all', 'session.resume', s.sid, from).at(-1)!.payload.mcpDisabled as string[]).length).toBe(200);
        });

        it('a deleted session takes its rows', async () => {
          const s = await session('rs-all', id);
          await act(s.id, 'git', 'disable');
          expect(await disabledRows(s.id)).toEqual(['git']);
          await t.tdb.pool.query(`DELETE FROM sessions WHERE id = $1`, [s.id]);
          expect(await disabledRows(s.id)).toEqual([]);
        });
      });
    } else if (mode === 'live') {
      describe(`${id}: mcpActions live`, () => {
        it('the action is a command to the running process: no restart, no stored set, no mcpDisabled', async () => {
          const s = await session('rs-all', id);
          expect(await view(s.id)).toMatchObject({ actionMode: 'live' });
          const from = got.length;
          const r = await act(s.id, 'git', 'disable');
          expect(r.statusCode, r.body).toBe(202);
          expect(r.json()).not.toHaveProperty('restarted');
          await waitFor(() => cmdsFor('rs-all', 'mcp.action', s.sid, from).length === 1);
          expect(cmdsFor('rs-all', 'mcp.action', s.sid, from)[0]!.payload).toMatchObject({ server: 'git', action: 'disable' });
          expect(stopResume('rs-all', s.sid, from)).toEqual([]);
          expect(await disabledRows(s.id)).toEqual([]);
        });

        it('a set stored for the session is not sent on a resume and does not mark servers', async () => {
          const s = await session('rs-all', id);
          await t.tdb.pool.query(`INSERT INTO session_mcp_disabled(session_id, server_name) VALUES ($1, 'git')`, [s.id]);
          const from = got.length;
          const r = await api('POST', `/api/sessions/${s.id}/restart`, {});
          expect(r.statusCode, r.body).toBe(202);
          expect(cmdsFor('rs-all', 'session.resume', s.sid, from)[0]!.payload).not.toHaveProperty('mcpDisabled');
          expect(status(await view(s.id), 'git')).toBe('connected');
        });
      });
    }

    it(`${id}: a provider that reports no panel actions gets 409 mcp_actions_unsupported and no command`, async () => {
      const s = await session('rs-none', id);
      const from = got.length;
      const r = await act(s.id, 'git', 'disable');
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ error: 'mcp_actions_unsupported' });
      expect(typesFor('rs-none', s.sid, from)).toEqual([]);
      expect(await view(s.id)).not.toHaveProperty('actionMode');
      expect(await disabledRows(s.id)).toEqual([]);
    });
  }
});

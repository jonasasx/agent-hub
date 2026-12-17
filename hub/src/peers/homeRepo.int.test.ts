// compute-providers 6.5 (design D9): the tools `home_repo_get` / `home_repo_set` of the sessions (PeersService ops) — no confirmation, the same answer for
// the sessions of every provider, a bad remote is invalid_request, an agent below 1.27 has no such tools, and a running managed machine of the user
// clones the new home repository at once. Requirement: Домашний репозиторий и remote проекта из сессии
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVIDERS } from '@agent-hub/shared';
import { agentSend, autoReply, connectFakeAgent, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';
import { issueRunnerToken } from '../runners/repo.js';

describe('home repository tools (integration)', () => {
  let t: TestHub;
  let userId: string;
  let agent: FakeAgent;
  let oldAgent: FakeAgent;
  const sessions = new Map<string, string>();
  const clones: Array<Record<string, unknown>> = [];

  async function request(a: FakeAgent, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = randomUUID();
    agentSend(a, 'peers.request', payload, { id });
    const reply = await waitFor(() => a.messages.find(m => m.type === 'peers.reply' && (m as { re?: string }).re === id));
    return reply.payload;
  }

  beforeAll(async () => {
    t = await startTestHub();
    await t.login();
    userId = (await t.tdb.pool.query(`SELECT id FROM users LIMIT 1`)).rows[0].id;
    // a running managed machine of the user (the rows a start leaves) with a scripted agent of 1.27
    const pool = (await t.tdb.pool.query(`INSERT INTO managed_pools (name, provider_id) VALUES ('Pool', 'process') RETURNING id`)).rows[0].id;
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ('m-home', $1, $2, 'managed', 'active')`, [userId, `managed:${pool}`]);
    await t.tdb.pool.query(`INSERT INTO managed_machines (runner_id, pool_id, user_id, phase) VALUES ('m-home', $1, $2, 'running')`, [pool, userId]);
    agent = connectFakeAgent(t.wsBase, await issueRunnerToken(t.tdb.db, 'm-home', { notify: false }), {
      hostname: 'm-home-host',
      homeDir: '/home/agent',
      os: 'Linux',
      capabilities: ['workspace.clone'],
      managed: { machineId: 'm-home' },
    });
    autoReply(agent, (type, payload) => {
      if (type === 'workspace.clone') {
        clones.push(payload);
        return { dir: payload.dir, cloned: true };
      }
      return {};
    });
    await agent.next('welcome');
    for (const provider of PROVIDERS) {
      const id = randomUUID();
      sessions.set(provider, id);
      await t.tdb.pool.query(
        `INSERT INTO sessions (id, user_id, runner_id, provider_session_id, cwd, provider, source, status, process_alive) VALUES ($1, $2, 'm-home', $1, '/home/agent', $3, 'hub', 'working', true)`,
        [id, userId, provider],
      );
    }
    const oldToken = await t.addRunner('old-box');
    oldAgent = connectFakeAgent(t.wsBase, oldToken, { hostname: 'old-host', protocol: '1.26' });
    await oldAgent.next('welcome');
    await t.tdb.pool.query(
      `INSERT INTO sessions (id, user_id, runner_id, provider_session_id, cwd, provider, source, status, process_alive) VALUES ($1, $2, 'old-box', $1, 'C:\\x', 'codex', 'hub', 'working', true)`,
      [randomUUID(), userId],
    );
  });
  afterAll(async () => {
    agent.ws.close();
    oldAgent.ws.close();
    await t.close();
  });

  it('home_repo_get answers alike for every provider: nothing at first', async () => {
    for (const provider of PROVIDERS) {
      expect(await request(agent, { op: 'home_repo_get', sessionId: sessions.get(provider) })).toEqual({ ok: true, result: null });
    }
  });

  it('home_repo_set without confirmation: stored, the running machine clones it at once; get answers the same for all', async () => {
    const reply = await request(agent, { op: 'home_repo_set', sessionId: sessions.get(PROVIDERS[1]!), remote: 'git@gitlab.example.com:alice/notes.git' });
    expect(reply).toEqual({ ok: true, result: { remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' } });
    await waitFor(() => clones.length > 0);
    expect(clones[0]).toEqual({ remote: 'https://gitlab.example.com/alice/notes.git', dir: '/home/agent/notes' });
    for (const provider of PROVIDERS) {
      expect(await request(agent, { op: 'home_repo_get', sessionId: sessions.get(provider) })).toEqual({
        ok: true,
        result: { remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' },
      });
    }
  });

  it('a bad remote or folder is invalid_request; null removes it', async () => {
    const bad = await request(agent, { op: 'home_repo_set', sessionId: sessions.get(PROVIDERS[0]!), remote: 'https://gitlab.example.com/a/b.git', folder: '../x' });
    expect(bad).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await request(agent, { op: 'home_repo_set', sessionId: sessions.get(PROVIDERS[0]!), remote: null })).toEqual({ ok: true, result: null });
  });

  it('an agent below 1.27 has no such tools', async () => {
    const sid = (await t.tdb.pool.query(`SELECT id FROM sessions WHERE runner_id = 'old-box'`)).rows[0].id;
    expect(await request(oldAgent, { op: 'home_repo_get', sessionId: sid })).toMatchObject({ ok: false, code: 'unsupported' });
  });
});

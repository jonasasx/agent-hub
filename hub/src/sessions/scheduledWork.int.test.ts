// compute-providers 4.5, the hub part (design D6, spec background-tasks «Запланированная работа держит сессию бодрой»): `session.scheduled` replaces the
// stored list; a waiting session with scheduled work does not count down to sleep (no stall guard either), «Усыпить сейчас» is 409 `turn_running`; the end
// of the process clears the list; the view of the session carries the count of the items (`scheduledWork`, «работает в фоне» in the web).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_URL, agentSend, autoReply, connectFakeAgent, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';

describe('scheduled work of a session (integration)', () => {
  let t: TestHub;
  let cookie: string;
  let agent: FakeAgent;
  const sid = randomUUID();

  const row = async () => (await t.tdb.pool.query(`SELECT scheduled_work, status, process_alive FROM sessions WHERE id = $1`, [sid])).rows[0];

  beforeAll(async () => {
    t = await startTestHub({ sessions: { idleCheckMs: 0 } });
    cookie = await t.login();
    const token = await t.addRunner('hp');
    agent = connectFakeAgent(t.wsBase, token);
    autoReply(agent, () => ({}));
    await agent.next('welcome');
    const userId = (await t.tdb.pool.query(`SELECT id FROM users LIMIT 1`)).rows[0].id;
    // created after the hello as the hub sees it: the reconcile of the hello (no live sessions) leaves it alone
    await t.tdb.pool.query(
      `INSERT INTO sessions (id, user_id, runner_id, provider_session_id, cwd, provider, source, status, process_alive, is_hub_managed, last_turn_end_at, created_at)
       VALUES ($1, $2, 'hp', $1, 'C:\\x', 'claude', 'hub', 'waiting', true, true, now() - interval '3 hours', now() + interval '10 minutes')`,
      [sid, userId],
    );
  });
  afterAll(async () => {
    agent.ws.close();
    await t.close();
  });

  it('a live /loop keeps the session awake; «Усыпить сейчас» is turn_running', async () => {
    agentSend(agent, 'session.scheduled', { sessionId: sid, items: [{ id: 'c1', cron: '0 * * * *', recurring: true, prompt: 'check mail' }] });
    await waitFor(async () => ((await row()).scheduled_work ?? []).length === 1);
    const view = (await t.hub.app.inject({ method: 'GET', url: `/api/sessions/${sid}`, cookies: { ah_session: cookie } })).json();
    expect(view.sleepsAt).toBeNull();
    // the web shows the waiting session «работает в фоне» by this count
    expect(view.scheduledWork).toBe(1);
    expect(await t.hub.sessions.checkIdle()).toBe(0);
    const sleep = await t.hub.app.inject({ method: 'POST', url: `/api/sessions/${sid}/sleep`, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, payload: {} });
    expect(sleep.statusCode).toBe(409);
    expect(sleep.json().error).toBe('turn_running');
  });

  it('an empty list counts down again from the end of the turn; the end of the process clears the list', async () => {
    agentSend(agent, 'session.scheduled', { sessionId: sid, items: [] });
    await waitFor(async () => ((await row()).scheduled_work ?? ['x']).length === 0);
    // three hours after the turn: asleep at the next pass
    expect(await t.hub.sessions.checkIdle()).toBe(1);
    agentSend(agent, 'session.scheduled', { sessionId: sid, items: [{ id: 'c2', cron: '*/5 * * * *', recurring: true, prompt: 'x' }] });
    await waitFor(async () => ((await row()).scheduled_work ?? []).length === 1);
    agentSend(agent, 'session.exited', { sessionId: sid, code: 0, reason: 'stopped' });
    await waitFor(async () => (await row()).scheduled_work === null);
    const view = (await t.hub.app.inject({ method: 'GET', url: `/api/sessions/${sid}`, cookies: { ah_session: cookie } })).json();
    expect(view.scheduledWork).toBe(0);
  });
});

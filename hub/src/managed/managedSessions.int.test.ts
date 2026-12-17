// compute-providers 3.8 (design D4): the sessions of a managed machine — a message to a session of a sleeping machine is taken at once (202 `waking`,
// the note «Бужу машину») and goes after the agent connects; `session_spawn` waits for the machine inside the tool call; the actions that waited for a
// machine starting while the hub restarted get a note. Requirement: Пробуждение машины
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { agentSend, autoReply, connectFakeAgent, waitFor, type FakeAgent } from '../test/harness.js';
import { issueRunnerToken } from '../runners/repo.js';

describe('sessions on a managed machine (integration, process provider)', () => {
  let t: ManagedTestHub;
  let cookie: string;
  let userId: string;
  let machineId: string;
  let poolName: string;

  const notes = async (sessionId: string) =>
    (await t.tdb.pool.query(`SELECT kind, text FROM session_notes WHERE session_id = $1 ORDER BY id`, [sessionId])).rows as Array<{ kind: string; text: string }>;
  const session = async (id: string) => (await t.tdb.pool.query(`SELECT status, process_alive FROM sessions WHERE id = $1`, [id])).rows[0] as { status: string; process_alive: boolean };

  beforeAll(async () => {
    t = await startManagedHub();
    const pool = await t.createPool({ name: 'Cloud desk' });
    poolName = pool.name;
    cookie = await t.loginAs('worker@example.com');
    userId = await t.userId('worker@example.com');
    machineId = (await t.machineOf(cookie, pool.id)).id;
  });
  afterAll(async () => {
    await t.close();
  });

  it('a message to a session of a sleeping machine: 202 waking, «Бужу машину», the message goes after the hello', async () => {
    await t.hub.managed.ensureRunning(userId, machineId);
    const created = await t.api(cookie, 'POST', '/api/sessions', { runnerId: machineId, model: 'm1', prompt: 'first', permissionMode: 'default', provider: 'qwen' });
    expect(created.statusCode).toBe(201);
    const sid = created.json().id as string;
    await waitFor(async () => (await session(sid)).status === 'waiting');
    await t.hub.managed.sleepByUser(machineId, false);
    await t.phase(machineId, 'asleep');
    expect(await session(sid)).toEqual({ status: 'sleeping', process_alive: false });

    const res = await t.api(cookie, 'POST', `/api/sessions/${sid}/messages`, { text: 'again', clientUuid: randomUUID() });
    expect(res.statusCode).toBe(202);
    expect(res.json().status).toBe('waking');
    // the note is stored with its key: the feed shows it in the language of the reader
    expect((await notes(sid)).some(n => n.kind === 'managed_waking' && JSON.parse(n.text).i18n.key === 'hub.managed.noteWaking')).toBe(true);
    await t.phase(machineId, 'running');
    // the message went: the session resumed and works on it
    await waitFor(async () => (await session(sid)).process_alive, 15_000);
  });

  it('session_spawn on the managed machine waits for it inside the tool call', async () => {
    // the caller: a session on an ordinary machine of the same user
    const token = await (async () => {
      await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ('desk', $1, 'Desk', 'machine', 'active')`, [userId]);
      return issueRunnerToken(t.tdb.db, 'desk', { notify: false });
    })();
    const desk: FakeAgent = connectFakeAgent(t.wsBase, token, { hostname: 'desk-host', homeDir: 'C:\\Users\\worker' });
    autoReply(desk, type => {
      if (type === 'fs.stat') return { exists: true, isDir: true };
      if (type === 'session.start' || type === 'session.resume') return { models: [] };
      return {};
    });
    await desk.next('welcome');
    const parent = randomUUID();
    await t.tdb.pool.query(
      `INSERT INTO sessions (id, user_id, runner_id, provider_session_id, cwd, provider, source, status, process_alive, title)
       VALUES ($1, $2, 'desk', $1, 'C:\\Users\\worker', 'qwen', 'hub', 'working', true, 'Parent')`,
      [parent, userId],
    );
    await t.hub.managed.sleepByUser(machineId, true);
    await t.phase(machineId, 'asleep');
    const reqId = randomUUID();
    agentSend(desk, 'peers.request', { op: 'spawn', sessionId: parent, task: 'do the thing', machine: poolName.toLowerCase(), provider: 'qwen' }, { id: reqId });
    const reply = await waitFor(() => desk.messages.find(m => m.type === 'peers.reply' && (m as { re?: string }).re === reqId), 20_000);
    expect(reply.payload).toMatchObject({ ok: true, result: { machine: poolName, provider: 'qwen', cwd: t.home(machineId) } });
    expect((await t.hub.managed.machine(machineId))?.phase).toBe('running');
    desk.ws.close();
  }, 60_000);

  it('after a restart of the hub the sessions that waited for a starting machine get a note', async () => {
    const sid = randomUUID();
    await t.tdb.pool.query(
      `INSERT INTO sessions (id, user_id, runner_id, provider_session_id, cwd, provider, source, status, process_alive, title) VALUES ($1, $2, $3, $1, '/x', 'qwen', 'hub', 'sleeping', false, 'Lost')`,
      [sid, userId, machineId],
    );
    // the start of the machine is after every earlier note of the test
    await t.tdb.pool.query(`UPDATE managed_machines SET phase = 'starting', started_at = clock_timestamp() WHERE runner_id = $1`, [machineId]);
    await t.tdb.pool.query(`INSERT INTO session_notes (session_id, kind, text) VALUES ($1, 'managed_waking', 'Waking up the machine')`, [sid]);
    expect(await t.hub.managed.recoverLostWakes()).toBe(1);
    expect((await notes(sid)).map(n => n.kind)).toEqual(['managed_waking', 'managed_wake_lost']);
    // once noted, not again
    expect(await t.hub.managed.recoverLostWakes()).toBe(0);
  });
});

describe('session_spawn on a managed machine that starts slowly (integration, process provider)', () => {
  let t: ManagedTestHub;

  beforeAll(async () => {
    // the answer of the hub comes before the agent gives up on it (PEERS_REQUEST_TIMEOUT_MS): here 1.5 s against a start of 4 s
    t = await startManagedHub({ managed: { spawnWaitMs: 1500 } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('answers «starting, retry» in time without a child; the retry after the start makes exactly one child', async () => {
    const pool = await t.createPool({ name: 'Slow desk', agentEnv: [{ name: 'FAKE_AGENT_HELLO_DELAY_MS', secret: false, value: '4000' }] });
    const cookie = await t.loginAs('slow-spawn@example.com');
    const userId = await t.userId('slow-spawn@example.com');
    const machineId = (await t.machineOf(cookie, pool.id)).id;
    // the machine has run once (the hub knows its providers) and sleeps now
    await t.hub.managed.ensureRunning(userId, machineId);
    await t.hub.managed.sleepByUser(machineId, true);
    await t.phase(machineId, 'asleep');
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ('desk2', $1, 'Desk', 'machine', 'active')`, [userId]);
    const desk: FakeAgent = connectFakeAgent(t.wsBase, await issueRunnerToken(t.tdb.db, 'desk2', { notify: false }), { hostname: 'desk-host', homeDir: 'C:\\Users\\worker' });
    autoReply(desk, type => {
      if (type === 'fs.stat') return { exists: true, isDir: true };
      if (type === 'session.start' || type === 'session.resume') return { models: [] };
      return {};
    });
    await desk.next('welcome');
    const parent = randomUUID();
    await t.tdb.pool.query(
      `INSERT INTO sessions (id, user_id, runner_id, provider_session_id, cwd, provider, source, status, process_alive, title)
       VALUES ($1, $2, 'desk2', $1, 'C:\\Users\\worker', 'qwen', 'hub', 'working', true, 'Parent')`,
      [parent, userId],
    );
    const spawn = async () => {
      const reqId = randomUUID();
      agentSend(desk, 'peers.request', { op: 'spawn', sessionId: parent, task: 'do the thing', machine: 'slow desk', provider: 'qwen' }, { id: reqId });
      return (await waitFor(() => desk.messages.find(m => m.type === 'peers.reply' && (m as { re?: string }).re === reqId), 20_000)).payload;
    };
    const children = async () => Number((await t.tdb.pool.query(`SELECT count(*)::int AS n FROM sessions WHERE spawned_by = $1`, [parent])).rows[0].n);
    const at = Date.now();
    expect(await spawn()).toMatchObject({ ok: false, code: 'runner_offline', retryAfterSec: 30, message: expect.stringMatching(/starting/) });
    expect(Date.now() - at).toBeLessThan(4000);
    expect(await children()).toBe(0);
    await t.phase(machineId, 'running', 20_000);
    expect(await spawn()).toMatchObject({ ok: true, result: { machine: 'Slow desk', provider: 'qwen' } });
    expect(await children()).toBe(1);
    desk.ws.close();
  }, 60_000);
});

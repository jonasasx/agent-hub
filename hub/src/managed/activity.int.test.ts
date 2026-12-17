// compute-providers 4.1 (design D5): the wake reasons of a managed machine, one per kind — a turn, a permission request, working subagents, a running
// background task, a live child of the hub, scheduled work (only of a provider with `scheduledWork`), an open terminal — and the start of the idle time.
// Requirements: Активность управляемой машины; Причины бодрствования видны
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALLOWED_EMAIL, startTestHub, type TestHub } from '../test/harness.js';
import { getRunner } from '../runners/repo.js';
import { machineSleepsAt, nextIdleSince, wakeReasons } from './activity.js';

describe('idle time', () => {
  const t0 = new Date('2026-12-16T10:00:00Z');
  it('a reason clears it; the last reason gone starts it; a recount keeps it', () => {
    expect(nextIdleSince([{ kind: 'turn' }], t0, new Date())).toBeNull();
    expect(nextIdleSince([], null, t0)).toEqual(t0);
    expect(nextIdleSince([], t0, new Date('2026-12-16T11:00:00Z'))).toEqual(t0);
  });
  it('falls asleep after the sleep time of the pool, not before a deferral', () => {
    expect(machineSleepsAt(t0, 120, null)).toEqual(new Date('2026-12-16T12:00:00Z'));
    expect(machineSleepsAt(t0, 120, new Date('2026-12-16T13:00:00Z'))).toEqual(new Date('2026-12-16T13:00:00Z'));
    expect(machineSleepsAt(null, 120, null)).toBeNull();
  });
});

describe('wake reasons (integration)', () => {
  let t: TestHub;
  let userId: string;
  const RUNNER = 'm-activity';

  const session = async (over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const cols = { id, user_id: userId, runner_id: RUNNER, provider_session_id: id, cwd: '/home/agent', provider: 'codex', source: 'hub', status: 'waiting', process_alive: true, title: 'S', ...over };
    const keys = Object.keys(cols);
    await t.tdb.pool.query(`INSERT INTO sessions (${keys.join(', ')}, process_started_at) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}, now() - interval '1 hour')`, Object.values(cols));
    return id;
  };
  const reasons = async (terminals = 0) => wakeReasons(t.tdb.db, (await getRunner(t.tdb.db, RUNNER))!, terminals);

  beforeAll(async () => {
    t = await startTestHub();
    await t.login({ email: ALLOWED_EMAIL });
    userId = (await t.tdb.pool.query(`SELECT id FROM users WHERE email = $1`, [ALLOWED_EMAIL])).rows[0].id;
    const registry = JSON.stringify([
      { id: 'claude', version: '1', login: 'ok', models: [], capabilities: { scheduledWork: true } },
      { id: 'codex', version: '1', login: 'ok', models: [], capabilities: {} },
      { id: 'qwen', version: '1', login: 'ok', models: [], capabilities: {} },
    ]);
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state, protocol_version, provider_registry) VALUES ($1, $2, 'managed:x', 'managed', 'active', '1.27', $3)`, [
      RUNNER,
      userId,
      registry,
    ]);
  });
  afterAll(async () => {
    await t.close();
  });

  it('an idle machine has no reason; a sleeping session holds nothing', async () => {
    await session({ status: 'sleeping', process_alive: false });
    await session();
    expect(await reasons()).toEqual([]);
  });

  it('one reason per kind, with the session and its title', async () => {
    const turn = await session({ status: 'working', title: 'Build' });
    const perm = await session({ status: 'permission', title: 'Ask' });
    await t.tdb.pool.query(`INSERT INTO permission_requests (request_id, session_id, tool_name, tool_use_id, input, suggestions) VALUES ($1, $2, 'Bash', 'tu1', '{}', '[]')`, [randomUUID(), perm]);
    const sub = await session({ title: 'Subs' });
    await t.tdb.pool.query(`INSERT INTO subagent_runs (user_id, session_id, agent_id, state, started_at, last_event_at) VALUES ($1, $2, 'a1', 'running', now(), now())`, [userId, sub]);
    const bg = await session({ title: 'Deploy' });
    await t.tdb.pool.query(`INSERT INTO background_tasks (session_id, tool_use_id, task_id, state, started_at, kind) VALUES ($1, 'tu-bg', 'task-1', 'running', now(), 'monitor')`, [bg]);
    const parent = await session({ title: 'Parent' });
    await session({ status: 'working', spawned_by: parent, title: 'Child', runner_id: RUNNER });
    const cron = await session({ provider: 'claude', title: 'CI', scheduled_work: JSON.stringify([{ id: 'c1', cron: '*/30 * * * *', recurring: true, prompt: 'check CI' }]) });
    // a provider without scheduled work: its list (if any) is not a reason
    await session({ provider: 'codex', title: 'NoCron', scheduled_work: JSON.stringify([{ id: 'c2', cron: '0 * * * *', recurring: true, prompt: 'x' }]) });
    const got = await reasons(1);
    expect(got).toEqual([
      { kind: 'turn', sessionId: turn, title: 'Build' },
      { kind: 'permission', sessionId: perm, title: 'Ask', detail: 'Bash' },
      expect.objectContaining({ kind: 'turn', title: 'Child' }),
      { kind: 'subagents', sessionId: sub, title: 'Subs', detail: '1' },
      { kind: 'background', sessionId: bg, title: 'Deploy', detail: '1' },
      { kind: 'hub-child', sessionId: parent, title: 'Parent', detail: '1' },
      { kind: 'scheduled', sessionId: cron, title: 'CI', detail: '*/30 * * * * check CI' },
      { kind: 'terminal', detail: '1' },
    ]);
  });
});

// compute-providers (design D4, review of the change): the connection of a managed agent — the start ends at the hello (a slow home clone does not fail
// a healthy machine), an agent briefly away from a running machine comes back with its token and nothing restarts it within the grace, a failed start
// leaves no token behind and a late hello does not bring a failed machine back, a provider that refuses the start leaves no stray rejection.
// Requirements: Пробуждение машины; Управляемый режим агента; Клон домашнего репозитория
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CloseCode } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { connectFakeAgent, waitFor } from '../test/harness.js';
import { issueRunnerToken } from '../runners/repo.js';

const START_MS = 10_000;
const GRACE_MS = 4000;

describe('connection of a managed agent (integration, process provider)', () => {
  let t: ManagedTestHub;
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { startTimeoutMs: START_MS, reconnectGraceMs: GRACE_MS } });
    poolId = (await t.createPool({ name: 'Connection' })).id;
  });
  afterAll(async () => {
    await t.close();
  });

  async function user(email: string, pool = poolId) {
    const cookie = await t.loginAs(email);
    const userId = await t.userId(email);
    const m = await t.machineOf(cookie, pool);
    return { cookie, userId, id: m.id };
  }

  const session = async (id: string) => (await t.tdb.pool.query(`SELECT status, process_alive FROM sessions WHERE id = $1`, [id])).rows[0] as { status: string; process_alive: boolean };

  it('a home clone longer than the start timeout: the machine runs, the action waits for the clone', async () => {
    const m = await user('slow-clone@example.com');
    await t.api(m.cookie, 'PUT', '/api/preferences/home-repo', { remote: 'https://gitlab.example.com/alice/notes.git' });
    t.control(m.id, 'clone-delay', String(START_MS + 3000));
    const ready = t.hub.managed.ensureRunning(m.userId, m.id);
    // the machine runs while it clones: the clone is a wake reason, the sleep timer leaves the machine alone
    await t.phase(m.id, 'running', 30_000);
    await waitFor(async () => (await t.hub.managed.refresh(m.id)).some(r => r.kind === 'cloning' && r.detail === 'https://gitlab.example.com/alice/notes.git'));
    expect(await t.hub.managed.tick()).toEqual([]);
    await ready;
    expect(existsSync(join(t.home(m.id), 'notes', 'README.md'))).toBe(true);
    // the clone is over: it no longer keeps the machine awake
    expect((await t.hub.managed.refresh(m.id)).some(r => r.kind === 'cloning')).toBe(false);
    expect(await t.hub.managed.machine(m.id)).toMatchObject({ phase: 'running', phase_reason: null });
    // the timer of the start does not fire later either
    await new Promise(r => setTimeout(r, 1000));
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('running');
    t.control(m.id, 'clone-delay', null);
  }, 60_000);

  it('a message while the agent of a running machine is away for a moment: no restart, the agent comes back with its token, the message goes', async () => {
    const m = await user('blip@example.com');
    await t.hub.managed.ensureRunning(m.userId, m.id);
    const created = await t.api(m.cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'first', permissionMode: 'default', provider: 'qwen' });
    const sid = created.json().id as string;
    await waitFor(async () => (await session(sid)).status === 'waiting');
    const start = vi.spyOn(t.hub.processProvider!, 'start');
    t.control(m.id, 'reconnect', '1500');
    t.hub.agents.get(m.id)!.ws.close(1012, 'restart');
    await waitFor(() => !t.hub.agents.isOnline(m.id));
    const res = await t.api(m.cookie, 'POST', `/api/sessions/${sid}/messages`, { text: 'again', clientUuid: randomUUID() });
    expect(res.statusCode).toBe(202);
    await waitFor(() => t.hub.agents.isOnline(m.id), 10_000);
    await waitFor(async () => (await session(sid)).process_alive, 10_000);
    expect(start).not.toHaveBeenCalled();
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('running');
    start.mockRestore();
    t.control(m.id, 'reconnect', null);
  }, 60_000);

  it('the agent does not come back within the grace: the machine starts again', async () => {
    const m = await user('gone-agent@example.com');
    await t.hub.managed.ensureRunning(m.userId, m.id);
    const start = vi.spyOn(t.hub.processProvider!, 'start');
    t.hub.agents.get(m.id)!.ws.close(1012, 'restart');
    await waitFor(() => !t.hub.agents.isOnline(m.id));
    const at = Date.now();
    await t.hub.managed.ensureRunning(m.userId, m.id);
    expect(Date.now() - at).toBeGreaterThanOrEqual(GRACE_MS - 200);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('running');
    start.mockRestore();
  }, 60_000);

  it('a failed start revokes the token of the start; a hello of a failed machine does not make it run', async () => {
    const silent = await t.createPool({ name: 'Silent agents', agentEnv: [{ name: 'FAKE_AGENT_HELLO', secret: false, value: 'none' }] });
    const m = await user('late@example.com', silent.id);
    await expect(t.hub.managed.ensureRunning(m.userId, m.id)).rejects.toMatchObject({ code: 'machine_failed' });
    const row = (await t.tdb.pool.query(`SELECT token_hash, token_hash_next FROM runners WHERE id = $1`, [m.id])).rows[0];
    expect(row).toEqual({ token_hash: null, token_hash_next: null });
    // a token that still opens the door (another hub of the past, a race): the hello does not flip `failed` to `running`
    const token = await issueRunnerToken(t.tdb.db, m.id);
    const late = connectFakeAgent(t.wsBase, token, { managed: { machineId: m.id }, protocol: '1.27' });
    expect((await late.closed).code).toBe(CloseCode.InvalidToken);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('failed');
  }, 60_000);

  it('a provider that refuses the start: `failed` with the reason, no rejection left without a handler after the start timeout', async () => {
    const m = await user('refused@example.com');
    const stray: unknown[] = [];
    const onStray = (reason: unknown) => void stray.push(reason);
    process.on('unhandledRejection', onStray);
    const start = vi.spyOn(t.hub.processProvider!, 'start').mockRejectedValueOnce(new Error('no capacity'));
    await expect(t.hub.managed.ensureRunning(m.userId, m.id)).rejects.toMatchObject({ code: 'machine_failed' });
    await new Promise(r => setTimeout(r, START_MS + 1000));
    process.off('unhandledRejection', onStray);
    expect(stray).toEqual([]);
    expect((await t.hub.managed.machine(m.id))?.phase).toBe('failed');
    start.mockRestore();
  }, 60_000);
});

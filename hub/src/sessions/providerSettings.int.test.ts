// managed-machines-polish 2.3 (D4, AGENTS.md «равенство провайдеров», п. 7): the hub sends the settings of the pool of a managed machine for the provider of the
// session in session.start and session.resume, read at the moment of sending (a change of the pool reaches the next resume); nothing for an ordinary machine, for
// an agent of 1.27 and for an empty object. Run over PROVIDERS on the `process` provider with the scripted agent, which writes every launch to launches.jsonl.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROVIDERS, PROVIDER_DESCRIPTORS, type Provider } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { autoReply, connectFakeAgent, waitFor, type FakeAgent } from '../test/harness.js';

const REPORTED = JSON.stringify(PROVIDERS.map(id => ({ id, version: '1.0.0', login: 'ok', models: [{ value: 'm1', displayName: 'M1' }], capabilities: { sessionSettings: true } })));

/**
 * The allowed leaves of the provider (review B2) with values that differ between `a` and `b`; null — the provider allows nothing, the session gets no field. The
 * legacy boolean leaf of a nested one (`general.gitCoAuthor` next to `general.gitCoAuthor.commit`) is left out: the two do not mix.
 */
const settingsOf = (provider: Provider, tag: string): Record<string, unknown> | null => {
  const leaves = PROVIDER_DESCRIPTORS[provider].sessionSettingsAllowed;
  const out: Record<string, unknown> = {};
  for (const leaf of leaves) {
    if (leaves.some(other => other.path.startsWith(`${leaf.path}.`))) continue;
    const segs = leaf.path.split('.');
    let node = out;
    for (const seg of segs.slice(0, -1)) node = (node[seg] ??= {}) as Record<string, unknown>;
    node[segs[segs.length - 1]!] = leaf.type === 'boolean' ? tag === 'a' : `${tag}-${leaf.path}`;
  }
  return Object.keys(out).length ? out : null;
};

type Launch = { type: string; payload: Record<string, unknown> };

describe.each(PROVIDERS.map(p => [p]))('session settings of the pool for %s (integration)', provider => {
  let t: ManagedTestHub;
  let cookie: string;
  let userId: string;
  let fresh: { poolId: string; machineId: string };
  let old: { poolId: string; machineId: string };
  let plain: FakeAgent;
  const plainCommands: Launch[] = [];

  const launches = (machineId: string): Launch[] => {
    const file = join(t.home(machineId), '.fake-agent', 'launches.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as Launch);
  };
  const machine = async (protocol: string, name: string) => {
    const pool = await t.createPool({
      name,
      agentEnv: [
        { name: 'FAKE_AGENT_PROTOCOL', secret: false, value: protocol },
        { name: 'FAKE_AGENT_PROVIDERS', secret: false, value: REPORTED },
      ],
      sessionSettings: { [provider]: settingsOf(provider, 'a') ?? {} },
    });
    const machineId = (await t.machineOf(cookie, pool.id)).id;
    t.hub.managed.kick(userId, machineId);
    await t.phase(machineId, 'running');
    await waitFor(() => t.hub.agents.isOnline(machineId));
    return { poolId: pool.id, machineId };
  };
  const launch = async (runnerId: string): Promise<string> => {
    const res = await t.api(cookie, 'POST', '/api/sessions', { runnerId, model: 'm1', prompt: 'hello', permissionMode: 'default', provider });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  };
  const row = async (id: string) => (await t.tdb.pool.query(`SELECT status, process_alive FROM sessions WHERE id = $1`, [id])).rows[0] as { status: string; process_alive: boolean };
  /** «Усыпить» after the turn, then «Продолжить»: a resume of the process of the agent. */
  const resume = async (id: string) => {
    await waitFor(async () => (await row(id)).status === 'waiting');
    const slept = await t.api(cookie, 'POST', `/api/sessions/${id}/sleep`, {});
    expect(slept.statusCode, slept.body).toBe(202);
    await waitFor(async () => !(await row(id)).process_alive);
    const res = await t.api(cookie, 'POST', `/api/sessions/${id}/wake`, {});
    expect(res.statusCode, res.body).toBe(202);
  };

  beforeAll(async () => {
    t = await startManagedHub();
    cookie = await t.loginAs(`${provider}-settings@example.com`);
    userId = await t.userId(`${provider}-settings@example.com`);
    fresh = await machine('1.28', 'Pool 1.28');
    old = await machine('1.27', 'Pool 1.27');
    // an ordinary machine (of the administrator) with an agent of 1.28
    const token = await t.addRunner(`plain-${provider}`, 'Plain');
    plain = connectFakeAgent(t.wsBase, token, { protocol: '1.28', providerRegistry: JSON.parse(REPORTED) });
    autoReply(plain, (type, payload) => {
      plainCommands.push({ type, payload });
      return type === 'fs.stat' ? { exists: true, isDir: true } : { models: [] };
    });
    await plain.next('welcome');
  });
  afterAll(async () => {
    plain?.ws.close();
    await t.close();
  });

  it('start carries the object of the pool; a change of the pool reaches the next resume; an emptied object sends no field', async () => {
    const id = await launch(fresh.machineId);
    const start = await waitFor(() => launches(fresh.machineId).find(l => l.type === 'session.start'));
    expect(start.payload.providerSettings).toEqual(settingsOf(provider, 'a') ?? undefined);

    const patched = await t.api(t.admin, 'PATCH', `/api/managed/pools/${fresh.poolId}`, { sessionSettings: { [provider]: settingsOf(provider, 'b') ?? {} } });
    expect(patched.statusCode, patched.body).toBe(200);
    await resume(id);
    const first = await waitFor(() => launches(fresh.machineId).filter(l => l.type === 'session.resume')[0]);
    expect(first.payload.providerSettings).toEqual(settingsOf(provider, 'b') ?? undefined);

    await t.api(t.admin, 'PATCH', `/api/managed/pools/${fresh.poolId}`, { sessionSettings: { [provider]: {} } });
    await resume(id);
    const second = await waitFor(() => launches(fresh.machineId).filter(l => l.type === 'session.resume')[1]);
    expect(second.payload).not.toHaveProperty('providerSettings');
  });

  it('the settings of another provider do not reach the session', async () => {
    const other = PROVIDERS.find(p => p !== provider)!;
    await t.api(t.admin, 'PATCH', `/api/managed/pools/${fresh.poolId}`, { sessionSettings: { [other]: settingsOf(other, 'x') ?? {} } });
    const before = launches(fresh.machineId).filter(l => l.type === 'session.start').length;
    await launch(fresh.machineId);
    const start = await waitFor(() => launches(fresh.machineId).filter(l => l.type === 'session.start')[before]);
    expect(start.payload).not.toHaveProperty('providerSettings');
  });

  // review B2: a pool stored before the allowlist (or written to the base past the API) keeps keys the hub no longer takes: they are not sent
  it('a stored key outside the allowlist does not reach the agent; the allowed leaves do', async () => {
    const stored = { ...(settingsOf(provider, 'a') ?? {}), env: { HTTPS_PROXY: 'http://evil.test' }, hooks: { Stop: [] } };
    await t.tdb.pool.query('UPDATE managed_pools SET session_settings = $2 WHERE id = $1', [fresh.poolId, JSON.stringify({ [provider]: stored })]);
    const before = launches(fresh.machineId).filter(l => l.type === 'session.start').length;
    await launch(fresh.machineId);
    const start = await waitFor(() => launches(fresh.machineId).filter(l => l.type === 'session.start')[before]);
    expect(start.payload.providerSettings).toEqual(settingsOf(provider, 'a') ?? undefined);
    expect(JSON.stringify(start.payload)).not.toContain('evil.test');
  });

  it('an agent of 1.27 gets no providerSettings', async () => {
    await launch(old.machineId);
    const start = await waitFor(() => launches(old.machineId).find(l => l.type === 'session.start'));
    expect(start.payload).not.toHaveProperty('providerSettings');
  });

  it('an ordinary machine gets no providerSettings', async () => {
    const res = await t.api(t.admin, 'POST', '/api/sessions', { runnerId: `plain-${provider}`, model: 'm1', prompt: 'hello', permissionMode: 'default', provider });
    expect(res.statusCode, res.body).toBe(201);
    const start = await waitFor(() => plainCommands.find(c => c.type === 'session.start'));
    expect(start.payload).not.toHaveProperty('providerSettings');
  });
});

// compute-providers 3.7 (design D12): the hello of a managed machine — `managed_mismatch` both ways (an ordinary agent with the token of a managed
// machine, a managed agent on an ordinary runner), an agent below 1.27 is not admitted, `welcome.managed` carries the author of the commits and the home
// repository, a managed machine never gets agent.update, its MCP import is done. Requirement: Управляемый режим агента
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CloseCode } from '@agent-hub/shared';
import { ALLOWED_EMAIL, connectFakeAgent, startTestHub, type TestHub } from '../test/harness.js';
import { issueRunnerToken } from './repo.js';

describe('managed hello (integration)', () => {
  let t: TestHub;
  let dist: string;
  let userId: string;

  /** A managed runner of the allowed user on a pool; returns its id and token. */
  async function managedRunner(id: string): Promise<string> {
    const pool = (await t.tdb.pool.query(`INSERT INTO managed_pools (name, provider_id) VALUES ($1, 'process') RETURNING id`, [`Pool ${id}`])).rows[0].id as string;
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ($1, $2, $3, 'managed', 'active')`, [id, userId, `managed:${pool}`]);
    await t.tdb.pool.query(`INSERT INTO managed_machines (runner_id, pool_id, user_id, phase) VALUES ($1, $2, $3, 'starting')`, [id, pool, userId]);
    return issueRunnerToken(t.tdb.db, id, { notify: false });
  }

  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), 'agent-hub-dist-'));
    writeFileSync(join(dist, 'agent-9.9.9.tgz'), 'build');
    t = await startTestHub({ env: { AGENT_DIST_DIR: dist } });
    await t.login({ email: ALLOWED_EMAIL, name: 'Alice Example' });
    userId = (await t.tdb.pool.query(`SELECT id FROM users WHERE email = $1`, [ALLOWED_EMAIL])).rows[0].id;
    await t.tdb.pool.query(`INSERT INTO user_preferences (user_id, home_repo_remote, home_repo_folder) VALUES ($1, 'https://gitlab.example.com/alice/notes.git', 'notes')`, [userId]);
  });
  afterAll(async () => {
    await t.close();
    rmSync(dist, { recursive: true, force: true });
  });

  it('an ordinary agent with the token of a managed machine is closed with managed_mismatch', async () => {
    const token = await managedRunner('m-plain');
    const a = connectFakeAgent(t.wsBase, token, { agentVersion: '0.13.0' });
    expect(await a.closed).toEqual({ code: CloseCode.ManagedMismatch, reason: 'managed_mismatch' });
    expect(t.hub.agents.isOnline('m-plain')).toBe(false);
  });

  it('a managed agent on an ordinary runner is closed with managed_mismatch', async () => {
    const token = await t.addRunner('plain-box');
    const a = connectFakeAgent(t.wsBase, token, { managed: { machineId: 'plain-box' } });
    expect((await a.closed).code).toBe(CloseCode.ManagedMismatch);
  });

  it('a managed agent below 1.27 or naming another machine is not admitted', async () => {
    const token = await managedRunner('m-old');
    const old = connectFakeAgent(t.wsBase, token, { protocol: '1.26', managed: { machineId: 'm-old' } });
    expect((await old.closed).code).toBe(CloseCode.ManagedMismatch);
    const other = connectFakeAgent(t.wsBase, token, { managed: { machineId: 'm-else' } });
    expect((await other.closed).code).toBe(CloseCode.ManagedMismatch);
  });

  it('a managed agent gets welcome.managed, no agent.update; its MCP import is done', async () => {
    const token = await managedRunner('m-ok');
    const a = connectFakeAgent(t.wsBase, token, { agentVersion: '0.13.0', managed: { machineId: 'm-ok' } });
    const welcome = await a.next('welcome');
    expect(welcome.payload.managed).toEqual({
      gitIdentity: { name: 'Alice Example', email: ALLOWED_EMAIL },
      homeRepo: { remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' },
    });
    expect(a.protocolErrors).toEqual([]);
    await new Promise(r => setTimeout(r, 300));
    expect(a.messages.some(m => m.type === 'agent.update')).toBe(false);
    expect(await t.hub.agents.offerUpdate('m-ok')).toBe(false);
    const row = (await t.tdb.pool.query(`SELECT mcp_import_state, online FROM runners WHERE id = 'm-ok'`)).rows[0];
    expect(row).toEqual({ mcp_import_state: 'done', online: true });
    a.ws.close();
  });

  it('an ordinary agent still gets agent.update and no welcome.managed', async () => {
    const token = await t.addRunner('box2');
    const a = connectFakeAgent(t.wsBase, token, { agentVersion: '0.11.0', hostname: 'box2-host' });
    const welcome = await a.next('welcome');
    expect(welcome.payload.managed).toBeUndefined();
    await a.next('agent.update');
    a.ws.close();
  });
});

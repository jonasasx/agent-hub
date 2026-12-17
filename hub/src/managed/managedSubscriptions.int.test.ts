// compute-providers 8.2 (spec subscriptions «Подписки на управляемой машине»), every provider: a provider with subscriptions needs a subscription of the
// user or a sign-in of the machine itself — without both the launch is 422 `subscription_required` and the machine does not start; with a subscription
// the machine starts and the session runs under it; a provider without subscriptions goes by its own kind of sign-in. The homes of the device-code
// provider reach a managed machine as they reach an ordinary one. The expectation follows the descriptor, never the name.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CODEX_HOMES_SYNC_CAPABILITY, PROVIDERS, providerDescriptor, providerHas, type Provider } from '@agent-hub/shared';
import { startManagedHub, TEST_KEY, type ManagedTestHub } from '../test/managed.js';
import { autoReply, connectFakeAgent, waitFor } from '../test/harness.js';
import { encryptToken, tokenKey } from '../subscriptions/crypto.js';
import { issueRunnerToken } from '../runners/repo.js';

describe('subscriptions on a managed machine (integration, every provider)', () => {
  let t: ManagedTestHub;
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub();
    poolId = (await t.createPool()).id;
  });
  afterAll(async () => {
    await t.close();
  });

  async function subscribe(userId: string, provider: Provider): Promise<string> {
    const id = (
      await t.tdb.pool.query(`INSERT INTO subscriptions (user_id, name, token_enc, token_hint, position, provider) VALUES ($1, $2, '\\x00', '1234', 0, $3) RETURNING id`, [
        userId,
        `${provider} work`,
        provider,
      ])
    ).rows[0].id as string;
    const secret = providerDescriptor(provider).login === 'device-code' ? JSON.stringify({ tokens: { account_id: 'acct-1234', access_token: 'a' } }) : 'sk-test-token-1234';
    await t.tdb.pool.query(`UPDATE subscriptions SET token_enc = $1 WHERE id = $2`, [encryptToken(tokenKey(TEST_KEY), id, secret), id]);
    return id;
  }

  it.each(PROVIDERS.map(p => [p]))('%s: the rule of its kind of sign-in before the machine starts', async provider => {
    const email = `sub-${provider}@example.com`;
    const cookie = await t.loginAs(email);
    const userId = await t.userId(email);
    const m = await t.machineOf(cookie, poolId);
    const start = vi.spyOn(t.hub.processProvider!, 'start');
    const launch = () => t.api(cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider });
    if (providerHas(provider, 'subscriptions')) {
      const refused = await launch();
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({ error: 'subscription_required', provider });
      expect(start).not.toHaveBeenCalled();
      expect((await t.hub.managed.machine(m.id))?.phase).toBe('absent');
      await subscribe(userId, provider);
    }
    const starting = await launch();
    expect(starting.statusCode).toBe(202);
    expect(starting.json().error).toBe('machine_starting');
    await t.phase(m.id, 'running');
    await waitFor(() => t.hub.agents.isOnline(m.id));
    const created = await launch();
    expect(created.statusCode).toBe(201);
    const row = (await t.tdb.pool.query(`SELECT subscription_id FROM sessions WHERE id = $1`, [created.json().id])).rows[0];
    if (providerHas(provider, 'subscriptions')) expect(row.subscription_id).not.toBeNull();
    else expect(row.subscription_id).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
    start.mockRestore();
  });

  it('the homes of the device-code subscriptions reach a managed machine on its hello', async () => {
    const email = 'homes@example.com';
    await t.loginAs(email);
    const userId = await t.userId(email);
    const homes = PROVIDERS.filter(p => providerHas(p, 'subscriptions') && providerDescriptor(p).login === 'device-code');
    const ids = await Promise.all(homes.map(p => subscribe(userId, p)));
    await t.tdb.pool.query(`INSERT INTO runners (id, user_id, name, kind, state) VALUES ('m-homes', $1, 'managed:h', 'managed', 'active')`, [userId]);
    const a = connectFakeAgent(t.wsBase, await issueRunnerToken(t.tdb.db, 'm-homes', { notify: false }), {
      hostname: 'm-homes-host',
      capabilities: [CODEX_HOMES_SYNC_CAPABILITY],
      managed: { machineId: 'm-homes' },
    });
    autoReply(a, () => ({}));
    await a.next('welcome');
    for (const id of ids) await waitFor(() => a.messages.some(m => m.type === 'provider.credentials.sync' && (m.payload.keep as string[]).includes(id)));
    a.ws.close();
  });

  // managed-open-access 1.6 (spec managed-pool-access «Подсказка подписки площадки»)
  it('the refusal without a subscription carries the hint of the pool, the same for every provider with subscriptions', async () => {
    const hint = 'The office hands out subscriptions';
    expect((await t.api(t.admin, 'PATCH', `/api/managed/pools/${poolId}`, { subscriptionHint: hint })).statusCode).toBe(200);
    try {
      const cookie = await t.loginAs('hint-sub@example.com');
      const m = await t.machineOf(cookie, poolId);
      expect(m.managed?.subscriptionHint).toBe(hint);
      for (const provider of PROVIDERS.filter(p => providerHas(p, 'subscriptions'))) {
        const refused = await t.api(cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider });
        expect(refused.statusCode).toBe(422);
        expect(refused.json()).toMatchObject({ error: 'subscription_required', provider, hint });
        expect(JSON.stringify(refused.json())).toContain(hint);
      }
    } finally {
      await t.api(t.admin, 'PATCH', `/api/managed/pools/${poolId}`, { subscriptionHint: null });
    }
  });
});

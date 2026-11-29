// provider-unification 8.2: the last choice of a subscription is a row per (user, provider) in user_last_subscription (migration 063).
// A choice of one provider never moves the choice of another; the old columns of users are neither read nor written.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEVICE_SUBSCRIPTION_PROVIDER, MACHINE_SUBSCRIPTION_PROVIDER } from '@agent-hub/shared';
import { createTestDb, type TestDb } from '../test/db.js';
import { SubscriptionService } from './service.js';
import { decryptToken, tokenKey } from './crypto.js';

const KEY = randomBytes(32).toString('base64');
const TOKEN = (n: string) => `sk-ant-oat01-${n.padEnd(30, 'x')}`;
const AUTH = (n: string) => JSON.stringify({ last_refresh: '2026-10-31T10:00:00Z', n, tokens: { account_id: `acc-${n}` } });

describe('last choice of a subscription per provider', () => {
  let t: TestDb;
  let svc: SubscriptionService;
  let userId: string;
  const events: string[] = [];
  beforeAll(async () => {
    t = await createTestDb();
    userId = (await t.pool.query(`INSERT INTO users (email) VALUES ('lc@x.y') RETURNING id`)).rows[0].id as string;
    const ui = { broadcast: (_u: string, m: { type: string }) => events.push(m.type) } as never;
    svc = new SubscriptionService({ db: t.db, ui, log: { info: () => undefined, warn: () => undefined }, key: KEY, connectorsHint: false });
  });
  afterAll(() => t.drop());

  const rows = async () => (await t.pool.query(`SELECT provider, subscription_id FROM user_last_subscription WHERE user_id = $1 ORDER BY provider`, [userId])).rows;
  const columns = async () => (await t.pool.query(`SELECT last_subscription_id, last_codex_subscription_id FROM users WHERE id = $1`, [userId])).rows[0];

  it('a choice of one provider is kept apart from the other, and reads and writes only the new table', async () => {
    const a1 = (await svc.create(userId, { name: 'A1', token: TOKEN('a1') })).id;
    const a2 = (await svc.create(userId, { name: 'A2', token: TOKEN('a2') })).id;
    const d1 = (await svc.createFromLogin(userId, 'D1', AUTH('1'))).id;
    const d2 = (await svc.createFromLogin(userId, 'D2', AUTH('2'))).id;
    expect(await rows()).toEqual([]);
    // no choice: the first active of each provider
    let l = await svc.list(userId);
    expect(l.byProvider[MACHINE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: null, defaultId: a1 });
    expect(l.byProvider[DEVICE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: null, defaultId: d1 });

    events.length = 0;
    await svc.setLastChoice(userId, a2);
    expect(events).toContain('subscriptions.changed');
    l = await svc.list(userId);
    expect(l.byProvider[MACHINE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: a2, defaultId: a2 });
    expect(l.byProvider[DEVICE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: null, defaultId: d1 });
    // the legacy top-level fields describe the pasted-token provider
    expect(l).toMatchObject({ lastChoiceId: a2, defaultId: a2 });

    await svc.setLastChoice(userId, d2);
    l = await svc.list(userId);
    expect(l.byProvider[MACHINE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: a2 });
    expect(l.byProvider[DEVICE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: d2, defaultId: d2 });
    expect(await rows()).toEqual(expect.arrayContaining([expect.objectContaining({ subscription_id: a2 }), expect.objectContaining({ subscription_id: d2 })]));
    expect(await rows()).toHaveLength(2);

    // the same choice again is not a change; another choice of the same provider replaces the row, the other row stays
    events.length = 0;
    await svc.setLastChoice(userId, d2);
    expect(events).toEqual([]);
    await svc.setLastChoice(userId, d1);
    expect((await svc.list(userId)).byProvider[MACHINE_SUBSCRIPTION_PROVIDER].lastChoiceId).toBe(a2);
    expect(await rows()).toHaveLength(2);

    // the legacy columns are not touched
    expect(await columns()).toEqual({ last_subscription_id: null, last_codex_subscription_id: null });
    // a retired choice falls back to the first active one of its provider only
    await svc.patch(userId, a2, { retired: true });
    l = await svc.list(userId);
    expect(l.byProvider[MACHINE_SUBSCRIPTION_PROVIDER].defaultId).toBe(a1);
    expect(l.byProvider[DEVICE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: d1, defaultId: d1 });
  });

  it('a value in the legacy column is not a choice', async () => {
    const other = (await t.pool.query(`INSERT INTO users (email) VALUES ('lc2@x.y') RETURNING id`)).rows[0].id as string;
    const id = (await svc.create(other, { name: 'Z', token: TOKEN('z') })).id;
    const id2 = (await svc.create(other, { name: 'Y', token: TOKEN('y') })).id;
    await t.pool.query(`UPDATE users SET last_subscription_id = $1 WHERE id = $2`, [id2, other]);
    expect((await svc.list(other)).byProvider[MACHINE_SUBSCRIPTION_PROVIDER]).toMatchObject({ lastChoiceId: null, defaultId: id });
  });

  it('an update of the credential from an agent for a pasted token is not applied', async () => {
    const id = (await svc.create(userId, { name: 'Token', token: TOKEN('tok') })).id;
    await svc.refreshFromAgent(id, AUTH('9'));
    const r = await t.pool.query(`SELECT token_enc FROM subscriptions WHERE id = $1`, [id]);
    expect(decryptToken(tokenKey(KEY), id, r.rows[0].token_enc)).toBe(TOKEN('tok'));
  });
});

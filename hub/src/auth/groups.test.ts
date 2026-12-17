// compute-providers 8.1 (design D10, spec account-auth «Группы пользователя из провайдера входа»): the groups of the claim — the last segment of a path,
// distinct, at most 200 of up to 200 characters, an absent claim is no list; the sign-in stores them (id token, else userinfo) and the administrator sees
// them; a group removed at the next sign-in is gone, and so is the pool it admitted to.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdminUserView, RunnerView } from '@agent-hub/shared';
import { claimValue, GROUPS_MAX, parseGroups } from './groups.js';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { MemoryProvider } from '../managed/fixtures/memoryProvider.js';

describe('parseGroups', () => {
  it('takes the last segment of a path, drops duplicates and non-strings', () => {
    expect(parseGroups(['/staff', '/staff/agents-pilot', 'plain', 'plain', 7, null, '/'])).toEqual(['staff', 'agents-pilot', 'plain']);
    expect(parseGroups('/one/two')).toEqual(['two']);
  });
  it('no claim is null; an empty list stays empty; the bounds hold', () => {
    expect(parseGroups(undefined)).toBeNull();
    expect(parseGroups(null)).toBeNull();
    expect(parseGroups([])).toEqual([]);
    expect(parseGroups(['x'.repeat(201), 'ok'])).toEqual(['ok']);
    expect(parseGroups(Array.from({ length: 300 }, (_, i) => `g${i}`))).toHaveLength(GROUPS_MAX);
  });
  it('a claim name with a dot is a path when the whole name is not a claim', () => {
    expect(claimValue({ realm_access: { groups: ['a'] } }, 'realm_access.groups')).toEqual(['a']);
    expect(claimValue({ 'realm_access.groups': ['b'] }, 'realm_access.groups')).toEqual(['b']);
    expect(claimValue({}, 'groups')).toBeUndefined();
  });
});

describe('groups of the sign-in (integration)', () => {
  let t: ManagedTestHub;
  const logs: string[] = [];

  beforeAll(async () => {
    t = await startManagedHub({ logStream: { write: line => void logs.push(line) }, managed: { providers: [new MemoryProvider()] } });
    await t.createPool({ name: 'Pilot', providerId: 'memory', config: { endpoint: 'https://x' }, accessGroups: ['agents-pilot'] });
  });
  afterAll(async () => {
    await t.close();
  });

  const groupsOf = async (email: string) => (await t.tdb.pool.query(`SELECT groups, groups_at FROM users WHERE email = $1`, [email])).rows[0] as { groups: string[]; groups_at: Date | null };
  const pools = async (cookie: string) => ((await t.api(cookie, 'GET', '/api/runners')).json().runners as RunnerView[]).filter(r => r.kind === 'managed').map(r => r.name);

  it('the id token claim is stored with its time and replaced at the next sign-in; the pool follows', async () => {
    const cookie = await t.login({ email: 'kate@example.com', groups: ['/staff', '/staff/agents-pilot'] });
    const first = await groupsOf('kate@example.com');
    expect(first.groups).toEqual(['staff', 'agents-pilot']);
    expect(first.groups_at).not.toBeNull();
    expect(await pools(cookie)).toEqual(['Pilot']);
    const again = await t.login({ email: 'kate@example.com', groups: ['/staff'] });
    expect((await groupsOf('kate@example.com')).groups).toEqual(['staff']);
    expect(await pools(again)).toEqual([]);
  });

  it('without the claim in the id token the groups come from userinfo; without any claim — an empty list', async () => {
    await t.login({ email: 'lena@example.com', userinfoGroups: ['/team/agents-pilot'] });
    expect((await groupsOf('lena@example.com')).groups).toEqual(['agents-pilot']);
    await t.login({ email: 'lena@example.com' });
    expect((await groupsOf('lena@example.com')).groups).toEqual([]);
  });

  it('userinfo that fails (a fault of the provider, not a missing claim) keeps the groups of the last sign-in: the pool stays', async () => {
    const cookie = await t.login({ email: 'nina@example.com', userinfoGroups: ['/team/agents-pilot'] });
    expect(await pools(cookie)).toEqual(['Pilot']);
    const before = await groupsOf('nina@example.com');
    const again = await t.login({ email: 'nina@example.com', userinfoFails: true });
    const after = await groupsOf('nina@example.com');
    expect(after.groups).toEqual(['agents-pilot']);
    expect(after.groups_at).toEqual(before.groups_at);
    expect(await pools(again)).toEqual(['Pilot']);
    expect(logs.join('\n')).not.toContain('older than 7 days');
    // userinfo keeps failing a week later: still the same groups, and a warning
    await t.tdb.pool.query(`UPDATE users SET groups_at = now() - interval '8 days' WHERE email = 'nina@example.com'`);
    await t.login({ email: 'nina@example.com', userinfoFails: true });
    expect((await groupsOf('nina@example.com')).groups).toEqual(['agents-pilot']);
    expect(logs.join('\n')).toContain('the stored groups of the user are older than 7 days');
  });

  it('the administrator sees the groups in the list of users', async () => {
    await t.login({ email: 'mike@example.com', groups: ['ops'] });
    const users = (await t.api(t.admin, 'GET', '/api/admin/users')).json().users as AdminUserView[];
    expect(users.find(u => u.email === 'mike@example.com')?.groups).toEqual(['ops']);
  });
});

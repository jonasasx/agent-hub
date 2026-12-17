// compute-providers 3.11, 3.12 (design D10, D13): deactivation — a disabled user's machine stops with a date of the disk deletion, a user back before it
// cancels it, past it the provider destroys the machine and the runner is revoked (its sessions read-only); the administrator's «Усыпить» and «Удалить
// машину и диск» (409 `machine_busy` while something keeps the machine awake). Requirements: Деактивация пользователя; Личная машина пользователя в списке машин
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ManagedPoolMachineView } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';

const DAY = 24 * 60 * 60_000;

describe('deactivation and deletion of managed machines (integration, process provider)', () => {
  let t: ManagedTestHub;
  let clock = Date.now();
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub({ managed: { now: () => new Date(clock) } });
    poolId = (await t.createPool({ diskRetentionDays: 30 })).id;
  });
  afterAll(async () => {
    await t.close();
  });

  async function running(email: string) {
    const cookie = await t.loginAs(email);
    const userId = await t.userId(email);
    const m = await t.machineOf(cookie, poolId);
    await t.hub.managed.ensureRunning(userId, m.id);
    return { cookie, userId, id: m.id };
  }

  it('a disabled user: the machine stops, the disk is deleted after the retention; back before it — the deletion is cancelled', async () => {
    const m = await running('leaver@example.com');
    expect((await t.api(t.admin, 'POST', `/api/admin/users/${m.userId}/disable`, {})).statusCode).toBe(200);
    await t.hub.managed.lifecycle();
    const row = await t.hub.managed.machine(m.id);
    expect(row?.phase).toBe('asleep');
    expect(row?.disk_delete_after?.getTime()).toBe(clock + 30 * DAY);
    const list = (await t.api(t.admin, 'GET', `/api/managed/pools/${poolId}/machines`)).json().machines as ManagedPoolMachineView[];
    expect(list.find(x => x.runnerId === m.id)).toMatchObject({ userEmail: 'leaver@example.com', phase: 'asleep', diskDeleteAfter: new Date(clock + 30 * DAY).toISOString() });
    // ten days later the user is back
    clock += 10 * DAY;
    await t.api(t.admin, 'POST', `/api/admin/users/${m.userId}/enable`, {});
    await t.hub.managed.lifecycle();
    expect((await t.hub.managed.machine(m.id))?.disk_delete_after).toBeNull();
    expect(existsSync(t.home(m.id))).toBe(true);
  });

  it('past the retention the machine and its disk are destroyed; the runner is revoked, its sessions are read-only', async () => {
    const m = await running('gone-for-good@example.com');
    const created = await t.api(m.cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen' });
    const sid = created.json().id as string;
    await t.api(t.admin, 'POST', `/api/admin/users/${m.userId}/disable`, {});
    await t.hub.managed.lifecycle();
    clock += 31 * DAY;
    await t.hub.managed.lifecycle();
    expect(await t.hub.managed.machine(m.id)).toBeUndefined();
    expect(existsSync(t.home(m.id))).toBe(false);
    const runner = (await t.tdb.pool.query(`SELECT state, token_hash FROM runners WHERE id = $1`, [m.id])).rows[0];
    expect(runner).toEqual({ state: 'disabled', token_hash: null });
    await t.api(t.admin, 'POST', `/api/admin/users/${m.userId}/enable`, {});
    const cookie = await t.loginAs('gone-for-good@example.com');
    const send = await t.api(cookie, 'POST', `/api/sessions/${sid}/messages`, { text: 'x', clientUuid: randomUUID() });
    expect(send.statusCode).toBe(423);
    // the user is admitted again: a new machine row (a new runner) for the pool
    const again = await t.machineOf(cookie, poolId);
    expect(again.id).not.toBe(m.id);
    expect(again.managed?.phase).toBe('absent');
  });

  it('«Усыпить» by the administrator; another user gets 404; «Удалить машину и диск» is 409 machine_busy during a turn, then goes with force', async () => {
    const m = await running('busy@example.com');
    const created = await t.api(m.cookie, 'POST', '/api/sessions', { runnerId: m.id, model: 'm1', prompt: 'long work [hold]', permissionMode: 'default', provider: 'qwen' });
    expect(created.statusCode).toBe(201);
    const other = await t.loginAs('nosy@example.com');
    expect((await t.api(other, 'POST', `/api/managed/machines/${m.id}/sleep`, {})).statusCode).toBe(404);
    expect((await t.api(other, 'DELETE', `/api/managed/machines/${m.id}`)).statusCode).toBe(403);
    await waitFor(async () => ((await t.hub.managed.refresh(m.id)).length > 0 ? true : false));
    const busy = await t.api(t.admin, 'DELETE', `/api/managed/machines/${m.id}`);
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ error: 'machine_busy', reasons: [{ kind: 'turn', sessionId: created.json().id }] });
    const sleepBusy = await t.api(t.admin, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    expect(sleepBusy.statusCode).toBe(409);
    const forced = await t.api(t.admin, 'DELETE', `/api/managed/machines/${m.id}?force=true`);
    expect(forced.statusCode).toBe(204);
    expect(await t.hub.managed.machine(m.id)).toBeUndefined();
  });
});

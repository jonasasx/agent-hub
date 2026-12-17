// Managed machines (change `compute-providers`, design D3, D10): who may use a pool, and the row of the machine of a user — created ahead (phase `absent`)
// the first time a permitted user lists the machines, so the machine has a runner id from the start.
// Requirement: Допуск к площадке; Личная машина пользователя в списке машин
import { createHmac } from 'node:crypto';
import type { Db } from '../db/db.js';
import { newRunnerId } from '../runners/repo.js';

/** The access lists of a pool (change `managed-open-access`, D1). */
export interface PoolAccess {
  access_groups: readonly string[];
  access_users: readonly string[];
}

/** What of a user the access decision reads. */
export interface AccessUser {
  groups: readonly string[];
  email: string;
}

/** The lists of a pool allow the user: both empty — everybody; else one of his groups is listed or his address is, without case. */
export function poolAllows(pool: PoolAccess, user: AccessUser): boolean {
  if (pool.access_groups.length === 0 && pool.access_users.length === 0) return true;
  const mine = new Set(user.groups.map(g => g.toLowerCase()));
  if (pool.access_groups.some(g => mine.has(g.toLowerCase()))) return true;
  const email = user.email.toLowerCase();
  return pool.access_users.some(a => a.toLowerCase() === email);
}

/** The stored name of the runner of a managed machine; the list shows the name of the pool instead (renaming the pool is seen at once). */
export function managedRunnerName(poolId: string): string {
  return `managed:${poolId}`;
}

/** The owner as the provider sees it: a keyed hash of the user id, never the address or the name (D1). */
export function ownerKeyOf(secret: string, userId: string): string {
  return createHmac('sha256', secret).update(`managed-owner:${userId}`).digest('hex').slice(0, 32);
}

/**
 * Creates the machine rows of the pools the user may use and does not have a machine on yet (idempotent: the row of the pool is locked, then checked).
 * A disabled user gets none. Returns the number created.
 */
export async function ensureMachineRows(db: Db, userId: string): Promise<number> {
  const user = await db.selectFrom('users').select(['status', 'groups', 'email']).where('id', '=', userId).executeTakeFirst();
  if (!user || user.status !== 'active') return 0;
  const pools = await db.selectFrom('managed_pools').select(['id', 'access_groups', 'access_users']).execute();
  const have = await db.selectFrom('managed_machines').select('pool_id').where('user_id', '=', userId).execute();
  const missing = pools.filter(p => poolAllows(p, user) && !have.some(h => h.pool_id === p.id));
  let created = 0;
  for (const p of missing) {
    const made = await db.transaction().execute(async tx => {
      const pool = await tx.selectFrom('managed_pools').select('id').where('id', '=', p.id).forUpdate().executeTakeFirst();
      if (!pool) return false;
      const exists = await tx.selectFrom('managed_machines').select('runner_id').where('pool_id', '=', p.id).where('user_id', '=', userId).executeTakeFirst();
      if (exists) return false;
      // a runner of this pool left revoked by an earlier deletion keeps its sessions; the new machine gets its own runner and name
      const name = managedRunnerName(p.id);
      const old = await tx.selectFrom('runners').select('id').where('user_id', '=', userId).where('name', '=', name).executeTakeFirst();
      if (old) {
        await tx
          .updateTable('runners')
          .set({ name: `${name}:${old.id}` })
          .where('id', '=', old.id)
          .execute();
      }
      const runnerId = newRunnerId();
      await tx.insertInto('runners').values({ id: runnerId, user_id: userId, name, kind: 'managed', state: 'active' }).execute();
      await tx.insertInto('managed_machines').values({ runner_id: runnerId, pool_id: p.id, user_id: userId }).execute();
      return true;
    });
    if (made) created++;
  }
  return created;
}

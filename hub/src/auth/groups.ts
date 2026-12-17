// The groups of a user from the sign-in (change `compute-providers`, design D10, spec account-auth «Группы пользователя из провайдера входа»): the claim
// OIDC_GROUPS_CLAIM of the id token, else of userinfo; a path `/a/b` gives `b`; at most 200 groups of up to 200 characters. Every sign-in replaces them.
import type { Db } from '../db/db.js';

export const GROUPS_MAX = 200;
export const GROUP_NAME_MAX = 200;

/** The value of a claim by its name; a dotted name (`realm_access.groups`) is looked up as a path when there is no claim of the whole name. */
export function claimValue(claims: Record<string, unknown> | undefined, name: string): unknown {
  if (!claims) return undefined;
  if (name in claims) return claims[name];
  let v: unknown = claims;
  for (const part of name.split('.')) {
    if (!v || typeof v !== 'object' || !(part in v)) return undefined;
    v = (v as Record<string, unknown>)[part];
  }
  return v;
}

/** The groups of a claim value: an array of strings (other items dropped), the last segment of a path, distinct, bounded; null — no claim. */
export function parseGroups(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const name = (item.split('/').filter(Boolean).pop() ?? '').trim();
    if (!name || name.length > GROUP_NAME_MAX || out.includes(name)) continue;
    out.push(name);
    if (out.length >= GROUPS_MAX) break;
  }
  return out;
}

/** The groups of the sign-in replace the stored ones; an absent claim stores an empty list. */
export async function storeGroups(db: Db, userId: string, groups: string[] | null | undefined, now = new Date()): Promise<void> {
  await db
    .updateTable('users')
    .set({ groups: groups ?? [], groups_at: now })
    .where('id', '=', userId)
    .execute();
}

// The home repository of a user (change `compute-providers`, design D9): a git remote and the folder it is cloned into under the home folder of each
// managed machine of the user. One rule for «Настройки → Git» (`GET/PUT /api/preferences/home-repo`) and the tools `home_repo_get`/`home_repo_set` of
// the sessions: `git@host:path` becomes `https://host/path.git`, the folder is one segment (else 400 `invalid_request`). A change clones the repository
// at once on a running managed machine of the user.
// Requirements: Домашний репозиторий пользователя; Домашний репозиторий и remote проекта из сессии
import { normalizeGitRemote, repoFolderFor, type HomeRepoView } from '@agent-hub/shared';
import type { Db } from '../db/db.js';
import { HttpError } from '../sessions/service.js';
import type { ManagedService } from './service.js';

export async function getHomeRepo(db: Db, userId: string): Promise<HomeRepoView> {
  const p = await db.selectFrom('user_preferences').select(['home_repo_remote', 'home_repo_folder']).where('user_id', '=', userId).executeTakeFirst();
  return { remote: p?.home_repo_remote ?? null, folder: p?.home_repo_remote ? (p.home_repo_folder ?? null) : null };
}

/** The checked value: `remote: null` removes it. Throws HttpError 400 `invalid_request` with the reason. */
export function checkHomeRepo(remote: string | null, folder: string | null | undefined): HomeRepoView {
  if (remote === null || remote.trim() === '') return { remote: null, folder: null };
  try {
    const normalized = normalizeGitRemote(remote);
    return { remote: normalized, folder: repoFolderFor(normalized, folder) };
  } catch (err) {
    throw new HttpError(400, 'invalid_request', (err as Error).message);
  }
}

/** Stores the home repository of the user; a running managed machine of the user clones it now (in the background). */
export async function setHomeRepo(db: Db, managed: ManagedService | null, userId: string, remote: string | null, folder: string | null | undefined): Promise<HomeRepoView> {
  const v = checkHomeRepo(remote, folder);
  await db
    .insertInto('user_preferences')
    .values({ user_id: userId, last_runner_id: null, last_provider: null, home_repo_remote: v.remote, home_repo_folder: v.folder })
    .onConflict(oc => oc.column('user_id').doUpdateSet({ home_repo_remote: v.remote, home_repo_folder: v.folder }))
    .execute();
  if (managed) await managed.homeRepoChanged(userId);
  return v;
}

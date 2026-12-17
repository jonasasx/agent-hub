// Git (change `compute-providers`, design D8, D9, D13): the hosts (the list is open to every user, changes to administrators only), the credentials of
// the user (personal token, «Выйти»), the OAuth sign-in (`/git/oauth/start`, `/git/oauth/callback`) and the home repository of the profile.
// Requirements: Git-хосты; Вход через OAuth; Личный токен; Домашний репозиторий пользователя
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { GitCredentialView, GitHostView, HomeRepoView } from '@agent-hub/shared';
import type { Db } from '../db/db.js';
import { HttpError } from '../sessions/service.js';
import { requireAdmin } from './multiUser.js';
import { gitSignInErrorPage } from './pages.js';
import { keyed } from '../texts.js';
import { OAuthPageError, createHostSchema, patchHostSchema, putCredentialSchema, type GitService } from '../git/service.js';
import { getHomeRepo, setHomeRepo } from '../managed/homeRepo.js';
import type { ManagedService } from '../managed/service.js';

function parse<T extends z.ZodType>(schema: T, v: unknown): z.infer<T> {
  const r = schema.safeParse(v ?? {});
  if (!r.success) throw new HttpError(400, 'invalid_request', z.prettifyError(r.error));
  return r.data;
}

const idParam = (req: FastifyRequest) => (req.params as { id: string }).id;
const homeRepoBody = z.object({ remote: z.string().max(2000).nullable(), folder: z.string().max(200).nullable().optional() }).strict();

export function registerGitApi(app: FastifyInstance, deps: { db: Db; git: GitService; managed: ManagedService | null }): void {
  const { db, git, managed } = deps;

  // ---------- hosts ----------

  app.get('/api/git/hosts', async (): Promise<{ hosts: GitHostView[] }> => ({ hosts: (await git.hosts()).map(h => git.hostView(h)) }));

  app.post('/api/git/hosts', { preHandler: requireAdmin }, async (req, reply) => {
    const h = await git.createHost(parse(createHostSchema, req.body));
    req.log.info({ hostId: h.id, host: h.host, kind: h.kind }, 'git host added');
    return reply.code(201).send(git.hostView(h));
  });

  app.patch('/api/git/hosts/:id', { preHandler: requireAdmin }, async (req): Promise<GitHostView> => git.hostView(await git.patchHost(idParam(req), parse(patchHostSchema, req.body))));

  app.delete('/api/git/hosts/:id', { preHandler: requireAdmin }, async (req, reply) => {
    await git.deleteHost(idParam(req));
    req.log.info({ hostId: idParam(req) }, 'git host deleted');
    return reply.code(204).send();
  });

  // ---------- credentials of the user ----------

  app.get('/api/git/credentials', async (req): Promise<{ credentials: GitCredentialView[] }> => ({ credentials: await git.credentials(req.user!.id) }));

  app.put('/api/git/credentials/:hostId', async (req, reply) => {
    await git.putToken(req.user!.id, (req.params as { hostId: string }).hostId, parse(putCredentialSchema, req.body));
    return reply.code(204).send();
  });

  app.delete('/api/git/credentials/:hostId', async (req, reply) => {
    await git.signOut(req.user!.id, (req.params as { hostId: string }).hostId);
    return reply.code(204).send();
  });

  // ---------- OAuth sign-in ----------

  app.get('/git/oauth/start', async (req, reply) => {
    const { hostId } = parse(z.object({ hostId: z.string().min(1).max(100) }), req.query);
    const url = await git.oauthStart(req.user!.id, hostId);
    reply.header('Cache-Control', 'no-store');
    return reply.redirect(url, 302);
  });

  app.get('/git/oauth/callback', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    try {
      await git.oauthCallback(req.user!.id, req.query as { state?: string; code?: string; error?: string; error_description?: string });
    } catch (err) {
      const reason = err instanceof OAuthPageError ? err.i18n : err instanceof HttpError && err.i18n ? err.i18n : keyed('hub.page.gitFailed.generic');
      if (!(err instanceof OAuthPageError)) req.log.warn({ err: (err as Error).message }, 'git oauth callback failed');
      return reply.code(400).type('text/html; charset=utf-8').send(gitSignInErrorPage(req.locale, reason));
    }
    return reply.redirect('/settings/git', 302);
  });

  // ---------- the home repository of the profile (D9) ----------

  app.get('/api/preferences/home-repo', async (req): Promise<HomeRepoView> => getHomeRepo(db, req.user!.id));

  app.put('/api/preferences/home-repo', async (req): Promise<HomeRepoView> => {
    const b = parse(homeRepoBody, req.body);
    return setHomeRepo(db, managed, req.user!.id, b.remote, b.folder);
  });
}

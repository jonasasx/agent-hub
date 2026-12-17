// Managed machines (change `compute-providers`, design D13): the providers and the pools (administrator only), the machines of a pool, «Усыпить машину»
// (the owner or an administrator) and «Удалить машину и диск» (administrator). A secret never leaves the hub; a machine of another user is 404.
// Requirements: Площадка управляемых машин; Личная машина пользователя в списке машин; Ручное усыпление машины; Деактивация пользователя
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ManagedDeniedResponse, ManagedPoolMachineView, ManagedPoolView, ManagedProviderView } from '@agent-hub/shared';
import { HttpError } from '../sessions/service.js';
import { requireAdmin } from './multiUser.js';
import { checkPoolSchema, createPoolSchema, patchPoolSchema } from '../managed/pools.js';
import type { ManagedService } from '../managed/service.js';

function parse<T extends z.ZodType>(schema: T, v: unknown): z.infer<T> {
  const r = schema.safeParse(v ?? {});
  if (!r.success) throw new HttpError(400, 'invalid_request', z.prettifyError(r.error));
  return r.data;
}

const idParam = (req: FastifyRequest) => (req.params as { id: string }).id;
const forceBody = z.object({ force: z.boolean().optional() });

export function registerManagedApi(app: FastifyInstance, deps: { managed: ManagedService }): void {
  const { managed } = deps;
  const pools = managed.pools;

  app.get('/api/managed/providers', { preHandler: requireAdmin }, async (): Promise<{ providers: ManagedProviderView[] }> => ({ providers: managed.registry.views() }));

  app.get('/api/managed/pools', { preHandler: requireAdmin }, async (): Promise<{ pools: ManagedPoolView[] }> => {
    const rows = await pools.list();
    return { pools: await Promise.all(rows.map(p => pools.view(p))) };
  });

  app.post('/api/managed/pools', { preHandler: requireAdmin }, async (req, reply) => {
    const p = await pools.create(req.user!.id, parse(createPoolSchema, req.body));
    req.log.info({ poolId: p.id, providerId: p.provider_id, status: p.status }, 'managed pool created');
    return reply.code(201).send(await pools.view(p));
  });

  app.post('/api/managed/pools/check', { preHandler: requireAdmin }, async req => pools.check(parse(checkPoolSchema, req.body)));

  app.patch('/api/managed/pools/:id', { preHandler: requireAdmin }, async (req): Promise<ManagedPoolView> => {
    const p = await pools.patch(idParam(req), parse(patchPoolSchema, req.body));
    req.log.info({ poolId: p.id, status: p.status }, 'managed pool changed');
    // the name and the access show in the lists of the users at once
    for (const m of await managed.poolMachines(p.id)) await managed.emit(m.machine.runner_id);
    return pools.view(p);
  });

  app.delete('/api/managed/pools/:id', { preHandler: requireAdmin }, async (req, reply) => {
    await pools.delete(idParam(req));
    req.log.info({ poolId: idParam(req) }, 'managed pool deleted');
    return reply.code(204).send();
  });

  app.get('/api/managed/pools/:id/machines', { preHandler: requireAdmin }, async (req): Promise<{ machines: ManagedPoolMachineView[] }> => {
    const pool = await pools.get(idParam(req));
    if (!pool) throw new HttpError(404, 'not_found', 'pool not found');
    const rows = await managed.poolMachines(pool.id);
    return {
      machines: rows.map(r => ({
        ...managed.machineView(r.machine, pool, r.agentVersion, { admin: true }),
        runnerId: r.machine.runner_id,
        userId: r.machine.user_id,
        userEmail: r.email,
        agentVersion: r.agentVersion,
        lastSeenAt: r.lastSeenAt ? r.lastSeenAt.toISOString() : null,
        startedAt: r.machine.started_at ? r.machine.started_at.toISOString() : null,
        stoppedAt: r.machine.stopped_at ? r.machine.stopped_at.toISOString() : null,
      })),
    };
  });

  // managed-open-access D2: the pools the user may not use and the administrator explained to him (every signed-in user asks for his own list)
  app.get('/api/managed/denied', async (req): Promise<ManagedDeniedResponse> => ({ pools: await managed.deniedPools(req.user!.id) }));

  // «Усыпить машину»: the owner of the machine or an administrator; anyone else — as a missing machine
  app.post('/api/managed/machines/:id/sleep', async (req, reply) => {
    const id = idParam(req);
    const m = await managed.machine(id);
    if (!m || (m.user_id !== req.user!.id && req.user!.role !== 'admin')) throw new HttpError(404, 'not_found', 'Machine not found');
    const { force } = parse(forceBody, req.body);
    await managed.sleepByUser(id, force === true);
    req.log.info({ runnerId: id, force: force === true, by: m.user_id === req.user!.id ? 'owner' : 'admin' }, 'managed machine put to sleep');
    return reply.code(202).send({ ok: true });
  });

  // «Удалить машину и диск» (administrator, after a confirmation in the interface)
  app.delete('/api/managed/machines/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const id = idParam(req);
    const force = (req.query as { force?: string }).force === 'true';
    await managed.deleteByAdmin(id, force);
    req.log.info({ runnerId: id, force }, 'managed machine deleted by an administrator');
    return reply.code(204).send();
  });
}

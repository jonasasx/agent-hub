// provider-parity R3 (design.md): the hub tells every machine of a user which Codex subscription homes may live. The
// keep-list is the source of truth, so a machine that was offline at a retire catches up on its next hello.
import type { FastifyBaseLogger } from 'fastify';
import { CODEX_HOMES_SYNC_CAPABILITY, SUBSCRIPTION_PROVIDERS, deviceLoginProviderSchema, type DeviceLoginProvider } from '@agent-hub/shared';
import type { Db } from '../db/db.js';
import type { HubBus } from '../bus.js';
import type { AgentConnection, AgentGateway } from '../runners/agentGateway.js';
import { subscriptionAdapter } from './adapters.js';

/** The providers whose credentials the machines keep a copy of (the adapter of their kind of sign-in says so). */
const HOME_PROVIDERS: readonly DeviceLoginProvider[] = SUBSCRIPTION_PROVIDERS.flatMap(p => {
  const device = deviceLoginProviderSchema.safeParse(p);
  return device.success && subscriptionAdapter(p).syncsHomes ? [device.data] : [];
});

export interface CodexHomesSyncOptions {
  db: Db;
  bus: HubBus;
  agents: Pick<AgentGateway, 'get' | 'ofUser'>;
  log: Pick<FastifyBaseLogger, 'warn'>;
}

export class CodexHomesSync {
  constructor(private readonly o: CodexHomesSyncOptions) {
    o.bus.on('agent.hello', runnerId => {
      const conn = o.agents.get(runnerId);
      if (conn) void this.sendTo([conn]);
    });
  }

  /** After a retire, a bring-back or a replaced credential (`forget`): every online machine of the user. */
  async sync(userId: string, forget: string[] = []): Promise<void> {
    await this.sendTo(this.o.agents.ofUser(userId), forget);
  }

  private async sendTo(conns: AgentConnection[], forget: string[] = []): Promise<void> {
    const capable = conns.filter(c => c.capabilities.includes(CODEX_HOMES_SYNC_CAPABILITY));
    if (!capable.length) return;
    for (const provider of HOME_PROVIDERS) {
      const keep = await this.keep(capable[0]!.userId, provider).catch((err: unknown) => {
        this.o.log.warn({ errorClass: err instanceof Error ? err.name : 'unknown' }, 'credential homes keep-list failed');
        return null;
      });
      if (!keep) continue;
      await Promise.all(
        capable.map(c =>
          c
            .request('provider.credentials.sync', { provider, keep, ...(forget.length ? { forget } : {}) })
            .catch((err: unknown) => this.o.log.warn({ runnerId: c.runnerId, errorClass: err instanceof Error ? err.name : 'unknown' }, 'credential homes sync failed')),
        ),
      );
    }
  }

  private async keep(userId: string, provider: DeviceLoginProvider): Promise<string[]> {
    const rows = await this.o.db.selectFrom('subscriptions').select('id').where('user_id', '=', userId).where('provider', '=', provider).where('retired_at', 'is', null).limit(1000).execute();
    return rows.map(r => r.id);
  }
}

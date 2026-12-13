import { GATEWAY_ROWS_MAX } from '@agent-hub/shared';

export interface GatewayRowKey {
  serverId: string;
  sessionId?: string;
}

/**
 * mcp-status-actualization D3: the gateway status rows this agent has sent the hub, by key. The list goes in hello, and the hub drops
 * the machine's other older rows — those of processes that are gone. A `stopped` row of a session leaves the ledger: its process is gone.
 */
export class GatewayRows {
  private readonly rows = new Map<string, GatewayRowKey>();

  note(payload: unknown): void {
    const p = payload as { serverId?: unknown; sessionId?: unknown; status?: unknown } | null;
    if (typeof p?.serverId !== 'string') return;
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : undefined;
    const key = `${p.serverId}|${sessionId ?? ''}`;
    if (sessionId && p.status === 'stopped') this.rows.delete(key);
    else this.rows.set(key, { serverId: p.serverId, ...(sessionId ? { sessionId } : {}) });
  }

  /** Undefined when there are more rows than hello may list: the hub then keeps its rows, as for an older agent. */
  list(): GatewayRowKey[] | undefined {
    return this.rows.size > GATEWAY_ROWS_MAX ? undefined : [...this.rows.values()];
  }
}

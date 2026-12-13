import { describe, expect, it } from 'vitest';
import { GATEWAY_ROWS_MAX } from '@agent-hub/shared';
import { GatewayRows } from './gatewayRows.js';

describe('GatewayRows (mcp-status-actualization D3)', () => {
  it('lists machine and session rows once per key', () => {
    const rows = new GatewayRows();
    rows.note({ serverId: 's1', status: 'ready' });
    rows.note({ serverId: 's1', status: 'failed' });
    rows.note({ serverId: 's1', sessionId: 'a', status: 'ready' });
    rows.note({ serverId: 's2', sessionId: 'a', status: 'failed' });
    expect(rows.list()).toEqual([{ serverId: 's1' }, { serverId: 's1', sessionId: 'a' }, { serverId: 's2', sessionId: 'a' }]);
  });

  it('forgets a stopped session row but keeps a stopped machine row', () => {
    const rows = new GatewayRows();
    rows.note({ serverId: 's1', sessionId: 'a', status: 'ready' });
    rows.note({ serverId: 's1', status: 'ready' });
    rows.note({ serverId: 's1', sessionId: 'a', status: 'stopped' });
    rows.note({ serverId: 's1', status: 'stopped' });
    expect(rows.list()).toEqual([{ serverId: 's1' }]);
  });

  it('ignores payloads without a server and sends no list above the hello limit', () => {
    const rows = new GatewayRows();
    rows.note({ status: 'ready' });
    rows.note(null);
    expect(rows.list()).toEqual([]);
    for (let i = 0; i <= GATEWAY_ROWS_MAX; i += 1) rows.note({ serverId: `s${i}`, status: 'ready' });
    expect(rows.list()).toBeUndefined();
  });
});

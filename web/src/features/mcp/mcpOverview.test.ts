import { describe, expect, it } from 'vitest';
import type { McpRegistryServerView, McpRegistryStatus } from '../../api/mcpRegistryTypes';
import { applyFilters, attentionLines, buildOverview, EMPTY_FILTERS, filtersActive, gatewayProblems, overviewOf, worstState, type MachineRef } from './mcpOverview';

const X1: MachineRef = { id: 'x1', name: 'X1', online: true };
const HP: MachineRef = { id: 'hp', name: 'HP', online: true };
const VM: MachineRef = { id: 'vm', name: 'VM', online: false };
const machines = [X1, HP, VM];

function server(id: string, extra: Partial<McpRegistryServerView> = {}): McpRegistryServerView {
  return {
    id,
    revision: 1,
    name: id,
    transport: 'stdio',
    command: 'npx',
    mode: 'machine-shared',
    enabled: true,
    machineScope: { allMachines: true, machineIds: [] },
    secrets: [],
    ...extra,
  } as unknown as McpRegistryServerView;
}

function status(partial: Partial<McpRegistryStatus> = {}): McpRegistryStatus {
  return { revision: 1, agents: [], gateways: [], oauth: [], ...partial };
}

const gateway = (serverId: string, machineId: string, st: string, error?: string) => ({ serverId, machineId, status: st, error, observedAt: 1 }) as McpRegistryStatus['gateways'][number];
const oauth = (serverId: string, machineId: string, state: string) => ({ serverId, machineId, state }) as McpRegistryStatus['oauth'][number];

describe('overviewOf', () => {
  it('shows the worst machine state as the row state', () => {
    const view = overviewOf(server('a'), [X1, HP], status({ gateways: [gateway('a', 'x1', 'ready'), gateway('a', 'hp', 'failed', 'boom')] }));
    expect(view.state).toBe('failed');
    expect(view.needsAction).toBe(true);
    expect(view.machines.map(machine => machine.state)).toEqual(['ready', 'failed']);
    expect(view.machines[1]?.error).toBe('boom');
  });

  it('does not count a machine off the network as a fault', () => {
    const view = overviewOf(server('a'), [X1, VM], status({ gateways: [gateway('a', 'x1', 'ready')] }));
    expect(view.state).toBe('ready');
    expect(view.machines.map(machine => machine.state)).toEqual(['ready', 'offline']);
    expect(view.needsAction).toBe(false);
  });

  it('is offline only when every machine of the scope is offline', () => {
    expect(overviewOf(server('a'), [VM], status()).state).toBe('offline');
  });

  it('puts a sign-in problem above a ready gateway', () => {
    const view = overviewOf(server('a', { transport: 'http' }), [X1], status({ gateways: [gateway('a', 'x1', 'ready')], oauth: [oauth('a', 'x1', 'refresh-error')] }));
    expect(view.state).toBe('refresh-error');
    expect(view.needsAction).toBe(true);
  });

  it('treats a sign-in in progress as a working state, not as a problem', () => {
    const view = overviewOf(server('a', { transport: 'http' }), [X1], status({ oauth: [oauth('a', 'x1', 'pending')] }));
    expect(view.state).toBe('pending');
    expect(view.needsAction).toBe(false);
  });

  it('keeps an unknown gateway status as a neutral badge with the raw value', () => {
    const view = overviewOf(server('a'), [X1], status({ gateways: [gateway('a', 'x1', 'hibernating')] }));
    expect(view.machines[0]).toMatchObject({ state: 'unknown', raw: 'hibernating' });
    expect(view.needsAction).toBe(false);
  });

  it('follows the scope and the per-machine switch', () => {
    const scoped = server('a', { machineScope: { allMachines: false, machineIds: ['hp'] }, machines: [{ machineId: 'hp', enabled: false, customConfig: false }] } as Partial<McpRegistryServerView>);
    const view = overviewOf(scoped, machines, status({ gateways: [gateway('a', 'x1', 'failed')] }));
    expect(view.machines.map(machine => machine.machineId)).toEqual(['hp']);
    expect(view.state).toBe('disabled');
  });

  it('is disabled when the server is off', () => {
    expect(overviewOf(server('a', { enabled: false }), [X1], status({ gateways: [gateway('a', 'x1', 'failed')] })).state).toBe('disabled');
  });

  it('takes the worst of the per-session gateway rows on a machine', () => {
    const view = overviewOf(server('a'), [X1], status({ gateways: [gateway('a', 'x1', 'ready'), gateway('a', 'x1', 'needs-secret')] }));
    expect(view.machines[0]?.state).toBe('needs-secret');
  });
});

describe('worstState', () => {
  it('orders problems before working states', () => {
    expect(worstState(['ready', 'needs-secret', 'failed'])).toBe('failed');
    expect(worstState(['stopped', 'ready'])).toBe('ready');
    expect(worstState([])).toBe('stopped');
  });
});

describe('applyFilters', () => {
  const items = buildOverview(
    [server('context7', { transport: 'http', url: 'https://mcp.context7.com/mcp' }), server('playwright'), server('vault', { enabled: false })],
    [X1, HP],
    status({ gateways: [gateway('context7', 'x1', 'ready'), gateway('playwright', 'hp', 'failed', 'spawn ENOENT'), gateway('playwright', 'x1', 'ready')] }),
  );

  it('searches the name, the address and the error text', () => {
    expect(applyFilters(items, { ...EMPTY_FILTERS, query: 'context7.com' }).map(item => item.server.id)).toEqual(['context7']);
    expect(applyFilters(items, { ...EMPTY_FILTERS, query: 'enoent' }).map(item => item.server.id)).toEqual(['playwright']);
  });

  it('filters by state', () => {
    expect(applyFilters(items, { ...EMPTY_FILTERS, state: 'attention' }).map(item => item.server.id)).toEqual(['playwright']);
    expect(applyFilters(items, { ...EMPTY_FILTERS, state: 'working' }).map(item => item.server.id)).toEqual(['context7']);
    expect(applyFilters(items, { ...EMPTY_FILTERS, state: 'disabled' }).map(item => item.server.id)).toEqual(['vault']);
  });

  it('judges the state on the chosen machine only', () => {
    expect(applyFilters(items, { ...EMPTY_FILTERS, machineId: 'x1', state: 'attention' })).toEqual([]);
    expect(applyFilters(items, { ...EMPTY_FILTERS, machineId: 'hp', state: 'attention' }).map(item => item.server.id)).toEqual(['playwright']);
  });

  it('combines the transport with the state', () => {
    expect(applyFilters(items, { ...EMPTY_FILTERS, transport: 'http' }).map(item => item.server.id)).toEqual(['context7']);
    expect(applyFilters(items, { ...EMPTY_FILTERS, transport: 'http', state: 'attention' })).toEqual([]);
  });

  it('tells whether any filter is on', () => {
    expect(filtersActive(EMPTY_FILTERS)).toBe(false);
    expect(filtersActive({ ...EMPTY_FILTERS, query: ' ' })).toBe(false);
    expect(filtersActive({ ...EMPTY_FILTERS, machineId: 'hp' })).toBe(true);
  });
});

describe('attentionLines', () => {
  it('lists only the servers that need the user, with the machines in trouble', () => {
    const items = buildOverview([server('a'), server('b')], [X1, HP], status({ gateways: [gateway('a', 'x1', 'needs-secret'), gateway('a', 'hp', 'needs-secret'), gateway('b', 'x1', 'ready')] }));
    expect(attentionLines(items)).toEqual([{ serverId: 'a', serverName: 'a', state: 'needs-secret', machineNames: ['X1', 'HP'] }]);
  });

  it('is empty when everything works', () => {
    expect(attentionLines(buildOverview([server('a')], [X1], status({ gateways: [gateway('a', 'x1', 'ready')] })))).toEqual([]);
  });
});

describe('gatewayProblems', () => {
  const limit = (sessionId: string) =>
    ({
      ...gateway('a', 'hp', 'failed', 'MCP per-session process limit reached for this server (4 of 4)'),
      sessionId,
      reason: { kind: 'server-limit', limit: 4, inUse: 4 },
    }) as McpRegistryStatus['gateways'][number];

  it('tells the same failure once with the number of sessions that met it', () => {
    const rows = Array.from({ length: 18 }, (_, i) => limit(`s${i}`));
    const problems = gatewayProblems('a', 'hp', status({ gateways: [...rows, gateway('a', 'x1', 'failed', 'other machine')] }));
    expect(problems).toEqual([{ status: 'failed', error: 'MCP per-session process limit reached for this server (4 of 4)', reason: { kind: 'server-limit', limit: 4, inUse: 4 }, sessions: 18 }]);
  });

  it('keeps different failures apart and ignores the working rows', () => {
    const problems = gatewayProblems('a', 'hp', status({ gateways: [limit('s1'), gateway('a', 'hp', 'needs-secret'), gateway('a', 'hp', 'ready')] }));
    expect(problems.map(problem => problem.status)).toEqual(['failed', 'needs-secret']);
    expect(problems.every(problem => problem.sessions === 1)).toBe(true);
  });
});

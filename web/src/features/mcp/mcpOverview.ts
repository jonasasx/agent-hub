/**
 * The model of the «MCP» page (change mcp-ui-redesign, requirements «Сводка», «Таблица серверов с состоянием по машинам»,
 * «Поиск и фильтры»): the state of a registry server on every machine of its scope, the worst of them, what needs the
 * user and the filters. Pure functions over what `GET /api/mcp/registry` and `/status` already return.
 */
import type { McpGatewayStatus, McpRegistryServerView, McpRegistryStatus } from '../../api/mcpRegistryTypes';

export type MachineState = 'ready' | 'starting' | 'stopped' | 'pending' | 'needs-secret' | 'needs-login' | 'refresh-error' | 'failed' | 'disabled' | 'offline' | 'unknown';

export interface MachineRef {
  id: string;
  name: string;
  online: boolean;
}

export interface ServerMachineState {
  machineId: string;
  machineName: string;
  state: MachineState;
  /** The raw status of a state the client does not know (`unknown`). */
  raw?: string;
  /** The safe diagnostics of the agent, when the machine reported a failure. */
  error?: string;
}

export interface ServerOverview {
  server: McpRegistryServerView;
  machines: ServerMachineState[];
  state: MachineState;
  needsAction: boolean;
}

/** From the worst to the best: the row shows the first state any of its machines is in. */
const SEVERITY: MachineState[] = ['failed', 'refresh-error', 'needs-login', 'needs-secret', 'pending', 'starting', 'ready', 'stopped', 'disabled', 'offline', 'unknown'];

const ACTION_STATES: MachineState[] = ['failed', 'refresh-error', 'needs-login', 'needs-secret'];
const WORKING_STATES: MachineState[] = ['ready', 'starting', 'pending', 'stopped'];
const GATEWAY_STATES: MachineState[] = ['ready', 'starting', 'stopped', 'needs-secret', 'failed'];

export const needsActionState = (state: MachineState): boolean => ACTION_STATES.includes(state);

const rank = (state: MachineState): number => SEVERITY.indexOf(state);

/** The worst of the states; offline machines and unknown statuses count only when nothing else is known. */
export function worstState(states: MachineState[]): MachineState {
  if (states.length === 0) return 'stopped';
  return states.reduce((worst, state) => (rank(state) < rank(worst) ? state : worst));
}

function oauthState(raw: string): MachineState | null {
  if (raw === 'needs-login' || raw === 'expired') return 'needs-login';
  if (raw === 'refresh-error') return 'refresh-error';
  if (raw === 'pending') return 'pending';
  if (raw === 'failed') return 'failed';
  return null;
}

/** The state of one server on one machine: a sign-in problem outranks the gateway, a machine off the network is not a server fault. */
export function serverMachineState(server: McpRegistryServerView, machine: MachineRef, status: McpRegistryStatus): ServerMachineState {
  const base = { machineId: machine.id, machineName: machine.name };
  const row = server.machines?.find(item => item.machineId === machine.id);
  if (!server.enabled || (row && !row.enabled)) return { ...base, state: 'disabled' };
  if (!machine.online) return { ...base, state: 'offline' };
  const sign = status.oauth.find(item => item.serverId === server.id && item.machineId === machine.id);
  const signState = sign ? oauthState(sign.state) : null;
  if (sign && signState) return { ...base, state: signState, error: sign.error };
  const gateways = status.gateways.filter(item => item.serverId === server.id && item.machineId === machine.id);
  if (gateways.length === 0) return { ...base, state: 'stopped' };
  const mapped = gateways.map(item => ({ item, state: (GATEWAY_STATES as string[]).includes(item.status) ? (item.status as MachineState) : 'unknown' }));
  const worst = mapped.reduce((a, b) => (rank(b.state) < rank(a.state) ? b : a));
  return { ...base, state: worst.state, raw: worst.state === 'unknown' ? worst.item.status : undefined, error: worst.item.error };
}

/** The machines a server is meant for: all of the user's machines or the listed ones. */
export function scopeMachines(server: McpRegistryServerView, machines: MachineRef[]): MachineRef[] {
  if (server.machineScope.allMachines) return machines;
  return machines.filter(machine => server.machineScope.machineIds.includes(machine.id));
}

export function overviewOf(server: McpRegistryServerView, machines: MachineRef[], status: McpRegistryStatus): ServerOverview {
  const rows = scopeMachines(server, machines).map(machine => serverMachineState(server, machine, status));
  const state = server.enabled ? worstState(rows.map(row => row.state)) : 'disabled';
  return { server, machines: rows, state, needsAction: needsActionState(state) };
}

export function buildOverview(servers: McpRegistryServerView[], machines: MachineRef[], status: McpRegistryStatus): ServerOverview[] {
  return servers.map(server => overviewOf(server, machines, status));
}

export type StateFilter = 'all' | 'attention' | 'working' | 'disabled';

export interface OverviewFilters {
  query: string;
  state: StateFilter;
  machineId: string;
  transport: '' | 'stdio' | 'http';
}

export const EMPTY_FILTERS: OverviewFilters = { query: '', state: 'all', machineId: '', transport: '' };

export const filtersActive = (filters: OverviewFilters): boolean => filters.query.trim() !== '' || filters.state !== 'all' || filters.machineId !== '' || filters.transport !== '';

function searchText(item: ServerOverview): string {
  const { server } = item;
  const errors = item.machines.map(machine => machine.error ?? '');
  return [server.name, server.url ?? '', server.command ?? '', ...errors].join('\n').toLowerCase();
}

/** The filters combine; with a machine chosen the state filters look at that machine only. */
export function applyFilters(items: ServerOverview[], filters: OverviewFilters): ServerOverview[] {
  const words = filters.query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(item => {
    if (words.length > 0 && !words.every(word => searchText(item).includes(word))) return false;
    if (filters.transport && (filters.transport === 'stdio') !== (item.server.transport === 'stdio')) return false;
    const scoped = filters.machineId ? item.machines.filter(machine => machine.machineId === filters.machineId) : item.machines;
    if (filters.machineId && scoped.length === 0) return false;
    const state = filters.machineId ? worstState(scoped.map(machine => machine.state)) : item.state;
    if (filters.state === 'attention') return needsActionState(state);
    if (filters.state === 'working') return WORKING_STATES.includes(state);
    if (filters.state === 'disabled') return state === 'disabled';
    return true;
  });
}

export interface AttentionLine {
  serverId: string;
  serverName: string;
  state: MachineState;
  machineNames: string[];
}

/** The summary «Требует действия»: one line per server and kind of trouble, the machines it is on. */
export function attentionLines(items: ServerOverview[]): AttentionLine[] {
  return items
    .filter(item => item.needsAction)
    .map(item => {
      const bad = item.machines.filter(machine => machine.state === item.state);
      return { serverId: item.server.id, serverName: item.server.name, state: item.state, machineNames: bad.map(machine => machine.machineName) };
    });
}

export interface GatewayProblem {
  status: 'failed' | 'needs-secret';
  error: string | null;
  reason?: McpGatewayStatus['reason'];
  /** How many sessions of the machine met this very failure (a per-session server fails once per session). */
  sessions: number;
}

/**
 * The failures of one server on one machine, the same failure told once: a per-session server that hit the limit
 * reports it for every session, and twenty equal lines tell nothing more than one with the count.
 */
export function gatewayProblems(serverId: string, machineId: string, status: McpRegistryStatus): GatewayProblem[] {
  const groups = new Map<string, GatewayProblem & { ids: Set<string> }>();
  for (const row of status.gateways) {
    if (row.serverId !== serverId || row.machineId !== machineId) continue;
    if (row.status !== 'failed' && row.status !== 'needs-secret') continue;
    const key = [row.status, row.reason?.kind ?? '', row.reason?.httpStatus ?? '', row.error ?? ''].join('|');
    const group = groups.get(key) ?? { status: row.status, error: row.error ?? null, reason: row.reason, sessions: 0, ids: new Set<string>() };
    group.ids.add(row.sessionId ?? '');
    group.sessions = group.ids.size;
    groups.set(key, group);
  }
  return [...groups.values()].map(({ ids: _ids, ...problem }) => problem);
}

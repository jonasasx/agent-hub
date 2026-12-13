// MCP snapshots in the hub's database (mcp-management design M6) and the views of the panel and the machine block (M8).
// Requirements: Статус MCP сессии; Причина ошибки сервера реестра в панели сессии; Отметка проблем MCP; MCP спящей сессии; MCP машины; Совместимость управления MCP.
import {
  MCP_AUTH_CONTROLS_PROTOCOL,
  MCP_PROTOCOL,
  isAuthErrorText,
  protocolAtLeast,
  type I18nText,
  type McpActionMode,
  type McpAuthFlowView,
  type McpMachineView,
  type McpPendingAction,
  type McpServerGatewayIssue,
  type McpServerSnapshot,
  type McpServerView,
  type McpSessionView,
  type McpSnapshot,
} from '@agent-hub/shared';
import { sql } from 'kysely';
import type { Db } from '../db/db.js';

/** `failed` + `needs-auth`: the mark in the head and the sidebar; `disabled` is not a problem. */
export function countProblems(servers: readonly McpServerSnapshot[]): number {
  return servers.filter(s => s.status === 'failed' || s.status === 'needs-auth').length;
}

/** Servers of the user configuration (source/scope `user`): the machine block. */
export function userServers(servers: readonly McpServerSnapshot[]): McpServerSnapshot[] {
  return servers.filter(s => s.scope === 'user');
}

/** jsonb of the column → rows (pg returns the parsed array). */
function rowsOf(v: unknown): McpServerSnapshot[] {
  return Array.isArray(v) ? (v as McpServerSnapshot[]) : [];
}

/**
 * Writes the snapshot of a session when it is newer than the stored one. Returns null when older (nothing written),
 * else whether the problem count changed (the sidebar row needs a session.upsert) and the servers that were not
 * `connected` in the stored snapshot and are `connected` in this one.
 */
export async function storeSessionSnapshot(db: Db, sessionId: string, snap: McpSnapshot): Promise<{ problemsChanged: boolean; becameConnected: string[] } | null> {
  const at = new Date(snap.observedAt);
  const prev = await db.selectFrom('sessions').select(['mcp_problems', 'mcp_servers']).where('id', '=', sessionId).executeTakeFirst();
  if (!prev) return null;
  const problems = countProblems(snap.servers);
  const r = await db
    .updateTable('sessions')
    .set({ mcp_servers: JSON.stringify(snap.servers), mcp_observed_at: at, mcp_problems: problems, mcp_project_root: snap.projectRoot ?? null })
    .where('id', '=', sessionId)
    .where(eb => eb.or([eb('mcp_observed_at', 'is', null), eb('mcp_observed_at', '<', at)]))
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) === 0) return null;
  const wasConnected = new Set(
    rowsOf(prev.mcp_servers)
      .filter(x => x.status === 'connected')
      .map(x => x.name),
  );
  const becameConnected = snap.servers.filter(x => x.status === 'connected' && !wasConnected.has(x.name)).map(x => x.name);
  return { problemsChanged: prev.mcp_problems !== problems, becameConnected };
}

/**
 * The user servers of a machine from a session snapshot or a probe, when newer than the stored ones (newer wins).
 * `probe` also records the time of the check. Returns whether the row changed.
 */
export async function storeMachineServers(db: Db, runnerId: string, snap: McpSnapshot, source: 'session' | 'probe'): Promise<boolean> {
  const at = new Date(snap.observedAt);
  const r = await db
    .updateTable('runners')
    .set({ mcp_servers: JSON.stringify(userServers(snap.servers)), mcp_observed_at: at, ...(source === 'probe' ? { mcp_probe_at: at } : {}) })
    .where('id', '=', runnerId)
    .where(eb => eb.or([eb('mcp_observed_at', 'is', null), eb('mcp_observed_at', '<', at)]))
    .executeTakeFirst();
  if (Number(r.numUpdatedRows) > 0) return true;
  if (source === 'probe') {
    // an older probe (clock): the time of the check still counts for «проверено в»
    await db.updateTable('runners').set({ mcp_probe_at: at }).where('id', '=', runnerId).execute();
  }
  return false;
}

/** provider-unification 7.3: the servers switched off for a session of a `restart` provider (table session_mcp_disabled). */
export async function listDisabledServers(db: Db, sessionId: string): Promise<string[]> {
  const rows = await db.selectFrom('session_mcp_disabled').select('server_name').where('session_id', '=', sessionId).orderBy('server_name').execute();
  return rows.map(r => r.server_name);
}

/** The most names the protocol allows in `mcpDisabled` (`mcpDisabledServers` in shared/protocol.ts). */
export const MCP_DISABLED_MAX = 200;

/** Switch a server off (`disabled`) or on again for the session; both are idempotent. */
export async function setServerDisabled(db: Db, sessionId: string, server: string, disabled: boolean): Promise<void> {
  if (disabled) {
    // the protocol caps the list at MCP_DISABLED_MAX: a longer one would make session.start/resume invalid
    const have = await listDisabledServers(db, sessionId);
    if (!have.includes(server) && have.length >= MCP_DISABLED_MAX) throw new Error(`too many disabled MCP servers in session ${sessionId}`);
    await db
      .insertInto('session_mcp_disabled')
      .values({ session_id: sessionId, server_name: server })
      .onConflict(oc => oc.doNothing())
      .execute();
  } else await db.deleteFrom('session_mcp_disabled').where('session_id', '=', sessionId).where('server_name', '=', server).execute();
}

/** The hub's state of one server: the action in flight and the last action's error. */
export interface ServerState {
  pending?: McpPendingAction;
  lastError?: string;
  lastErrorI18n?: I18nText;
}

/** `persistence` of «Выключить» (M8): dynamic and sdk servers live in the process only; others are kept per project. */
export function persistenceOf(s: Pick<McpServerSnapshot, 'scope' | 'transport'>): 'project' | 'process' {
  return s.scope === 'dynamic' || s.scope === 'sdk' || s.transport === 'sdk' ? 'process' : 'project';
}

/** «Войти» is possible for http/sse (not claudeai-proxy, not stdio). */
export function canAuthOf(s: Pick<McpServerSnapshot, 'transport'>): boolean {
  return s.transport === 'http' || s.transport === 'sse';
}

/** A server the hub keeps switched off: shown as `disabled` like a server the user switched off in Claude Code, until the agent's own snapshot says so. */
function disabledRow(s: McpServerSnapshot): McpServerSnapshot {
  const { error: _error, ...rest } = s;
  return { ...rest, status: 'disabled' };
}

export function toServerView(s: McpServerSnapshot, st?: ServerState, gateway?: McpServerGatewayIssue): McpServerView {
  return {
    ...s,
    ...(gateway && s.status === 'failed' ? { gateway } : {}),
    ...(st?.pending ? { pendingAction: st.pending } : {}),
    ...(st?.lastError ? { lastError: st.lastError } : {}),
    ...(st?.lastErrorI18n ? { lastErrorI18n: st.lastErrorI18n } : {}),
    persistence: persistenceOf(s),
    canAuth: canAuthOf(s),
    // mcp-auth-controls A1/A2: the agent's yes/no (absent from an agent of 1.7 → false); the auth-error heuristic
    oauth: canAuthOf(s) && s.oauth === true,
    authError: s.status === 'failed' && isAuthErrorText(s.error),
  };
}

export interface SessionMcpRow {
  is_hub_managed: boolean;
  process_alive: boolean;
  mcp_servers: unknown;
  mcp_observed_at: Date | null;
  /** 028: snapshot `projectRoot` (agent 0.2.5+); absent/null from an older agent. */
  mcp_project_root?: string | null;
}

/** The panel of a session (M8). `protocol` — of its machine's agent; `online` — the agent is connected. */
export function toSessionMcpView(
  row: SessionMcpRow,
  o: {
    protocol: string | null;
    online: boolean;
    states?: ReadonlyMap<string, ServerState>;
    flows?: McpAuthFlowView[];
    waking?: boolean;
    /** The gateway issues of the session's machine by registry server name. */
    gateway?: ReadonlyMap<string, McpServerGatewayIssue>;
    /** 7.3: the mode of the provider's panel actions and the servers the hub keeps switched off for a `restart` provider. */
    actionMode?: McpActionMode | undefined;
    disabled?: ReadonlySet<string>;
  },
): McpSessionView {
  const servers = rowsOf(row.mcp_servers);
  const outdated = !protocolAtLeast(o.protocol, MCP_PROTOCOL);
  const reason = outdated ? 'agent_outdated' : !row.is_hub_managed ? 'not_hub_managed' : !row.mcp_observed_at ? 'no_snapshot' : undefined;
  return {
    available: !outdated && row.is_hub_managed,
    ...(reason ? { reason } : {}),
    live: row.process_alive && o.online,
    observedAt: row.mcp_observed_at ? row.mcp_observed_at.toISOString() : null,
    ...(row.mcp_project_root ? { projectRoot: row.mcp_project_root } : {}),
    servers: servers.map(s => toServerView(o.disabled?.has(s.name) ? disabledRow(s) : s, o.states?.get(s.name), o.gateway?.get(s.name))),
    authFlows: o.flows ?? [],
    waking: o.waking ?? false,
    authControls: protocolAtLeast(o.protocol, MCP_AUTH_CONTROLS_PROTOCOL),
    ...(o.actionMode ? { actionMode: o.actionMode } : {}),
  };
}

export interface RunnerMcpRow {
  protocol_version: string | null;
  mcp_servers: unknown;
  mcp_observed_at: Date | null;
  mcp_probe_at: Date | null;
}

/** The machine block (M8): the user servers, their source (probe when the stored snapshot is the probe's), «Проверить». */
export function toMachineMcpView(
  row: RunnerMcpRow,
  o: { online: boolean; probing: boolean; probeAvailableAt: Date | null; probeError: string | null; probeErrorI18n?: I18nText | null; now: Date },
): McpMachineView {
  const outdated = !protocolAtLeast(row.protocol_version, MCP_PROTOCOL);
  const has = row.mcp_observed_at !== null;
  const reason = outdated ? 'agent_outdated' : !has ? 'no_snapshot' : undefined;
  const source = !has ? null : row.mcp_probe_at && row.mcp_probe_at.getTime() === row.mcp_observed_at!.getTime() ? 'probe' : 'session';
  return {
    available: !outdated,
    ...(reason ? { reason } : {}),
    observedAt: has ? row.mcp_observed_at!.toISOString() : null,
    source,
    servers: rowsOf(row.mcp_servers).map(s => toServerView(s)),
    probeAt: row.mcp_probe_at ? row.mcp_probe_at.toISOString() : null,
    probeAvailableAt: o.probeAvailableAt && o.probeAvailableAt > o.now ? o.probeAvailableAt.toISOString() : null,
    probing: o.probing,
    probeError: o.probeError,
    ...(o.probeErrorI18n ? { probeErrorI18n: o.probeErrorI18n } : {}),
    online: o.online,
    authControls: protocolAtLeast(row.protocol_version, MCP_AUTH_CONTROLS_PROTOCOL),
  };
}

const LIVE_SESSION = sql`EXISTS (SELECT 1 FROM sessions s WHERE s.id = mcp_gateway_statuses.session_id AND s.process_alive AND s.status IN ('working', 'waiting', 'permission'))`;
const TRANSIENT_OF_DEAD_SESSION = sql`(mcp_gateway_statuses.session_id IS NOT NULL AND mcp_gateway_statuses.status IN ('failed', 'starting') AND NOT ${LIVE_SESSION})`;

/**
 * mcp-status-actualization D1: `failed`/`starting` of a session that does not run is history, not state: it is neither shown nor counted.
 * Machine rows (no session), `ready`, `stopped` and `needs-secret` pass.
 */
export const GATEWAY_ROW_VISIBLE = sql<boolean>`NOT ${TRANSIENT_OF_DEAD_SESSION}`;

/** D2a: the session fell asleep or closed — its rows go. */
export async function deleteSessionGatewayStatuses(db: Db, userId: string, sessionId: string): Promise<void> {
  await db
    .deleteFrom('mcp_gateway_statuses')
    .where('session_id', '=', sessionId)
    .where('server_id', 'in', db.selectFrom('mcp_registry_servers').select('id').where('user_id', '=', userId))
    .execute();
}

/** D2b: the server was saved with a new revision — what the machines observed before the edit describes the old process. */
export async function deleteServerGatewayStatuses(db: Db, userId: string, serverId: string, editedAt: Date): Promise<void> {
  await db
    .deleteFrom('mcp_gateway_statuses')
    .where('server_id', '=', serverId)
    .where('observed_at', '<=', editedAt)
    .where('server_id', 'in', db.selectFrom('mcp_registry_servers').select('id').where('user_id', '=', userId))
    .execute();
}

/**
 * D3: the agent lists the rows it holds as current; the machine's other rows observed no later than the hello are the leftovers
 * of processes that are gone. An agent that does not send the list (`rows` undefined) leaves the table as it was.
 */
export async function reconcileGatewayStatuses(
  db: Db,
  userId: string,
  machineId: string,
  rows: ReadonlyArray<{ serverId: string; sessionId?: string | undefined }> | undefined,
  observedBefore: Date,
): Promise<number> {
  if (!rows) return 0;
  const keys = new Set(rows.map(r => `${r.serverId}|${r.sessionId ?? ''}`));
  const stored = await db
    .selectFrom('mcp_gateway_statuses')
    .select(['id', 'server_id', 'session_id'])
    .where('machine_id', '=', machineId)
    .where('observed_at', '<=', observedBefore)
    .where('server_id', 'in', db.selectFrom('mcp_registry_servers').select('id').where('user_id', '=', userId))
    .execute();
  const gone = stored.filter(r => !keys.has(`${r.server_id}|${r.session_id ?? ''}`)).map(r => r.id);
  if (gone.length) {
    await db
      .deleteFrom('mcp_gateway_statuses')
      .where('id', 'in', gone)
      .where('server_id', 'in', db.selectFrom('mcp_registry_servers').select('id').where('user_id', '=', userId))
      .execute();
  }
  return gone.length;
}

/** D4: the hourly insurance — a transient row of a dead session older than a day, any row older than 30 days. */
export async function expireGatewayStatuses(db: Db, now: Date = new Date()): Promise<number> {
  const day = new Date(now.getTime() - 24 * 3_600_000);
  const month = new Date(now.getTime() - 30 * 24 * 3_600_000);
  const deleted = await db
    .deleteFrom('mcp_gateway_statuses')
    .where(eb => eb.or([eb('observed_at', '<', month), eb.and([eb('observed_at', '<', day), sql<boolean>`${TRANSIENT_OF_DEAD_SESSION}`])]))
    .returning('id')
    .execute();
  return deleted.length;
}

/**
 * Причина ошибки сервера реестра в панели сессии: the freshest gateway status per registry server name on the session's
 * machine (the machine-wide process or this session's), kept only when it is `failed`/`needs-secret` — a newer `ready`
 * hides an older failure.
 */
export async function gatewayIssues(db: Db, s: { id: string; user_id: string; runner_id: string }): Promise<Map<string, McpServerGatewayIssue>> {
  const rows = await db
    .selectFrom('mcp_gateway_statuses')
    .innerJoin('mcp_registry_servers', 'mcp_registry_servers.id', 'mcp_gateway_statuses.server_id')
    .select([
      'mcp_registry_servers.name',
      'mcp_gateway_statuses.server_id',
      'mcp_gateway_statuses.session_id',
      'mcp_gateway_statuses.status',
      'mcp_gateway_statuses.error',
      'mcp_gateway_statuses.reason',
      'mcp_gateway_statuses.observed_at',
    ])
    .where('mcp_registry_servers.user_id', '=', s.user_id)
    .where('mcp_gateway_statuses.machine_id', '=', s.runner_id)
    .where(GATEWAY_ROW_VISIBLE)
    .orderBy('mcp_gateway_statuses.observed_at', 'desc')
    .execute();
  // mcp-gateway-session-limits: a row of this session wins over the machine row — another session's process start must not hide its refusal.
  const own = rows.filter(r => r.session_id === s.id);
  const machine = rows.filter(r => r.session_id === null);
  const seen = new Set<string>();
  const issues = new Map<string, McpServerGatewayIssue>();
  for (const r of [...own, ...machine]) {
    if (seen.has(r.name)) continue;
    seen.add(r.name);
    if (r.status !== 'failed' && r.status !== 'needs-secret') continue;
    const issue: McpServerGatewayIssue = { serverId: r.server_id, status: r.status, error: r.error, observedAt: r.observed_at.toISOString() };
    if (r.reason) issue.reason = r.reason;
    // The sessions whose processes hold the server's limit, for the links in the panel.
    if (r.reason?.kind === 'server-limit') {
      issue.busySessionIds = rows.filter(row => row.server_id === r.server_id && row.status === 'ready' && row.session_id && row.session_id !== s.id).map(row => row.session_id!);
    }
    issues.set(r.name, issue);
  }
  // mcp-claude-upstream-login: a server without a gateway row of its own (the gateway reports an upstream 401 once per change and the
  // rows are cleaned) falls back to the machine's OAuth status. Only `refresh-error` (the agent reports a refresh the authorisation server refused) is
  // an upstream 401; `expired` and `needs-login` also come from an abandoned or never started sign-in, with no 401 behind them.
  const oauth = await db
    .selectFrom('mcp_oauth_statuses')
    .innerJoin('mcp_registry_servers', 'mcp_registry_servers.id', 'mcp_oauth_statuses.server_id')
    .select(['mcp_registry_servers.name', 'mcp_oauth_statuses.server_id', 'mcp_oauth_statuses.error', 'mcp_oauth_statuses.updated_at'])
    .where('mcp_registry_servers.user_id', '=', s.user_id)
    .where('mcp_oauth_statuses.user_id', '=', s.user_id)
    .where('mcp_oauth_statuses.machine_id', '=', s.runner_id)
    .where('mcp_oauth_statuses.state', '=', 'refresh-error')
    .execute();
  // A `ready` row does not hide it: the gateway writes `ready` when it starts the server's process and the first request then gets the 401,
  // so the machine row flaps between `ready` and `failed` while the token stays unusable.
  for (const r of oauth) {
    if (issues.has(r.name)) continue;
    issues.set(r.name, { serverId: r.server_id, status: 'failed', error: r.error, reason: { kind: 'upstream', httpStatus: 401 }, observedAt: r.updated_at.toISOString() });
  }
  return issues;
}

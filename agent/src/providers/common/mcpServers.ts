// provider-unification 7.1 (design D5): the MCP servers of a session from the registry — one list for every provider, then one
// small mapper per vendor. Every transport goes to the loopback gateway of the agent with the session's own bearer; the
// built-in `agent-hub` server is the provider's own business and is not in the list.
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { MCP_REGISTRY_PROTOCOL, PEERS_SERVER_NAME, protocolAtLeast } from '@agent-hub/shared';
import type { McpGateway } from '../../mcp/gateway.js';
import { serversForProject } from '../../mcp/projectPolicy.js';
import type { RegistrySnapshot } from '../../mcp/registryCache.js';

/** A registry server as a session reaches it: the gateway URL of the server and the headers of this session (no vendor shape). */
export interface SessionMcpServer {
  /** The id of the server in the registry (not part of any vendor configuration). */
  id: string;
  name: string;
  url: string;
  headers: Record<string, string>;
}

export type RegistryServer = RegistrySnapshot['servers'][number];

/** The part of the gateway a session needs. */
export type SessionGateway = Pick<McpGateway, 'url' | 'authorize'>;

/** Registry mode: the hub speaks the registry protocol and the machine has it enabled; otherwise the session keeps the vendor's own configuration. */
export function registryModeOn(snapshot: RegistrySnapshot | null | undefined, hubProtocol: string | null | undefined): snapshot is RegistrySnapshot {
  return protocolAtLeast(hubProtocol ?? null, MCP_REGISTRY_PROTOCOL) && snapshot?.registryEnabled === true;
}

/** A server the session of this machine may use: on, bound to this machine, no secret still missing. */
export function serverAvailable(server: RegistryServer, machineId: string | null | undefined): boolean {
  if (!server.enabled) return false;
  if (!server.machineScope.allMachines && (!machineId || !server.machineScope.machineIds.includes(machineId))) return false;
  return !server.secrets.some(x => x.state === 'needs-secret');
}

/** One server as the session reaches it; authorizes the session at the gateway. */
export function sessionServerOf(server: RegistryServer, gateway: SessionGateway, sessionId: string): SessionMcpServer {
  const bearer = gateway.authorize(server.id, sessionId);
  return {
    id: server.id,
    name: server.name,
    url: `${gateway.url}?server=${encodeURIComponent(server.id)}`,
    headers: { Authorization: `Bearer ${bearer}`, 'x-agent-session': sessionId },
  };
}

export interface SessionServersInput {
  registry: RegistrySnapshot | null | undefined;
  hubProtocol: string | null | undefined;
  gateway: SessionGateway | undefined;
  machineId: string | null | undefined;
  projectId: string | undefined;
  sessionId: string;
  /**
   * provider-unification 7.3: names of the registry servers switched off for the session (`mcpDisabled` of session.start/resume, sent only to
   * providers whose MCP actions restart the session). A name the registry does not have is ignored; the built-in agent-hub is not in the list.
   */
  disabled?: readonly string[];
}

/** The registry servers of a session, in the order of the registry, without those switched off for it; empty when registry mode is off or there is no gateway. */
export function sessionRegistryServers(i: SessionServersInput): { registryMode: boolean; servers: SessionMcpServer[] } {
  const registryMode = registryModeOn(i.registry, i.hubProtocol);
  const disabled = new Set(i.disabled ?? []);
  const servers: SessionMcpServer[] = [];
  if (registryMode && i.gateway && i.registry) {
    for (const server of serversForProject(i.registry, i.projectId)) {
      if (!serverAvailable(server, i.machineId)) continue;
      if (disabled.has(server.name)) continue;
      // the built-in server of the same name wins in every vendor's configuration; the registry one would only get a bearer it never uses
      if (server.name === PEERS_SERVER_NAME) continue;
      servers.push(sessionServerOf(server, i.gateway, i.sessionId));
    }
  }
  return { registryMode, servers };
}

/** Claude Code: `mcpServers` of the query (with `strictMcpConfig` in registry mode — set by the caller). */
export function claudeMcpServers(servers: SessionMcpServer[]): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const s of servers) out[s.name] = { type: 'http', url: s.url, headers: s.headers };
  return out;
}

/** Codex: `config.mcp_servers` of the thread. */
export function codexRegistryServers(servers: SessionMcpServer[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of servers) out[s.name] = { url: s.url, http_headers: s.headers };
  return out;
}

/** Qwen Code: `mcpServers` of the SDK options (`httpUrl` is Streamable HTTP; S3: the `Authorization` header reaches the server). */
export function qwenMcpServers(servers: SessionMcpServer[]): Record<string, { httpUrl: string; headers: Record<string, string> }> {
  const out: Record<string, { httpUrl: string; headers: Record<string, string> }> = {};
  for (const s of servers) out[s.name] = { httpUrl: s.url, headers: s.headers };
  return out;
}

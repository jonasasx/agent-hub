// The «agent» layer (change agent-providers, design D1): a vendor of sessions behind one interface. The hub's commands
// about a session go to the provider that runs it; a new vendor is a new implementation of SessionProvider.
import type { HubMessage, LiveSessionState, Provider, ProviderStatus, ReportedCapabilities } from '@agent-hub/shared';

export interface SessionProvider {
  readonly id: Provider;
  /** Handles a hub command of this provider. Resolves with the cmd.ok result, rejects with CmdError. */
  handle(m: HubMessage): Promise<unknown>;
  /** A live process of the session runs here. */
  has(sessionId: string): boolean;
  /** permission.response carries no session: does this provider wait for the request. */
  ownsRequest?(requestId: string): boolean;
  /** For hello.liveSessions. */
  liveSessions(): Array<{ sessionId: string; state: LiveSessionState }>;
  stopAll(graceMs?: number): Promise<void>;
  /** After a welcome (MCP snapshots again). */
  onWelcome?(): void;
  /**
   * provider-unification D1: what this adapter really does NOW (not the target set of the descriptor): the hub's effective
   * capabilities are the descriptor ∩ this. A capability is listed only when the code behind it exists.
   */
  capabilities(): ReportedCapabilities;
  /** The status for hello.providers / agent.status.providers; null — not installed, or a provider reported by the machine login check. */
  status?(): ProviderStatus | null;
  /**
   * The models of a provider that signs in with the machine's account (its version and sign-in come from the machine login check,
   * `status()` is null): what the adapter has read. undefined — no list yet; the registry entry then carries none.
   */
  reportedModels?(): ProviderStatus['models'];
}

/** The commands of the machine, not of a provider (fs.stat, attachments, handoff, MCP probe of the machine). */
export interface MachineHandler {
  handle(m: HubMessage): Promise<unknown>;
}

type Command<T extends HubMessage['type']> = Extract<HubMessage, { type: T }>;

// provider-unification 5.4: the optional capabilities of a provider. The router gives such a command only to a provider that
// implements the interface; the others never get it (the hub does not offer it to them).

export type EffortCommand = Command<'session.set_effort'>;
/** The effort of a live session changes without a restart. */
export interface EffortControl {
  setEffort(m: EffortCommand): Promise<unknown>;
}

export type McpPanelCommand = Command<'mcp.status.get' | 'mcp.action' | 'mcp.auth.start' | 'mcp.auth.callback' | 'mcp.auth.logout' | 'mcp.registry.session-update'>;
/** The MCP panel of a session: the statuses of its servers, the actions on them, a server added to a live session. */
export interface McpPanel {
  mcpPanel(m: McpPanelCommand): Promise<unknown>;
}

export type DeviceLoginCommand = Command<'provider.login.start' | 'provider.login.cancel' | 'provider.logout'>;
/** The machine signs into the provider with a device code, and out of it. */
export interface DeviceLogin {
  deviceLogin(m: DeviceLoginCommand): Promise<unknown>;
}

export type SubscriptionHomesCommand = Command<'provider.credentials.sync'>;
/** The credentials of the hub's subscriptions live on the machine and follow the hub's list. */
export interface SubscriptionHomes {
  syncCredentials(m: SubscriptionHomesCommand): Promise<unknown>;
}

export type UtilityCommand = Command<'utility.generate'>;
/** One turn of the provider's model without tools and without a record of a session: cmd.ok { text } (provider-unification D4).
 * Known gap (review L5): `payload.systemPrompt` is applied only by Claude (the SDK has a system prompt of its own); Codex and Qwen get the text in the prompt —
 * the hub puts it there, so the providers agree on the result; a caller that sets `systemPrompt` alone gets it from Claude only. */
export interface UtilityTurn {
  utilityGenerate(m: UtilityCommand): Promise<{ text: string }>;
}

const MCP_PANEL_COMMANDS: ReadonlySet<string> = new Set<McpPanelCommand['type']>([
  'mcp.status.get',
  'mcp.action',
  'mcp.auth.start',
  'mcp.auth.callback',
  'mcp.auth.logout',
  'mcp.registry.session-update',
]);
const DEVICE_LOGIN_COMMANDS: ReadonlySet<string> = new Set<DeviceLoginCommand['type']>(['provider.login.start', 'provider.login.cancel', 'provider.logout']);

export function isEffortCommand(m: HubMessage): m is EffortCommand {
  return m.type === 'session.set_effort';
}

export function isMcpPanelCommand(m: HubMessage): m is McpPanelCommand {
  return MCP_PANEL_COMMANDS.has(m.type);
}

export function isDeviceLoginCommand(m: HubMessage): m is DeviceLoginCommand {
  return DEVICE_LOGIN_COMMANDS.has(m.type);
}

export function isSubscriptionHomesCommand(m: HubMessage): m is SubscriptionHomesCommand {
  return m.type === 'provider.credentials.sync';
}

export function isUtilityCommand(m: HubMessage): m is UtilityCommand {
  return m.type === 'utility.generate';
}

export function hasEffortControl(p: SessionProvider): p is SessionProvider & EffortControl {
  return typeof (p as Partial<EffortControl>).setEffort === 'function';
}

export function hasMcpPanel(p: SessionProvider): p is SessionProvider & McpPanel {
  return typeof (p as Partial<McpPanel>).mcpPanel === 'function';
}

export function hasDeviceLogin(p: SessionProvider): p is SessionProvider & DeviceLogin {
  return typeof (p as Partial<DeviceLogin>).deviceLogin === 'function';
}

export function hasSubscriptionHomes(p: SessionProvider): p is SessionProvider & SubscriptionHomes {
  return typeof (p as Partial<SubscriptionHomes>).syncCredentials === 'function';
}

export function hasUtilityTurn(p: SessionProvider): p is SessionProvider & UtilityTurn {
  return typeof (p as Partial<UtilityTurn>).utilityGenerate === 'function';
}

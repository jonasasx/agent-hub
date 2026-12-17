// The provider registry (change provider-unification, design D1): one table describes every session provider — label, kind of
// sign-in and the capabilities. Hub, web and the shared code of the agent choose behaviour by the capabilities, never by the name;
// the names live here and in the adapters of the agent (agent/src/providers). A new provider is a row of the table and an adapter.
import { z } from 'zod';

export const PROVIDERS = ['claude', 'codex', 'qwen'] as const;
export const providerSchema = z.enum(PROVIDERS);
export type Provider = z.infer<typeof providerSchema>;

/** How the provider signs in: the account of the machine, a device-code flow, an endpoint of the machine (a reachability check). */
export type ProviderLoginKind = 'machine-login' | 'device-code' | 'endpoint';

export const CONTEXT_USAGE_LEVELS = ['breakdown', 'summary'] as const;
export const MCP_ACTION_MODES = ['live', 'restart'] as const;
export type McpActionMode = (typeof MCP_ACTION_MODES)[number];
export const LIMITS_MODES = ['probe-turn', 'account-read'] as const;

/**
 * What a provider can do. A missing key is «cannot». `contextUsage`: categories of the window or only its fill; `mcpActions`:
 * the MCP panel acts on the live process or by restarting the session; `limits`: a probe turn or a read of the account.
 */
export interface ProviderCapabilities {
  effort?: boolean;
  contextUsage?: (typeof CONTEXT_USAGE_LEVELS)[number];
  /** The panel of the context window offers «Сжать контекст»: the provider compacts the window on the command `/compact` of a message. */
  contextCompact?: boolean;
  mcpRegistry?: boolean;
  mcpActions?: McpActionMode;
  utilityTurn?: boolean;
  limits?: (typeof LIMITS_MODES)[number];
  subscriptions?: boolean;
  deviceLogin?: boolean;
  /**
   * A running foreground command can be moved to the background (Ctrl+B; change background-foreground-command). claude: `Query.backgroundTasks`
   * of the Agent SDK. codex: no — Codex 0.166 has no background terminals (the rollout holds only `commandExecution`, no move of a
   * running process). qwen: no — `Query` of @qwen-code/sdk has only `interrupt` and `setPermissionMode`, `hasRunningBackgroundTasks` is read-only.
   */
  backgroundCommand?: boolean;
  /**
   * The session can leave work scheduled for later (a cron, `ScheduleWakeup`, `/loop`), and the agent reports it as `session.scheduled`; a machine with such a
   * session does not fall asleep (change compute-providers D6). claude: the `Stop` hook of the Agent SDK carries `session_crons`. codex: no — Codex 0.166
   * has no cron or deferred wake-up in the app-server protocol. qwen: no — `@qwen-code/sdk` 0.1.34 has neither a `Stop` hook with a schedule nor a `/loop`.
   * No capability means «nothing is ever scheduled in the session», not «not seen».
   */
  scheduledWork?: boolean;
  /**
   * The sessions take the settings of the vendor from the pool of a managed machine (change managed-machines-polish D4): the agent applies the object the hub
   * sends in `providerSettings` of session.start/resume. claude: `Options.settings` of the Agent SDK. codex: a deep merge into the `config` of `thread/start`.
   * qwen: a system settings file named by `QWEN_CODE_SYSTEM_SETTINGS_PATH`. Every vendor has a mechanism; only the format of the object differs.
   */
  sessionSettings?: boolean;
}
export type CapabilityName = keyof ProviderCapabilities;

/**
 * The set an agent reports. An unknown name is dropped (forward compatibility with newer agents) and a known name with an unknown
 * value reads as «cannot», so a newer agent never makes the whole hello invalid.
 */
export const reportedCapabilitiesSchema = z.object({
  effort: z.boolean().optional().catch(undefined),
  contextUsage: z.enum(CONTEXT_USAGE_LEVELS).optional().catch(undefined),
  contextCompact: z.boolean().optional().catch(undefined),
  mcpRegistry: z.boolean().optional().catch(undefined),
  mcpActions: z.enum(MCP_ACTION_MODES).optional().catch(undefined),
  utilityTurn: z.boolean().optional().catch(undefined),
  limits: z.enum(LIMITS_MODES).optional().catch(undefined),
  subscriptions: z.boolean().optional().catch(undefined),
  deviceLogin: z.boolean().optional().catch(undefined),
  backgroundCommand: z.boolean().optional().catch(undefined),
  scheduledWork: z.boolean().optional().catch(undefined),
  sessionSettings: z.boolean().optional().catch(undefined),
});
export type ReportedCapabilities = z.infer<typeof reportedCapabilitiesSchema>;

export interface ProviderDescriptor {
  readonly id: Provider;
  readonly label: string;
  /** The company behind the provider: the second line of its option in the forms (a provider whose sign-in is an endpoint shows the endpoint instead). */
  readonly vendor: string;
  readonly login: ProviderLoginKind;
  /** The target set of the provider; an agent reports what its adapter really does now. */
  readonly capabilities: ProviderCapabilities;
  /**
   * The first protocol version whose agents have the capability, for an agent that sends no `providerRegistry` (below 1.23):
   * `legacyCapabilities`. A capability without a version is never assumed for such an agent. The versions repeat the constants of
   * protocol.ts (SUBSCRIPTIONS_PROTOCOL …); protocol.ts imports this file, so they cannot be imported here, `providers.test.ts`
   * compares them.
   */
  readonly minProtocol: { readonly provider: string } & { readonly [K in CapabilityName]?: string };
  /**
   * managed-machines-polish D4: the help of the field of the provider's session settings in the form of a pool — the documentation of the vendor's settings format
   * and an example object (the provider with the capability `sessionSettings` has it).
   */
  readonly sessionSettingsHelp?: { readonly docs: string; readonly example: string };
  /**
   * Review B2 of managed-machines-polish: the only leaves of the vendor's settings a pool may set (default-deny). A leaf is a dotted path of keys and the JSON
   * type of its value; everything else — the environment, hooks, helpers that run commands, permissions, plugins, marketplaces, MCP servers, model providers,
   * notifications, profiles, telemetry, trust — is refused by the hub and dropped by the agent. Only presentation and attribution of commits and pull requests:
   * the administrator of a pool is not the owner of the machine, the settings must reach neither its credentials nor what it runs. An empty list — the vendor
   * has no such key the hub could allow (the field takes nothing).
   */
  readonly sessionSettingsAllowed: readonly SessionSettingLeaf[];
}

/** The longest string a string leaf takes unless the leaf says otherwise (a trailer line of a commit or a pull request). */
export const SESSION_SETTING_STRING_MAX = 200;

/**
 * A leaf of the vendor's settings a pool may set: the dotted path of keys and the JSON type of the value. A string leaf is one line of at most `maxLength`
 * characters (default SESSION_SETTING_STRING_MAX): no CR or LF, so the value cannot carry a second trailer or header into a commit.
 */
export interface SessionSettingLeaf {
  readonly path: string;
  readonly type: 'boolean' | 'string';
  readonly maxLength?: number;
}

export const PROVIDER_DESCRIPTORS = {
  claude: {
    id: 'claude',
    label: 'Claude',
    vendor: 'Anthropic',
    login: 'machine-login',
    capabilities: {
      effort: true,
      contextUsage: 'breakdown',
      contextCompact: true,
      mcpRegistry: true,
      mcpActions: 'live',
      utilityTurn: true,
      limits: 'probe-turn',
      subscriptions: true,
      backgroundCommand: true,
      scheduledWork: true,
      sessionSettings: true,
    },
    // utilityTurn: the command `utility.generate` appears at stage 6 of the change, there is no version to name yet
    minProtocol: {
      provider: '1.0',
      effort: '1.22',
      contextUsage: '1.20',
      contextCompact: '1.20',
      mcpRegistry: '1.13',
      mcpActions: '1.7',
      limits: '1.6',
      subscriptions: '1.4',
      backgroundCommand: '1.24',
      scheduledWork: '1.27',
      sessionSettings: '1.28',
    },
    sessionSettingsHelp: { docs: 'https://docs.claude.com/en/docs/claude-code/settings', example: '{"attribution": {"commit": "", "pr": ""}}' },
    // `attribution` — the trailer of commits and the line of pull requests; `includeCoAuthoredBy` — its deprecated switch (Agent SDK 0.3.310)
    sessionSettingsAllowed: [
      { path: 'attribution.commit', type: 'string' },
      { path: 'attribution.pr', type: 'string' },
      { path: 'includeCoAuthoredBy', type: 'boolean' },
    ],
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    vendor: 'OpenAI',
    login: 'device-code',
    capabilities: {
      effort: true,
      contextUsage: 'summary',
      mcpRegistry: true,
      mcpActions: 'restart',
      utilityTurn: true,
      limits: 'account-read',
      subscriptions: true,
      deviceLogin: true,
      sessionSettings: true,
    },
    // effort: no version — an agent below 1.23 (no providerRegistry) has no Codex effort; from 1.23 the agent reports it itself
    minProtocol: { provider: '1.10', contextUsage: '1.20', mcpRegistry: '1.13', limits: '1.11', subscriptions: '1.11', deviceLogin: '1.10', sessionSettings: '1.28' },
    // CLI 0.166 has no config key for the commit trailer: it follows the setting of the ChatGPT account (`commit_attribution_enabled` of the backend's user settings)
    sessionSettingsHelp: { docs: 'https://developers.openai.com/codex/config-reference', example: '{}' },
    // nothing is allowed: no presentation or attribution key of the config is confirmed for 0.166 (task 6.3); the rest of the config is out of reach of a pool
    sessionSettingsAllowed: [],
  },
  qwen: {
    id: 'qwen',
    label: 'Qwen',
    vendor: 'Alibaba Cloud',
    login: 'endpoint',
    // no effort: the SDK does not report the levels of a model (spike S6); no subscriptions (the sign-in is the endpoint of the machine)
    capabilities: { mcpRegistry: true, mcpActions: 'restart', utilityTurn: true, sessionSettings: true },
    // the registry servers of Qwen are stage 7 of the change: an agent below 1.23 has none of them
    minProtocol: { provider: '1.21', sessionSettings: '1.28' },
    sessionSettingsHelp: { docs: 'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/', example: '{"general": {"gitCoAuthor": {"commit": false, "pr": false}}}' },
    // `general.gitCoAuthor` — the trailer of commits and pull requests (an object; a boolean in older settings, `legacyTypes` of the CLI)
    sessionSettingsAllowed: [
      { path: 'general.gitCoAuthor.commit', type: 'boolean' },
      { path: 'general.gitCoAuthor.pr', type: 'boolean' },
      { path: 'general.gitCoAuthor', type: 'boolean' },
    ],
  },
} as const satisfies Record<Provider, ProviderDescriptor>;

/** The provider that signs in with the account of the machine: the one `hello.claude` and `claude_login` describe on agents below 1.23. */
export const MACHINE_LOGIN_PROVIDER: Provider = PROVIDERS.find(id => PROVIDER_DESCRIPTORS[id].login === 'machine-login') ?? PROVIDERS[0];

export function providerDescriptor(id: Provider): ProviderDescriptor {
  return PROVIDER_DESCRIPTORS[id];
}

/** Does the provider sign in with the account of the machine (no sign-in of its own that the hub could require or check)? */
export function usesMachineLogin(id: Provider): boolean {
  return PROVIDER_DESCRIPTORS[id].login === 'machine-login';
}

/** Does the descriptor of the provider have the capability at all (the target set; what a machine does now is `effectiveCapabilities`)? */
export function providerHas(id: Provider, name: CapabilityName): boolean {
  const have = (PROVIDER_DESCRIPTORS[id].capabilities as ProviderCapabilities)[name];
  return have !== undefined && have !== false;
}

/** Why a session of a provider cannot start on a machine; null — it can. */
export type ProviderBlock = 'unavailable' | 'endpoint-down' | 'login-required';

/**
 * provider-unification D1: can a session of `provider` start on a machine whose record of the provider is `record` (undefined — the
 * machine has none: no CLI, or an agent that does not know it)? By the kind of sign-in: `machine-login` — the account of the
 * machine, nothing to check; `endpoint` — the endpoint of the machine must answer (`login` ok); `device-code` — signed in
 * (`login` ok), or the session runs under a subscription of the registry. The hub refuses a launch with the same answer
 * (`assertProviderReady`), the web offers or disables the provider by it.
 */
export function providerLaunchBlock(provider: Provider, record: { login: string } | undefined, underSubscription = false): ProviderBlock | null {
  const login = PROVIDER_DESCRIPTORS[provider].login as ProviderLoginKind;
  if (login === 'machine-login') return null;
  if (!record) return 'unavailable';
  if (login === 'endpoint' && record.login !== 'ok') return 'endpoint-down';
  if (!underSubscription && record.login !== 'ok') return 'login-required';
  return null;
}

/** Display name of a provider. */
export const PROVIDER_LABELS: Record<Provider, string> = Object.fromEntries(PROVIDERS.map(id => [id, PROVIDER_DESCRIPTORS[id].label])) as Record<Provider, string>;

type StaticDescriptors = typeof PROVIDER_DESCRIPTORS;
type SubscriptionProviderId = { [K in Provider]: StaticDescriptors[K]['capabilities'] extends { subscriptions: true } ? K : never }[Provider];
type DeviceLoginProviderId = { [K in Provider]: StaticDescriptors[K]['login'] extends 'device-code' ? K : never }[Provider];
type ExtraProviderId = { [K in Provider]: StaticDescriptors[K]['login'] extends 'machine-login' ? never : K }[Provider];

/** Providers whose sessions run under a subscription of the registry. */
export const SUBSCRIPTION_PROVIDERS = PROVIDERS.filter(id => providerDescriptor(id).capabilities.subscriptions === true) as unknown as readonly SubscriptionProviderId[];
export type SubscriptionProvider = SubscriptionProviderId;

/** Does the provider have subscriptions in the registry (its descriptor has the capability)? */
export function isSubscriptionProvider(id: Provider): id is SubscriptionProvider {
  return (SUBSCRIPTION_PROVIDERS as readonly Provider[]).includes(id);
}

/** Providers that sign in with a device code. */
export const deviceLoginProviderSchema = z.enum(PROVIDERS.filter(id => providerDescriptor(id).login === 'device-code') as unknown as [DeviceLoginProviderId, ...DeviceLoginProviderId[]]);
export type DeviceLoginProvider = z.infer<typeof deviceLoginProviderSchema>;

/** The provider whose subscription is a device-code sign-in kept by the hub (today the one `POST /api/subscriptions/codex-login` signs in). */
export const DEVICE_SUBSCRIPTION_PROVIDER: SubscriptionProvider & DeviceLoginProvider =
  (SUBSCRIPTION_PROVIDERS.find(id => (providerDescriptor(id).login as ProviderLoginKind) === 'device-code') as (SubscriptionProvider & DeviceLoginProvider) | undefined) ??
  (SUBSCRIPTION_PROVIDERS[0] as SubscriptionProvider & DeviceLoginProvider);

/** The provider with subscriptions that signs in with the account of the machine (a pasted token): the one the top-level fields of `SubscriptionsResponse` describe. */
export const MACHINE_SUBSCRIPTION_PROVIDER: SubscriptionProvider =
  SUBSCRIPTION_PROVIDERS.find(id => (providerDescriptor(id).login as ProviderLoginKind) === 'machine-login') ?? SUBSCRIPTION_PROVIDERS[0]!;

/** Providers whose sign-in is not the account of the machine's `claude`: an agent reports them in `hello.providers` (1.10). */
export const extraProviderSchema = z.enum(PROVIDERS.filter(id => providerDescriptor(id).login !== 'machine-login') as unknown as [ExtraProviderId, ...ExtraProviderId[]]);
export type ExtraProvider = z.infer<typeof extraProviderSchema>;

// How much of a capability value is left when the descriptor and the agent differ: the weaker of two ordered values.
const ORDERED: Partial<Record<CapabilityName, readonly string[]>> = { contextUsage: CONTEXT_USAGE_LEVELS, mcpActions: MCP_ACTION_MODES };

/** The effective set of a provider on a machine: its descriptor ∩ what the agent reported. */
export function effectiveCapabilities(id: Provider, reported: ReportedCapabilities | undefined | null): ProviderCapabilities {
  const statics = PROVIDER_DESCRIPTORS[id].capabilities as ProviderCapabilities;
  const given = (reported ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(statics) as CapabilityName[]) {
    const want = statics[name];
    const have = given[name];
    if (want === undefined || have === undefined || have === false) continue;
    if (want === true) {
      if (have === true) out[name] = true;
      continue;
    }
    if (have === want) {
      out[name] = want;
      continue;
    }
    const order = ORDERED[name];
    if (order && typeof have === 'string' && order.includes(have)) out[name] = order.indexOf(have) > order.indexOf(want as string) ? have : want;
  }
  return out as ProviderCapabilities;
}

function atLeast(version: string, min: string): boolean {
  const a = /^(\d+)\.(\d+)$/.exec(version);
  const b = /^(\d+)\.(\d+)$/.exec(min);
  return !!a && !!b && Number(a[1]) === Number(b[1]) && Number(a[2]) >= Number(b[2]);
}

/** Has an agent of `agentProtocol` the capability by the first version the descriptor names for it? A capability without a version: never. */
export function agentSupports(id: Provider, name: CapabilityName, agentProtocol: string | null | undefined): boolean {
  const min = (PROVIDER_DESCRIPTORS[id].minProtocol as Partial<Record<CapabilityName, string>>)[name];
  return typeof agentProtocol === 'string' && min !== undefined && atLeast(agentProtocol, min);
}

/** Is the agent older than the capability: the descriptor names a first version for it and the agent has not reached it. */
export function agentPredates(id: Provider, name: CapabilityName, agentProtocol: string | null | undefined): boolean {
  const min = (PROVIDER_DESCRIPTORS[id].minProtocol as Partial<Record<CapabilityName, string>>)[name];
  return min !== undefined && !agentSupports(id, name, agentProtocol);
}

/**
 * The capabilities of a provider on an agent that sends no `providerRegistry` (protocol below 1.23): the capabilities of the
 * descriptor whose first protocol version the agent has reached. The only place where data of an old agent becomes a record of the
 * registry; `hello.claude` becomes the record of Claude here too. An agent that predates the provider has none.
 */
export function legacyCapabilities(id: Provider, agentProtocol: string | null | undefined): ProviderCapabilities {
  if (typeof agentProtocol !== 'string') return {};
  const d = PROVIDER_DESCRIPTORS[id];
  if (!atLeast(agentProtocol, d.minProtocol.provider)) return {};
  const statics = d.capabilities as ProviderCapabilities;
  const mins = d.minProtocol as Partial<Record<CapabilityName, string>>;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(statics) as CapabilityName[]) {
    const min = mins[name];
    if (min !== undefined && atLeast(agentProtocol, min)) out[name] = statics[name];
  }
  return out as ProviderCapabilities;
}

/** What the hub shows of a provider of a managed machine that has never connected (`expectedProviders`). */
export interface ExpectedProvider {
  id: Provider;
  version: null;
  login: 'unknown';
  capabilities: ProviderCapabilities;
}

/**
 * managed-machines-polish D5: the providers a managed machine will have once its agent of `protocol` connects, for a machine that never did. A provider whose
 * sign-in is an endpoint of the machine is left out: it exists only if the variables of the pool say so, and the hub does not read them. The capabilities are the
 * ones an agent of that protocol has by the descriptor (`legacyCapabilities`), the version and the sign-in are not known yet.
 */
export function expectedProviders(protocol: string): ExpectedProvider[] {
  return PROVIDERS.filter(id => (PROVIDER_DESCRIPTORS[id].login as ProviderLoginKind) !== 'endpoint').map(id => ({
    id,
    version: null,
    login: 'unknown' as const,
    capabilities: legacyCapabilities(id, protocol),
  }));
}

/** Providers whose sessions take settings from the pool of a managed machine (the descriptor has the capability `sessionSettings`). */
export const SESSION_SETTINGS_PROVIDERS = PROVIDERS.filter(id => providerHas(id, 'sessionSettings')) as readonly Provider[];

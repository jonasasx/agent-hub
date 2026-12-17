// Hub <-> agent protocol, version 1.x (design.md D3).
// Requirement: Версионированный протокол
import { z } from 'zod';
import {
  MCP_IMPORT_V2_CAPABILITY,
  MCP_GATEWAY_LIMITS_CAPABILITY,
  MCP_REGISTRY_CAPABILITIES,
  mcpGatewayStartPayload,
  mcpGatewayStatusPayload,
  mcpGatewayStopPayload,
  mcpDraftRequestPayload,
  mcpDraftResultPayload,
  mcpImportPreviewPayload,
  mcpImportPreviewResultPayload,
  mcpOAuthCallbackPayload,
  mcpOAuthCredentialPayload,
  mcpOAuthRevokePayload,
  mcpOAuthStartPayload,
  mcpOAuthStatusUpdatePayload,
  mcpOAuthTokenUpdatePayload,
  mcpRegistryAckPayload,
  mcpRegistrySyncPayload,
  mcpRegistryValidatePayload,
  mcpRegistryValidateResultPayload,
  mcpRegistrySessionUpdatePayload,
  mcpSecretDeliveryPayload,
  mcpRegistrySessionUpdateAckPayload,
} from './mcpRegistry.js';
import { fsListPayload, fsReadChunkPayload, fsReadPayload, fsWritePayload } from './files.js';
import { HELLO_TERMINALS_MAX, WAKE_REASONS_MAX, providerSettingsSchema, wakeReasonSchema } from './managed.js';
import { PROVIDERS, deviceLoginProviderSchema, extraProviderSchema, providerDescriptor, providerSchema, reportedCapabilitiesSchema } from './providers.js';

/**
 * 1.1 (M3a): repl.files, side files. 1.2 (M3b): attachments, attachments.fetch, fs.read_image, fs.stat size/mtime.
 * 1.3: repl.agent_meta. 1.4 (claude-subscriptions P3): `subscription` in session.start/resume and handoff.generate,
 * `usage`/`failure` in session.result, `failure` in cmd.error of handoff.generate. 1.5 (change `multi-user`, design M4):
 * hello.claude/protectedDirs/arch, agent.status, agent.update, agent.update.result. 1.6 (change `subscription-limits`,
 * design L3): command limits.probe (a probe turn under a subscription token), message limits.event (rate_limit_event of
 * a session turn under a subscription, or `quiet` — a successful turn without one). 1.7 (change `mcp-management`, design
 * M2): messages mcp.status, mcp.auth.done; commands mcp.status.get, mcp.action, mcp.auth.start, mcp.auth.callback,
 * mcp.machine.probe. 1.8 (change `mcp-auth-controls`, design A4): `oauth` in a server of an MCP snapshot, command
 * mcp.auth.logout. 1.9 (change `session-peers`, design D2): command peers.request (agent→hub: list/get/send of the
 * agent-hub MCP tools of a session), message peers.reply (hub→agent). 1.10 (change `agent-providers`, design D2):
 * `provider` in session.start/resume/fork, `providers` in hello/agent.status, commands provider.login.start,
 * provider.login.cancel, provider.logout, message provider.login.done. 1.11 (change `provider-parity`, design D1): `provider`
 * in a subscription cred (Codex: the auth.json of a CODEX_HOME), `forSubscription` in provider.login.start, `credential` in
 * provider.login.done, message provider.credential.update (a refreshed Codex auth.json). 1.12 (change `hub-subagents`,
 * design D2): op `spawn` in peers.request (a child hub session), `resultText` in session.result (the final answer).
 * 1.13 (change `mcp-registry`): the MCP registry, gateway, secret delivery, OAuth, import preview, draft API and capabilities;
 * negotiated fs.list-dirs (projects-catalog D).
 * 1.14 (change `tool-windows-file-explorer`, design D1): negotiated fs.browse, commands fs.list and fs.read (read-only file explorer).
 * 1.15 (change `catalog-db-session-context`, design D2): the user's project catalogue `projectCatalog` in session.start/resume.
 * 1.16 (change `file-download`, design D1): negotiated fs.download, command fs.read_chunk (a file read in pieces for download).
 * 1.17 (change `mcp-hub-only`, design D8): negotiated mcp.import.v2 — import from Codex, Claude plugins and all projects
 * (`projectRoots` in mcp.import.preview), `projectIds` honoured by the agent, static `oauthClientId`.
 * 1.18 (change `agent-project-tools`, design D1): ops `projects`, `project_create`, `project_update` in peers.request.
 * 1.19 (change `session-machine-context`, design D1): the hub name of the session's machine `machineName` in session.start/resume.
 * 1.20 (change `session-context-usage`, design D1): message session.context — a snapshot of a session's context window.
 * 1.21 (change `qwen-provider`, design D7): the provider `qwen` (an OpenAI-compatible endpoint, no subscriptions) in session.start/resume/fork and hello.providers.
 * 1.22 (change `session-effort`, design D3): `effort` in session.start/resume, command session.set_effort.
 * 1.23 (change `provider-unification`, design D3): `providerRegistry` in hello/agent.status — all providers of the machine, Claude included, with capabilities;
 * design D4: command `utility.generate` (a one-off turn of any provider), announced by the capability `utilityTurn`, the version does not change.
 * 1.24 (change `background-foreground-command`, design D1): command session.background — move a running command (or all) to the background,
 * announced by the capability `backgroundCommand`.
 * 1.25 (change `mcp-status-actualization`, design D3): `gatewayRows` in hello — the MCP gateway status rows the agent holds as current.
 * 1.26 (change `file-editing`, design D1): negotiated fs.write, command fs.write (the new content of an existing text file).
 * 1.27 (change `compute-providers`, design D12): managed machines — `managed` in hello and welcome; agent -> hub: messages session.scheduled,
 * git.credential.reject, workspace.clone.progress, terminal.output, terminal.exit and the command git.credential.request (reply git.credential.reply);
 * hub -> agent: commands workspace.clone, machine.sleep.check, machine.sleep.cancel, terminal.open and the messages terminal.input, terminal.resize,
 * terminal.close (no answer, a keystroke is not worth a round trip); ops home_repo_get and home_repo_set in peers.request. The agent announces the
 * capabilities `terminal.pty`, `workspace.clone`, `git.credentials`, `machine.sleep`; the hub does not send these to an agent below 1.27.
 * 1.28 (change `managed-machines-polish`, design D7): `hello.terminals` — the live shells an agent holds across a lost connection (the hub registers them as
 * detached terminals), announced by the capability `terminal.reattach`; `providerSettings` in session.start/resume — the settings object of the pool of a managed
 * machine for the provider of the session; the provider capability `sessionSettings`. All additive.
 * Minor versions talk to each other (D3); images need 1.2 on the agent, subscriptions 1.4, self-update 1.5, limits 1.6,
 * MCP management 1.7, MCP sign-out 1.8, session peers 1.9, providers other than Claude 1.10, negotiated fs.list-dirs 1.13, fs.browse 1.14,
 * the project catalogue in the session context 1.15, file download 1.16, file editing 1.26, managed machines 1.27, terminal reattach and session settings 1.28.
 */
export const PROTOCOL_VERSION = '1.28';
/** The first protocol version whose agents answer fs.write and declare the capability `fs.write` (file-editing D1). */
export const WRITE_PROTOCOL = '1.26';
/** The first protocol version whose agents run as a managed machine and whose hubs serve one (compute-providers D12). */
export const MANAGED_PROTOCOL = '1.27';
/** The first protocol version of `hello.terminals`, `providerSettings` and the provider capability `sessionSettings` (managed-machines-polish D7). */
export const TERMINAL_REATTACH_PROTOCOL = '1.28';
/** The first protocol version whose agents list their current MCP gateway status rows in hello (mcp-status-actualization D3). */
export const GATEWAY_ROWS_PROTOCOL = '1.25';
/** The first protocol version whose agents take session.background and report the capability `backgroundCommand` (background-foreground-command D1). */
export const BACKGROUND_COMMAND_PROTOCOL = '1.24';
/** The first protocol version whose agents send `providerRegistry` in hello and agent.status (provider-unification D3). */
export const PROVIDER_REGISTRY_PROTOCOL = '1.23';
/** The first protocol version whose agents take `effort` in session.start/resume and session.set_effort (session-effort D3). */
export const EFFORT_PROTOCOL = '1.22';
/** The first protocol version whose agents run sessions of the provider `qwen` (change `qwen-provider`, design D7). */
export const QWEN_PROTOCOL = '1.21';
/** The first protocol version whose hubs take session.context (session-context-usage D1). */
export const CONTEXT_PROTOCOL = '1.20';
/** The first protocol version whose agents take `machineName` in session.start/resume (session-machine-context D1). */
export const MACHINE_NAME_PROTOCOL = '1.19';
/** The first protocol version whose agents give sessions the project catalogue tools (agent-project-tools D5). */
export const PROJECT_TOOLS_PROTOCOL = '1.18';
/** The first protocol version whose agents declare `mcp.import.v2` and filter servers by `projectIds` (mcp-hub-only D8). */
export const MCP_IMPORT_V2_PROTOCOL = '1.17';
/** The first protocol version whose agents answer fs.list / fs.read and declare the capability `fs.browse` (tool-windows-file-explorer D1). */
export const FILES_PROTOCOL = '1.14';
/** The first protocol version whose agents take `projectCatalog` in session.start/resume (catalog-db-session-context D2). */
export const PROJECT_CATALOG_PROTOCOL = '1.15';
/** The first protocol version whose agents answer fs.read_chunk and declare the capability `fs.download` (file-download D7). */
export const DOWNLOAD_PROTOCOL = '1.16';
/** First protocol version with the centralized MCP registry and gateway contracts. */
export const MCP_REGISTRY_PROTOCOL = '1.13';
/** The agent takes provider.credentials.sync and removes the Codex homes of retired subscriptions (provider-parity R3). */
export const CODEX_HOMES_SYNC_CAPABILITY = 'codex.homes.sync' as const;
export const AGENT_CAPABILITIES = [
  ...MCP_REGISTRY_CAPABILITIES,
  'fs.list-dirs',
  'fs.browse',
  'fs.download',
  'fs.write',
  MCP_IMPORT_V2_CAPABILITY,
  CODEX_HOMES_SYNC_CAPABILITY,
  MCP_GATEWAY_LIMITS_CAPABILITY,
] as const;
export const HUB_CAPABILITIES = [...MCP_REGISTRY_CAPABILITIES, 'fs.list-dirs', 'fs.browse', 'fs.download', 'fs.write', CODEX_HOMES_SYNC_CAPABILITY] as const;
/** The first protocol version whose agents give sessions `session_spawn` and send `resultText` (hub-subagents D2). */
export const SPAWN_PROTOCOL = '1.12';
/** The first protocol version whose agents take Codex subscriptions (provider-parity D1): `provider` in a subscription cred, provider.credential.update. */
export const CODEX_SUBSCRIPTIONS_PROTOCOL = '1.11';
/** The first protocol version whose agents run sessions of other providers (agent-providers D2). */
export const PROVIDERS_PROTOCOL = '1.10';
/** The first protocol version whose agents give their sessions the agent-hub tools and send peers.request (session-peers D2). */
export const PEERS_PROTOCOL = '1.9';
/** The first protocol version whose agents send `oauth` in MCP snapshots and take mcp.auth.logout (mcp-auth-controls A4). */
export const MCP_AUTH_CONTROLS_PROTOCOL = '1.8';
/** The first protocol version whose agents send MCP snapshots and take MCP commands (mcp-management M2). */
export const MCP_PROTOCOL = '1.7';
/** The first protocol version whose agents run limits.probe and send limits.event (subscription-limits L3). */
export const LIMITS_PROTOCOL = '1.6';
/** The first protocol version whose agents take agent.update (change `multi-user`, design M4). */
export const AGENT_UPDATE_PROTOCOL = '1.5';
/** The first protocol version whose agents take images (D19). */
export const IMAGES_PROTOCOL = '1.2';
/** The first protocol version whose agents run a process under a subscription token (claude-subscriptions P3). */
export const SUBSCRIPTIONS_PROTOCOL = '1.4';
export const PROTOCOL_MAJOR = 1;

// How a transcript is cut into lines (D4), the same for the agent (tailer.ts) and the hub Drive import
// (import/drive.ts streamLines): every segment ending with \n is a line - an empty one too -, \r before \n is dropped,
// an unfinished tail is not a line yet.

/**
 * A line of this many bytes or more (\r counted, \n not) is not sent: a marker line {type: SKIPPED_LINE_TYPE, bytes}
 * takes its place, so line numbers and byte offsets stay those of the file. The largest line seen is 1.4 MB.
 */
export const LINE_HARD_LIMIT = 48 * 1024 * 1024;
/** type of the marker line in place of a line of LINE_HARD_LIMIT bytes or more; the hub counts it, does not store it. */
export const SKIPPED_LINE_TYPE = 'agent-hub-skipped-line';

/** WebSocket close codes used by the hub on /ws/agent. */
export const CloseCode = {
  /** Unknown or revoked agent token. */
  InvalidToken: 4401,
  /** Replaced by a newer connection of the same runner. */
  Replaced: 4409,
  /** Incompatible major protocol version. */
  IncompatibleVersion: 4426,
  /**
   * The kind of the connection does not match the runner: a managed machine without `hello.managed`, `managed` for an ordinary runner, an agent
   * below 1.27 on a managed machine (compute-providers D12).
   */
  ManagedMismatch: 4427,
} as const;
export type CloseCode = (typeof CloseCode)[keyof typeof CloseCode];

/** Transport limits and heartbeat (D3). */
export const WS_MAX_PAYLOAD = 64 * 1024 * 1024;
export const HEARTBEAT_INTERVAL_MS = 20_000;
export const HEARTBEAT_TIMEOUT_MS = 60_000;

/** Parses "1.0" → 1; returns null for anything that is not "<major>.<minor>". */
export function protocolMajor(version: unknown): number | null {
  if (typeof version !== 'string') return null;
  const m = /^(\d+)\.(\d+)$/.exec(version);
  return m ? Number(m[1]) : null;
}

/** "1.4" ≥ "1.3": same major and minor at least `min`'s; false for anything unparsable. */
export function protocolAtLeast(version: unknown, min: string): boolean {
  if (typeof version !== 'string') return false;
  const a = /^(\d+)\.(\d+)$/.exec(version);
  const b = /^(\d+)\.(\d+)$/.exec(min);
  if (!a || !b) return false;
  return Number(a[1]) === Number(b[1]) && Number(a[2]) >= Number(b[2]);
}

export function isCompatibleProtocol(version: unknown): boolean {
  return protocolMajor(version) === PROTOCOL_MAJOR;
}

// ---------- shared field schemas ----------

const sessionId = z.guid();
const nonEmpty = z.string().min(1);
const nonNegInt = z.number().int().nonnegative();

export const permissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const liveSessionStateSchema = z.enum(['working', 'waiting', 'permission']);
export type LiveSessionState = z.infer<typeof liveSessionStateSchema>;

// ---------- agent -> hub payloads ----------

/**
 * 1.5: `ok` — `claude` is logged in (or CLAUDE_CODE_OAUTH_TOKEN is set); `missing` — no login; `rejected` — a turn or the
 * check failed with an authorization error. `version` — `claude --version`, null when not found.
 */
export const claudeLoginSchema = z.enum(['ok', 'missing', 'rejected']);
export type ClaudeLogin = z.infer<typeof claudeLoginSchema>;
export const claudeStatusSchema = z.object({ login: claudeLoginSchema, version: z.string().max(100).nullable() });
export type ClaudeStatus = z.infer<typeof claudeStatusSchema>;
export const protectedDirsSchema = z.enum(['ok', 'denied', 'n/a']);
export type ProtectedDirs = z.infer<typeof protectedDirsSchema>;

/** session-effort D1: the effort levels the hub knows; the provider (Claude Code, Codex) reports which of them a model supports; `ultra` is reported by some Codex models. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const effortLevelSchema = z.enum(EFFORT_LEVELS);
export const providerLoginSchema = z.enum(['ok', 'missing', 'rejected', 'unknown']);
export type ProviderLogin = z.infer<typeof providerLoginSchema>;
/** The models of a provider for the new-session form (signed in only). */
const providerModelsSchema = z
  .array(
    z.object({
      value: z.string().min(1).max(200),
      displayName: z.string().max(200),
      /** provider-unification 5.5: the effort levels of the model; a name this hub does not know is dropped. */
      efforts: z
        .array(z.unknown())
        .transform(levels => EFFORT_LEVELS.filter(l => levels.includes(l)))
        .optional(),
    }),
  )
  .max(50)
  .optional();
const registryModelSchema = z.object({
  value: z.string().min(1).max(200),
  displayName: z.string().max(200),
  efforts: z
    .array(z.unknown())
    .transform(levels => EFFORT_LEVELS.filter(l => levels.includes(l)))
    .optional()
    .catch(undefined),
});
/** The models of a registry entry, read one by one: a model with an empty value or a broken shape is dropped alone, a list that is not one is absent. */
const registryModelsSchema = z
  .array(z.unknown())
  .transform(models =>
    models
      .flatMap(m => {
        const parsed = registryModelSchema.safeParse(m);
        return parsed.success ? [parsed.data] : [];
      })
      .slice(0, 50),
  )
  .optional()
  .catch(undefined);
const providerAccountSchema = z.object({ email: z.string().max(320).nullable(), plan: z.string().max(100).nullable() });
/** 1.10 (agent-providers D2): a provider of the machine — CLI version, sign-in and its account. Never a token. */
export const providerStatusSchema = z.object({
  id: extraProviderSchema,
  version: z.string().max(100).nullable(),
  login: providerLoginSchema,
  account: providerAccountSchema.optional(),
  /** The models of the provider for the new-session form (signed in only). */
  models: providerModelsSchema,
});
export type ProviderStatus = z.infer<typeof providerStatusSchema>;
export const providersStatusSchema = z.array(providerStatusSchema).max(10);
/**
 * 1.23 (provider-unification D3): one provider of the machine, Claude included. `login` of Claude is ok|missing|rejected, of the
 * others also unknown (as `providers` of 1.10); `capabilities` is what the adapter does now, an unknown name is ignored.
 */
export const providerRegistryEntrySchema = z.object({
  id: providerSchema,
  version: z.string().max(100).nullable(),
  /** A value this hub does not know is `unknown` (an agent newer than the hub), not a reason to drop the provider. */
  login: providerLoginSchema.catch('unknown'),
  account: providerAccountSchema.optional(),
  models: registryModelsSchema,
  capabilities: reportedCapabilitiesSchema,
});
export type ProviderRegistryEntry = z.infer<typeof providerRegistryEntrySchema>;
/**
 * Entries are read one by one: an entry with an unknown provider or a malformed one is dropped, the other entries and the whole
 * message stay valid, so an agent with a provider this hub does not know still connects. The cap is generous for the same reason.
 */
export const providerRegistrySchema = z
  .array(z.unknown())
  .max(100)
  .transform(entries =>
    entries.flatMap(entry => {
      const parsed = providerRegistryEntrySchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  );

/**
 * 1.5 agent.status: the agent re-checked the Claude login (after an authorization failure in a turn, after
 * `agent-hub login`) or the protected directories; only the fields that are known are sent.
 */
export const agentStatusPayload = z.object({
  claude: claudeStatusSchema.optional(),
  /** 1.10: the full list of the machine's other providers when one of them changed. */
  providers: providersStatusSchema.optional(),
  /** 1.23: the full list of the machine's providers, Claude included (the fields `claude` and `providers` stay for hubs below 1.23). */
  providerRegistry: providerRegistrySchema.optional().catch(undefined),
  protectedDirs: protectedDirsSchema.optional(),
});

/**
 * 1.5 agent.update.result: progress of an `agent.update`. `waiting` — turns are running, the update waits (≤ 2 h);
 * `installing` — downloaded and checked, restarting; `failed` — the previous version keeps running, `error` says why
 * (`sha_mismatch`, `download_failed`, `start_failed`, `busy_timeout`, …). Success is the next hello with `version`.
 */
export const agentUpdateResultPayload = z.object({
  version: nonEmpty,
  status: z.enum(['waiting', 'installing', 'failed']),
  error: z.string().max(500).optional(),
});

/** 1.27: `hello.managed` — the managed machine the agent says it is. */
export const managedHelloSchema = z.object({ machineId: z.string().min(1).max(200) });
export type ManagedHello = z.infer<typeof managedHelloSchema>;

/** The most rows hello lists; an agent holding more sends none and the hub reconciles nothing. */
export const GATEWAY_ROWS_MAX = 2000;

export const helloPayload = z.object({
  protocol: z.string().regex(/^\d+\.\d+$/),
  agentVersion: nonEmpty,
  sdkVersion: nonEmpty,
  claudeCodeVersion: z.string().nullable(),
  hostname: nonEmpty,
  os: nonEmpty,
  homeDir: nonEmpty,
  vaultRoot: z.string().nullable(),
  liveSessions: z.array(z.object({ sessionId, state: liveSessionStateSchema })),
  files: z.array(z.object({ relPath: nonEmpty, size: nonNegInt, mtimeMs: z.number().nonnegative() })),
  /** The machine's clock when hello is sent (ms): the hub's offset to it for «идёт вне хаба» (D9 p. 10b). Since M4a. */
  clockMs: z.number().nonnegative().optional(),
  /** 1.5 (multi-user M4): the subscription login of `claude` on the machine. Absent — an older agent, unknown. */
  claude: claudeStatusSchema.optional(),
  /** 1.5: can the agent read ~/Documents, ~/Desktop, ~/Downloads (macOS TCC); `n/a` on Linux and Windows. */
  protectedDirs: protectedDirsSchema.optional(),
  /** 1.5: `process.arch` of the agent (x64, arm64). */
  arch: z.string().min(1).max(32).optional(),
  /**
   * 1.5, additive (runner-enrollment «Запуск под root»): uid 0 outside a sandbox (IS_SANDBOX=1, CLAUDE_CODE_BUBBLEWRAP),
   * not Windows — Claude Code refuses bypassPermissions there. Absent — an older agent, unknown.
   */
  root: z.boolean().optional(),
  /** 1.10 (agent-providers D2): providers other than Claude installed on the machine. Absent — none or an older agent. */
  providers: providersStatusSchema.optional(),
  /** 1.23: all providers of the machine, Claude included, with their capabilities. Absent — an agent below 1.23. */
  providerRegistry: providerRegistrySchema.optional().catch(undefined),
  /** Registry and gateway features supported by this agent. */
  capabilities: z.array(z.string().min(1).max(100)).max(100).optional(),
  /** 1.25: the keys of the MCP gateway status rows the agent holds as current; the hub drops the machine's other older rows. Absent — an older agent. */
  gatewayRows: z
    .array(z.object({ serverId: z.string().min(1).max(100), sessionId: z.string().min(1).max(100).optional() }))
    .max(GATEWAY_ROWS_MAX)
    .optional()
    .catch(undefined),
  /** 1.27 (compute-providers D12): the agent runs as a managed machine (`AGENT_HUB_MANAGED=1`); `machineId` is `AGENT_HUB_MANAGED_MACHINE_ID`. Absent — an ordinary agent or one below 1.27. */
  managed: managedHelloSchema.optional().catch(undefined),
  /**
   * 1.28 (managed-machines-polish D3, D7): the shells the agent still holds (at most `TERMINALS_MAX`); the hub registers them as detached terminals of the owner of the
   * machine. Sent only with the capability `terminal.reattach`; absent — none or an agent below 1.28.
   */
  terminals: z
    .array(z.object({ termId: z.string().min(1).max(100) }))
    .max(HELLO_TERMINALS_MAX)
    .optional()
    .catch(undefined),
});

export const sessionStatePayload = z.object({
  sessionId,
  state: liveSessionStateSchema,
  processAlive: z.boolean(),
  /**
   * M4b: the mode of the live process as the SDK reports it (system init/status). It changes without a hub command when
   * a plan is approved (ExitPlanMode: plan → default); the hub stores it so the badge and a later resume follow.
   */
  permissionMode: permissionModeSchema.optional(),
});

export const sessionPartialPayload = z.object({
  sessionId,
  messageId: nonEmpty,
  blockIndex: nonNegInt,
  textDelta: z.string(),
});

// Requirement: Учёт ходов и расход по подпискам — tokens of one turn (SDK result.usage: the main loop only, no subagents).
export const turnUsageSchema = z.object({
  inputTokens: nonNegInt,
  outputTokens: nonNegInt,
  cacheReadTokens: nonNegInt,
  cacheCreationTokens: nonNegInt,
});
export type TurnUsage = z.infer<typeof turnUsageSchema>;

export const TURN_FAILURE_KINDS = ['subscription_limit', 'auth_rejected', 'account_unavailable'] as const;
export const turnFailureKindSchema = z.enum(TURN_FAILURE_KINDS);
export type TurnFailureKind = z.infer<typeof turnFailureKindSchema>;

// Requirement: Исчерпан лимит подписки — why a turn failed, as classified by the agent (design P5).
export const turnFailureSchema = z.object({
  kind: turnFailureKindSchema,
  /** ms since epoch, when the limit resets (rate_limit_event.resetsAt; seconds are converted). */
  resetsAt: z.number().nonnegative().optional(),
  /** rate_limit_info.rateLimitType as reported: five_hour, seven_day, … (free string: new SDK values must not break parsing). */
  limitType: z.string().max(64).optional(),
  message: z.string().max(2000).optional(),
});
export type TurnFailure = z.infer<typeof turnFailureSchema>;

// Requirement: Снимок лимитов подписки (subscription-limits L3). Percent 0–100 (the agent multiplied the service's
// fractions by 100), times ISO 8601. Tolerant: an unknown status becomes `unknown`, unknown fields are dropped.
export const LIMIT_STATUSES = ['allowed', 'allowed_warning', 'rejected', 'unknown'] as const;
export type LimitStatus = (typeof LIMIT_STATUSES)[number];
export const limitStatusSchema = z.preprocess(v => (typeof v === 'string' && (LIMIT_STATUSES as readonly string[]).includes(v) ? v : 'unknown'), z.enum(LIMIT_STATUSES));
const isoTime = z.iso.datetime({ offset: true });
const percent = z.number().min(0).max(100);

export const limitWindowSchema = z.object({
  /** The key of unifiedWindows as the service sent it: five_hour, seven_day, seven_day_opus, … */
  type: z.string().min(1).max(64),
  utilization: percent.nullable(),
  resetsAt: isoTime.nullable(),
  status: limitStatusSchema.nullable(),
  surpassedThreshold: percent.nullable().optional(),
});
export type LimitWindow = z.infer<typeof limitWindowSchema>;

/** Overage of the account: the state only, never amounts. */
export const limitOverageSchema = z.object({
  status: limitStatusSchema,
  inUse: z.boolean().nullable(),
  enabled: z.boolean().nullable(),
  disabledReason: z.string().max(64).nullable(),
});
export type LimitOverage = z.infer<typeof limitOverageSchema>;

export const limitsSnapshotSchema = z.object({
  windows: z.array(limitWindowSchema).max(16),
  overage: limitOverageSchema.nullable(),
});
export type LimitsSnapshot = z.infer<typeof limitsSnapshotSchema>;

export const LIMITS_PROBE_OUTCOMES = ['ok', 'no_event', 'limit', 'auth_rejected', 'account_unavailable'] as const;
export type LimitsProbeOutcome = (typeof LIMITS_PROBE_OUTCOMES)[number];
/** cmd.ok result of limits.probe. The model's answer is never returned; `message` is the failure text without the token. */
export const limitsProbeResultSchema = z.object({
  outcome: z.enum(LIMITS_PROBE_OUTCOMES),
  snapshot: limitsSnapshotSchema.nullable(),
  /** `limit`: when it resets, if the service told. */
  resetsAt: isoTime.nullable(),
  limitType: z.string().max(64).nullable(),
  message: z.string().max(500).nullable(),
  durationMs: nonNegInt,
});
export type LimitsProbeResult = z.infer<typeof limitsProbeResultSchema>;
/** cmd.error codes of limits.probe. */
export const LIMITS_PROBE_ERRORS = ['probe_failed', 'probe_timeout', 'probe_busy'] as const;

/**
 * 1.6 limits.event: a rate_limit_event of a session turn under a subscription (`snapshot`), or a successful turn without
 * one (`snapshot: null, quiet: true` — below the service's warning thresholds). Sent to hubs of 1.6+ only.
 */
export const limitsEventPayload = z.object({
  sessionId,
  snapshot: limitsSnapshotSchema.nullable(),
  quiet: z.boolean(),
  /** ms since epoch, when the agent saw the event (or the result of the quiet turn). */
  observedAt: z.number().nonnegative(),
});

// Requirement: Статус MCP сессии, Секреты в снимке MCP (mcp-management M2). The agent has already replaced the secrets
// (M5); the schema is tolerant: an unknown status becomes `unknown`, an unknown transport `other`, unknown fields drop.
export const MCP_SERVER_STATUSES = ['connected', 'failed', 'needs-auth', 'pending', 'disabled', 'unknown'] as const;
export type McpServerStatus = (typeof MCP_SERVER_STATUSES)[number];
export const MCP_TRANSPORTS = ['stdio', 'http', 'sse', 'sdk', 'claudeai-proxy', 'other'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];
/** At most this many servers in a snapshot. */
export const MCP_SNAPSHOT_MAX_SERVERS = 100;

export const mcpServerSnapshotSchema = z.object({
  name: z.string().min(1).max(200),
  status: z.enum(MCP_SERVER_STATUSES).catch('unknown'),
  /** `failed`: the CLI's text with the secrets replaced (M5). */
  error: z.string().max(1000).optional(),
  transport: z.enum(MCP_TRANSPORTS).catch('other'),
  /** http/sse: origin + pathname; stdio: the command with secret-looking arguments as •••; absent for claudeai-proxy. */
  target: z.string().max(500).optional(),
  /** `source ?? scope` of the CLI as is: user, project, local, plugin, managed, dynamic, … */
  scope: z.string().max(32).optional(),
  serverInfo: z.object({ name: z.string().max(200), version: z.string().max(100) }).optional(),
  toolCount: nonNegInt,
  /**
   * 1.8 (mcp-auth-controls A1): an OAuth server — http/sse and an `oauth` block in its config, a saved sign-in on the
   * machine or `needs-auth`. Only yes/no: tokens, clientId and clientSecret never leave the machine.
   */
  oauth: z.boolean().optional(),
});
export type McpServerSnapshot = z.infer<typeof mcpServerSnapshotSchema>;

export const mcpSnapshotSchema = z.object({
  servers: z.array(mcpServerSnapshotSchema).max(MCP_SNAPSHOT_MAX_SERVERS),
  /** ms since epoch, when the agent read the status. */
  observedAt: z.number().nonnegative(),
  /**
   * Agent 0.2.5+: the key of `projects` in ~/.claude.json the CLI keeps `disabledMcpServers` under — the canonical git
   * root of the session directory (a worktree → its main checkout), else the directory; `/` separators on Windows.
   */
  projectRoot: z.string().min(1).max(1000).optional(),
});
export type McpSnapshot = z.infer<typeof mcpSnapshotSchema>;

/** 1.7 mcp.status: a snapshot of a live session's MCP servers; sent on change (and in reply to mcp.status.get). */
export const mcpStatusPayload = z.object({ sessionId, snapshot: mcpSnapshotSchema });
/** 1.20 session.context: a category of the context window (`/context`); `kind` of an unknown category reads as 'used'. */
export const contextCategorySchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().max(100),
  kind: z.enum(['used', 'free', 'buffer', 'deferred']).catch('used'),
  tokens: nonNegInt,
});
export type ContextCategory = z.infer<typeof contextCategorySchema>;

/**
 * 1.20 session.context: the context window of a live session after a finished turn (session-context-usage D1). Claude
 * sends categories and lists sorted by tokens desc, Codex only used and window tokens.
 */
export const sessionContextPayload = z.object({
  sessionId,
  /** ms since epoch, when the agent read the usage. */
  observedAt: z.number().nonnegative(),
  model: z.string().max(200).nullable(),
  usedTokens: nonNegInt,
  windowTokens: z.number().int().positive(),
  /** may exceed 100 */
  percent: nonNegInt,
  categories: z.array(contextCategorySchema).max(30).optional(),
  mcpServers: z
    .array(z.object({ name: z.string().max(200), tools: nonNegInt, loadedTools: nonNegInt, tokens: nonNegInt }))
    .max(100)
    .optional(),
  memoryFiles: z
    .array(z.object({ path: z.string().max(1000), type: z.string().max(32), tokens: nonNegInt }))
    .max(100)
    .optional(),
  skills: z
    .array(z.object({ name: z.string().max(200), source: z.string().max(64), tokens: nonNegInt }))
    .max(300)
    .optional(),
  agents: z
    .array(z.object({ agentType: z.string().max(200), source: z.string().max(64), tokens: nonNegInt }))
    .max(200)
    .optional(),
});
export type SessionContextPayload = z.infer<typeof sessionContextPayload>;

/** 1.7 mcp.auth.done: the end of a sign-in attempt after the callback (submit + reconnect), for the UI and the sleep lock. */
export const mcpAuthDonePayload = z.object({
  sessionId,
  server: z.string().min(1).max(200),
  ok: z.boolean(),
  error: z.string().max(1000).optional(),
});

/** cmd.error codes of the MCP commands (M2). */
export const MCP_ERROR_CODES = [
  'not_running',
  'mcp_unknown_server',
  'mcp_auth_unsupported',
  'mcp_auth_state_mismatch',
  'mcp_auth_failed',
  'mcp_action_failed',
  'mcp_probe_busy',
  'mcp_probe_timeout',
  'not_implemented',
] as const;
export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

export const MCP_ACTIONS = ['reconnect', 'enable', 'disable'] as const;
export const mcpActionSchema = z.enum(MCP_ACTIONS);
export type McpAction = z.infer<typeof mcpActionSchema>;

/** cmd.ok of mcp.status.get, mcp.action, mcp.auth.callback, mcp.auth.logout. */
export const mcpSnapshotResultSchema = z.object({ snapshot: mcpSnapshotSchema });
/** The provider's page a browser is sent to: https only (http for localhost / 127.0.0.1 — a local test provider). */
export function isSafeAuthUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/** cmd.ok of mcp.auth.start: `hub` — the provider returns to the hub's redirectUri; `localhost` — the paste fallback. */
export const mcpAuthStartResultSchema = z.object({
  authUrl: z.string().min(1).max(8192).refine(isSafeAuthUrl, 'authUrl must be https (http only for localhost)'),
  redirect: z.enum(['hub', 'localhost']),
  state: z.string().min(1).max(512),
  callbackPort: z.number().int().min(1).max(65535).optional(),
});
export type McpAuthStartResult = z.infer<typeof mcpAuthStartResultSchema>;
/** cmd.ok of mcp.machine.probe. */
export const mcpProbeResultSchema = z.object({ snapshot: mcpSnapshotSchema, durationMs: nonNegInt });
export type McpProbeResult = z.infer<typeof mcpProbeResultSchema>;

// ---------- session peers (change `session-peers`, design D2) ----------

export const PEER_TEXT_MAX = 20_000;
export const PEER_LIST_MAX = 100;
export const PEER_SESSION_STATUSES = ['working', 'waiting', 'permission', 'sleeping', 'closed'] as const;
export const PEER_ERROR_CODES = ['not_found', 'invalid_target', 'runner_offline', 'rate_limited', 'invalid_request', 'send_failed', 'unsupported', 'spawn_failed', 'conflict'] as const;
/** Live children a session may hold (hub-subagents D4). */
export const SPAWN_LIVE_MAX = 10;
/** Final answer of a turn carried by session.result (hub-subagents D2). */
export const RESULT_TEXT_MAX = 100_000;
export type PeerErrorCode = (typeof PEER_ERROR_CODES)[number];
export const PEER_SEND_RESULTS = ['delivered', 'queued', 'resumed'] as const;
export type PeerSendResult = (typeof PEER_SEND_RESULTS)[number];

/** A session as another session sees it. */
export const peerSessionSchema = z.object({
  id: sessionId,
  title: z.string(),
  machine: z.string(),
  cwd: z.string(),
  status: z.enum(PEER_SESSION_STATUSES),
  processAlive: z.boolean(),
  lastActivityAt: z.string().nullable(),
  self: z.boolean(),
  /** sessions-list-readonly: true for a session the hub does not run (terminal, desktop) or one that is read-only; it can be read, not messaged. */
  readOnly: z.boolean().optional(),
  /** Only in `get`: running subagents plus background tasks. */
  workingChildren: nonNegInt.optional(),
});
export type PeerSession = z.infer<typeof peerSessionSchema>;

const peerCaller = { sessionId };
export const peersRequestPayload = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('list'),
    ...peerCaller,
    machine: z.string().max(200).optional(),
    project: z.string().max(1000).optional(),
    status: z.enum(PEER_SESSION_STATUSES).optional(),
    /** sessions-list-query: words that must all occur in the title. */
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(PEER_LIST_MAX).optional(),
  }),
  z.object({ op: z.literal('get'), ...peerCaller, target: sessionId }),
  z.object({ op: z.literal('send'), ...peerCaller, to: sessionId, text: z.string(), inReplyTo: z.guid().optional() }),
  z.object({
    op: z.literal('spawn'),
    ...peerCaller,
    task: z.string(),
    provider: z.enum(PROVIDERS).optional(),
    machine: z.string().max(200).optional(),
    /** session-folder D3: ignored — the hub picks the folder; agents before 0.7.1 may still send it. */
    cwd: z.string().max(1000).optional(),
    model: z.string().max(200).optional(),
    title: z.string().max(200).optional(),
  }),
  z.object({ op: z.literal('projects'), ...peerCaller }),
  z.object({
    op: z.literal('project_create'),
    ...peerCaller,
    name: z.string().max(200),
    description: z.string().max(2000).optional(),
    remote: z.string().max(2000).nullable().optional(),
    folder: z.string().max(4096).nullable().optional(),
    linkSession: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('project_update'),
    ...peerCaller,
    id: z.guid(),
    name: z.string().max(200).optional(),
    description: z.string().max(2000).optional(),
    remote: z.string().max(2000).nullable().optional(),
    folder: z.string().max(4096).nullable().optional(),
    linkSession: z.boolean().optional(),
  }),
  /** 1.27 (compute-providers D9): the home repository of the caller's user; the reply carries `{remote, folder}` or null. */
  z.object({ op: z.literal('home_repo_get'), ...peerCaller }),
  /** 1.27: `remote: null` removes it; `folder` is the folder name under the home directory, the hub derives it from the remote when absent. */
  z.object({ op: z.literal('home_repo_set'), ...peerCaller, remote: z.string().max(2000).nullable(), folder: z.string().max(200).optional() }),
]);
/** A catalogue project as a session's tools see it (agent-project-tools D1); `dir` — its folder on the caller's machine, empty while the machine has not reported its folders. */
export interface AgentProjectView {
  id: string;
  name: string;
  description: string;
  remote: string | null;
  folder: string | null;
  dir: string;
}
/** cmd result of a `spawn` (hub-subagents D1). */
export interface PeerSpawnResult {
  sessionId: string;
  title: string;
  machine: string;
  provider: (typeof PROVIDERS)[number];
  cwd: string;
  model: string;
}
export type PeersRequest = z.infer<typeof peersRequestPayload>;

export const peersReplyPayload = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), code: z.enum(PEER_ERROR_CODES), message: z.string(), retryAfterSec: nonNegInt.optional() }),
]);
export type PeersReply = z.infer<typeof peersReplyPayload>;

export const sessionResultPayload = z.object({
  sessionId,
  subtype: nonEmpty,
  isError: z.boolean(),
  durationMs: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  errorText: z.string().optional(),
  /** 1.4: tokens of the turn; absent from agents of 1.3 (the hub records zeros). */
  usage: turnUsageSchema.optional(),
  /** 1.4: set when the turn failed for a reason tied to the subscription or account. */
  failure: turnFailureSchema.optional(),
  /** 1.12: the final answer of the turn (Claude — `result`, Codex — the last agent message). */
  resultText: z.string().max(RESULT_TEXT_MAX).optional(),
});

export const sessionExitedPayload = z.object({
  sessionId,
  code: z.number().int().nullable(),
  reason: z.enum(['stopped', 'crashed']),
  errorText: z.string().optional(),
});

export const permissionRequestPayload = z.object({
  requestId: z.guid(),
  sessionId,
  toolName: nonEmpty,
  toolUseId: nonEmpty,
  input: z.record(z.string(), z.unknown()),
  suggestions: z.array(z.unknown()),
  blockedPath: z.string().optional(),
  reason: z.string().optional(),
  /**
   * M4b: `question` — AskUserQuestion (the input has `questions`), `plan` — ExitPlanMode (the input has `plan`); absent
   * or `tool` — any other tool. The hub also derives it from toolName (older agents).
   */
  kind: z.enum(['tool', 'question', 'plan']).optional(),
});

export const replChunkPayload = z.object({
  relPath: nonEmpty,
  kind: z.enum(['main', 'subagent']),
  sessionId,
  agentId: z.string().optional(),
  generation: nonNegInt,
  fromLine: nonNegInt,
  fromByte: nonNegInt,
  lines: z.array(z.string()),
  endByte: nonNegInt,
  rewrite: z.boolean().optional(),
});

export const replMetaPayload = z.object({
  sessionId,
  cwd: nonEmpty,
  gitRemote: z.string().optional(),
  gitBranch: z.string().optional(),
  cronMarker: z.boolean().optional(),
});

/** The largest `meta` of repl.agent_meta (bytes of its JSON); a bigger meta.json is not sent. */
export const AGENT_META_LIMIT = 16 * 1024;

/**
 * 1.3 (change `subagents`, design S5): `subagents/agent-<agentId>.meta.json` of a session — sent when it appears or
 * changes, and again after a reconnect for files changed within 24 h. A type of its own, not `repl.meta`: a hub of 1.2
 * ignores an unknown type (and logs it) but would reject the payload of a known one.
 */
export const replAgentMetaPayload = z.object({
  sessionId,
  relPath: nonEmpty,
  /** `agentId` without the `agent-` prefix of the file name. */
  agentId: z.string().regex(/^[\w-]{1,128}$/),
  meta: z.record(z.string(), z.unknown()).refine(m => JSON.stringify(m).length <= AGENT_META_LIMIT, `meta.json over ${AGENT_META_LIMIT} bytes`),
});

export const sideFilePayload = z.object({
  sessionId,
  relPath: nonEmpty,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: nonNegInt,
});

export const cmdOkPayload = z.object({ result: z.unknown().optional() });
export const cmdErrorPayload = z.object({
  code: nonEmpty,
  message: z.string(),
  /** 1.4 (claude-subscriptions QA B1): why handoff.generate failed, when the reason is the subscription or account. */
  failure: turnFailureSchema.optional(),
});

// ---------- hub -> agent payloads ----------

const cursor = z.object({ relPath: nonEmpty, generation: nonNegInt, ackedLine: nonNegInt, ackedByte: nonNegInt });

/** 1.27: the author of the commits of a managed machine and its home repository (compute-providers D8, D9). */
export const gitIdentitySchema = z.object({ name: z.string().min(1).max(200), email: z.string().min(1).max(320) });
export const welcomeManagedSchema = z.object({
  gitIdentity: gitIdentitySchema.nullable(),
  homeRepo: z.object({ remote: z.string().min(1).max(2000), folder: z.string().min(1).max(200) }).nullable(),
});
export type WelcomeManaged = z.infer<typeof welcomeManagedSchema>;

export const welcomePayload = z.object({
  runnerId: nonEmpty,
  protocol: z.string().regex(/^\d+\.\d+$/),
  cursors: z.array(cursor),
  capabilities: z.array(z.string().min(1).max(100)).optional(),
  /** 1.27: only to a managed machine. */
  managed: welcomeManagedSchema.optional().catch(undefined),
});

export const replAckPayload = cursor;

/** Image attached by the user (1.1, D19): fetched by the agent from `url` (/agent-api/blobs/<token>). */
export const attachmentSchema = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mime: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
  size: nonNegInt,
  url: z.string().regex(/^\/agent-api\/blobs\/[A-Za-z0-9_-]+$/),
});
export type Attachment = z.infer<typeof attachmentSchema>;
const attachments = z.array(attachmentSchema).max(10).optional();

// Requirement: Запуск процесса под подпиской — the token the agent puts into the process env (design P3/P4).
/** `claude setup-token` as pasted: 20–4096 chars, no whitespace (spec «Хранение токена подписки»). Never logged. */
export const subscriptionTokenSchema = z.string().min(20).max(4096).regex(/^\S+$/, 'no whitespace');
/** 1.11: the auth.json of a Codex sign-in as one JSON string (provider-parity D1). Never logged. */
export const codexCredentialSchema = z
  .string()
  .min(2)
  .max(65536)
  .refine(v => {
    try {
      const o: unknown = JSON.parse(v);
      return typeof o === 'object' && o !== null && !Array.isArray(o);
    } catch {
      return false;
    }
  }, 'not a JSON object');
export const subscriptionCredSchema = z
  .object({
    id: z.guid(),
    /** 1.11: absent — claude. */
    provider: z.enum(PROVIDERS).optional(),
    /** claude: the setup-token; codex: the auth.json (codexCredentialSchema). */
    token: z.string().min(2).max(65536),
  })
  .superRefine((c, ctx) => {
    const r = c.provider && providerDescriptor(c.provider).login === 'device-code' ? codexCredentialSchema.safeParse(c.token) : subscriptionTokenSchema.safeParse(c.token);
    if (!r.success) ctx.addIssue({ code: 'custom', path: ['token'], message: r.error.issues[0]?.message ?? 'invalid token' });
  });
export type SubscriptionCred = z.infer<typeof subscriptionCredSchema>;
/** 1.4: absent — the process runs under the machine login, as before. The hub sends it to agents of 1.4+ only. */
const subscription = subscriptionCredSchema.optional();

/**
 * attachments.fetch (1.2, D19): the agent downloads and checks every image and keeps it in its cache by sha256
 * (TTL 15 min); start/resume/send that follow take the bytes from the cache. Result `{cached: n}`.
 */
export const attachmentsFetchPayload = z.object({ attachments: z.array(attachmentSchema).min(1).max(10) });

/** At most this many projects of the catalogue go to a session (catalog-db-session-context D2). */
export const PROJECT_CATALOG_MAX = 200;
/** A project of the user's catalogue for the session's instructions; `path` — its binding folder on the session's machine. */
export const projectCatalogEntry = z.object({
  id: z.guid(),
  name: z.string(),
  description: z.string().nullable(),
  remote: z.string().nullable(),
  path: z.string().nullable(),
  current: z.boolean(),
});
export type ProjectCatalogEntry = z.infer<typeof projectCatalogEntry>;
export const projectCatalog = z.array(projectCatalogEntry).max(PROJECT_CATALOG_MAX);
/** The hub name of a runner for the session's instructions (session-machine-context D1). */
export const machineName = z.string().min(1).max(200);
/**
 * provider-unification 7.3: the MCP servers switched off for the session. Sent only to an agent whose provider reported `mcpActions: 'restart'`
 * (it cannot switch a server off in a live process), and only when the set is not empty; the other agents never get the field.
 */
export const mcpDisabledServers = z.array(z.string().min(1).max(200)).max(200);

export const sessionStartPayload = z.object({
  sessionId,
  cwd: nonEmpty,
  /** 1.13: the catalog project resolved by the hub; absent means no project override applies. */
  projectId: z.guid().optional(),
  /** 1.15: the user's project catalogue; the agent always adds it to the session's instructions (empty — nothing). */
  projectCatalog: projectCatalog.optional(),
  /** 1.19: the hub name of the session's machine; the agent always adds it to the session's instructions. */
  machineName: machineName.optional(),
  /** provider-unification 7.3: servers the agent must not connect (see mcpDisabledServers); absent — none. */
  mcpDisabled: mcpDisabledServers.optional(),
  permissionMode: permissionModeSchema,
  model: nonEmpty,
  prompt: z.string(),
  promptUuid: z.guid(),
  attachments,
  subscription,
  /** 1.10: absent — claude. */
  provider: providerSchema.optional(),
  /** 1.22: absent — the model's default. */
  effort: effortLevelSchema.optional(),
  /** 1.28 (managed-machines-polish D4): the settings object of the pool of a managed machine for the provider of this session; absent — none. */
  providerSettings: providerSettingsSchema.optional(),
});

export const sessionResumePayload = z.object({
  sessionId,
  cwd: nonEmpty,
  /** 1.13: the catalog project resolved by the hub; absent means no project override applies. */
  projectId: z.guid().optional(),
  /** 1.15: the user's project catalogue; the agent always adds it to the session's instructions (empty — nothing). */
  projectCatalog: projectCatalog.optional(),
  /** 1.19: the hub name of the session's machine; the agent always adds it to the session's instructions. */
  machineName: machineName.optional(),
  /** provider-unification 7.3: servers the agent must not connect (see mcpDisabledServers); absent — none. */
  mcpDisabled: mcpDisabledServers.optional(),
  permissionMode: permissionModeSchema,
  /** Absent: the user's default model on that machine (sessions started outside the hub). Optional since M2 (agents of M1 do not handle resume). */
  model: nonEmpty.optional(),
  prompt: z.string().optional(),
  promptUuid: z.guid().optional(),
  attachments,
  subscription,
  /** 1.10: absent — claude. */
  provider: providerSchema.optional(),
  /** 1.22: absent — the model's default. */
  effort: effortLevelSchema.optional(),
  /** 1.28 (managed-machines-polish D4): the settings object of the pool of a managed machine for the provider of this session; absent — none. */
  providerSettings: providerSettingsSchema.optional(),
});

export const sessionSendPayload = z.object({ sessionId, text: z.string(), promptUuid: z.guid(), attachments });
export const sessionInterruptPayload = z.object({ sessionId });
/** 1.24: without toolUseId — every foreground task of the session (Ctrl+B); cmd.ok result is {backgrounded}. */
export const sessionBackgroundPayload = z.object({ sessionId, toolUseId: z.string().min(1).max(200).optional() });
export const sessionBackgroundResultSchema = z.object({ backgrounded: z.boolean() });
export const sessionSetModePayload = z.object({ sessionId, mode: permissionModeSchema });
export const sessionSetModelPayload = z.object({ sessionId, model: nonEmpty });
/** 1.22: null — back to the model's default. */
export const sessionSetEffortPayload = z.object({ sessionId, effort: effortLevelSchema.nullable() });
export const sessionStopPayload = z.object({ sessionId, reason: z.enum(['sleep', 'user']) });

export const permissionResponsePayload = z.object({
  requestId: z.guid(),
  behavior: z.enum(['allow', 'deny']),
  scope: z.enum(['once', 'session']),
  message: z.string().optional(),
  /**
   * M4b, AskUserQuestion: question text → the chosen label, the labels of a multi-select, or the user's own text. The
   * agent passes them to the CLI as `updatedInput.answers` (a string each; a multi-select joined with ", ").
   */
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
});

/** M4b: cmd.ok {newSessionId}. `title` — of the copy (the SDK default is the source's + " (fork)"). */
export const sessionForkPayload = z.object({ sourceSessionId: sessionId, cwd: nonEmpty, title: z.string().max(200).optional(), provider: providerSchema.optional() });

/**
 * 1.10 provider.login.start (agent-providers D10): a device-code sign-in of the provider on the machine; cmd.ok
 * ProviderLoginStart. The end comes as provider.login.done.
 */
export const providerLoginStartPayload = z.object({
  provider: deviceLoginProviderSchema,
  /** 1.11: the sign-in is for a subscription of the registry: it runs in a temporary CODEX_HOME and the auth.json goes to the hub. */
  forSubscription: z.boolean().optional(),
});
export const providerLoginStartResultSchema = z.object({
  loginId: nonEmpty,
  verificationUrl: z.url().max(2048),
  userCode: z.string().min(1).max(64),
  expiresAt: z.number().nonnegative(),
});
export type ProviderLoginStart = z.infer<typeof providerLoginStartResultSchema>;
export const providerLoginCancelPayload = z.object({ provider: deviceLoginProviderSchema, loginId: nonEmpty });
export const providerLogoutPayload = z.object({ provider: deviceLoginProviderSchema });
/** 1.10 agent → hub: the device-code sign-in ended (ok, or why not). */
export const providerLoginDonePayload = z.object({
  provider: deviceLoginProviderSchema,
  loginId: nonEmpty,
  ok: z.boolean(),
  error: z.string().max(500).optional(),
  /** 1.11: the auth.json of a sign-in started with forSubscription. Never logged. */
  credential: codexCredentialSchema.optional(),
});
/** 1.11 agent → hub: Codex refreshed the tokens of a subscription; the hub stores the new auth.json (provider-parity D4). */
export const providerCredentialUpdatePayload = z.object({ subscriptionId: z.guid(), credential: codexCredentialSchema });
/**
 * Capability codex.homes.sync, hub → agent (provider-parity R3): the Codex homes that may stay on the machine. Every
 * subscription home not in `keep` is removed; of the ones in `forget` (credential replaced) only the auth.json.
 */
export const providerCredentialsSyncPayload = z.object({
  provider: deviceLoginProviderSchema,
  keep: z.array(z.guid()).max(1000),
  forget: z.array(z.guid()).max(1000).optional(),
});

export const fileRestorePayload = z.object({
  sessionId,
  cwd: nonEmpty,
  url: z.string().regex(/^\/agent-api\/restore\/[A-Za-z0-9_-]+$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const fsStatPayload = z.object({ path: nonEmpty });
export const fsListDirsPayload = z.object({ path: z.string().max(4096).optional(), showHidden: z.boolean() });

/**
 * Agent build version: semver (`1.2.3`, `1.2.3-rc.1`, `1.2.3+build.5`). It names the directory app/versions/<v> on the
 * machine, so empty identifiers (`..`), `/` and `\` never pass. agent/src/supervisor.ts keeps a copy (dependency-free).
 */
const SEMVER_SRC = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
export const AGENT_VERSION_RE = new RegExp(String.raw`^${SEMVER_SRC}$`);
/** `agent-<semver>.tgz`, group 1 — the version. */
export const AGENT_BUILD_FILE_RE = new RegExp(String.raw`^agent-(${SEMVER_SRC})\.tgz$`);

/**
 * 1.5 agent.update (multi-user M4/M5): the hub has a newer agent build. The agent waits for the end of running turns
 * (≤ 2 h), downloads `url` (relative to the hub, no token needed), checks `sha256`, replaces itself and restarts; it
 * reports through agent.update.result. Not a command (no cmd.ok): agents before 1.5 never get it.
 */
export const agentUpdatePayload = z.object({
  version: z.string().regex(AGENT_VERSION_RE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  url: z.string().regex(new RegExp(String.raw`^/agent/agent-${SEMVER_SRC}\.tgz$`)),
});

/** 1.1: the hub stored a side file (tool-results) — the agent marks it sent. */
export const sideAckPayload = z.object({ sessionId, relPath: nonEmpty, sha256: z.string().regex(/^[0-9a-f]{64}$/) });

/** 1.1: the hub will never store this side file (name refused, sha256 mismatch): not offered again until it changes. */
export const sideRejectPayload = z.object({ sessionId, relPath: nonEmpty, sha256: z.string().regex(/^[0-9a-f]{64}$/), reason: z.enum(['bad_name', 'sha_mismatch']) });

/** 1.1 (D19): the agent answers cmd.ok {sha256, mime, size, width, height} followed by a binary frame. */
export const fsReadImagePayload = z.object({ path: nonEmpty });

/** Transcript list after welcome (1.1, D4): pages of ≤5000, `final` on the last one. */
export const REPL_FILES_PAGE = 5000;
export const replFilesPayload = z.object({
  files: z.array(z.object({ relPath: nonEmpty, size: nonNegInt, mtimeMs: z.number().nonnegative() })).max(REPL_FILES_PAGE),
  final: z.boolean(),
});

/** M4b: cmd.ok {text}; one turn without tools and without a transcript on the machine (D14). */
export const handoffGeneratePayload = z.object({
  transcript: z.string(),
  model: nonEmpty,
  systemPrompt: z.string(),
  subscription,
});

/**
 * provider-unification D4: one turn of the provider's model without tools and without a record of a session; cmd.ok {text}. The
 * agent answers only for a provider whose `utilityTurn` it reports; failures — as for handoff.generate (cmd.error with `failure`).
 */
export const utilityGeneratePayload = z.object({
  provider: providerSchema,
  model: nonEmpty,
  prompt: z.string(),
  systemPrompt: z.string().optional(),
  subscription,
});

/** 1.6 limits.probe: one minimal turn under the subscription token (design L2); cmd.ok LimitsProbeResult. */
export const limitsProbePayload = z.object({
  subscription: subscriptionCredSchema,
  model: z.string().min(1).max(64),
});

// 1.7 MCP commands (mcp-management M2). The server name is the CLI's key of the MCP server.
const mcpServerName = z.string().min(1).max(200);
export const mcpStatusGetPayload = z.object({ sessionId });
export const mcpActionPayload = z.object({ sessionId, server: mcpServerName, action: mcpActionSchema });
export const mcpAuthStartPayload = z.object({ sessionId, server: mcpServerName, redirectUri: z.url().max(2048) });
/** The full address the browser came back to (code/error + state). Never logged. */
export const mcpAuthCallbackPayload = z.object({ sessionId, server: mcpServerName, callbackUrl: z.string().min(1).max(8192) });
export const mcpMachineProbePayload = z.object({});
/** 1.8 mcp.auth.logout (mcp-auth-controls A3): clear the machine's sign-in into the server; cmd.ok {snapshot}. */
export const mcpAuthLogoutPayload = z.object({ sessionId, server: mcpServerName });

// ---------- managed machines (1.27, compute-providers D7-D9, D12) ----------

/** The most items of the scheduled work of one session a message carries. */
export const SCHEDULED_ITEMS_MAX = 100;
/** One entry of the scheduled work of a session (D6): a cron, a `ScheduleWakeup` or a `/loop`; `prompt` is the first 200 characters of what it sends. */
export const scheduledItemSchema = z.object({
  id: z.string().min(1).max(200),
  cron: z.string().min(1).max(200),
  recurring: z.boolean(),
  prompt: z.string().max(200),
});
export type ScheduledItem = z.infer<typeof scheduledItemSchema>;
/** agent -> hub: the whole list replaces the previous one; an empty list — nothing is scheduled (also when the process of the session exited). */
export const sessionScheduledPayload = z.object({ sessionId, items: z.array(scheduledItemSchema).max(SCHEDULED_ITEMS_MAX) });

/**
 * Why a git credential request is answered without a password (`git.credential.reply.reason`, D8): `host_unknown` — not in the list of hosts, `insecure` — not https,
 * `not_signed_in` — the user has no credential for the host, `relogin` — the refresh failed, `rate_limited` — over the limit of the machine,
 * `encryption_key_missing` — the hub cannot decrypt, `unavailable` — anything else. The field is free text for the sake of newer hubs.
 */
export const GIT_CREDENTIAL_REFUSALS = ['host_unknown', 'insecure', 'not_signed_in', 'relogin', 'rate_limited', 'encryption_key_missing', 'unavailable'] as const;
/** agent -> hub (a command): what `git credential fill` gave the helper. */
export const gitCredentialRequestPayload = z.object({
  protocol: z.string().min(1).max(20),
  host: z.string().min(1).max(255),
  path: z.string().max(2000).optional(),
});
/** hub -> agent: the answer; without `password` there is nothing to give (`reason` says why). */
export const gitCredentialReplyPayload = z.object({
  username: z.string().max(255).optional(),
  password: z.string().max(4096).optional(),
  reason: z.string().max(100).optional(),
});
/** agent -> hub: git erased the credential of the host (`credential reject`): it did not work. */
export const gitCredentialRejectPayload = z.object({ host: z.string().min(1).max(255) });

/** hub -> agent (a command): clone `remote` into `dir`; an existing folder is not touched. The result is `workspaceCloneResultSchema`. */
export const workspaceClonePayload = z.object({ remote: z.string().min(1).max(2000), dir: z.string().min(1).max(4096) });
export const workspaceCloneResultSchema = z.object({ dir: nonEmpty, cloned: z.boolean() });
export type WorkspaceCloneResult = z.infer<typeof workspaceCloneResultSchema>;
/** agent -> hub: a line of the output of the running clone (`cmdId` — the id of the `workspace.clone` command). */
export const workspaceCloneProgressPayload = z.object({ cmdId: nonEmpty, text: z.string().max(2000) });

/** hub -> agent (a command): ask for a fresh verdict; the result is `machineSleepCheckResultSchema`. */
export const machineSleepCheckPayload = z.object({});
/** The verdict of the agent by its own state (D5): `ok` — the machine may fall asleep (the agent then refuses new sessions), else `reasons`. */
export const machineSleepCheckResultSchema = z.object({ ok: z.boolean(), reasons: z.array(wakeReasonSchema).max(WAKE_REASONS_MAX) });
export type MachineSleepCheckResult = z.infer<typeof machineSleepCheckResultSchema>;
/** hub -> agent (a command): the machine does not fall asleep after all; the agent takes its `sleeping` flag back. */
export const machineSleepCancelPayload = z.object({});

/** One terminal of a managed machine (D7) is named by the hub's `termId`. */
const termId = z.string().min(1).max(100);
/** The largest piece of the output of a pty one `terminal.output` carries, bytes before base64. */
export const TERMINAL_CHUNK_MAX = 32 * 1024;
/** The largest input one `terminal.input` carries, characters. */
export const TERMINAL_INPUT_MAX = 64 * 1024;
const terminalSize = { cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) };
/** hub -> agent (a command): open a shell in `cwd` (the home directory when absent). */
export const terminalOpenPayload = z.object({ termId, ...terminalSize, cwd: z.string().max(4096).optional() });
export const terminalInputPayload = z.object({ termId, data: z.string().max(TERMINAL_INPUT_MAX) });
export const terminalResizePayload = z.object({ termId, ...terminalSize });
export const terminalClosePayload = z.object({ termId });
/** agent -> hub: output of the pty, base64 of at most `TERMINAL_CHUNK_MAX` bytes. */
export const terminalOutputPayload = z.object({ termId, data: z.string().max(Math.ceil((TERMINAL_CHUNK_MAX * 4) / 3) + 4) });
/** agent -> hub: the shell ended; `code` is the exit code, null when a signal ended it. */
export const terminalExitPayload = z.object({ termId, code: z.number().int().nullable() });

// ---------- envelopes ----------

const envelopeBase = {
  v: z.literal(PROTOCOL_MAJOR),
  ts: z.number(),
};

/** Message without id/re. */
function msg<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ ...envelopeBase, type: z.literal(type), id: z.string().optional(), re: z.string().optional(), payload });
}
/** Command that expects cmd.ok / cmd.error: id is required. */
function command<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ ...envelopeBase, type: z.literal(type), id: nonEmpty, re: z.string().optional(), payload });
}
/** Reply to a command: re is required. */
function reply<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ ...envelopeBase, type: z.literal(type), id: z.string().optional(), re: nonEmpty, payload });
}

export const agentMessageSchema = z.discriminatedUnion('type', [
  msg('hello', helloPayload),
  msg('session.state', sessionStatePayload),
  msg('session.partial', sessionPartialPayload),
  msg('session.result', sessionResultPayload),
  msg('session.exited', sessionExitedPayload),
  msg('permission.request', permissionRequestPayload),
  msg('repl.chunk', replChunkPayload),
  msg('repl.meta', replMetaPayload),
  msg('repl.agent_meta', replAgentMetaPayload),
  msg('side.file', sideFilePayload),
  msg('repl.files', replFilesPayload),
  msg('agent.status', agentStatusPayload),
  msg('agent.update.result', agentUpdateResultPayload),
  msg('limits.event', limitsEventPayload),
  msg('mcp.status', mcpStatusPayload),
  msg('session.context', sessionContextPayload),
  msg('mcp.auth.done', mcpAuthDonePayload),
  msg('mcp.registry.ack', mcpRegistryAckPayload),
  reply('mcp.registry.validate.result', mcpRegistryValidateResultPayload),
  msg('mcp.gateway.status', mcpGatewayStatusPayload),
  msg('mcp.oauth.token.update', mcpOAuthTokenUpdatePayload),
  msg('mcp.oauth.status.update', mcpOAuthStatusUpdatePayload),
  msg('mcp.import.preview.result', mcpImportPreviewResultPayload),
  msg('mcp.draft.request', mcpDraftRequestPayload),
  msg('mcp.registry.session-update.ack', mcpRegistrySessionUpdateAckPayload),
  command('peers.request', peersRequestPayload),
  msg('session.scheduled', sessionScheduledPayload),
  command('git.credential.request', gitCredentialRequestPayload),
  msg('git.credential.reject', gitCredentialRejectPayload),
  msg('workspace.clone.progress', workspaceCloneProgressPayload),
  msg('terminal.output', terminalOutputPayload),
  msg('terminal.exit', terminalExitPayload),
  msg('provider.login.done', providerLoginDonePayload),
  msg('provider.credential.update', providerCredentialUpdatePayload),
  reply('cmd.ok', cmdOkPayload),
  reply('cmd.error', cmdErrorPayload),
]);
export type AgentMessage = z.infer<typeof agentMessageSchema>;
export type AgentMessageType = AgentMessage['type'];

export const hubMessageSchema = z.discriminatedUnion('type', [
  msg('welcome', welcomePayload),
  msg('repl.ack', replAckPayload),
  msg('side.ack', sideAckPayload),
  msg('side.reject', sideRejectPayload),
  command('session.start', sessionStartPayload),
  command('session.resume', sessionResumePayload),
  command('session.send', sessionSendPayload),
  command('session.interrupt', sessionInterruptPayload),
  command('session.background', sessionBackgroundPayload),
  command('session.set_mode', sessionSetModePayload),
  command('session.set_model', sessionSetModelPayload),
  command('session.set_effort', sessionSetEffortPayload),
  command('session.stop', sessionStopPayload),
  msg('permission.response', permissionResponsePayload),
  command('session.fork', sessionForkPayload),
  command('file.restore', fileRestorePayload),
  command('fs.stat', fsStatPayload),
  command('fs.list-dirs', fsListDirsPayload),
  command('fs.list', fsListPayload),
  command('fs.read', fsReadPayload),
  command('fs.read_chunk', fsReadChunkPayload),
  command('fs.write', fsWritePayload),
  command('fs.read_image', fsReadImagePayload),
  command('attachments.fetch', attachmentsFetchPayload),
  command('handoff.generate', handoffGeneratePayload),
  command('utility.generate', utilityGeneratePayload),
  msg('agent.update', agentUpdatePayload),
  command('limits.probe', limitsProbePayload),
  command('mcp.status.get', mcpStatusGetPayload),
  command('mcp.action', mcpActionPayload),
  command('mcp.auth.start', mcpAuthStartPayload),
  command('mcp.auth.callback', mcpAuthCallbackPayload),
  command('mcp.machine.probe', mcpMachineProbePayload),
  command('mcp.auth.logout', mcpAuthLogoutPayload),
  command('mcp.registry.sync', mcpRegistrySyncPayload),
  command('mcp.registry.validate', mcpRegistryValidatePayload),
  msg('mcp.registry.session-update', mcpRegistrySessionUpdatePayload),
  command('mcp.gateway.start', mcpGatewayStartPayload),
  command('mcp.gateway.stop', mcpGatewayStopPayload),
  command('mcp.secrets.deliver', mcpSecretDeliveryPayload),
  command('mcp.oauth.start', mcpOAuthStartPayload),
  command('mcp.oauth.callback', mcpOAuthCallbackPayload),
  command('mcp.oauth.revoke', mcpOAuthRevokePayload),
  command('mcp.oauth.credentials', mcpOAuthCredentialPayload),
  command('mcp.import.preview', mcpImportPreviewPayload),
  msg('mcp.draft.result', mcpDraftResultPayload),
  reply('peers.reply', peersReplyPayload),
  command('provider.login.start', providerLoginStartPayload),
  command('provider.login.cancel', providerLoginCancelPayload),
  command('provider.logout', providerLogoutPayload),
  command('provider.credentials.sync', providerCredentialsSyncPayload),
  reply('git.credential.reply', gitCredentialReplyPayload),
  command('workspace.clone', workspaceClonePayload),
  command('machine.sleep.check', machineSleepCheckPayload),
  command('machine.sleep.cancel', machineSleepCancelPayload),
  command('terminal.open', terminalOpenPayload),
  msg('terminal.input', terminalInputPayload),
  msg('terminal.resize', terminalResizePayload),
  msg('terminal.close', terminalClosePayload),
]);
export type HubMessage = z.infer<typeof hubMessageSchema>;
export type HubMessageType = HubMessage['type'];

export const AGENT_MESSAGE_TYPES = agentMessageSchema.options.map(o => o.shape.type.value);
export const HUB_MESSAGE_TYPES = hubMessageSchema.options.map(o => o.shape.type.value);

export type PayloadOf<M extends { type: string; payload: unknown }, T extends M['type']> = Extract<M, { type: T }>['payload'];

// ---------- parsing ----------

export type ParseResult<M> = { ok: true; message: M } | { ok: false; reason: 'invalid_json' | 'not_envelope' | 'unknown_type' | 'invalid'; type?: string; error?: string; issuePaths?: string[][] };

function parseWith<M>(raw: string | Buffer, schema: z.ZodType<M>, known: readonly string[]): ParseResult<M> {
  let data: unknown;
  try {
    data = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (typeof data !== 'object' || data === null || typeof (data as { type?: unknown }).type !== 'string') {
    return { ok: false, reason: 'not_envelope' };
  }
  const type = (data as { type: string }).type;
  // Minor versions may add message types: unknown types are ignored by the receiver (with a log line).
  if (!known.includes(type)) return { ok: false, reason: 'unknown_type', type };
  const r = schema.safeParse(data);
  if (!r.success) {
    return {
      ok: false,
      reason: 'invalid',
      type,
      error: z.prettifyError(r.error),
      issuePaths: r.error.issues.map(issue => issue.path.map(part => String(part))),
    };
  }
  return { ok: true, message: r.data };
}

export function parseAgentMessage(raw: string | Buffer): ParseResult<AgentMessage> {
  return parseWith(raw, agentMessageSchema, AGENT_MESSAGE_TYPES);
}

export function parseHubMessage(raw: string | Buffer): ParseResult<HubMessage> {
  return parseWith(raw, hubMessageSchema, HUB_MESSAGE_TYPES);
}

/** Builds an envelope. `ts` defaults to now. */
export function envelope<T extends string, P>(type: T, payload: P, extra: { id?: string; re?: string; ts?: number } = {}) {
  const e: { v: typeof PROTOCOL_MAJOR; type: T; ts: number; payload: P; id?: string; re?: string } = {
    v: PROTOCOL_MAJOR,
    type,
    ts: extra.ts ?? Date.now(),
    payload,
  };
  if (extra.id !== undefined) e.id = extra.id;
  if (extra.re !== undefined) e.re = extra.re;
  return e;
}

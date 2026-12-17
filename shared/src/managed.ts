// Managed machines (change `compute-providers`, design D3, D5, D11-D13): the types of the pools, the machines and their wake reasons
// as the hub API and the web see them. The wire messages of the agent live in protocol.ts and import the schema of a wake reason from here.
// Requirement: Управляемые машины; Причины бодрствования
import { z } from 'zod';

/** Phases of a managed machine (D4); `absent` — the row exists, no resources of the provider yet. */
export const MACHINE_PHASES = ['absent', 'starting', 'running', 'stopping', 'asleep', 'failed', 'deleting'] as const;
export type MachinePhase = (typeof MACHINE_PHASES)[number];

/**
 * What keeps a machine awake (D5). `terminal` — an open terminal, `hub-child` — a child session of the hub, `scheduled` — scheduled work of a session,
 * `cloning` — the agent clones a repository (the home one after the hello, or a project; `detail` — the remote).
 */
export const WAKE_REASON_KINDS = ['turn', 'permission', 'subagents', 'background', 'hub-child', 'scheduled', 'terminal', 'cloning'] as const;
export type WakeReasonKind = (typeof WAKE_REASON_KINDS)[number];

/**
 * One reason of wakefulness: the kind, the session it belongs to (id and title when the hub knows them) and a detail (a schedule, a command line).
 * The agent answers `machine.sleep.check` with the same shape; an unknown kind of a newer agent reads as `background`.
 */
export const wakeReasonSchema = z.object({
  kind: z.enum(WAKE_REASON_KINDS).catch('background'),
  sessionId: z.guid().optional().catch(undefined),
  title: z.string().max(200).optional().catch(undefined),
  detail: z.string().max(500).optional().catch(undefined),
});
export type WakeReason = z.infer<typeof wakeReasonSchema>;

/** The most reasons a sleep check carries. */
export const WAKE_REASONS_MAX = 100;

/** Bounds of the settings of a pool (D11). */
export const POOL_SLEEP_AFTER_MIN = { min: 15, max: 1440, default: 120 } as const;
export const POOL_DISK_RETENTION_DAYS = { min: 1, max: 365, default: 30 } as const;

export const POOL_STATUSES = ['ok', 'error', 'disabled'] as const;
export type PoolStatus = (typeof POOL_STATUSES)[number];
/** What the list of pools shows besides the stored status: the provider of the pool is not loaded into the hub. */
export type PoolViewStatus = PoolStatus | 'provider_missing';

/** A variable of the agent a pool sets on its machines; the value of a secret one is never returned (`set` tells whether it is stored). */
export interface PoolAgentEnvView {
  name: string;
  secret: boolean;
  /** Plain values only; a secret value is absent. */
  value?: string;
  set: boolean;
}

/** `GET /api/managed/pools`: a pool without its secrets. */
export interface ManagedPoolView {
  id: string;
  name: string;
  providerId: string;
  /** Settings of the provider without the secret fields. */
  config: Record<string, unknown>;
  /** Names of the secret fields of the settings that are stored (the values are never returned). */
  secretsSet: string[];
  agentEnv: PoolAgentEnvView[];
  /** Groups whose members may use the pool; empty — everybody. */
  accessGroups: string[];
  sleepAfterMin: number;
  diskRetentionDays: number;
  hubUrl: string | null;
  status: PoolViewStatus;
  statusReason: string | null;
  /** ISO time of the last `check`. */
  checkedAt: string | null;
  machineCount: number;
  createdAt: string;
  updatedAt: string;
}

/** `GET /api/managed/providers`: a provider loaded into the hub. */
export interface ManagedProviderView {
  id: string;
  label: string;
  /** A JSON Schema object; a property with `"x-secret": true` is stored encrypted. */
  settingsSchema: Record<string, unknown>;
}

/** The managed part of a runner (`RunnerView.managed`, design D12). */
export interface ManagedMachineView {
  poolId: string;
  phase: MachinePhase;
  /** Why the machine is awake; empty while it is idle or asleep. */
  reasons: WakeReason[];
  /** ISO time the idle machine falls asleep; null while something keeps it awake or it is not running. */
  sleepsAt: string | null;
  /** The version the machine is updated to at the next start («Обновится до …»); null — up to date. */
  updateTo: string | null;
  /**
   * The build the hub recreated the machine for, while the machine came back on its old build (the image of the provider is behind the hub): the hub
   * does not recreate it again for this build. Null — no such update; absent — an older hub.
   */
  updateFailedTo?: string | null;
  /** Why the last start or the machine failed (phase `failed`); null otherwise. */
  failure: string | null;
  /** ISO time the disk of a deactivated user's machine is deleted; null — not scheduled. */
  diskDeleteAfter: string | null;
  /** The status of the pool («Площадка отключена», «Провайдер не установлен»); absent — an older hub. */
  poolStatus?: PoolViewStatus;
  /** The remote the agent is cloning now (home repository or a project, «Клонирую …»); null — nothing. */
  cloning?: string | null;
  /** The agent of the last hello declared `terminal.pty`; absent — unknown (never connected): the web offers the terminal and shows the refusal. */
  terminal?: boolean;
  /** Why the home repository was not cloned at the last connection of the machine («Домашний репозиторий не склонирован: …»); null — cloned or none. */
  homeRepoError?: string | null;
}

/** `GET /api/managed/pools/:id/machines` (admin): a machine of the pool with its owner. */
export interface ManagedPoolMachineView extends ManagedMachineView {
  runnerId: string;
  userId: string;
  userEmail: string;
  startedAt: string | null;
  stoppedAt: string | null;
  /** The agent of the machine at its last connection; null — never connected. */
  agentVersion?: string | null;
  /** The last sign of life of the agent (ISO); null — never. */
  lastSeenAt?: string | null;
}

/** `GET /api/managed/providers`. */
export interface ManagedProvidersResponse {
  providers: ManagedProviderView[];
}

/** `GET /api/managed/pools`. */
export interface ManagedPoolsResponse {
  pools: ManagedPoolView[];
}

/** `GET /api/managed/pools/:id/machines`. */
export interface ManagedPoolMachinesResponse {
  machines: ManagedPoolMachineView[];
}

/** A variable of the agent in a request: a secret one without `value` keeps the stored value. */
export interface PoolAgentEnvInput {
  name: string;
  secret: boolean;
  value?: string;
}

/**
 * `POST /api/managed/pools`, `PATCH /api/managed/pools/:id` (D13): `config` carries every field of the settings of the provider, the secret ones
 * included; a secret field that is absent or empty keeps the stored value (the hub splits the fields by `x-secret` of the schema).
 * `PATCH` takes any subset but `providerId`; `disabled: true` — «Отключить», `disabled: false` — «Включить» (the hub runs `check` again).
 */
export interface ManagedPoolRequest {
  name: string;
  providerId: string;
  config: Record<string, unknown>;
  agentEnv: PoolAgentEnvInput[];
  accessGroups: string[];
  sleepAfterMin: number;
  diskRetentionDays: number;
  hubUrl: string | null;
  disabled?: boolean;
}

/** `PATCH /api/managed/pools/:id`: the provider of a pool does not change. */
export type ManagedPoolPatch = Partial<Omit<ManagedPoolRequest, 'providerId'>>;

/** `POST /api/managed/pools/check`: the settings of the form; `id` — an existing pool, whose stored secrets fill the empty secret fields. */
export interface ManagedPoolCheckRequest {
  providerId: string;
  config: Record<string, unknown>;
  id?: string;
}

/** The answer of «Проверить». */
export interface ManagedPoolCheckResult {
  ok: boolean;
  reason?: string;
}

/** `POST /api/managed/machines/:id/sleep {force?}`; 409 `machine_busy` carries `reasons` next to `error`. */
export interface ManagedSleepRequest {
  force?: boolean;
}

/** The keys of the API errors of the managed machines (D13), all `HttpError` keys. */
export const MANAGED_ERROR_CODES = [
  'managed_access_denied',
  'pool_unavailable',
  'pool_has_machines',
  'machine_starting',
  'machine_busy',
  'managed_machine',
  'subscription_required',
  'workspace_prepare_failed',
  'encryption_key_missing',
  'machine_failed',
] as const;
export type ManagedErrorCode = (typeof MANAGED_ERROR_CODES)[number];

/** Capabilities a managed agent declares in `hello.capabilities` (D12). `terminal.pty` only appears with `AGENT_HUB_MANAGED=1` and a loaded `node-pty`. */
export const TERMINAL_PTY_CAPABILITY = 'terminal.pty' as const;
export const WORKSPACE_CLONE_CAPABILITY = 'workspace.clone' as const;
export const GIT_CREDENTIALS_CAPABILITY = 'git.credentials' as const;
export const MACHINE_SLEEP_CAPABILITY = 'machine.sleep' as const;
export const MANAGED_CAPABILITIES = [TERMINAL_PTY_CAPABILITY, WORKSPACE_CLONE_CAPABILITY, GIT_CREDENTIALS_CAPABILITY, MACHINE_SLEEP_CAPABILITY] as const;

/** WebSocket close codes of `/ws/terminal/:machineId` (D7); the browser closes with the same numbers. */
export const TerminalCloseCode = {
  MachineAsleep: 4001,
  SessionEnded: 4002,
  MachineGone: 4003,
  HubRestart: 4004,
} as const;
export type TerminalCloseCode = (typeof TerminalCloseCode)[keyof typeof TerminalCloseCode];

/**
 * `/ws/terminal/:machineId?cwd=&cols=&rows=` (D7), browser → hub: text frames of JSON. The output of the shell comes back as binary frames (the bytes of
 * the pty); the hub's own state as text frames of `TerminalServerMessage`.
 */
export type TerminalClientMessage = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };
/** hub → browser: `waking` — the machine is being woken («Бужу машину»), `ready` — the shell is open. */
export type TerminalServerMessage = { type: 'status'; status: 'waking' | 'ready' };

/** `/ws/ui` event: a managed machine changed its phase or its reasons (D5); the web updates the runner. */
export interface ManagedMachineEvent {
  type: 'managed.machine';
  runnerId: string;
  machine: ManagedMachineView;
}

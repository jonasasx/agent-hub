// Managed machines (change `compute-providers`, design D1): the contract of a provider. A provider only creates, stops and destroys the compute of a
// machine with its disk; sessions, git, clones, the terminal and files go through the agent of the machine over the ordinary protocol.
// Requirement: Провайдеры управляемых машин и модули
import type { FastifyBaseLogger } from 'fastify';

/** The version of the contract a module exports as `contract`; a module of another version is not loaded. */
export const MANAGED_PROVIDER_CONTRACT = 1;

/** One field of the settings form of a provider (a JSON Schema property); `x-secret` fields are stored encrypted and never returned. */
export interface ManagedSettingsField {
  type: 'string' | 'number' | 'integer' | 'boolean';
  title?: string;
  description?: string;
  enum?: Array<string | number>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  default?: unknown;
  /** A multi-line string in the form. */
  'x-multiline'?: boolean;
  'x-secret'?: boolean;
}

/** The settings form of a provider: a JSON Schema object. */
export interface ManagedSettingsSchema {
  type: 'object';
  properties: Record<string, ManagedSettingsField>;
  required?: string[];
}

/** The settings of a pool as the provider sees them: the plain fields with the decrypted secret fields merged in. */
export type PoolConfig = Record<string, unknown>;

export type ManagedLog = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

/** A pool as the provider sees it. */
export interface PoolContext {
  poolId: string;
  config: PoolConfig;
  log: ManagedLog;
  /**
   * Contract 1, optional (added without a new version): aborted when the deadline of the call passes (D14 MANAGED_PROVIDER_CALL_TIMEOUT_SEC, the start —
   * MANAGED_START_TIMEOUT_SEC). The hub does not wait past it anyway; a provider should stop its requests then. A provider that ignores it still works.
   */
  signal?: AbortSignal;
}

/**
 * A machine as the provider sees it: `machineId` (the runner id of the machine, stable), `ownerKey` (a stable keyed hash of the user — the provider never gets
 * the address or the name) and `agentVersion` (the version of the agent build the hub serves; the provider builds the image reference from it).
 */
export interface MachineSpec {
  machineId: string;
  ownerKey: string;
  agentVersion: string;
}

export type ProviderMachinePhase = 'absent' | 'starting' | 'running' | 'stopping' | 'failed';

export type ProviderCheckResult = { ok: true } | { ok: false; reason: string };

export interface ManagedProvider {
  /** `process` — the built-in one; external modules use their own ids. */
  id: string;
  label: string;
  settingsSchema: ManagedSettingsSchema;
  /** «Проверить»: runs before a pool is saved too, so it gets the settings only. */
  check(config: PoolConfig, opts?: { signal?: AbortSignal }): Promise<ProviderCheckResult>;
  /** Starts the compute of the machine with its disk (a new disk at the first start) and this env; the agent then connects to the hub. */
  start(pool: PoolContext, machine: MachineSpec, env: Record<string, string>): Promise<{ ref: string }>;
  /** Stops the compute; the disk stays. Idempotent. */
  stop(pool: PoolContext, machine: MachineSpec): Promise<void>;
  /** Destroys the compute and the disk. Idempotent. */
  destroy(pool: PoolContext, machine: MachineSpec): Promise<void>;
  status(pool: PoolContext, machine: MachineSpec): Promise<{ phase: ProviderMachinePhase; reason?: string }>;
  /** The machines the provider runs for the pool: the reconcile of the hub. */
  list(pool: PoolContext): Promise<Array<{ machineId: string; phase: string }>>;
}

/** What a module listed in MANAGED_PROVIDER_MODULES exports. */
export interface ManagedProviderModule {
  contract: number;
  providers: ManagedProvider[];
}

const METHODS = ['check', 'start', 'stop', 'destroy', 'status', 'list'] as const;
const FIELD_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

/** Why `p` is not a complete provider; null — it is one. */
export function providerProblem(p: unknown): string | null {
  const x = p as Partial<Record<string, unknown>> | null;
  if (!x || typeof x !== 'object') return 'not an object';
  if (typeof x.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(x.id)) return 'the id must be 1-63 characters a-z, 0-9, _ and -';
  if (typeof x.label !== 'string' || !x.label.trim()) return `provider ${x.id}: no label`;
  const schema = x.settingsSchema as Partial<ManagedSettingsSchema> | undefined;
  if (!schema || schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object') return `provider ${x.id}: settingsSchema is not a JSON Schema object`;
  for (const [name, field] of Object.entries(schema.properties)) {
    if (!field || !FIELD_TYPES.has((field as ManagedSettingsField).type)) return `provider ${x.id}: the field ${name} has an unsupported type`;
  }
  for (const m of METHODS) {
    if (typeof x[m] !== 'function') return `provider ${x.id}: no method ${m}`;
  }
  return null;
}

/** The names of the secret fields of a settings schema. */
export function secretFields(schema: ManagedSettingsSchema): string[] {
  return Object.entries(schema.properties)
    .filter(([, f]) => f['x-secret'] === true)
    .map(([k]) => k);
}

/**
 * The settings of a pool checked against the schema of its provider: only known fields, of their type and bounds, the required ones present. Returns the
 * cleaned settings (numbers from numeric strings) or throws an Error with the reason (the API answers 400 invalid_request).
 */
export function checkSettings(schema: ManagedSettingsSchema, config: Record<string, unknown>, opts: { secretsKept?: string[] } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(config)) {
    const field = schema.properties[name];
    if (!field) throw new Error(`unknown setting ${name}`);
    if (value === null || value === undefined || value === '') continue;
    out[name] = checkField(name, field, value);
  }
  for (const name of schema.required ?? []) {
    const kept = opts.secretsKept?.includes(name) ?? false;
    if (out[name] === undefined && !kept) throw new Error(`the setting ${name} is required`);
  }
  return out;
}

function checkField(name: string, f: ManagedSettingsField, value: unknown): unknown {
  if (f.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`${name} must be true or false`);
    return value;
  }
  if (f.type === 'number' || f.type === 'integer') {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${name} must be a number`);
    if (f.type === 'integer' && !Number.isInteger(n)) throw new Error(`${name} must be an integer`);
    if (f.minimum !== undefined && n < f.minimum) throw new Error(`${name} must be at least ${f.minimum}`);
    if (f.maximum !== undefined && n > f.maximum) throw new Error(`${name} must be at most ${f.maximum}`);
    if (f.enum && !f.enum.includes(n)) throw new Error(`${name} must be one of ${f.enum.join(', ')}`);
    return n;
  }
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  if (value.length > (f.maxLength ?? 100_000)) throw new Error(`${name} is too long`);
  if (f.minLength !== undefined && value.length < f.minLength) throw new Error(`${name} is too short`);
  if (f.enum && !f.enum.includes(value)) throw new Error(`${name} must be one of ${f.enum.join(', ')}`);
  return value;
}

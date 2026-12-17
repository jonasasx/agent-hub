// Managed machines (change `compute-providers`, design D11, D13): the pools — where a provider creates the machines. The secret fields of the settings
// and the secret variables of the agent are AES-256-GCM ciphertexts of SUBSCRIPTION_TOKEN_KEY bound to the pool (AAD `managed-pool:<id>`, the variables
// `managed-pool:<id>:agent-env`); no API answer carries them. An empty secret field of a change keeps the stored value.
// Requirement: Площадка управляемых машин
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  POOL_DISK_RETENTION_DAYS,
  POOL_SLEEP_AFTER_MIN,
  SESSION_SETTINGS_PROVIDERS,
  allowedSessionSettings,
  poolSessionSettingsSchema,
  providerDescriptor,
  type ManagedPoolView,
  type PoolAgentEnvView,
  type PoolSessionSettings,
  type PoolViewStatus,
  type Provider,
  type ProviderSettings,
} from '@agent-hub/shared';
import type { Db, ManagedPoolsTable } from '../db/db.js';
import type { Selectable } from 'kysely';
import { decryptToken, encryptToken } from '../subscriptions/crypto.js';
import { HttpError } from '../sessions/service.js';
import { checkSettings, secretFields, type ManagedLog, type ManagedProvider, type PoolConfig } from './provider.js';
import type { ManagedProviderRegistry } from './registry.js';
import { managedError } from './messages.js';
import { PROVIDER_CALL_TIMEOUT_MS, withDeadline } from './deadline.js';
import { keyed } from '../texts.js';

export type PoolRow = Selectable<ManagedPoolsTable>;

/** Names of the variables of the agent the hub sets itself: a pool may not override them. */
export function forbiddenAgentEnv(name: string): boolean {
  return name === 'AGENT_TOKEN' || name === 'HUB_URL' || name.startsWith('AGENT_HUB_');
}

/** A secret to cut out of a text: its value and, when known, the name of its field or variable. */
export interface SecretEntry {
  name?: string;
  value: string;
}

/** The forms a value takes in the texts of a provider: as it is, URL-encoded, inside a JSON string, base64 (also of `user:value` — HTTP Basic). */
function forms(value: string, users: string[]): string[] {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const out = [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), b64(value), b64(value).replace(/=+$/, '')];
  for (const u of users) out.push(b64(`${u}:${value}`), b64(`${u}:${value}`).replace(/=+$/, ''));
  return out;
}

/** The plain string settings of a pool (a user name of an API among them): the `<user>` of `<user>:<secret>` in base64. */
function usersOf(config: Record<string, unknown>): string[] {
  return Object.values(config).filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `text` with every secret replaced with `***` (review 2, A8): each form of a value of at least 4 characters (as it is, URL-encoded, JSON-escaped,
 * base64 of it and of `<user>:<value>` for each of `users`), the longest first; a shorter value only where it stands as the value of its own name
 * (`name=v`, `name: v`, `"name":"v"`) — alone it would mangle words.
 */
export function redactValues(text: string, secrets: Array<SecretEntry | string | unknown>, users: string[] = []): string {
  const entries: SecretEntry[] = [];
  for (const s of secrets) {
    if (typeof s === 'string') entries.push({ value: s });
    else if (s && typeof s === 'object' && typeof (s as SecretEntry).value === 'string') entries.push(s as SecretEntry);
  }
  const long = new Set<string>();
  for (const e of entries) {
    if (e.value.length < 4) continue;
    for (const f of forms(e.value, users)) if (f.length >= 4) long.add(f);
  }
  let out = text;
  for (const v of [...long].sort((a, b) => b.length - a.length)) out = out.split(v).join('***');
  for (const e of entries) {
    if (!e.value || e.value.length >= 4 || !e.name) continue;
    const re = new RegExp(`(${escapeRe(e.name)}["']?\\s*[=:]\\s*["']?)${escapeRe(e.value)}(?![\\w-])`, 'g');
    out = out.replace(re, '$1***');
  }
  return out;
}

const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'a variable name is letters, digits and _')
  .refine(n => !forbiddenAgentEnv(n), 'AGENT_TOKEN, HUB_URL and AGENT_HUB_* are set by the hub');

const agentEnvItem = z.object({ name: envName, secret: z.boolean().default(false), value: z.string().max(10_000).optional() });

/** managed-open-access D1: an address of the list of users, kept in lower case; the list is unique. */
const accessUsersList = z
  .array(z.string().trim().toLowerCase().pipe(z.email().max(200)))
  .max(500)
  .transform(list => [...new Set(list)]);
/** managed-open-access D2, D3: a plain text for the user; an empty text is no text. */
const hintText = z
  .string()
  .trim()
  .max(500)
  .nullable()
  .transform(v => (v ? v : null));

const poolFields = {
  name: z.string().trim().min(1).max(200),
  providerId: z.string().min(1).max(63),
  config: z.record(z.string(), z.unknown()).default({}),
  agentEnv: z.array(agentEnvItem).max(100).default([]),
  accessGroups: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  accessUsers: accessUsersList.default([]),
  accessHint: hintText.default(null),
  subscriptionHint: hintText.default(null),
  sleepAfterMin: z.number().int().min(POOL_SLEEP_AFTER_MIN.min).max(POOL_SLEEP_AFTER_MIN.max).default(POOL_SLEEP_AFTER_MIN.default),
  diskRetentionDays: z.number().int().min(POOL_DISK_RETENTION_DAYS.min).max(POOL_DISK_RETENTION_DAYS.max).default(POOL_DISK_RETENTION_DAYS.default),
  hubUrl: z.url().max(2000).nullable().default(null),
  /** managed-machines-polish D4: checked by `checkSessionSettings` (400 with `{provider}`), not here — the answer names the provider. */
  sessionSettings: z.unknown().optional(),
  /** «Отключить»: no new machines, no wake-ups; running ones live until they fall asleep. */
  disabled: z.boolean().default(false),
};

/** POST /api/managed/pools. */
export const createPoolSchema = z.object(poolFields);
/** PATCH /api/managed/pools/:id: the provider of a pool does not change. */
export const patchPoolSchema = z
  .object({
    name: poolFields.name.optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    agentEnv: z.array(agentEnvItem).max(100).optional(),
    accessGroups: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
    accessUsers: accessUsersList.optional(),
    accessHint: hintText.optional(),
    subscriptionHint: hintText.optional(),
    sleepAfterMin: z.number().int().min(POOL_SLEEP_AFTER_MIN.min).max(POOL_SLEEP_AFTER_MIN.max).optional(),
    diskRetentionDays: z.number().int().min(POOL_DISK_RETENTION_DAYS.min).max(POOL_DISK_RETENTION_DAYS.max).optional(),
    hubUrl: z.url().max(2000).nullable().optional(),
    sessionSettings: z.unknown().optional(),
    disabled: z.boolean().optional(),
  })
  .strict();
/** POST /api/managed/pools/check: the settings of a new pool, or of a saved one (`id`: its stored secrets fill the empty fields). */
export const checkPoolSchema = z.object({ id: z.guid().optional(), providerId: z.string().min(1).max(63), config: z.record(z.string(), z.unknown()).default({}) });

type CreatePool = z.infer<typeof createPoolSchema>;
type PatchPool = z.infer<typeof patchPoolSchema>;
type AgentEnvInput = z.infer<typeof agentEnvItem>;

/**
 * managed-machines-polish D4: the settings of the sessions of a pool — a JSON object per provider with the capability `sessionSettings`, each an object of at most
 * 32 KiB and 10 levels. Anything else is 400 `invalid_request` with `{provider}` (the provider of the field at fault; absent when the whole value is not an object).
 * Review B2: each object holds only leaves of the allowlist of its provider (`sessionSettingsAllowed`, default-deny); any other key is 400 with `{provider, key}`.
 * The stored object is the allowed one with dotted keys spelled as nested objects.
 */
export function checkSessionSettings(value: unknown): PoolSessionSettings {
  const r = poolSessionSettingsSchema.safeParse(value);
  if (r.success) return allowedOnly(r.data);
  const issue = r.error.issues[0];
  const unknownKey = issue?.code === 'unrecognized_keys' ? issue.keys[0] : undefined;
  const provider = unknownKey ?? (typeof issue?.path[0] === 'string' ? issue.path[0] : undefined);
  const reason = unknownKey ? `the provider ${unknownKey} takes no session settings` : (issue?.message ?? 'invalid session settings');
  if (!provider) throw new HttpError(400, 'invalid_request', keyed('hub.managed.sessionSettingsNotObject'));
  throw new HttpError(400, 'invalid_request', keyed('hub.managed.sessionSettingsInvalid', { provider, reason }), { provider });
}

/** B2: every object of the pool through the allowlist of its provider; the first key outside it is 400 naming the provider and the key. */
function allowedOnly(settings: PoolSessionSettings): PoolSessionSettings {
  const out: PoolSessionSettings = {};
  for (const provider of SESSION_SETTINGS_PROVIDERS) {
    const v = settings[provider];
    if (!v) continue;
    const r = allowedSessionSettings(provider, v);
    const key = r.dropped[0];
    if (key !== undefined) {
      const reason = `the key ${key} is not allowed (only ${allowedList(provider)})`;
      throw new HttpError(400, 'invalid_request', keyed('hub.managed.sessionSettingsInvalid', { provider, reason }), { provider, key });
    }
    out[provider] = r.settings ?? {};
  }
  return out;
}

function allowedList(provider: Provider): string {
  const leaves = providerDescriptor(provider).sessionSettingsAllowed.map(leaf => leaf.path);
  return leaves.length ? leaves.join(', ') : 'no keys';
}

/**
 * The settings object of one provider of a pool; null — none (a missing key, an empty object or a stored value that is not an object). Review B2: only the
 * allowed leaves are sent, also of an object stored before the allowlist.
 */
export function providerSettingsOf(p: Pick<PoolRow, 'session_settings'>, provider: Provider): ProviderSettings | null {
  if (!(SESSION_SETTINGS_PROVIDERS as readonly string[]).includes(provider)) return null;
  const v = (p.session_settings ?? {})[provider];
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length === 0) return null;
  return allowedSessionSettings(provider, v as ProviderSettings).settings;
}

/**
 * The settings of a pool as the administrator reads them: only the allowed leaves, also of an object stored before the allowlist (review B2), so the form never
 * holds a key the next save would be refused for. A provider with nothing allowed left is left out.
 */
export function viewSessionSettings(stored: Pick<PoolRow, 'session_settings'>['session_settings'] | null | undefined): PoolSessionSettings {
  const out: PoolSessionSettings = {};
  for (const provider of SESSION_SETTINGS_PROVIDERS) {
    const settings = providerSettingsOf({ session_settings: stored ?? {} }, provider);
    if (settings) out[provider] = settings;
  }
  return out;
}

const poolAad = (id: string) => `managed-pool:${id}`;
const envAad = (id: string) => `managed-pool:${id}:agent-env`;

export interface PoolServiceOptions {
  db: Db;
  registry: ManagedProviderRegistry;
  /** SUBSCRIPTION_TOKEN_KEY (decoded); null — secrets cannot be stored. */
  key: Buffer | null;
  log: ManagedLog;
  now?: () => Date;
  /** D14 MANAGED_PROVIDER_CALL_TIMEOUT_SEC: the deadline of «Проверить» (120 s). */
  callTimeoutMs?: number;
}

/** The pools: the API of the administrator and the decrypted settings for a provider. */
export class PoolService {
  private readonly now: () => Date;

  constructor(private readonly o: PoolServiceOptions) {
    this.now = o.now ?? (() => new Date());
  }

  async list(): Promise<PoolRow[]> {
    return this.o.db.selectFrom('managed_pools').selectAll().orderBy('created_at').orderBy('id').execute();
  }

  async get(id: string): Promise<PoolRow | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return this.o.db.selectFrom('managed_pools').selectAll().where('id', '=', id).executeTakeFirst();
  }

  /** The status the list shows: the stored one, or `provider_missing` when the provider of the pool is not loaded. */
  statusOf(p: PoolRow): PoolViewStatus {
    if (p.status !== 'disabled' && !this.o.registry.get(p.provider_id)) return 'provider_missing';
    return p.status;
  }

  async view(p: PoolRow): Promise<ManagedPoolView> {
    const count = await this.o.db
      .selectFrom('managed_machines')
      .select(eb => eb.fn.countAll<string>().as('n'))
      .where('pool_id', '=', p.id)
      .where(eb => eb.or([eb('phase', '<>', 'absent'), eb('started_at', 'is not', null)]))
      .executeTakeFirstOrThrow();
    const provider = this.o.registry.get(p.provider_id);
    const secrets = provider ? secretFields(provider.settingsSchema) : [];
    const stored = this.storedSecretNames(p);
    return {
      id: p.id,
      name: p.name,
      providerId: p.provider_id,
      config: p.config,
      secretsSet: stored.filter(n => secrets.length === 0 || secrets.includes(n)),
      agentEnv: this.envView(p),
      accessGroups: p.access_groups,
      accessUsers: p.access_users,
      accessHint: p.access_hint,
      subscriptionHint: p.subscription_hint,
      sleepAfterMin: p.sleep_after_min,
      diskRetentionDays: p.disk_retention_days,
      hubUrl: p.hub_url,
      // only the administrator reads a pool (every route of the pools is his)
      sessionSettings: viewSessionSettings(p.session_settings),
      status: this.statusOf(p),
      statusReason: p.status_reason,
      checkedAt: p.checked_at ? p.checked_at.toISOString() : null,
      machineCount: Number(count.n),
      createdAt: p.created_at.toISOString(),
      updatedAt: p.updated_at.toISOString(),
    };
  }

  private storedSecretNames(p: PoolRow): string[] {
    if (!p.secrets_enc || !this.o.key) return [];
    try {
      return Object.keys(JSON.parse(decryptToken(this.o.key, poolAad(p.id), p.secrets_enc)) as Record<string, unknown>);
    } catch {
      return [];
    }
  }

  private envView(p: PoolRow): PoolAgentEnvView[] {
    const secretNames = new Set(this.secretEnvNames(p));
    return p.agent_env.map(e => (e.secret ? { name: e.name, secret: true, set: secretNames.has(e.name) } : { name: e.name, secret: false, value: e.value ?? '', set: true }));
  }

  private secretEnvNames(p: PoolRow): string[] {
    return Object.keys(this.secretEnv(p));
  }

  private secretEnv(p: PoolRow): Record<string, string> {
    if (!p.agent_env_enc || !this.o.key) return {};
    try {
      return JSON.parse(decryptToken(this.o.key, envAad(p.id), p.agent_env_enc)) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private secrets(p: PoolRow): Record<string, unknown> {
    if (!p.secrets_enc || !this.o.key) return {};
    try {
      return JSON.parse(decryptToken(this.o.key, poolAad(p.id), p.secrets_enc)) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  /** The settings a provider gets: the plain fields with the decrypted secrets merged in. */
  configOf(p: PoolRow): PoolConfig {
    return { ...p.config, ...this.secrets(p) };
  }

  /**
   * A text of the provider (an exception, a failed check) with every secret of the pool replaced with `***`: the secret settings, the secret variables
   * of the agent and `extra` (the token of a start). It is shown to the administrator; values shorter than 4 characters are left (they would mangle words).
   */
  redact(p: PoolRow, text: string, extra: string[] = []): string {
    const entries: SecretEntry[] = [];
    for (const [name, v] of [...Object.entries(this.secrets(p)), ...Object.entries(this.secretEnv(p))]) if (typeof v === 'string') entries.push({ name, value: v });
    for (const v of extra) entries.push({ value: v });
    return redactValues(text, entries, usersOf(p.config));
  }

  /** The variables of the agent of the pool's machines, the secret ones decrypted. */
  agentEnvOf(p: PoolRow): Record<string, string> {
    const secret = this.secretEnv(p);
    const out: Record<string, string> = {};
    for (const e of p.agent_env) {
      const v = e.secret ? secret[e.name] : e.value;
      if (v !== undefined) out[e.name] = v;
    }
    return out;
  }

  private provider(id: string): ManagedProvider {
    const p = this.o.registry.get(id);
    if (!p) throw new HttpError(400, 'invalid_request', `the provider ${id} is not loaded in this hub`);
    return p;
  }

  /** Splits the settings into the plain and the secret ones (checked against the schema); `kept` — stored secrets an empty field keeps. */
  private split(provider: ManagedProvider, config: Record<string, unknown>, kept: Record<string, unknown>): { plain: Record<string, unknown>; secret: Record<string, unknown> } {
    const names = secretFields(provider.settingsSchema);
    let checked: Record<string, unknown>;
    try {
      checked = checkSettings(provider.settingsSchema, config, { secretsKept: Object.keys(kept) });
    } catch (err) {
      throw new HttpError(400, 'invalid_request', (err as Error).message);
    }
    const plain: Record<string, unknown> = {};
    const secret: Record<string, unknown> = { ...kept };
    for (const [k, v] of Object.entries(checked)) {
      if (names.includes(k)) secret[k] = v;
      else plain[k] = v;
    }
    return { plain, secret };
  }

  /** The variables of the agent: the plain ones with their values, the secret ones apart (an empty secret keeps the stored value). */
  private splitEnv(items: AgentEnvInput[], kept: Record<string, string>): { list: Array<{ name: string; secret: boolean; value?: string }>; secret: Record<string, string> } {
    const seen = new Set<string>();
    const list: Array<{ name: string; secret: boolean; value?: string }> = [];
    const secret: Record<string, string> = {};
    for (const e of items) {
      if (seen.has(e.name)) throw new HttpError(400, 'invalid_request', `the variable ${e.name} is listed twice`);
      seen.add(e.name);
      if (!e.secret) {
        list.push({ name: e.name, secret: false, value: e.value ?? '' });
        continue;
      }
      list.push({ name: e.name, secret: true });
      const v = e.value ? e.value : kept[e.name];
      if (v !== undefined) secret[e.name] = v;
    }
    return { list, secret };
  }

  private seal(aad: string, values: Record<string, unknown>): Buffer | null {
    if (Object.keys(values).length === 0) return null;
    if (!this.o.key) throw managedError(503, 'encryption_key_missing');
    return encryptToken(this.o.key, aad, JSON.stringify(values));
  }

  /** «Проверить»: the provider checks the settings; the empty secrets of a saved pool come from its stored values. */
  async check(body: z.infer<typeof checkPoolSchema>): Promise<{ ok: boolean; reason: string | null }> {
    const provider = this.provider(body.providerId);
    const saved = body.id ? await this.get(body.id) : undefined;
    if (body.id && !saved) throw new HttpError(404, 'not_found', 'pool not found');
    const kept = saved && saved.provider_id === body.providerId ? this.secrets(saved) : {};
    const { plain, secret } = this.split(provider, body.config, kept);
    return this.runCheck(provider, { ...plain, ...secret });
  }

  /** The check of the provider; its reason is stored and shown to the administrator with the secret settings replaced. */
  private async runCheck(provider: ManagedProvider, config: PoolConfig): Promise<{ ok: boolean; reason: string | null }> {
    const secrets = secretFields(provider.settingsSchema).map(n => ({ name: n, value: config[n] }));
    const users = usersOf(config);
    try {
      const r = await withDeadline('check', this.o.callTimeoutMs ?? PROVIDER_CALL_TIMEOUT_MS, signal => provider.check(config, { signal }));
      return r.ok ? { ok: true, reason: null } : { ok: false, reason: redactValues(String(r.reason), secrets, users).slice(0, 1000) };
    } catch (err) {
      return { ok: false, reason: redactValues((err as Error).message, secrets, users).slice(0, 1000) };
    }
  }

  async create(adminId: string, b: CreatePool): Promise<PoolRow> {
    const provider = this.provider(b.providerId);
    const sessionSettings = checkSessionSettings(b.sessionSettings ?? {});
    const id = randomUUID();
    const { plain, secret } = this.split(provider, b.config, {});
    const env = this.splitEnv(b.agentEnv, {});
    const secretsEnc = this.seal(poolAad(id), secret);
    const envEnc = this.seal(envAad(id), env.secret);
    const checked = b.disabled ? null : await this.runCheck(provider, { ...plain, ...secret });
    const now = this.now();
    return this.o.db
      .insertInto('managed_pools')
      .values({
        id,
        name: b.name,
        provider_id: b.providerId,
        config: JSON.stringify(plain),
        secrets_enc: secretsEnc,
        agent_env: JSON.stringify(env.list),
        agent_env_enc: envEnc,
        access_groups: b.accessGroups,
        access_users: b.accessUsers,
        access_hint: b.accessHint,
        subscription_hint: b.subscriptionHint,
        sleep_after_min: b.sleepAfterMin,
        disk_retention_days: b.diskRetentionDays,
        hub_url: b.hubUrl,
        session_settings: JSON.stringify(sessionSettings),
        status: b.disabled ? 'disabled' : checked?.ok ? 'ok' : 'error',
        status_reason: checked?.reason ?? null,
        checked_at: checked ? now : null,
        created_by: adminId,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** A change applies to a machine at its next start (the provider gets the settings with every `start`). */
  async patch(id: string, b: PatchPool): Promise<PoolRow> {
    const p = await this.get(id);
    if (!p) throw new HttpError(404, 'not_found', 'pool not found');
    const provider = this.o.registry.get(p.provider_id);
    const set: Partial<Record<keyof PoolRow, unknown>> = { updated_at: this.now() };
    let config = this.configOf(p);
    if (b.config !== undefined) {
      if (!provider) throw managedError(409, 'pool_unavailable', 'the provider of the pool is not loaded');
      const { plain, secret } = this.split(provider, b.config, this.secrets(p));
      set.config = JSON.stringify(plain);
      set.secrets_enc = this.seal(poolAad(p.id), secret);
      config = { ...plain, ...secret };
    }
    if (b.agentEnv !== undefined) {
      const env = this.splitEnv(b.agentEnv, this.secretEnv(p));
      set.agent_env = JSON.stringify(env.list);
      set.agent_env_enc = this.seal(envAad(p.id), env.secret);
    }
    if (b.name !== undefined) set.name = b.name;
    if (b.accessGroups !== undefined) set.access_groups = b.accessGroups;
    if (b.accessUsers !== undefined) set.access_users = b.accessUsers;
    if (b.accessHint !== undefined) set.access_hint = b.accessHint;
    if (b.subscriptionHint !== undefined) set.subscription_hint = b.subscriptionHint;
    if (b.sleepAfterMin !== undefined) set.sleep_after_min = b.sleepAfterMin;
    if (b.diskRetentionDays !== undefined) set.disk_retention_days = b.diskRetentionDays;
    if (b.hubUrl !== undefined) set.hub_url = b.hubUrl;
    // read by the hub at every start and resume: no check of the provider, no restart of a machine
    if (b.sessionSettings !== undefined) set.session_settings = JSON.stringify(checkSessionSettings(b.sessionSettings));
    const disabled = b.disabled ?? p.status === 'disabled';
    if (disabled) {
      set.status = 'disabled';
      set.status_reason = null;
    } else if (b.config !== undefined || b.disabled === false || p.status === 'disabled') {
      // the settings changed or the pool comes back: checked again
      const checked = provider ? await this.runCheck(provider, config) : { ok: false, reason: 'the provider of the pool is not loaded' };
      set.status = checked.ok ? 'ok' : 'error';
      set.status_reason = checked.reason;
      set.checked_at = this.now();
    }
    return this.o.db
      .updateTable('managed_pools')
      .set(set as never)
      .where('id', '=', p.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /**
   * «Удалить»: only a pool without machines. A machine row that never got the resources of the provider (phase `absent`, never started) is not a machine:
   * it goes with the pool together with its runner.
   */
  async delete(id: string): Promise<void> {
    const p = await this.get(id);
    if (!p) throw new HttpError(404, 'not_found', 'pool not found');
    await this.o.db.transaction().execute(async tx => {
      const rows = await tx.selectFrom('managed_machines').select(['runner_id', 'phase', 'started_at']).where('pool_id', '=', p.id).forUpdate().execute();
      if (rows.some(r => r.phase !== 'absent' || r.started_at !== null)) throw managedError(409, 'pool_has_machines');
      const runners = rows.map(r => r.runner_id);
      if (runners.length) {
        await tx.deleteFrom('managed_machines').where('runner_id', 'in', runners).execute();
        const used = await tx.selectFrom('sessions').select('runner_id').where('runner_id', 'in', runners).execute();
        const free = runners.filter(r => !used.some(u => u.runner_id === r));
        if (free.length) await tx.deleteFrom('runners').where('id', 'in', free).execute();
        // a runner with sessions stays as a revoked one: its sessions are read-only
        const kept = runners.filter(r => !free.includes(r));
        if (kept.length) await tx.updateTable('runners').set({ state: 'disabled', token_hash: null, token_hash_next: null, online: false }).where('id', 'in', kept).execute();
      }
      await tx.deleteFrom('managed_pools').where('id', '=', p.id).execute();
    });
  }
}

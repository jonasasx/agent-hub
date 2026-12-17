import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS_DIR, migrate, migrationChecksum } from './migrate.js';
import { createTestDb, type TestDb } from '../test/db.js';

// Each test creates databases and runs every migration: slow under a parallel full run on Windows.
describe('migrations (Postgres)', { timeout: 90_000 }, () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb({ migrated: false });
  });
  afterAll(async () => t.drop());

  it('042_project_suggestions rolls down and up without changing catalog links or storing transcript text', async () => {
    const db = await createTestDb();
    try {
      const columns = await db.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name='project_suggestions'`);
      expect(columns.rows.map(r => r.column_name)).toContain('messages_hash');
      expect(columns.rows.map(r => r.column_name)).not.toContain('messages');
      await db.pool.query(await readFile(`${MIGRATIONS_DIR}/042_project_suggestions.down.sql`, 'utf8'));
      expect((await db.pool.query(`SELECT 1 FROM information_schema.tables WHERE table_name='project_suggestions'`)).rowCount).toBe(0);
      expect((await db.pool.query(`SELECT 1 FROM session_projects LIMIT 1`)).rowCount).toBe(0);
      await db.pool.query(await readFile(`${MIGRATIONS_DIR}/042_project_suggestions.up.sql`, 'utf8'));
      expect((await db.pool.query(`SELECT 1 FROM project_suggestions LIMIT 1`)).rowCount).toBe(0);
      expect((await db.pool.query(`SELECT 1 FROM project_classifier_usage LIMIT 1`)).rowCount).toBe(0);
    } finally {
      await db.drop();
    }
  });

  it('036_projects_catalog creates reversible user-owned tables without changing the legacy projects table', async () => {
    const t7 = await createTestDb({ migrated: false });
    try {
      await migrate(t7.pool);
      const before = await t7.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('projects','catalog_projects','project_bindings','session_projects','user_preferences') ORDER BY table_name`,
      );
      expect(before.rows.map(r => r.table_name)).toEqual(['catalog_projects', 'project_bindings', 'projects', 'session_projects', 'user_preferences']);
      await t7.pool.query(await readFile(`${MIGRATIONS_DIR}/042_project_suggestions.down.sql`, 'utf8'));
      await t7.pool.query(await readFile(`${MIGRATIONS_DIR}/041_project_management.down.sql`, 'utf8'));
      await t7.pool.query(await readFile(`${MIGRATIONS_DIR}/036_projects_catalog.down.sql`, 'utf8'));
      const after = await t7.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('projects','catalog_projects','project_bindings','session_projects','user_preferences') ORDER BY table_name`,
      );
      expect(after.rows.map(r => r.table_name)).toEqual(['projects']);
      await t7.pool.query(await readFile(`${MIGRATIONS_DIR}/036_projects_catalog.up.sql`, 'utf8'));
      expect((await t7.pool.query(`SELECT 1 FROM catalog_projects LIMIT 1`)).rowCount).toBe(0);
    } finally {
      await t7.drop();
    }
  });

  it('apply once, then are a no-op on the second run', async () => {
    const first = await migrate(t.pool);
    expect(first).toEqual([
      '001_init',
      '002_sessions',
      '003_events_session_uuid',
      '004_window_workspace',
      '005_layout_client_ts',
      '006_replication',
      '007_raw_backfill_origin',
      '008_source_human',
      '009_blob_owners',
      '010_search',
      '011_ops_import',
      '012_drive_import_flag',
      '013_transcript_superseded',
      '014_projects',
      '015_permission_answers',
      '016_handoff_pending',
      '017_subagent_runs',
      '018_subagent_result_unlinked',
      '019_background_tasks',
      '020_subagent_meta_priority',
      '021_process_started_at',
      '022_subscriptions',
      '023_multi_user',
      '024_subscription_token_at',
      '025_runner_root',
      '026_subscription_limits',
      '027_mcp_status',
      '028_mcp_project_root',
      '029_background_monitors',
      '030_peer_messages',
      '031_session_provider',
      '032_subscription_provider',
      '033_subscription_name_per_provider',
      '034_session_spawn',
      '035_report_queued',
      '036_projects_catalog',
      '037_mcp_registry',
      '038_mcp_oauth_status',
      '039_mcp_registry_machine_toggle',
      '040_mcp_registry_server_drafts',
      '041_project_management',
      '042_project_suggestions',
      '043_user_locale',
      '044_background_early_end',
      '045_push_subscriptions',
      '046_push_subscription_locale',
      '047_single_provider',
      '048_id_token_at_rest',
      '049_session_folder',
      '050_mcp_hub_only',
      '051_background_owner',
      '052_codex_subscription_logins',
      '053_queued_command_ts',
      '054_session_context',
      '055_user_idle_timeout',
      '056_qwen_provider',
      '057_mcp_gateway_limits',
      '058_claude_models',
      '059_session_effort',
      '060_provider_session_id',
      '061_provider_registry',
      '062_utility_model',
      '063_user_last_subscription',
      '064_provider_without_check',
      '065_session_mcp_disabled',
      '066_managed_pools',
      '067_managed_machines',
      '068_git_hosts',
      '069_user_groups_home_repo',
      '070_session_scheduled_work',
      '071_managed_update_target',
      '072_managed_pool_session_settings',
      '073_managed_pool_open_access',
    ]);
    const second = await migrate(t.pool);
    expect(second).toEqual([]);
    const tables = await t.pool.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`);
    expect(tables.rows.map(r => r.table_name)).toEqual([
      'alert_state',
      'auth_sessions',
      'background_tasks',
      'blob_owners',
      'blobs',
      'catalog_projects',
      'classification_labels',
      'codex_subscription_logins',
      'enroll_codes',
      'events',
      'git_credentials',
      'git_hosts',
      'git_oauth_states',
      'handoff_drafts',
      'hidden_project_groups',
      'import_runs',
      'invites',
      'managed_machines',
      'managed_pools',
      'mcp_gateway_statuses',
      'mcp_oauth_statuses',
      'mcp_oauth_tokens',
      'mcp_registry_audit',
      'mcp_registry_drafts',
      'mcp_registry_imports',
      'mcp_registry_machine_overrides',
      'mcp_registry_meta',
      'mcp_registry_overrides',
      'mcp_registry_servers',
      'mcp_registry_session_updates',
      'mcp_secrets',
      'path_touches',
      'peer_messages',
      'pending_agent_meta',
      'permission_requests',
      'project_bindings',
      'project_classifier_usage',
      'project_suggestions',
      'projects',
      'push_subscriptions',
      'runners',
      'schema_migrations',
      'security_events',
      'session_context',
      'session_mcp_disabled',
      'session_notes',
      'session_projects',
      'session_turns',
      'sessions',
      'subagent_runs',
      'subscription_limits',
      'subscriptions',
      'telegram_link_codes',
      'telegram_links',
      'transcript_files',
      'ui_layouts',
      'uploads',
      'user_last_subscription',
      'user_preferences',
      'users',
    ]);
  });

  // compute-providers 2.1–2.5: migrations 066–070 are additive and reversible
  describe('066–070 (compute-providers)', () => {
    const NAMES = ['066_managed_pools', '067_managed_machines', '068_git_hosts', '069_user_groups_home_repo', '070_session_scheduled_work'];
    const run = async (pool: TestDb['pool'], file: string, direction: 'up' | 'down') => pool.query(await readFile(`${MIGRATIONS_DIR}/${file}.${direction}.sql`, 'utf8'));
    const downAll = async (pool: TestDb['pool']) => {
      for (const name of [...NAMES].reverse()) await run(pool, name, 'down');
    };
    const upAll = async (pool: TestDb['pool']) => {
      for (const name of NAMES) await run(pool, name, 'up');
    };
    const NEW_TABLES = ['git_credentials', 'git_hosts', 'git_oauth_states', 'managed_machines', 'managed_pools'];
    const tablesOf = async (pool: TestDb['pool']) =>
      (await pool.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1) ORDER BY table_name`, [NEW_TABLES])).rows.map(
        r => r.table_name,
      );
    const hasColumn = async (pool: TestDb['pool'], table: string, column: string) =>
      ((await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2`, [table, column])).rowCount ?? 0) > 0;

    it('066/067/068/069/070: up, down, up leaves no table or column behind and brings them all back', async () => {
      const db = await createTestDb();
      try {
        expect(await tablesOf(db.pool)).toEqual(NEW_TABLES);
        expect(await hasColumn(db.pool, 'users', 'groups')).toBe(true);
        expect(await hasColumn(db.pool, 'sessions', 'scheduled_work')).toBe(true);
        await downAll(db.pool);
        expect(await tablesOf(db.pool)).toEqual([]);
        expect(await hasColumn(db.pool, 'users', 'groups')).toBe(false);
        expect(await hasColumn(db.pool, 'users', 'groups_at')).toBe(false);
        expect(await hasColumn(db.pool, 'user_preferences', 'home_repo_remote')).toBe(false);
        expect(await hasColumn(db.pool, 'user_preferences', 'home_repo_folder')).toBe(false);
        expect(await hasColumn(db.pool, 'sessions', 'scheduled_work')).toBe(false);
        await upAll(db.pool);
        expect(await tablesOf(db.pool)).toEqual(NEW_TABLES);
        expect(await hasColumn(db.pool, 'users', 'groups_at')).toBe(true);
        expect(await hasColumn(db.pool, 'user_preferences', 'home_repo_folder')).toBe(true);
        expect(await hasColumn(db.pool, 'sessions', 'scheduled_work')).toBe(true);
      } finally {
        await db.drop();
      }
    });

    it('066: runners.kind takes machine and managed only; a stray kind of an older hub becomes a revoked machine', async () => {
      const db = await createTestDb();
      try {
        const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
        const uid = (await q(`INSERT INTO users(email) VALUES ('m066@test.local') RETURNING id`)).rows[0].id as string;
        await q(`INSERT INTO runners(id,user_id,name,kind) VALUES ('m066-machine',$1,'A','machine'), ('m066-managed',$1,'B','managed')`, [uid]);
        await expect(q(`INSERT INTO runners(id,user_id,name,kind) VALUES ('m066-bad',$1,'C','teleport')`, [uid])).rejects.toThrow(/runners_kind_check/);
        // the state of the database before 066: undo it, drop the check, put a row of an unknown kind in, apply 066 again
        await q(`DELETE FROM runners WHERE id = 'm066-managed'`);
        await downAll(db.pool);
        await q(`ALTER TABLE runners DROP CONSTRAINT runners_kind_check`);
        await q(`INSERT INTO runners(id,user_id,name,kind,token_hash) VALUES ('m066-stray',$1,'D','legacy-kind',decode('00ff','hex'))`, [uid]);
        await upAll(db.pool);
        const rows = (await q(`SELECT id, kind, state, token_hash IS NULL AS no_token FROM runners WHERE user_id=$1 ORDER BY id`, [uid])).rows;
        expect(rows).toEqual([
          { id: 'm066-machine', kind: 'machine', state: 'active', no_token: true },
          { id: 'm066-stray', kind: 'machine', state: 'disabled', no_token: true },
        ]);
        await q(`INSERT INTO runners(id,user_id,name,kind) VALUES ('m066-managed2',$1,'E','managed')`, [uid]);
      } finally {
        await db.drop();
      }
    });

    it('066 down: a managed runner stays as a revoked machine with its sessions, the old image can still write a machine', async () => {
      const db = await createTestDb();
      try {
        const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
        const uid = (await q(`INSERT INTO users(email) VALUES ('m066d@test.local') RETURNING id`)).rows[0].id as string;
        await q(`INSERT INTO runners(id,user_id,name,kind,token_hash) VALUES ('m066d-managed',$1,'M','managed',decode('00ff','hex'))`, [uid]);
        await q(`INSERT INTO sessions(user_id,runner_id,provider_session_id,source,status) VALUES ($1,'m066d-managed','00000000-0000-4000-8000-000000000066','hub','working')`, [uid]);
        await downAll(db.pool);
        expect((await q(`SELECT kind, state, token_hash IS NULL AS no_token FROM runners WHERE id='m066d-managed'`)).rows).toEqual([{ kind: 'machine', state: 'disabled', no_token: true }]);
        expect((await q(`SELECT count(*)::int AS n FROM sessions WHERE runner_id='m066d-managed'`)).rows[0].n).toBe(1);
        await q(`INSERT INTO runners(id,user_id,name,kind) VALUES ('m066d-new',$1,'N','machine')`, [uid]);
        await expect(q(`INSERT INTO runners(id,user_id,name,kind) VALUES ('m066d-bad',$1,'O','managed')`, [uid])).rejects.toThrow(/runners_kind_check/);
      } finally {
        await db.drop();
      }
    });

    it('066: the settings of a pool are bounded and have defaults', async () => {
      const db = await createTestDb();
      try {
        const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
        const row = (await q(`INSERT INTO managed_pools(name, provider_id) VALUES ('Dev', 'process') RETURNING *`)).rows[0];
        expect(row).toMatchObject({ sleep_after_min: 120, disk_retention_days: 30, status: 'ok', config: {}, agent_env: [], access_groups: [], secrets_enc: null, hub_url: null });
        await expect(q(`INSERT INTO managed_pools(name, provider_id, sleep_after_min) VALUES ('A', 'process', 14)`)).rejects.toThrow(/sleep_after_min/);
        await expect(q(`INSERT INTO managed_pools(name, provider_id, sleep_after_min) VALUES ('A', 'process', 1441)`)).rejects.toThrow(/sleep_after_min/);
        await expect(q(`INSERT INTO managed_pools(name, provider_id, disk_retention_days) VALUES ('A', 'process', 0)`)).rejects.toThrow(/disk_retention_days/);
        await expect(q(`INSERT INTO managed_pools(name, provider_id, disk_retention_days) VALUES ('A', 'process', 366)`)).rejects.toThrow(/disk_retention_days/);
        await expect(q(`INSERT INTO managed_pools(name, provider_id, status) VALUES ('A', 'process', 'on')`)).rejects.toThrow(/status/);
        await expect(q(`INSERT INTO managed_pools(name, provider_id) VALUES ('', 'process')`)).rejects.toThrow(/name/);
      } finally {
        await db.drop();
      }
    });

    it('067: one machine per user and pool, a pool with machines cannot be deleted, the machine goes with its runner', async () => {
      const db = await createTestDb();
      try {
        const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
        const alice = (await q(`INSERT INTO users(email) VALUES ('alice067@test.local') RETURNING id`)).rows[0].id as string;
        const bob = (await q(`INSERT INTO users(email) VALUES ('bob067@test.local') RETURNING id`)).rows[0].id as string;
        const pool = (await q(`INSERT INTO managed_pools(name, provider_id) VALUES ('Dev', 'process') RETURNING id`)).rows[0].id as string;
        const other = (await q(`INSERT INTO managed_pools(name, provider_id) VALUES ('Other', 'process') RETURNING id`)).rows[0].id as string;
        await q(`INSERT INTO runners(id,user_id,name,kind) VALUES ('a1',$1,'Dev','managed'), ('a2',$1,'Other','managed'), ('a3',$1,'Dev again','managed'), ('b1',$2,'Dev','managed')`, [alice, bob]);
        const machine = (await q(`INSERT INTO managed_machines(runner_id,pool_id,user_id) VALUES ('a1',$1,$2) RETURNING *`, [pool, alice])).rows[0];
        expect(machine).toMatchObject({ phase: 'absent', wake_reasons: [], idle_since: null, disk_delete_after: null });
        // the second machine of the same user in the same pool is refused; in another pool, or of another user, it is not
        await expect(q(`INSERT INTO managed_machines(runner_id,pool_id,user_id) VALUES ('a3',$1,$2)`, [pool, alice])).rejects.toThrow(/managed_machines_pool_id_user_id_key/);
        await q(`INSERT INTO managed_machines(runner_id,pool_id,user_id) VALUES ('a2',$1,$2), ('b1',$3,$4)`, [other, alice, pool, bob]);
        await expect(q(`UPDATE managed_machines SET phase = 'teleporting' WHERE runner_id = 'a1'`)).rejects.toThrow(/phase/);
        for (const phase of ['starting', 'running', 'stopping', 'asleep', 'failed', 'deleting', 'absent']) await q(`UPDATE managed_machines SET phase = $1 WHERE runner_id = 'a1'`, [phase]);
        await expect(q(`DELETE FROM managed_pools WHERE id = $1`, [pool])).rejects.toThrow(/foreign key/);
        await q(`DELETE FROM runners WHERE id = 'a1'`);
        expect((await q(`SELECT count(*)::int AS n FROM managed_machines WHERE pool_id = $1`, [pool])).rows[0].n).toBe(1);
      } finally {
        await db.drop();
      }
    });

    it('068: deleting a host deletes the credentials and sign-in states of it; one credential per user and host; the host is lower case', async () => {
      const db = await createTestDb();
      try {
        const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
        const uid = (await q(`INSERT INTO users(email) VALUES ('m068@test.local') RETURNING id`)).rows[0].id as string;
        const host = (await q(`INSERT INTO git_hosts(host, kind, oauth_client_id) VALUES ('gitlab.example.com', 'gitlab', 'app') RETURNING *`)).rows[0];
        expect(host.scopes).toBe('read_user read_repository write_repository');
        const keep = (await q(`INSERT INTO git_hosts(host, kind) VALUES ('git.example.org', 'token') RETURNING id`)).rows[0].id as string;
        await expect(q(`INSERT INTO git_hosts(host, kind) VALUES ('gitlab.example.com', 'token')`)).rejects.toThrow(/git_hosts_host_key/);
        await expect(q(`INSERT INTO git_hosts(host, kind) VALUES ('GitLab.Example.com', 'token')`)).rejects.toThrow(/git_hosts_host_check/);
        await expect(q(`INSERT INTO git_hosts(host, kind) VALUES ('gitlab.example.com/x', 'token')`)).rejects.toThrow(/git_hosts_host_check/);
        await expect(q(`INSERT INTO git_hosts(host, kind) VALUES ('h.example.com', 'ssh')`)).rejects.toThrow(/git_hosts_kind_check/);
        await q(`INSERT INTO git_credentials(user_id, host_id, kind, username, access_enc) VALUES ($1, $2, 'oauth', 'alice', decode('aa', 'hex')), ($1, $3, 'token', 'alice', decode('bb', 'hex'))`, [
          uid,
          host.id,
          keep,
        ]);
        await expect(q(`INSERT INTO git_credentials(user_id, host_id, kind, username, access_enc) VALUES ($1, $2, 'token', 'alice', decode('cc', 'hex'))`, [uid, host.id])).rejects.toThrow(
          /git_credentials_user_id_host_id_key/,
        );
        await expect(q(`UPDATE git_credentials SET state = 'broken' WHERE host_id = $1`, [host.id])).rejects.toThrow(/git_credentials_state_check/);
        await q(`INSERT INTO git_oauth_states(state_hash, user_id, host_id, verifier_enc, expires_at) VALUES (decode('01', 'hex'), $1, $2, decode('dd', 'hex'), now() + interval '10 minutes')`, [
          uid,
          host.id,
        ]);
        await q(`DELETE FROM git_hosts WHERE id = $1`, [host.id]);
        expect((await q(`SELECT host_id FROM git_credentials`)).rows).toEqual([{ host_id: keep }]);
        expect((await q(`SELECT count(*)::int AS n FROM git_oauth_states`)).rows[0].n).toBe(0);
        // the user goes, the credentials go
        await q(`DELETE FROM users WHERE id = $1`, [uid]);
        expect((await q(`SELECT count(*)::int AS n FROM git_credentials`)).rows[0].n).toBe(0);
      } finally {
        await db.drop();
      }
    });

    it('069/070: groups, the home repository and the scheduled work have defaults that keep old rows valid', async () => {
      const db = await createTestDb();
      try {
        const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
        // rows of the state before 069 and 070 keep their meaning: down, the rows, up
        await downAll(db.pool);
        const uid = (await q(`INSERT INTO users(email) VALUES ('m069@test.local') RETURNING id`)).rows[0].id as string;
        await q(`INSERT INTO user_preferences(user_id) VALUES ($1)`, [uid]);
        await q(`INSERT INTO runners(id,user_id,name) VALUES ('m069',$1,'R')`, [uid]);
        await q(`INSERT INTO sessions(user_id,runner_id,provider_session_id,source,status) VALUES ($1,'m069','00000000-0000-4000-8000-000000000069','hub','working')`, [uid]);
        await upAll(db.pool);
        expect((await q(`SELECT groups, groups_at FROM users WHERE id = $1`, [uid])).rows[0]).toEqual({ groups: [], groups_at: null });
        expect((await q(`SELECT home_repo_remote, home_repo_folder FROM user_preferences WHERE user_id = $1`, [uid])).rows[0]).toEqual({ home_repo_remote: null, home_repo_folder: null });
        expect((await q(`SELECT scheduled_work FROM sessions WHERE user_id = $1`, [uid])).rows[0].scheduled_work).toBeNull();
        const items = [{ id: 'c1', cron: '0 * * * *', recurring: true, prompt: 'check' }];
        await q(`UPDATE sessions SET scheduled_work = $2::jsonb WHERE user_id = $1`, [uid, JSON.stringify(items)]);
        await q(`UPDATE users SET groups = ARRAY['dev','ops'] WHERE id = $1`, [uid]);
        await q(`UPDATE user_preferences SET home_repo_remote = 'https://gitlab.example.com/alice/notes.git', home_repo_folder = 'notes' WHERE user_id = $1`, [uid]);
        expect((await q(`SELECT scheduled_work FROM sessions WHERE user_id = $1`, [uid])).rows[0].scheduled_work).toEqual(items);
        expect((await q(`SELECT groups FROM users WHERE id = $1`, [uid])).rows[0].groups).toEqual(['dev', 'ops']);
      } finally {
        await db.drop();
      }
    });

    it('066–070 are not on the list of migrations an old image cannot run on', async () => {
      const list = await readFile(`${MIGRATIONS_DIR}/NON_BACKWARD_COMPATIBLE`, 'utf8');
      const numbers = list
        .split(/\r?\n/)
        .map(line => /^(\d{3})\b/.exec(line)?.[1])
        .filter((n): n is string => !!n);
      for (const name of NAMES) expect(numbers).not.toContain(name.slice(0, 3));
    });
  });

  // compute-providers, B4 of the review: 071 — the build of the last recreate of a managed machine, additive and reversible
  it('071: up adds update_target and update_from (NULL for existing machines), down drops them, up again brings them back', async () => {
    const db = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
      const has = async (column: string) =>
        ((await q(`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='managed_machines' AND column_name=$1`, [column])).rowCount ?? 0) > 0;
      expect(await has('update_target')).toBe(true);
      expect(await has('update_from')).toBe(true);
      await q(await readFile(`${MIGRATIONS_DIR}/071_managed_update_target.down.sql`, 'utf8'));
      expect(await has('update_target')).toBe(false);
      expect(await has('update_from')).toBe(false);
      // a machine of the state before 071 keeps its meaning: no recreate pending
      const uid = (await q(`INSERT INTO users(email) VALUES ('m071@test.local') RETURNING id`)).rows[0].id as string;
      const pid = (await q(`INSERT INTO managed_pools(name, provider_id) VALUES ('P071', 'process') RETURNING id`)).rows[0].id as string;
      await q(`INSERT INTO runners(id,user_id,name,kind) VALUES ('m071',$1,'R','managed')`, [uid]);
      await q(`INSERT INTO managed_machines(runner_id,pool_id,user_id,phase) VALUES ('m071',$1,$2,'running')`, [pid, uid]);
      await q(await readFile(`${MIGRATIONS_DIR}/071_managed_update_target.up.sql`, 'utf8'));
      expect((await q(`SELECT update_target, update_from FROM managed_machines WHERE runner_id = 'm071'`)).rows[0]).toEqual({ update_target: null, update_from: null });
      const list = await readFile(`${MIGRATIONS_DIR}/NON_BACKWARD_COMPATIBLE`, 'utf8');
      expect(list.split(/\r?\n/).some(line => line.startsWith('071'))).toBe(false);
    } finally {
      await db.drop();
    }
  });

  // managed-machines-polish 2.1: 072 — the session settings of a pool, additive and reversible
  it('072: up adds session_settings (an empty object for existing pools), down drops it, up again brings it back', async () => {
    const db = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
      const has = async () => ((await q(`SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='managed_pools' AND column_name='session_settings'`)).rowCount ?? 0) > 0;
      expect(await has()).toBe(true);
      await q(await readFile(`${MIGRATIONS_DIR}/072_managed_pool_session_settings.down.sql`, 'utf8'));
      expect(await has()).toBe(false);
      // a pool of the state before 072 keeps its meaning: no settings, the vendor defaults
      await q(`INSERT INTO managed_pools(name, provider_id) VALUES ('P072', 'process')`);
      await q(await readFile(`${MIGRATIONS_DIR}/072_managed_pool_session_settings.up.sql`, 'utf8'));
      expect(await has()).toBe(true);
      expect((await q(`SELECT session_settings FROM managed_pools WHERE name = 'P072'`)).rows[0].session_settings).toEqual({});
      const list = await readFile(`${MIGRATIONS_DIR}/NON_BACKWARD_COMPATIBLE`, 'utf8');
      expect(list.split(/\r?\n/).some(line => line.startsWith('072'))).toBe(false);
    } finally {
      await db.drop();
    }
  });

  // managed-open-access 1.1: 073 — users and hints of a pool, additive and reversible
  it('073: up adds access_users and the hints (existing pools keep their meaning), down drops them, up again brings them back', async () => {
    const db = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => db.pool.query(text, values);
      const columns = async () =>
        (
          await q(
            `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='managed_pools' AND column_name IN ('access_users','access_hint','subscription_hint') ORDER BY column_name`,
          )
        ).rows.map(r => r.column_name);
      expect(await columns()).toEqual(['access_hint', 'access_users', 'subscription_hint']);
      await q(await readFile(`${MIGRATIONS_DIR}/073_managed_pool_open_access.down.sql`, 'utf8'));
      expect(await columns()).toEqual([]);
      await q(`INSERT INTO managed_pools(name, provider_id, access_groups) VALUES ('P073', 'process', '{IT}')`);
      await q(await readFile(`${MIGRATIONS_DIR}/073_managed_pool_open_access.up.sql`, 'utf8'));
      expect(await columns()).toEqual(['access_hint', 'access_users', 'subscription_hint']);
      const row = (await q(`SELECT access_groups, access_users, access_hint, subscription_hint FROM managed_pools WHERE name = 'P073'`)).rows[0];
      expect(row).toEqual({ access_groups: ['IT'], access_users: [], access_hint: null, subscription_hint: null });
      const list = await readFile(`${MIGRATIONS_DIR}/NON_BACKWARD_COMPATIBLE`, 'utf8');
      expect(list.split(/\r?\n/).some(line => line.startsWith('073'))).toBe(false);
    } finally {
      await db.drop();
    }
  });

  it('041 backfills stable colors, preserves links across down/up, and reports normalized duplicates', async () => {
    const fixture = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => fixture.pool.query(text, values);
      const down = await readFile(`${MIGRATIONS_DIR}/041_project_management.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/041_project_management.up.sql`, 'utf8');
      await q(down);
      const uid = (await q(`INSERT INTO users(email) VALUES ('e-migration@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO runners(id,user_id,name,home_dir) VALUES ('e-runner',$1,'E','/home/e')`, [uid]);
      const pid = (await q(`INSERT INTO catalog_projects(user_id,name) VALUES ($1,'Preserved') RETURNING id`, [uid])).rows[0].id;
      await q(
        `INSERT INTO projects(user_id,kind,path,slug,title,color_key,origin) VALUES ($1,'repo','/legacy/e','e','Legacy E','rose','repos'), ($1,'repo','/legacy/missing','missing','Missing','none','repos')`,
        [uid],
      );
      await q(`INSERT INTO project_bindings(user_id,project_id,runner_id,path) VALUES ($1,$2,'e-runner','/home/e/project')`, [uid, pid]);
      const sid = (
        await q(`INSERT INTO sessions(user_id,runner_id,provider_session_id,source,status) VALUES ($1,'e-runner','00000000-0000-4000-8000-000000000040','hub','working') RETURNING id`, [uid])
      ).rows[0].id;
      await q(`INSERT INTO session_projects(user_id,session_id,project_id) VALUES ($1,$2,$3)`, [uid, sid, pid]);
      const snapshot = async () =>
        (await q(`SELECT (SELECT count(*) FROM sessions) sessions, (SELECT count(*) FROM session_projects) links, (SELECT count(*) FROM project_bindings) bindings`)).rows[0];
      const before = await snapshot();
      await q(up);
      expect((await q(`SELECT color_key FROM catalog_projects WHERE id=$1`, [pid])).rows[0].color_key).toBe('scanner');
      expect((await q(`SELECT color_key FROM projects WHERE user_id=$1 AND path='/legacy/e'`, [uid])).rows[0].color_key).toBe('rose');
      expect((await q(`SELECT color_key FROM projects WHERE user_id=$1 AND path='/legacy/missing'`, [uid])).rows[0].color_key).not.toBe('none');
      expect(await snapshot()).toEqual(before);
      await q(down);
      expect((await q(`SELECT color_key FROM projects WHERE user_id=$1 AND path='/legacy/e'`, [uid])).rows[0].color_key).toBe('none');
      expect(await snapshot()).toEqual(before);
      await q(`INSERT INTO catalog_projects(user_id,name) VALUES ($1,' preserved ')`, [uid]);
      await expect(q(up)).rejects.toThrow(/Duplicate active project names:.*preserved/);
      await q(`DELETE FROM catalog_projects WHERE name=' preserved '`);
      await q(up);
      expect(await snapshot()).toEqual(before);
    } finally {
      await fixture.drop();
    }
  });

  it('049_session_folder: default folders from vault_root or home, project folders from bindings inside them; down and up', async () => {
    const fixture = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => fixture.pool.query(text, values);
      const down = await readFile(`${MIGRATIONS_DIR}/049_session_folder.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/049_session_folder.up.sql`, 'utf8');
      await q(down);
      const uid = (await q(`INSERT INTO users(email) VALUES ('f-migration@test.local') RETURNING id`)).rows[0].id;
      await q(
        `INSERT INTO runners(id,user_id,name,home_dir,vault_root,last_seen_at) VALUES
           ('f-win',$1,'Win','C:\\Users\\f','C:\\Users\\f\\vault',now()),
           ('f-vm',$1,'VM','/home/f','/home/f/vault',now() - interval '1 day'),
           ('f-bare',$1,'Bare','/home/b',NULL,NULL)`,
        [uid],
      );
      const project = async (name: string) => (await q(`INSERT INTO catalog_projects(user_id,name) VALUES ($1,$2) RETURNING id`, [uid, name])).rows[0].id as string;
      const [dns, root, outside, mixed] = [await project('DNS'), await project('Root'), await project('Outside'), await project('Mixed')];
      await project('None');
      await q(
        `INSERT INTO project_bindings(user_id,project_id,runner_id,path) VALUES
           ($1,$2,'f-win','c:\\users\\f\\Vault\\10-work\\repos\\dns\\'),
           ($1,$2,'f-vm','/home/f/vault/10-work/repos/dns'),
           ($1,$3,'f-vm','/home/f/vault'),
           ($1,$4,'f-vm','/home/f/vaultx/other'),
           ($1,$5,'f-win','D:\\code\\mixed'),
           ($1,$5,'f-bare','/home/b/code/mixed')`,
        [uid, dns, root, outside, mixed],
      );
      await q(up);
      const dirs = await q(`SELECT id, default_dir FROM runners WHERE user_id=$1 ORDER BY id`, [uid]);
      expect(dirs.rows).toEqual([
        { id: 'f-bare', default_dir: '/home/b' },
        { id: 'f-vm', default_dir: '/home/f/vault' },
        { id: 'f-win', default_dir: 'C:\\Users\\f\\vault' },
      ]);
      const folders = await q(`SELECT name, folder FROM catalog_projects WHERE user_id=$1 ORDER BY name`, [uid]);
      expect(folders.rows).toEqual([
        { name: 'DNS', folder: '10-work/repos/dns' },
        { name: 'Mixed', folder: 'code/mixed' },
        { name: 'None', folder: null },
        { name: 'Outside', folder: null },
        { name: 'Root', folder: null },
      ]);
      expect((await q(`SELECT count(*)::int AS n FROM project_bindings WHERE user_id=$1`, [uid])).rows[0].n).toBe(6);
      await q(down);
      const columns = await q(`SELECT column_name FROM information_schema.columns WHERE table_name IN ('runners','catalog_projects') AND column_name IN ('default_dir','folder')`);
      expect(columns.rowCount).toBe(0);
      await q(up);
      expect((await q(`SELECT folder FROM catalog_projects WHERE id=$1`, [dns])).rows[0].folder).toBe('10-work/repos/dns');
    } finally {
      await fixture.drop();
    }
  });

  it('050_mcp_hub_only turns the registry toggle into the import state and rolls back to it', async () => {
    const fixture = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => fixture.pool.query(text, values);
      const down = await readFile(`${MIGRATIONS_DIR}/050_mcp_hub_only.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/050_mcp_hub_only.up.sql`, 'utf8');
      await q(down);
      const uid = (await q(`INSERT INTO users(email) VALUES ('m050@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO runners(id, user_id, name, mcp_registry_enabled) VALUES ('vm', $1, 'VM', true), ('x1', $1, 'X1', false)`, [uid]);
      await q(up);
      const states = await q(`SELECT id, mcp_import_state, mcp_imported_at IS NOT NULL AS imported FROM runners ORDER BY id`);
      expect(states.rows).toEqual([
        { id: 'vm', mcp_import_state: 'done', imported: true },
        { id: 'x1', mcp_import_state: 'auto-pending', imported: false },
      ]);
      await q(`INSERT INTO runners(id, user_id, name) VALUES ('new', $1, 'New')`, [uid]);
      expect((await q(`SELECT mcp_import_state FROM runners WHERE id = 'new'`)).rows[0].mcp_import_state).toBe('done');
      const toggle = await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'runners' AND column_name = 'mcp_registry_enabled'`);
      expect(toggle.rowCount).toBe(0);
      await q(down);
      const back = await q(`SELECT id, mcp_registry_enabled FROM runners ORDER BY id`);
      expect(back.rows).toEqual([
        { id: 'new', mcp_registry_enabled: true },
        { id: 'vm', mcp_registry_enabled: true },
        { id: 'x1', mcp_registry_enabled: false },
      ]);
      expect((await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'mcp_registry_machine_overrides'`)).rowCount).toBe(0);
      await q(up);
    } finally {
      await fixture.drop();
    }
  });

  it('056_qwen_provider: sessions and the last provider take qwen; down removes the sessions of qwen', async () => {
    const fixture = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => fixture.pool.query(text, values);
      const down = await readFile(`${MIGRATIONS_DIR}/056_qwen_provider.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/056_qwen_provider.up.sql`, 'utf8');
      // 064 dropped the CHECKs 056 widened: put back first, as a real rollback would
      await q(await readFile(`${MIGRATIONS_DIR}/064_provider_without_check.down.sql`, 'utf8'));
      const uid = (await q(`INSERT INTO users(email) VALUES ('m056@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO user_preferences(user_id, last_provider) VALUES ($1, 'qwen')`, [uid]);
      await q(down);
      expect((await q(`SELECT last_provider FROM user_preferences WHERE user_id = $1`, [uid])).rows[0].last_provider).toBeNull();
      await expect(q(`UPDATE user_preferences SET last_provider = 'qwen' WHERE user_id = $1`, [uid])).rejects.toThrow();
      await q(up);
      await q(`UPDATE user_preferences SET last_provider = 'qwen' WHERE user_id = $1`, [uid]);
      await expect(q(`UPDATE user_preferences SET last_provider = 'gemini' WHERE user_id = $1`, [uid])).rejects.toThrow();
    } finally {
      await fixture.drop();
    }
  });

  it('053_queued_command_ts: a queued message takes the time of the line before it; down restores the time it was sent', async () => {
    const fixture = await createTestDb();
    try {
      const q = (text: string, values: unknown[] = []) => fixture.pool.query(text, values);
      const uid = (await q(`INSERT INTO users(email) VALUES ('m053@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO runners(id,user_id,name,home_dir) VALUES ('m053',$1,'M','/home/m')`, [uid]);
      const sid = (await q(`INSERT INTO sessions(user_id,runner_id,provider_session_id,source,status) VALUES ($1,'m053','00000000-0000-4000-8000-000000000053','hub','closed') RETURNING id`, [uid]))
        .rows[0].id;
      const fid = (
        await q(
          `INSERT INTO transcript_files(user_id,session_id,runner_id,provider_session_id,rel_path,rel_key,kind,generation) VALUES ($2,$1,'m053','00000000-0000-4000-8000-000000000053','a.jsonl','a.jsonl','main',0) RETURNING id`,
          [sid, uid],
        )
      ).rows[0].id;
      const at = (s: number) => new Date(Date.UTC(2026, 10, 14, 6, 50, s)).toISOString();
      const line = (no: number, type: string, s: number, payload: object) =>
        q(`INSERT INTO events(file_id,generation,line_no,session_id,type,ts,payload) VALUES ($1,0,$2,$3,$4,$5,$6)`, [
          fid,
          no,
          sid,
          type,
          at(s),
          JSON.stringify({ type, timestamp: at(s), ...payload }),
        ]);
      const queued = (prompt: string) => ({ attachment: { type: 'queued_command', prompt } });
      await line(1, 'user', 0, {});
      await line(2, 'assistant', 40, {});
      await line(3, 'attachment', 5, queued('Стой!'));
      await line(4, 'attachment', 30, queued('Возьми из гитлаба'));
      await line(5, 'attachment', 50, queued('позже ответа'));
      await line(6, 'assistant', 45, {});
      const times = async () => (await q(`SELECT line_no::int AS n, ts FROM events WHERE file_id = $1 ORDER BY line_no`, [fid])).rows.map(r => [r.n, new Date(r.ts).toISOString()]);
      await q(await readFile(`${MIGRATIONS_DIR}/053_queued_command_ts.up.sql`, 'utf8'));
      expect(await times()).toEqual([
        [1, at(0)],
        [2, at(40)],
        [3, at(40)],
        [4, at(40)],
        [5, at(50)],
        [6, at(45)],
      ]);
      await q(await readFile(`${MIGRATIONS_DIR}/053_queued_command_ts.down.sql`, 'utf8'));
      expect((await times()).map(x => x[1])).toEqual([at(0), at(40), at(5), at(30), at(50), at(45)]);
    } finally {
      await fixture.drop();
    }
  });

  it('037-040 MCP registry migrations can be rolled down and up', async () => {
    const t37 = await createTestDb({ migrated: true });
    try {
      const before = await t37.pool.query(`SELECT 1 FROM information_schema.tables WHERE table_name='mcp_registry_servers'`);
      expect(before.rowCount).toBe(1);
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/050_mcp_hub_only.down.sql`, 'utf8'));
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/040_mcp_registry_server_drafts.down.sql`, 'utf8'));
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/039_mcp_registry_machine_toggle.down.sql`, 'utf8'));
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/038_mcp_oauth_status.down.sql`, 'utf8'));
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/037_mcp_registry.down.sql`, 'utf8'));
      expect((await t37.pool.query(`SELECT 1 FROM information_schema.tables WHERE table_name='mcp_registry_servers'`)).rowCount).toBe(0);
      expect((await t37.pool.query(`SELECT 1 FROM information_schema.tables WHERE table_name='mcp_registry_session_updates'`)).rowCount).toBe(0);
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/037_mcp_registry.up.sql`, 'utf8'));
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/038_mcp_oauth_status.up.sql`, 'utf8'));
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/039_mcp_registry_machine_toggle.up.sql`, 'utf8'));
      await t37.pool.query(await readFile(`${MIGRATIONS_DIR}/040_mcp_registry_server_drafts.up.sql`, 'utf8'));
      expect((await t37.pool.query(`SELECT 1 FROM information_schema.tables WHERE table_name='mcp_oauth_statuses'`)).rowCount).toBe(1);
      const draftCols = await t37.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name='mcp_registry_drafts' ORDER BY column_name`);
      expect(draftCols.rows.map(x => x.column_name)).toContain('server_id');
      expect(draftCols.rows.map(x => x.column_name)).toContain('base_revision');
      const enabled = await t37.pool.query<{ column_default: string; is_nullable: string }>(
        `SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name='runners' AND column_name='mcp_registry_enabled'`,
      );
      expect(enabled.rows[0]).toMatchObject({ column_default: 'false', is_nullable: 'NO' });
      const cols = await t37.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name='mcp_secrets' ORDER BY column_name`);
      expect(cols.rows.map(x => x.column_name)).toEqual(['ciphertext', 'created_at', 'draft_id', 'id', 'import_id', 'name', 'server_id', 'updated_at', 'user_id']);
    } finally {
      await t37.drop();
    }
  });

  it('004_window_workspace: up drops open_tabs and ui_layouts.version, adds opened_at; down restores the 002 schema', async () => {
    const t3 = await createTestDb({ migrated: false });
    const cols = async () =>
      (await t3.pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = 'ui_layouts' ORDER BY column_name`)).rows.map(r => r.column_name);
    const hasTabs = async () => (await t3.pool.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'open_tabs'`)).rowCount === 1;
    try {
      await migrate(t3.pool);
      expect(await cols()).toEqual(['client_ts', 'device_class', 'layout', 'opened_at', 'saved_layout', 'tab_kinds', 'updated_at', 'user_id']);
      // 017 added tab_kinds to ui_layouts: down first, then back to the 002 schema
      await t3.pool.query(await readFile(`${MIGRATIONS_DIR}/018_subagent_result_unlinked.down.sql`, 'utf8'));
      await t3.pool.query(await readFile(`${MIGRATIONS_DIR}/017_subagent_runs.down.sql`, 'utf8'));
      await t3.pool.query(await readFile(`${MIGRATIONS_DIR}/005_layout_client_ts.down.sql`, 'utf8'));
      expect(await cols()).toEqual(['device_class', 'layout', 'opened_at', 'saved_layout', 'updated_at', 'user_id']);
      expect(await hasTabs()).toBe(false);
      const u = await t3.pool.query<{ id: string }>(`INSERT INTO users (email) VALUES ('m@x.y') RETURNING id`);
      await t3.pool.query(`INSERT INTO ui_layouts (user_id, device_class, layout, opened_at) VALUES ($1, 'desktop', '{"seq":1}', '{}')`, [u.rows[0]!.id]);
      await t3.pool.query(await readFile(`${MIGRATIONS_DIR}/004_window_workspace.down.sql`, 'utf8'));
      expect(await cols()).toEqual(['device_class', 'layout', 'saved_layout', 'updated_at', 'user_id', 'version']);
      expect(await hasTabs()).toBe(true);
      expect((await t3.pool.query(`SELECT version, layout FROM ui_layouts`)).rows[0]).toEqual({ version: 0, layout: { seq: 1 } });
      await t3.pool.query(await readFile(`${MIGRATIONS_DIR}/004_window_workspace.up.sql`, 'utf8'));
      expect(await hasTabs()).toBe(false);
      expect((await t3.pool.query(`SELECT layout FROM ui_layouts`)).rows[0]).toEqual({ layout: { seq: 1 } });
    } finally {
      await t3.drop();
    }
  });

  it('006_replication on a copy of an M2 database keeps every event and moves the M2 cursor to a case-insensitive key', async () => {
    const t4 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m2-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (/^00[1-5]_/.test(f)) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      expect(await migrate(t4.pool, { dir })).toHaveLength(5);
      const q = (text: string, values: unknown[] = []) => t4.pool.query(text, values);
      const uid = (await q(`INSERT INTO users (email) VALUES ('m2@x.y') RETURNING id`)).rows[0].id as string;
      await q(`INSERT INTO runners (id, user_id, name, home_dir) VALUES ('hp', $1, 'HP', 'C:\\Users\\alice')`, [uid]);
      const sid = '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7';
      await q(`INSERT INTO sessions (id, user_id, runner_id, claude_session_id, source, status) VALUES ($1, $2, 'hp', $1, 'remote_control', 'closed')`, [sid, uid]);
      const fid = (
        await q(`INSERT INTO transcript_files (user_id, session_id, rel_path, kind, acked_line, acked_byte) VALUES ($1, $2, $3, 'main', 3, 300) RETURNING id`, [
          uid,
          sid,
          `C--Users-alice-vault/${sid}.jsonl`,
        ])
      ).rows[0].id as string;
      for (let i = 0; i < 3; i++) {
        const payload = i === 1 ? { type: 'assistant', message: { content: [{ type: 'text', text: 'перезапустил deployments' }] } } : { type: 'user', message: { content: `вопрос ${i}` } };
        await q(`INSERT INTO events (file_id, generation, line_no, session_id, type, ts, payload) VALUES ($1, 0, $2, $3, $4, now(), $5)`, [fid, i, sid, payload.type, JSON.stringify(payload)]);
      }
      expect(await migrate(t4.pool)).toEqual([
        '006_replication',
        '007_raw_backfill_origin',
        '008_source_human',
        '009_blob_owners',
        '010_search',
        '011_ops_import',
        '012_drive_import_flag',
        '013_transcript_superseded',
        '014_projects',
        '015_permission_answers',
        '016_handoff_pending',
        '017_subagent_runs',
        '018_subagent_result_unlinked',
        '019_background_tasks',
        '020_subagent_meta_priority',
        '021_process_started_at',
        '022_subscriptions',
        '023_multi_user',
        '024_subscription_token_at',
        '025_runner_root',
        '026_subscription_limits',
        '027_mcp_status',
        '028_mcp_project_root',
        '029_background_monitors',
        '030_peer_messages',
        '031_session_provider',
        '032_subscription_provider',
        '033_subscription_name_per_provider',
        '034_session_spawn',
        '035_report_queued',
        '036_projects_catalog',
        '037_mcp_registry',
        '038_mcp_oauth_status',
        '039_mcp_registry_machine_toggle',
        '040_mcp_registry_server_drafts',
        '041_project_management',
        '042_project_suggestions',
        '043_user_locale',
        '044_background_early_end',
        '045_push_subscriptions',
        '046_push_subscription_locale',
        '047_single_provider',
        '048_id_token_at_rest',
        '049_session_folder',
        '050_mcp_hub_only',
        '051_background_owner',
        '052_codex_subscription_logins',
        '053_queued_command_ts',
        '054_session_context',
        '055_user_idle_timeout',
        '056_qwen_provider',
        '057_mcp_gateway_limits',
        '058_claude_models',
        '059_session_effort',
        '060_provider_session_id',
        '061_provider_registry',
        '062_utility_model',
        '063_user_last_subscription',
        '064_provider_without_check',
        '065_session_mcp_disabled',
        '066_managed_pools',
        '067_managed_machines',
        '068_git_hosts',
        '069_user_groups_home_repo',
        '070_session_scheduled_work',
        '071_managed_update_target',
        '072_managed_pool_session_settings',
        '073_managed_pool_open_access',
      ]);
      expect((await q(`SELECT count(*)::int AS n FROM events`)).rows[0].n).toBe(3);
      expect((await q(`SELECT rel_key, runner_id, provider_session_id, acked_line::int AS l FROM transcript_files`)).rows[0]).toEqual({
        rel_key: `c--users-alice-vault/${sid}.jsonl`,
        runner_id: 'hp',
        provider_session_id: sid,
        l: 0, // 007: an M2 cursor without raw segments starts again from 0 so the raw copy in S3 becomes complete
      });
      expect((await q(`SELECT source, remote_control, origin_source FROM sessions`)).rows[0]).toEqual({ source: 'terminal', remote_control: true, origin_source: 'terminal' });
      expect((await q(`SELECT count(*)::int AS n FROM events WHERE tsv @@ websearch_to_tsquery('russian', 'перезапустил')`)).rows[0].n).toBe(1);
      expect((await q(`SELECT count(*)::int AS n FROM events WHERE tsv @@ websearch_to_tsquery('english', 'deployment')`)).rows[0].n).toBe(1);
      // Down and up again (009 depends on the tables of 006: it goes down first).
      await q(await readFile(`${MIGRATIONS_DIR}/060_provider_session_id.down.sql`, 'utf8')); // 006 down knows the old column name
      await q(await readFile(`${MIGRATIONS_DIR}/009_blob_owners.down.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/006_replication.down.sql`, 'utf8'));
      expect((await q(`SELECT source FROM sessions`)).rows[0]).toEqual({ source: 'remote_control' });
      await q(await readFile(`${MIGRATIONS_DIR}/006_replication.up.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/009_blob_owners.up.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/060_provider_session_id.up.sql`, 'utf8'));
      expect((await q(`SELECT count(*)::int AS n FROM events`)).rows[0].n).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t4.drop();
    }
  });

  it('014_projects on a copy with a token in a session remote: up strips it; down and up again', async () => {
    const t5 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m3-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (/^0(0\d|1[0-3])_/.test(f)) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      expect(await migrate(t5.pool, { dir })).toHaveLength(13);
      const q = (text: string, values: unknown[] = []) => t5.pool.query(text, values);
      const uid = (await q(`INSERT INTO users (email) VALUES ('m3@x.y') RETURNING id`)).rows[0].id as string;
      await q(`INSERT INTO runners (id, user_id, name) VALUES ('vm', $1, 'ВМ')`, [uid]);
      await q(
        `INSERT INTO sessions (user_id, runner_id, claude_session_id, source, status, git_remote) VALUES ($1, 'vm', gen_random_uuid(), 'terminal', 'closed', 'https://oauth2:glpat-SECRET@git.example.com/alice/pos.git'), ($1, 'vm', gen_random_uuid(), 'terminal', 'closed', 'git@git.example.com:a/b.git'), ($1, 'vm', gen_random_uuid(), 'terminal', 'closed', 'https://u:p@ss@git.example.com/c/d.git')`,
        [uid],
      );
      expect(await migrate(t5.pool)).toEqual([
        '014_projects',
        '015_permission_answers',
        '016_handoff_pending',
        '017_subagent_runs',
        '018_subagent_result_unlinked',
        '019_background_tasks',
        '020_subagent_meta_priority',
        '021_process_started_at',
        '022_subscriptions',
        '023_multi_user',
        '024_subscription_token_at',
        '025_runner_root',
        '026_subscription_limits',
        '027_mcp_status',
        '028_mcp_project_root',
        '029_background_monitors',
        '030_peer_messages',
        '031_session_provider',
        '032_subscription_provider',
        '033_subscription_name_per_provider',
        '034_session_spawn',
        '035_report_queued',
        '036_projects_catalog',
        '037_mcp_registry',
        '038_mcp_oauth_status',
        '039_mcp_registry_machine_toggle',
        '040_mcp_registry_server_drafts',
        '041_project_management',
        '042_project_suggestions',
        '043_user_locale',
        '044_background_early_end',
        '045_push_subscriptions',
        '046_push_subscription_locale',
        '047_single_provider',
        '048_id_token_at_rest',
        '049_session_folder',
        '050_mcp_hub_only',
        '051_background_owner',
        '052_codex_subscription_logins',
        '053_queued_command_ts',
        '054_session_context',
        '055_user_idle_timeout',
        '056_qwen_provider',
        '057_mcp_gateway_limits',
        '058_claude_models',
        '059_session_effort',
        '060_provider_session_id',
        '061_provider_registry',
        '062_utility_model',
        '063_user_last_subscription',
        '064_provider_without_check',
        '065_session_mcp_disabled',
        '066_managed_pools',
        '067_managed_machines',
        '068_git_hosts',
        '069_user_groups_home_repo',
        '070_session_scheduled_work',
        '071_managed_update_target',
        '072_managed_pool_session_settings',
        '073_managed_pool_open_access',
      ]);
      expect((await q(`SELECT git_remote FROM sessions ORDER BY git_remote`)).rows.map(r => r.git_remote)).toEqual([
        'git@git.example.com:a/b.git',
        'https://git.example.com/alice/pos.git',
        'https://git.example.com/c/d.git',
      ]);
      await q(await readFile(`${MIGRATIONS_DIR}/041_project_management.down.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/014_projects.down.sql`, 'utf8'));
      expect((await q(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'projects'`)).rows[0].n).toBe(0);
      await q(await readFile(`${MIGRATIONS_DIR}/014_projects.up.sql`, 'utf8'));
      expect((await q(`SELECT count(*)::int AS n FROM sessions`)).rows[0].n).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t5.drop();
    }
  });

  it('checksums: recorded on apply, filled at start for versions without one; a changed applied file stops the start', async () => {
    const t6 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-sum-migrations-${process.pid}/`, import.meta.url));
    try {
      await migrate(t6.pool);
      const sums = await t6.pool.query<{ version: string; checksum: string | null }>(`SELECT version, checksum FROM schema_migrations ORDER BY version`);
      expect(sums.rows.every(r => /^[0-9a-f]{64}$/.test(r.checksum ?? ''))).toBe(true);
      const init = await readFile(`${MIGRATIONS_DIR}/001_init.up.sql`, 'utf8');
      expect(sums.rows[0]!.checksum).toBe(migrationChecksum(init));
      expect(migrationChecksum(init.replace(/\n/g, '\r\n'))).toBe(migrationChecksum(init)); // a Windows checkout
      // a database migrated before the column existed: filled at start
      await t6.pool.query(`UPDATE schema_migrations SET checksum = NULL WHERE version = '002_sessions'`);
      expect(await migrate(t6.pool)).toEqual([]);
      expect((await t6.pool.query(`SELECT checksum FROM schema_migrations WHERE version = '002_sessions'`)).rows[0].checksum).toBe(
        migrationChecksum(await readFile(`${MIGRATIONS_DIR}/002_sessions.up.sql`, 'utf8')),
      );
      // an applied file edited afterwards
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await writeFile(`${dir}/014_projects.up.sql`, `${await readFile(`${dir}/014_projects.up.sql`, 'utf8')}\n-- edited\n`);
      await writeFile(`${dir}/015_next.up.sql`, 'CREATE TABLE never_created (x int);');
      await expect(migrate(t6.pool, { dir })).rejects.toThrow(/Applied migrations were changed after they were applied: 014_projects\.up\.sql/);
      expect((await t6.pool.query(`SELECT to_regclass('never_created') AS r`)).rows[0].r).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t6.drop();
    }
  });

  it('060_provider_session_id: renames the column in sessions, transcript_files and pending_agent_meta without losing rows; down restores it', async () => {
    const t10 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m060-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (!f.startsWith('060_')) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await migrate(t10.pool, { dir });
      const q = (text: string, values: unknown[] = []) => t10.pool.query(text, values);
      const columnsOf = async () =>
        (await q(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('claude_session_id', 'provider_session_id') ORDER BY table_name`))
          .rows;
      const pid = '00000000-0000-4000-8000-000000000060';
      const uid = (await q(`INSERT INTO users(email) VALUES ('m060@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO runners(id,user_id,name,home_dir) VALUES ('m060',$1,'M','/home/m')`, [uid]);
      const sid = (await q(`INSERT INTO sessions(user_id,runner_id,claude_session_id,source,status) VALUES ($1,'m060',$2,'hub','closed') RETURNING id`, [uid, pid])).rows[0].id;
      await q(`INSERT INTO transcript_files(user_id,session_id,runner_id,claude_session_id,rel_path,rel_key,kind,generation) VALUES ($1,$2,'m060',$3,'a.jsonl','a.jsonl','main',0)`, [uid, sid, pid]);
      await q(`INSERT INTO pending_agent_meta(runner_id,claude_session_id,agent_id,meta) VALUES ('m060',$1,'a1','{}')`, [pid]);
      expect(await columnsOf()).toEqual([
        { table_name: 'pending_agent_meta', column_name: 'claude_session_id' },
        { table_name: 'sessions', column_name: 'claude_session_id' },
        { table_name: 'transcript_files', column_name: 'claude_session_id' },
      ]);
      const up060 = await readFile(`${MIGRATIONS_DIR}/060_provider_session_id.up.sql`, 'utf8');
      // a lock held by another transaction fails the migration in seconds instead of hanging the start
      const holder = await t10.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE');
        await expect(q(up060)).rejects.toThrow(/lock timeout/);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect((await columnsOf()).map(r => r.column_name)).toEqual(['claude_session_id', 'claude_session_id', 'claude_session_id']);
      await q(up060);
      expect(await columnsOf()).toEqual([
        { table_name: 'pending_agent_meta', column_name: 'provider_session_id' },
        { table_name: 'sessions', column_name: 'provider_session_id' },
        { table_name: 'transcript_files', column_name: 'provider_session_id' },
      ]);
      const names = (await q(`SELECT indexname FROM pg_indexes WHERE indexdef LIKE '%session_id%' AND tablename IN ('sessions', 'transcript_files') ORDER BY indexname`)).rows.map(r => r.indexname);
      expect(names).toContain('sessions_runner_id_provider_session_id_key');
      expect(names).toContain('transcript_files_provider_idx');
      expect(names.filter(n => n.includes('claude'))).toEqual([]);
      expect((await q(`SELECT provider_session_id FROM sessions`)).rows).toEqual([{ provider_session_id: pid }]);
      expect((await q(`SELECT provider_session_id FROM transcript_files`)).rows).toEqual([{ provider_session_id: pid }]);
      expect((await q(`SELECT provider_session_id FROM pending_agent_meta`)).rows).toEqual([{ provider_session_id: pid }]);
      await q(await readFile(`${MIGRATIONS_DIR}/060_provider_session_id.down.sql`, 'utf8'));
      expect((await columnsOf()).map(r => r.column_name)).toEqual(['claude_session_id', 'claude_session_id', 'claude_session_id']);
      expect((await q(`SELECT claude_session_id FROM sessions`)).rows).toEqual([{ claude_session_id: pid }]);
      expect((await q(`SELECT indexname FROM pg_indexes WHERE indexname IN ('sessions_runner_id_claude_session_id_key', 'transcript_files_claude_idx') ORDER BY indexname`)).rowCount).toBe(2);
      // the migrate() run applies it on the data left after down
      expect(await migrate(t10.pool)).toEqual(['060_provider_session_id']);
      expect((await q(`SELECT provider_session_id FROM sessions`)).rows).toEqual([{ provider_session_id: pid }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t10.drop();
    }
  });

  it('063_user_last_subscription: the choices of both providers are copied (a user with one choice, a user with none), the old columns stay; down writes the choices back; a repeated up is safe', async () => {
    const t13 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m063-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (!f.startsWith('063_') && !f.startsWith('064_')) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await migrate(t13.pool, { dir });
      const q = (text: string, values: unknown[] = []) => t13.pool.query(text, values);
      const user = async (n: string) => (await q(`INSERT INTO users(email) VALUES ($1) RETURNING id`, [`m063${n}@test.local`])).rows[0].id as string;
      const sub = async (uid: string, name: string, provider: string) =>
        (await q(`INSERT INTO subscriptions(user_id, name, token_enc, token_hint, position, provider) VALUES ($1, $2, '\\x00', '1234', 0, $3) RETURNING id`, [uid, name, provider])).rows[0]
          .id as string;
      const both = await user('a');
      const onlyOne = await user('b');
      const none = await user('c');
      const bothClaude = await sub(both, 'c', 'claude');
      const bothCodex = await sub(both, 'x', 'codex');
      const oneCodex = await sub(onlyOne, 'x', 'codex');
      await q(`UPDATE users SET last_subscription_id = $1, last_codex_subscription_id = $2 WHERE id = $3`, [bothClaude, bothCodex, both]);
      await q(`UPDATE users SET last_codex_subscription_id = $1 WHERE id = $2`, [oneCodex, onlyOne]);
      const exists = async () => (await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'user_last_subscription'`)).rowCount === 1;
      expect(await exists()).toBe(false);
      const up = await readFile(`${MIGRATIONS_DIR}/063_user_last_subscription.up.sql`, 'utf8');
      await q(up);
      const rows = async () => (await q(`SELECT user_id, provider, subscription_id FROM user_last_subscription ORDER BY user_id, provider`)).rows;
      const expected = [
        { user_id: both, provider: 'claude', subscription_id: bothClaude },
        { user_id: both, provider: 'codex', subscription_id: bothCodex },
        { user_id: onlyOne, provider: 'codex', subscription_id: oneCodex },
      ].sort((x, y) => (x.user_id === y.user_id ? x.provider.localeCompare(y.provider) : x.user_id.localeCompare(y.user_id)));
      expect(await rows()).toEqual(expected);
      expect((await rows()).some(r => r.user_id === none)).toBe(false);
      // the old columns are untouched
      expect((await q(`SELECT last_subscription_id, last_codex_subscription_id FROM users WHERE id = $1`, [both])).rows[0]).toEqual({
        last_subscription_id: bothClaude,
        last_codex_subscription_id: bothCodex,
      });
      // a repeated up changes nothing
      await q(up);
      expect(await rows()).toEqual(expected);
      // a subscription removed takes its row (the column was set to NULL)
      await q(`DELETE FROM subscriptions WHERE id = $1`, [oneCodex]);
      expect((await rows()).some(r => r.user_id === onlyOne)).toBe(false);
      // a choice made after the up, then down
      const laterClaude = await sub(none, 'l', 'claude');
      await q(`INSERT INTO user_last_subscription(user_id, provider, subscription_id) VALUES ($1, 'claude', $2)`, [none, laterClaude]);
      await q(`DELETE FROM user_last_subscription WHERE user_id = $1 AND provider = 'codex'`, [both]);
      await q(await readFile(`${MIGRATIONS_DIR}/063_user_last_subscription.down.sql`, 'utf8'));
      expect(await exists()).toBe(false);
      const cols = async (id: string) => (await q(`SELECT last_subscription_id, last_codex_subscription_id FROM users WHERE id = $1`, [id])).rows[0];
      expect(await cols(both)).toEqual({ last_subscription_id: bothClaude, last_codex_subscription_id: null });
      expect(await cols(none)).toEqual({ last_subscription_id: laterClaude, last_codex_subscription_id: null });
      expect(await cols(onlyOne)).toEqual({ last_subscription_id: null, last_codex_subscription_id: null });
      expect(await migrate(t13.pool)).toEqual(['063_user_last_subscription', '064_provider_without_check']);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t13.drop();
    }
  });

  it('064_provider_without_check: the CHECKs that list providers are dropped (a new value is stored), the other CHECKs stay; down puts the three back and clears rows the three do not know', async () => {
    const t14 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m064-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (!f.startsWith('064_')) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await migrate(t14.pool, { dir });
      const q = (text: string, values: unknown[] = []) => t14.pool.query(text, values);
      // the constraints that name providers, read from the schema
      const listing = async () =>
        (
          await q(
            `SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint WHERE contype = 'c' AND pg_get_constraintdef(oid) ~ '(claude|codex|qwen)' AND pg_get_constraintdef(oid) ~ 'provider' ORDER BY 1, 2`,
          )
        ).rows;
      expect(await listing()).toEqual([
        { tbl: 'sessions', conname: 'sessions_provider_check' },
        { tbl: 'subscriptions', conname: 'subscriptions_provider_check' },
        { tbl: 'user_preferences', conname: 'user_preferences_last_provider_check' },
      ]);
      const uid = (await q(`INSERT INTO users(email) VALUES ('m064@test.local') RETURNING id`)).rows[0].id as string;
      await expect(q(`INSERT INTO user_preferences(user_id, last_provider) VALUES ($1, 'newvendor')`, [uid])).rejects.toThrow(/last_provider_check/);
      await q(await readFile(`${MIGRATIONS_DIR}/064_provider_without_check.up.sql`, 'utf8'));
      expect(await listing()).toEqual([]);
      await q(`INSERT INTO user_preferences(user_id, last_provider) VALUES ($1, 'newvendor')`, [uid]);
      await q(`INSERT INTO subscriptions(user_id, name, token_enc, token_hint, position, provider) VALUES ($1, 's', '\\x00', '1234', 0, 'newvendor')`, [uid]);
      expect((await q(`SELECT last_provider FROM user_preferences WHERE user_id = $1`, [uid])).rows).toEqual([{ last_provider: 'newvendor' }]);
      // the other CHECKs are not touched (a column of another table that is not about providers)
      await expect(q(`UPDATE users SET provider = 'newvendor' WHERE id = $1`, [uid])).rejects.toThrow(/users_provider_check/);
      const down = await readFile(`${MIGRATIONS_DIR}/064_provider_without_check.down.sql`, 'utf8');
      // a provider of the new registry in the data: the down refuses with the counts and deletes nothing
      await expect(q(down)).rejects.toThrow(/064 down is not supported.*0 session\(s\), 1 subscription\(s\), 1 user preference row\(s\)/);
      expect((await q(`SELECT count(*)::int AS n FROM subscriptions`)).rows[0].n).toBe(1);
      expect((await q(`SELECT last_provider FROM user_preferences WHERE user_id = $1`, [uid])).rows).toEqual([{ last_provider: 'newvendor' }]);
      expect(await listing()).toEqual([]);
      await q(`DELETE FROM subscriptions`);
      await q(`UPDATE user_preferences SET last_provider = 'qwen' WHERE user_id = $1`, [uid]);
      await q(down);
      // subscriptions had no qwen before 056 and still have none
      expect((await listing()).map(r => r.conname)).toEqual(['sessions_provider_check', 'subscriptions_provider_check', 'user_preferences_last_provider_check']);
      expect((await q(`SELECT last_provider FROM user_preferences WHERE user_id = $1`, [uid])).rows).toEqual([{ last_provider: 'qwen' }]);
      await expect(q(`UPDATE user_preferences SET last_provider = 'newvendor' WHERE user_id = $1`, [uid])).rejects.toThrow(/last_provider_check/);
      await expect(q(`INSERT INTO subscriptions(user_id, name, token_enc, token_hint, position, provider) VALUES ($1, 's', '\\x00', '1234', 0, 'qwen')`, [uid])).rejects.toThrow(
        /subscriptions_provider_check/,
      );
      expect(await migrate(t14.pool)).toEqual(['064_provider_without_check']);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t14.drop();
    }
  });

  it('064_provider_without_check: a CHECK with a name the migration does not know is dropped too, and none that lists providers is left', async () => {
    const t16 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m064b-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (!f.startsWith('064_')) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await migrate(t16.pool, { dir });
      const q = (text: string, values: unknown[] = []) => t16.pool.query(text, values);
      await q(`ALTER TABLE sessions RENAME CONSTRAINT sessions_provider_check TO weird_sessions_check`);
      await q(`ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_provider_check`);
      await q(`ALTER TABLE subscriptions ADD CONSTRAINT subs_prov_old CHECK (provider IN ('claude', 'codex'))`);
      await q(`ALTER TABLE user_preferences ADD CONSTRAINT second_check CHECK (last_provider IS NULL OR last_provider IN ('claude', 'codex', 'qwen'))`);
      await q(await readFile(`${MIGRATIONS_DIR}/064_provider_without_check.up.sql`, 'utf8'));
      const left = await q(
        `SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid IN ('sessions'::regclass, 'subscriptions'::regclass, 'user_preferences'::regclass) AND pg_get_constraintdef(oid) ~ '(claude|codex|qwen)'`,
      );
      expect(left.rows).toEqual([]);
      const uid = (await q(`INSERT INTO users(email) VALUES ('m064b@test.local') RETURNING id`)).rows[0].id as string;
      await q(`INSERT INTO user_preferences(user_id, last_provider) VALUES ($1, 'newvendor')`, [uid]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t16.drop();
    }
  });

  it('065_session_mcp_disabled: a server name is kept once per session, a deleted session takes its rows; down drops the table', async () => {
    const t15 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m065-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (!f.startsWith('065_')) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await migrate(t15.pool, { dir });
      const q = (text: string, values: unknown[] = []) => t15.pool.query(text, values);
      const exists = async () => (await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'session_mcp_disabled'`)).rowCount === 1;
      expect(await exists()).toBe(false);
      await q(await readFile(`${MIGRATIONS_DIR}/065_session_mcp_disabled.up.sql`, 'utf8'));
      expect(await exists()).toBe(true);
      const uid = (await q(`INSERT INTO users(email) VALUES ('m065@test.local') RETURNING id`)).rows[0].id as string;
      await q(`INSERT INTO runners(id,user_id,name,home_dir) VALUES ('m065',$1,'M','/home/m')`, [uid]);
      const session = async (psid: string) =>
        (await q(`INSERT INTO sessions(user_id,runner_id,provider_session_id,source,status) VALUES ($1,'m065',$2,'hub','closed') RETURNING id`, [uid, psid])).rows[0].id as string;
      const a = await session('00000000-0000-4000-8000-0000000000a1');
      const b = await session('00000000-0000-4000-8000-0000000000b1');
      await q(`INSERT INTO session_mcp_disabled(session_id, server_name) VALUES ($1, 'git'), ($1, 'fs'), ($2, 'git')`, [a, b]);
      await expect(q(`INSERT INTO session_mcp_disabled(session_id, server_name) VALUES ($1, 'git')`, [a])).rejects.toThrow(/duplicate key/);
      await q(`DELETE FROM sessions WHERE id = $1`, [a]);
      expect((await q(`SELECT session_id, server_name FROM session_mcp_disabled`)).rows).toEqual([{ session_id: b, server_name: 'git' }]);
      await q(await readFile(`${MIGRATIONS_DIR}/065_session_mcp_disabled.down.sql`, 'utf8'));
      expect(await exists()).toBe(false);
      expect(await migrate(t15.pool)).toEqual(['065_session_mcp_disabled']);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t15.drop();
    }
  });

  it('062_utility_model: existing users get Claude and its model, rows are created for users without preferences, a later user has NULL; down drops the columns', async () => {
    const t12 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m062-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (!f.startsWith('062_')) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await migrate(t12.pool, { dir });
      const q = (text: string, values: unknown[] = []) => t12.pool.query(text, values);
      const withPrefs = (await q(`INSERT INTO users(email) VALUES ('m062a@test.local') RETURNING id`)).rows[0].id;
      const without = (await q(`INSERT INTO users(email) VALUES ('m062b@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO user_preferences(user_id, last_provider, idle_timeout_min) VALUES ($1, 'codex', 15)`, [withPrefs]);
      const hasColumn = async () => (await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'user_preferences' AND column_name = 'utility_provider'`)).rowCount === 1;
      expect(await hasColumn()).toBe(false);
      await q(await readFile(`${MIGRATIONS_DIR}/062_utility_model.up.sql`, 'utf8'));
      expect(await hasColumn()).toBe(true);
      const rows = (await q(`SELECT user_id, last_provider, idle_timeout_min, utility_provider, utility_model FROM user_preferences ORDER BY user_id`)).rows;
      expect(rows).toHaveLength(2);
      const byUser = (id: string) => rows.find(r => r.user_id === id);
      expect(byUser(withPrefs)).toMatchObject({ last_provider: 'codex', idle_timeout_min: 15, utility_provider: 'claude', utility_model: 'haiku' });
      expect(byUser(without)).toMatchObject({ last_provider: null, idle_timeout_min: null, utility_provider: 'claude', utility_model: 'haiku' });
      // a user created after the migration: no choice yet
      const later = (await q(`INSERT INTO users(email) VALUES ('m062c@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO user_preferences(user_id) VALUES ($1)`, [later]);
      expect((await q(`SELECT utility_provider, utility_model FROM user_preferences WHERE user_id = $1`, [later])).rows).toEqual([{ utility_provider: null, utility_model: null }]);
      await q(await readFile(`${MIGRATIONS_DIR}/062_utility_model.down.sql`, 'utf8'));
      expect(await hasColumn()).toBe(false);
      expect((await q(`SELECT count(*)::int AS n FROM user_preferences`)).rows[0].n).toBe(3);
      expect(await migrate(t12.pool)).toEqual(['062_utility_model']);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t12.drop();
    }
  });

  it('061_provider_registry: adds the nullable runners.provider_registry, keeps the rows; down drops it', async () => {
    const t11 = await createTestDb({ migrated: false });
    const dir = fileURLToPath(new URL(`../../../node_modules/.cache/agent-hub-m061-migrations-${process.pid}/`, import.meta.url));
    try {
      await mkdir(dir, { recursive: true });
      for (const f of await readdir(MIGRATIONS_DIR)) if (!f.startsWith('061_')) await copyFile(`${MIGRATIONS_DIR}/${f}`, `${dir}/${f}`);
      await migrate(t11.pool, { dir });
      const q = (text: string, values: unknown[] = []) => t11.pool.query(text, values);
      const uid = (await q(`INSERT INTO users(email) VALUES ('m061@test.local') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO runners(id,user_id,name,home_dir) VALUES ('m061',$1,'M','/home/m')`, [uid]);
      const hasColumn = async () => (await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'runners' AND column_name = 'provider_registry'`)).rowCount === 1;
      expect(await hasColumn()).toBe(false);
      await q(await readFile(`${MIGRATIONS_DIR}/061_provider_registry.up.sql`, 'utf8'));
      expect(await hasColumn()).toBe(true);
      expect((await q(`SELECT name, provider_registry FROM runners WHERE id = 'm061'`)).rows).toEqual([{ name: 'M', provider_registry: null }]);
      await q(`UPDATE runners SET provider_registry = $1 WHERE id = 'm061'`, [JSON.stringify([{ id: 'codex' }])]);
      expect((await q(`SELECT provider_registry FROM runners WHERE id = 'm061'`)).rows).toEqual([{ provider_registry: [{ id: 'codex' }] }]);
      await q(await readFile(`${MIGRATIONS_DIR}/061_provider_registry.down.sql`, 'utf8'));
      expect(await hasColumn()).toBe(false);
      expect((await q(`SELECT name FROM runners WHERE id = 'm061'`)).rows).toEqual([{ name: 'M' }]);
      expect(await migrate(t11.pool)).toEqual(['061_provider_registry']);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t11.drop();
    }
  });

  it('serialize concurrent runs under the advisory lock', async () => {
    const t2 = await createTestDb({ migrated: false });
    try {
      const results = await Promise.all([migrate(t2.pool), migrate(t2.pool), migrate(t2.pool)]);
      expect(results.flat().filter(v => v === '001_init')).toHaveLength(1);
    } finally {
      await t2.drop();
    }
  });

  it('033_subscription_name_per_provider: the same name in Claude and Codex, not twice in one provider', async () => {
    const t7 = await createTestDb({ migrated: false });
    const q = (s: string, p: unknown[] = []) => t7.pool.query(s, p);
    try {
      await migrate(t7.pool);
      const uid = (await q(`INSERT INTO users (email) VALUES ('n@x.y') RETURNING id`)).rows[0].id as string;
      const sub = (name: string, provider: string) =>
        q(`INSERT INTO subscriptions (user_id, name, provider, token_enc, token_hint, position) VALUES ($1, $2, $3, decode('00', 'hex'), 'abcd', 0)`, [uid, name, provider]);
      await sub('alice', 'claude');
      await sub('alice', 'codex');
      await expect(sub('ALICE', 'codex')).rejects.toThrow(/subscriptions_active_name/);
      await expect(sub('Alice', 'claude')).rejects.toThrow(/subscriptions_active_name/);
    } finally {
      await t7.drop();
    }
  });

  it('032/033 down refuse on data they would break (provider-parity R7), roll back without it', async () => {
    const t8 = await createTestDb({ migrated: true });
    const q = (s: string, p: unknown[] = []) => t8.pool.query(s, p);
    try {
      const down032 = await readFile(`${MIGRATIONS_DIR}/032_subscription_provider.down.sql`, 'utf8');
      const down033 = await readFile(`${MIGRATIONS_DIR}/033_subscription_name_per_provider.down.sql`, 'utf8');
      const uid = (await q(`INSERT INTO users (email) VALUES ('r7@x.y') RETURNING id`)).rows[0].id as string;
      const sub = (name: string, provider: string) =>
        q(`INSERT INTO subscriptions (user_id, name, provider, token_enc, token_hint, position) VALUES ($1, $2, $3, decode('00', 'hex'), 'abcd', 0) RETURNING id`, [uid, name, provider]);
      await sub('main', 'claude');
      const codex = (await sub('main', 'codex')).rows[0].id as string;
      await expect(q(down033)).rejects.toThrow(/033 down is not supported/);
      await q(`UPDATE subscriptions SET name = 'codex main' WHERE id = $1`, [codex]);
      await q(down033);
      await expect(q(down032)).rejects.toThrow(/032 down is not supported/);
      expect((await q(`SELECT count(*)::int AS n FROM subscriptions WHERE provider = 'codex'`)).rows[0].n).toBe(1);
      await q(`DELETE FROM subscriptions WHERE id = $1`, [codex]);
      await q(down032);
      expect((await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'subscriptions' AND column_name = 'provider'`)).rowCount).toBe(0);
    } finally {
      await t8.drop();
    }
  });

  it('022_subscriptions: up → down → up; unique active name; ON DELETE SET NULL of the last choice and of sessions', async () => {
    const t6 = await createTestDb({ migrated: false });
    const q = (s: string, p: unknown[] = []) => t6.pool.query(s, p);
    try {
      await migrate(t6.pool);
      const down = await readFile(`${MIGRATIONS_DIR}/022_subscriptions.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/022_subscriptions.up.sql`, 'utf8');
      // 063, 052, 033, 032 and 026 depend on subscriptions: rolled back first, as a real rollback would
      await q(await readFile(`${MIGRATIONS_DIR}/063_user_last_subscription.down.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/052_codex_subscription_logins.down.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/033_subscription_name_per_provider.down.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/032_subscription_provider.down.sql`, 'utf8'));
      await q(await readFile(`${MIGRATIONS_DIR}/026_subscription_limits.down.sql`, 'utf8'));
      await q(down);
      expect((await q(`SELECT 1 FROM information_schema.tables WHERE table_name IN ('subscriptions', 'session_turns')`)).rowCount).toBe(0);
      expect((await q(`SELECT 1 FROM information_schema.columns WHERE column_name IN ('last_subscription_id', 'subscription_id')`)).rowCount).toBe(0);
      await q(up);
      const uid = (await q(`INSERT INTO users (email) VALUES ('s@x.y') RETURNING id`)).rows[0].id as string;
      const sub = async (name: string, retired = false) =>
        (
          await q(`INSERT INTO subscriptions (user_id, name, token_enc, token_hint, position, retired_at) VALUES ($1, $2, decode('00', 'hex'), 'abcd', 0, $3::timestamptz) RETURNING id`, [
            uid,
            name,
            retired ? new Date() : null,
          ])
        ).rows[0].id as string;
      const a = await sub('Max личная');
      // the same name among active ones, case-insensitive → unique violation; a retired one with that name is allowed
      await expect(sub('max ЛИЧНАЯ')).rejects.toThrow(/subscriptions_active_name/);
      await sub('Max личная', true);
      await expect(sub('')).rejects.toThrow(/check/);
      await expect(sub('x'.repeat(61))).rejects.toThrow(/check/);
      await q(`INSERT INTO runners (id, user_id, name) VALUES ('hp', $1, 'HP')`, [uid]);
      const sid = (
        await q(`INSERT INTO sessions (user_id, runner_id, provider_session_id, source, status, subscription_id) VALUES ($1, 'hp', gen_random_uuid(), 'hub', 'waiting', $2) RETURNING id`, [uid, a])
      ).rows[0].id as string;
      await q(`UPDATE users SET last_subscription_id = $1 WHERE id = $2`, [a, uid]);
      await q(`INSERT INTO session_turns (user_id, session_id, runner_id, subscription_id, ended_at, is_error, failure) VALUES ($1, $2, 'hp', $3, now(), true, 'subscription_limit')`, [uid, sid, a]);
      await expect(q(`INSERT INTO session_turns (user_id, session_id, runner_id, ended_at, is_error, failure) VALUES ($1, $2, 'hp', now(), true, 'other')`, [uid, sid])).rejects.toThrow(/check/);
      await q(`DELETE FROM subscriptions WHERE id = $1`, [a]);
      expect((await q(`SELECT last_subscription_id FROM users WHERE id = $1`, [uid])).rows[0].last_subscription_id).toBeNull();
      expect((await q(`SELECT subscription_id FROM sessions WHERE id = $1`, [sid])).rows[0].subscription_id).toBeNull();
      expect((await q(`SELECT subscription_id, failure FROM session_turns`)).rows).toEqual([{ subscription_id: null, failure: 'subscription_limit' }]);
    } finally {
      await t6.drop();
    }
  });

  it('026_subscription_limits (review A6): a row belongs to the owner of its subscription (composite FK); down drops the key, up again', async () => {
    const t7 = await createTestDb({ migrated: false });
    const q = (s: string, p: unknown[] = []) => t7.pool.query(s, p);
    const has = async (table: string, constraint: string) => (await q(`SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`, [constraint, table])).rowCount;
    try {
      await migrate(t7.pool);
      const down = await readFile(`${MIGRATIONS_DIR}/026_subscription_limits.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/026_subscription_limits.up.sql`, 'utf8');
      await q(down);
      expect((await q(`SELECT 1 FROM information_schema.tables WHERE table_name = 'subscription_limits'`)).rowCount).toBe(0);
      expect(await has('subscriptions', 'subscriptions_id_user_key')).toBe(0);
      await q(up);
      expect(await has('subscriptions', 'subscriptions_id_user_key')).toBe(1);
      expect(await has('subscription_limits', 'subscription_limits_owner_fkey')).toBe(1);
      const user = async (email: string) => (await q(`INSERT INTO users (email) VALUES ($1) RETURNING id`, [email])).rows[0].id as string;
      const a = await user('a@x.y');
      const b = await user('b@x.y');
      const sub = (await q(`INSERT INTO subscriptions (user_id, name, token_enc, token_hint, position) VALUES ($1, 'Max', decode('00', 'hex'), 'abcd', 0) RETURNING id, token_updated_at`, [a]))
        .rows[0] as { id: string; token_updated_at: Date };
      // another user's id with A's subscription → FK violation
      await expect(q(`INSERT INTO subscription_limits (subscription_id, user_id, token_at) VALUES ($1, $2, now())`, [sub.id, b])).rejects.toThrow(/subscription_limits_owner_fkey/);
      await q(`INSERT INTO subscription_limits (subscription_id, user_id, token_at) VALUES ($1, $2, $3)`, [sub.id, a, sub.token_updated_at]);
      await q(`DELETE FROM subscriptions WHERE id = $1`, [sub.id]);
      expect((await q(`SELECT count(*)::int AS n FROM subscription_limits`)).rows[0].n).toBe(0);
      // down again leaves the schema as after 025, up again applies cleanly
      await q(down);
      await q(up);
    } finally {
      await t7.drop();
    }
  });

  it('enforce runner kind and id format', async () => {
    const u = await t.pool.query<{ id: string }>(`INSERT INTO users (email) VALUES ('a@b.c') RETURNING id`);
    const uid = u.rows[0]!.id;
    await expect(t.pool.query(`INSERT INTO runners (id, user_id, name, kind) VALUES ('x1', $1, 'X1', 'vm')`, [uid])).rejects.toThrow(/check/);
    await expect(t.pool.query(`INSERT INTO runners (id, user_id, name) VALUES ('Bad Id', $1, 'X')`, [uid])).rejects.toThrow(/check/);
    await t.pool.query(`INSERT INTO runners (id, user_id, name) VALUES ('hp', $1, 'HP')`, [uid]);
  });

  // Change multi-user, task 1.1 (design M1).
  it('023_multi_user: up → down → up on a single-user database; hostname unique per owner, names unique per owner', async () => {
    const t6 = await createTestDb({ migrated: false });
    const q = (text: string, values: unknown[] = []) => t6.pool.query(text, values);
    try {
      await migrate(t6.pool);
      // A production-like copy before 023: down, then data of the single-user era, then up again.
      await q(await readFile(`${MIGRATIONS_DIR}/023_multi_user.down.sql`, 'utf8'));
      const ivan = (await q(`INSERT INTO users (email) VALUES ('alice@example.com') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO runners (id, user_id, name, hostname) VALUES ('hp', $1, 'HP', 'HP-Elitebook'), ('vm', $1, 'VM', 'ip-10-0-0-3')`, [ivan]);
      await q(`DELETE FROM schema_migrations WHERE version = '023_multi_user'`);
      expect(await migrate(t6.pool)).toEqual(['023_multi_user']);
      const u = (await q(`SELECT role, provider, status, subject FROM users`)).rows[0];
      expect(u).toEqual({ role: 'user', provider: 'google', status: 'active', subject: null });
      expect((await q(`SELECT id, state, token_hash_next FROM runners ORDER BY id`)).rows).toEqual([
        { id: 'hp', state: 'active', token_hash_next: null },
        { id: 'vm', state: 'active', token_hash_next: null },
      ]);
      // Scenario «Одинаковый каталог у двух пользователей»: the same hostname at two owners is allowed …
      const bob = (await q(`INSERT INTO users (email, provider) VALUES ('bob@example.com', 'google') RETURNING id`)).rows[0].id;
      await q(`INSERT INTO runners (id, user_id, name, hostname) VALUES ('r-aaaaaaaaaa', $1, 'HP', 'HP-Elitebook')`, [bob]);
      // … a second runner of one owner with the same hostname or the same name is not
      await expect(q(`INSERT INTO runners (id, user_id, name, hostname) VALUES ('r-bbbbbbbbbb', $1, 'Other', 'HP-Elitebook')`, [ivan])).rejects.toThrow(/runners_user_hostname_key/);
      await expect(q(`INSERT INTO runners (id, user_id, name) VALUES ('r-cccccccccc', $1, 'HP')`, [ivan])).rejects.toThrow(/runners_user_name_key/);
      await expect(q(`UPDATE users SET role = 'owner'`)).rejects.toThrow(/users_role_check/);
      // down fails while two owners share a hostname (documented); after removing one it restores the 001 schema
      await q(`DELETE FROM runners WHERE id = 'r-aaaaaaaaaa'`);
      await q(await readFile(`${MIGRATIONS_DIR}/023_multi_user.down.sql`, 'utf8'));
      await expect(q(`INSERT INTO runners (id, user_id, name, hostname) VALUES ('r-dddddddddd', $1, 'X', 'HP-Elitebook')`, [bob])).rejects.toThrow(/runners_hostname_key/);
      await q(await readFile(`${MIGRATIONS_DIR}/023_multi_user.up.sql`, 'utf8'));
      expect(Number((await q(`SELECT count(*) AS n FROM runners`)).rows[0].n)).toBe(2);
    } finally {
      await t6.drop();
    }
  });
  // subscription-limits task 3.1 (design L4).
  it('026_subscription_limits: up → down → up; down leaves the schema of 025; cascade on the subscription and the user', async () => {
    const t7 = await createTestDb({ migrated: false });
    const q = (s: string, p: unknown[] = []) => t7.pool.query(s, p);
    const schema = async () => (await q(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name`)).rows;
    try {
      await migrate(t7.pool);
      const withLimits = await schema();
      const down = await readFile(`${MIGRATIONS_DIR}/026_subscription_limits.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/026_subscription_limits.up.sql`, 'utf8');
      await q(down);
      const after = await schema();
      expect(after).toEqual(withLimits.filter(r => r.table_name !== 'subscription_limits'));
      expect((await q(`SELECT 1 FROM pg_indexes WHERE indexname = 'subscription_limits_user'`)).rowCount).toBe(0);
      await q(up);
      expect(await schema()).toEqual(withLimits);
      const uid = (await q(`INSERT INTO users (email) VALUES ('l@x.y') RETURNING id`)).rows[0].id as string;
      const sub = async (name: string) =>
        (await q(`INSERT INTO subscriptions (user_id, name, token_enc, token_hint, position) VALUES ($1, $2, decode('00', 'hex'), 'abcd', 0) RETURNING id`, [uid, name])).rows[0].id as string;
      const a = await sub('A');
      const b = await sub('B');
      await q(
        `INSERT INTO subscription_limits (subscription_id, user_id, token_at, windows, probe_outcome) VALUES ($1, $2, now(), '[{"type":"five_hour","utilization":92}]', 'ok'), ($3, $2, now(), '[]', NULL)`,
        [a, uid, b],
      );
      const row = (await q(`SELECT windows, probe_failures, last_ok_at FROM subscription_limits WHERE subscription_id = $1`, [a])).rows[0];
      expect(row).toEqual({ windows: [{ type: 'five_hour', utilization: 92 }], probe_failures: 0, last_ok_at: null });
      await expect(q(`UPDATE subscription_limits SET probe_outcome = 'maybe'`)).rejects.toThrow(/check/);
      await expect(q(`UPDATE subscription_limits SET probe_error = $1`, ['x'.repeat(201)])).rejects.toThrow(/check/);
      await expect(q(`INSERT INTO subscription_limits (subscription_id, user_id, token_at) VALUES ($1, $2, now())`, [a, uid])).rejects.toThrow(/subscription_limits_pkey/);
      await q(`DELETE FROM subscriptions WHERE id = $1`, [a]);
      expect(Number((await q(`SELECT count(*) AS n FROM subscription_limits`)).rows[0].n)).toBe(1);
      await q(`DELETE FROM subscriptions WHERE id = $1`, [b]);
      await q(`DELETE FROM users WHERE id = $1`, [uid]);
      expect(Number((await q(`SELECT count(*) AS n FROM subscription_limits`)).rows[0].n)).toBe(0);
    } finally {
      await t7.drop();
    }
  });
  // mcp-management task 3.1 (design M6).
  it('027_mcp_status: up → down → up; down leaves the schema of 026; defaults and jsonb', async () => {
    const t8 = await createTestDb({ migrated: false });
    const q = (s: string, p: unknown[] = []) => t8.pool.query(s, p);
    const schema = async () =>
      (await q(`SELECT table_name, column_name, data_type, column_default, is_nullable FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, column_name`)).rows;
    try {
      await migrate(t8.pool);
      const withMcp = await schema();
      const of027 = (r: Record<string, unknown>) =>
        String(r.column_name).startsWith('mcp_') && r.column_name !== 'mcp_project_root' && !String(r.column_name).startsWith('mcp_import') && r.column_name !== 'mcp_gateway_limits';
      const added = withMcp.filter(of027);
      expect(added.map(r => `${r.table_name}.${r.column_name}:${r.data_type}`)).toEqual([
        'runners.mcp_observed_at:timestamp with time zone',
        'runners.mcp_probe_at:timestamp with time zone',
        'runners.mcp_servers:jsonb',
        'sessions.mcp_observed_at:timestamp with time zone',
        'sessions.mcp_problems:smallint',
        'sessions.mcp_servers:jsonb',
      ]);
      const down = await readFile(`${MIGRATIONS_DIR}/027_mcp_status.down.sql`, 'utf8');
      const up = await readFile(`${MIGRATIONS_DIR}/027_mcp_status.up.sql`, 'utf8');
      await q(down);
      expect(await schema()).toEqual(withMcp.filter(r => !of027(r)));
      await q(up);
      expect(await schema()).toEqual(withMcp);
      const uid = (await q(`INSERT INTO users (email) VALUES ('m@x.y') RETURNING id`)).rows[0].id as string;
      await q(`INSERT INTO runners (id, user_id, name) VALUES ('mcp-r', $1, 'R')`, [uid]);
      const sid = (await q(`INSERT INTO sessions (user_id, runner_id, provider_session_id, source, status) VALUES ($1, 'mcp-r', gen_random_uuid(), 'hub', 'waiting') RETURNING id`, [uid])).rows[0]
        .id as string;
      expect((await q(`SELECT mcp_servers, mcp_observed_at, mcp_problems FROM sessions WHERE id = $1`, [sid])).rows[0]).toEqual({ mcp_servers: null, mcp_observed_at: null, mcp_problems: 0 });
      await q(`UPDATE sessions SET mcp_servers = $2, mcp_problems = 1, mcp_observed_at = now() WHERE id = $1`, [
        sid,
        JSON.stringify([{ name: 'n', status: 'failed', transport: 'stdio', toolCount: 0 }]),
      ]);
      expect((await q(`SELECT mcp_servers->0->>'status' AS st FROM sessions WHERE id = $1`, [sid])).rows[0].st).toBe('failed');
    } finally {
      await t8.drop();
    }
  });
  // mcp-management QA fix 3: the project of a disable.
  it('028_mcp_project_root: up → down → up; a nullable text column of sessions', async () => {
    const t9 = await createTestDb({ migrated: false });
    const q = (s: string) => t9.pool.query(s);
    const col = async () => (await q(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'sessions' AND column_name = 'mcp_project_root'`)).rows;
    try {
      await migrate(t9.pool);
      expect(await col()).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);
      await q(await readFile(`${MIGRATIONS_DIR}/028_mcp_project_root.down.sql`, 'utf8'));
      expect(await col()).toEqual([]);
      await q(await readFile(`${MIGRATIONS_DIR}/028_mcp_project_root.up.sql`, 'utf8'));
      expect(await col()).toHaveLength(1);
    } finally {
      await t9.drop();
    }
  });
});

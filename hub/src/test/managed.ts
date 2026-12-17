// A test hub with managed machines (change compute-providers): one sign-in provider open to any address (users of the tests sign in by their address),
// the encryption key, the built-in `process` provider running the scripted agent of `managed/fixtures/fake-agent.mjs` with its home folders in a
// temporary data folder. Integration tests of the managed machines start from here.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LightMyRequestResponse } from 'fastify';
import type { ManagedPoolView, RunnerView } from '@agent-hub/shared';
import { vi } from 'vitest';
import { ALLOWED_EMAIL, PUBLIC_URL, startTestHub, waitFor, type TestHub } from './harness.js';

// a machine of the `process` provider is a node process: a start under a loaded full run takes seconds, several starts in one test more than 20 s
vi.setConfig({ testTimeout: 60_000 });

export const FAKE_AGENT = fileURLToPath(new URL('../managed/fixtures/fake-agent.mjs', import.meta.url));
export const TEST_KEY = Buffer.alloc(32, 7).toString('base64');

export interface ManagedTestHub extends TestHub {
  /** The data folder of the hub (HUB_DATA_DIR): the home folders of the machines are `<dataDir>/managed/<machineId>`. */
  dataDir: string;
  /** The cookie of the administrator (the bootstrap address). */
  admin: string;
  api(cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<LightMyRequestResponse>;
  /** Signs a user in by address (with the groups of the sign-in) and returns the cookie. */
  loginAs(email: string, groups?: string[]): Promise<string>;
  userId(email: string): Promise<string>;
  /** Creates a pool of the `process` provider (administrator). */
  createPool(body?: Record<string, unknown>): Promise<ManagedPoolView>;
  /** The managed runner of the user on the pool (`GET /api/runners`). */
  machineOf(cookie: string, poolId?: string): Promise<RunnerView>;
  home(runnerId: string): string;
  /** Steers the scripted agent of a machine (`sleep`: refuse|silent, `clone-fail`: the reason). */
  control(runnerId: string, name: string, value: string | null): void;
  /** Waits for the phase of a machine in the base. */
  phase(runnerId: string, phase: string, timeoutMs?: number): Promise<void>;
}

export async function startManagedHub(opts: Parameters<typeof startTestHub>[0] = {}): Promise<ManagedTestHub> {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-hub-managed-test-'));
  const t = await startTestHub({
    single: true,
    ...opts,
    env: { SIGNUP_MODE: 'open', SUBSCRIPTION_TOKEN_KEY: TEST_KEY, HUB_DATA_DIR: dataDir, ...opts.env },
    managed: { processAgentPath: FAKE_AGENT, startTimeoutMs: 15_000, ...opts.managed },
  });
  const admin = await t.login({ email: ALLOWED_EMAIL });
  const api: ManagedTestHub['api'] = (cookie, method, url, payload) =>
    t.hub.app.inject({ method, url, cookies: { ah_session: cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const home = (runnerId: string) => join(dataDir, 'managed', runnerId);
  const close = t.close;
  return {
    ...t,
    dataDir,
    admin,
    api,
    async loginAs(email, groups) {
      return t.login({ email, ...(groups ? { groups } : {}) });
    },
    async userId(email) {
      const r = await t.tdb.db.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow();
      return r.id;
    },
    async createPool(body = {}) {
      // the agents connect to the address the test hub listens on
      const res = await api(admin, 'POST', '/api/managed/pools', { name: 'Team machines', providerId: 'process', hubUrl: t.httpBase, ...body });
      if (res.statusCode !== 201) throw new Error(`pool not created: ${res.statusCode} ${res.body}`);
      return res.json() as ManagedPoolView;
    },
    async machineOf(cookie, poolId) {
      const res = await api(cookie, 'GET', '/api/runners');
      const runners = (res.json() as { runners: RunnerView[] }).runners;
      const m = runners.find(r => r.kind === 'managed' && (!poolId || r.managed?.poolId === poolId));
      if (!m) throw new Error(`no managed machine: ${res.body}`);
      return m;
    },
    home,
    control(runnerId, name, value) {
      const dir = join(home(runnerId), '.fake-agent');
      mkdirSync(dir, { recursive: true });
      if (value === null) rmSync(join(dir, name), { force: true });
      else writeFileSync(join(dir, name), value);
    },
    async phase(runnerId, phase, timeoutMs = 15_000) {
      await waitFor(async () => {
        const m = await t.tdb.db.selectFrom('managed_machines').select('phase').where('runner_id', '=', runnerId).executeTakeFirst();
        return m?.phase === phase;
      }, timeoutMs);
    },
    async close() {
      await close();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

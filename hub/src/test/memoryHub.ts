// The hub as a process of its own for the memory test (memory.int.test.ts, managed-machines-polish D9): built the way the
// harness builds it, with the object store in a folder (FileStore), on a database the test prepared. The test bundles this
// file and runs it with node, so the memory of the hub is measured apart from the test and the simulated agents.
// stdout: `{"ready":<port>}` once listening; then one JSON line per command read from stdin:
// `{"restore":{"runnerId","sessionId"}}` → `{"restore":{url,sha256,lines}}` (the link of D3 «Восстановление»).
// The log of the hub (pino, info) goes to stderr.
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../config.js';
import { createDb, createPool } from '../db/db.js';
import { createOidcClient } from '../auth/oidc.js';
import { buildHub } from '../app.js';
import { findSessionByProviderSessionId } from '../sessions/repo.js';
import { FileStore } from './fileStore.js';

async function main(): Promise<void> {
  const env = process.env;
  const config = loadConfig({
    NODE_ENV: 'test',
    PUBLIC_URL: 'https://agents.test.example',
    DATABASE_URL: env.DATABASE_URL!,
    COOKIE_SECRET: 'test-cookie-secret-0123456789abcdef0123',
    OIDC_GOOGLE_CLIENT_ID: 'x',
    OIDC_GOOGLE_CLIENT_SECRET: 'y',
    OIDC_ALLOWED_EMAILS: 'alice@example.com',
    WEB_DIST_DIR: '/nonexistent-web-dist',
    AGENT_DIST_DIR: '/nonexistent-agent-release',
    INSTALLERS_DIR: '/nonexistent-installers',
    PROJECT_CLASSIFIER_ENABLED: 'false',
    LOG_LEVEL: 'info',
  });
  const pool = createPool(config.DATABASE_URL);
  const db = createDb(pool);
  const hub = await buildHub({
    config,
    db,
    oidc: createOidcClient({ issuer: config.OIDC_GOOGLE_ISSUER, clientId: 'x', clientSecret: 'y' }),
    store: new FileStore(env.MEM_STORE_DIR!),
    sessions: { idleCheckMs: 0 },
    mcp: { sweepMs: 0 },
    limitsProbe: { tickMs: 0, jitterMs: 0 },
    managed: { tickMs: 0, reconcileMs: 0, lifecycleMs: 0 },
    ops: { diskCheckMs: 0 },
    projects: { debounceMs: 0 },
    logger: { level: 'info', stream: process.stderr },
  });
  await hub.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (hub.app.server.address() as AddressInfo).port;
  process.stdout.write(`${JSON.stringify({ ready: port })}\n`);
  const rl = createInterface({ input: process.stdin });
  rl.on('line', line => {
    void (async () => {
      const cmd = JSON.parse(line) as { restore?: { runnerId: string; sessionId: string } };
      if (!cmd.restore) return;
      const rep = hub.sessions.replication!;
      const s = await findSessionByProviderSessionId(db, cmd.restore.runnerId, cmd.restore.sessionId);
      if (!s) throw new Error('no such session');
      const file = await rep.mainFile(s);
      if (!file) throw new Error('no main transcript');
      const r = await rep.prepareRestore(s, file);
      process.stdout.write(`${JSON.stringify({ restore: r })}\n`);
    })().catch((err: unknown) => process.stdout.write(`${JSON.stringify({ error: (err as Error).message })}\n`));
  });
  rl.on('close', () => {
    void hub.close().then(() => pool.end().catch(() => undefined));
  });
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

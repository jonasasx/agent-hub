// compute-providers 14.3 (spec repository-neutrality «Build without provider modules»): a hub with NODE_ENV=production, without MANAGED_PROVIDER_MODULES
// and without MANAGED_PROCESS_PROVIDER offers no provider and no pool; machines and sessions behave as before.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestHub, type TestHub } from '../test/harness.js';

describe('production without provider modules (integration)', () => {
  let t: TestHub;
  let admin: string;

  beforeAll(async () => {
    t = await startTestHub({ env: { NODE_ENV: 'production' } });
    admin = await t.login();
  });
  afterAll(async () => {
    await t.close();
  });

  const get = (url: string) => t.hub.app.inject({ method: 'GET', url, cookies: { ah_session: admin } });

  it('no provider is offered, no pool exists, the list of machines has no managed row', async () => {
    expect(t.config.managedProcessProvider).toBe(false);
    expect(t.hub.processProvider).toBeNull();
    expect((await get('/api/managed/providers')).json()).toEqual({ providers: [] });
    expect((await get('/api/managed/pools')).json()).toEqual({ pools: [] });
    await t.addRunner('hp');
    const runners = (await get('/api/runners')).json().runners as Array<{ kind: string }>;
    expect(runners.map(r => r.kind)).toEqual(['machine']);
  });

  it('a module that does not load leaves the hub running without it', async () => {
    const other = await startTestHub({ env: { NODE_ENV: 'production', MANAGED_PROVIDER_MODULES: '/nonexistent/provider.mjs' } });
    try {
      const cookie = await other.login();
      const res = await other.hub.app.inject({ method: 'GET', url: '/api/managed/providers', cookies: { ah_session: cookie } });
      expect(res.json()).toEqual({ providers: [] });
    } finally {
      await other.close();
    }
  });
});

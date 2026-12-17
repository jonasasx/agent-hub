// managed-machines-polish 8.1 (D5): a managed machine whose agent never connected shows the providers of the build the hub will start — by the descriptors at the
// protocol of the hub, without a provider whose sign-in is an endpoint of the machine; once the agent said hello, its own registry. Requirement: Управляемая
// машина не устаревает
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, PROVIDERS, legacyCapabilities, providerDescriptor, providerHas } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';

describe('the view of a managed machine before and after its first hello (integration)', () => {
  let t: ManagedTestHub;

  beforeAll(async () => {
    t = await startManagedHub();
  });
  afterAll(async () => {
    await t.close();
  });

  it('phase absent: the expected providers with their capabilities, no endpoint provider; after hello: the records of the agent', async () => {
    const reported = PROVIDERS.map(id => ({ id, version: '9.9.9', login: 'ok', models: [{ value: 'm1', displayName: 'M1' }], capabilities: {} }));
    const pool = await t.createPool({ agentEnv: [{ name: 'FAKE_AGENT_PROVIDERS', secret: false, value: JSON.stringify(reported) }] });
    const cookie = await t.loginAs('expected@example.com');
    const before = await t.machineOf(cookie, pool.id);
    expect(before.managed?.phase).toBe('absent');
    expect(before.outdated).toBe(false);
    const expected = PROVIDERS.filter(id => providerDescriptor(id).login !== 'endpoint');
    expect(before.providerRegistry?.map(e => e.id)).toEqual(expected);
    for (const e of before.providerRegistry ?? []) {
      expect(e).toEqual({ id: e.id, version: null, login: 'unknown', capabilities: legacyCapabilities(e.id, PROTOCOL_VERSION) });
      expect(e.capabilities.subscriptions === true).toBe(providerHas(e.id, 'subscriptions'));
    }
    // at least one provider with subscriptions is offered before the machine exists (the draft shows the field «Подписка»)
    expect(before.providerRegistry?.some(e => e.capabilities.subscriptions)).toBe(true);
    expect(PROVIDERS.filter(id => !expected.includes(id)).every(id => !before.providerRegistry?.some(e => e.id === id))).toBe(true);

    t.hub.managed.kick(await t.userId('expected@example.com'), before.id);
    await t.phase(before.id, 'running');
    await waitFor(() => t.hub.agents.isOnline(before.id));
    const after = await waitFor(async () => {
      const m = await t.machineOf(cookie, pool.id);
      return m.providerRegistry?.every(e => e.version === '9.9.9') ? m : null;
    });
    expect(after.providerRegistry?.map(e => e.id)).toEqual([...PROVIDERS]);
    expect(after.providerRegistry?.every(e => e.login === 'ok')).toBe(true);
  });
});

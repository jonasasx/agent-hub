import { describe, expect, it } from 'vitest';
import {
  CODEX_SUBSCRIPTIONS_PROTOCOL,
  BACKGROUND_COMMAND_PROTOCOL,
  CONTEXT_PROTOCOL,
  EFFORT_PROTOCOL,
  LIMITS_PROTOCOL,
  MANAGED_PROTOCOL,
  TERMINAL_REATTACH_PROTOCOL,
  MCP_PROTOCOL,
  MCP_REGISTRY_PROTOCOL,
  PROVIDERS_PROTOCOL,
  QWEN_PROTOCOL,
  SUBSCRIPTIONS_PROTOCOL,
} from './protocol.js';
import {
  PROVIDERS,
  PROVIDER_DESCRIPTORS,
  PROVIDER_LABELS,
  SESSION_SETTINGS_PROVIDERS,
  SUBSCRIPTION_PROVIDERS,
  agentPredates,
  agentSupports,
  deviceLoginProviderSchema,
  expectedProviders,
  effectiveCapabilities,
  extraProviderSchema,
  legacyCapabilities,
  providerDescriptor,
  providerHas,
  providerLaunchBlock,
  providerSchema,
  reportedCapabilitiesSchema,
} from './providers.js';

describe('provider registry', () => {
  it('has one descriptor per provider with the same id and a label', () => {
    expect(Object.keys(PROVIDER_DESCRIPTORS).sort()).toEqual([...PROVIDERS].sort());
    for (const id of PROVIDERS) {
      const d = providerDescriptor(id);
      expect(d.id).toBe(id);
      expect(d.label.length).toBeGreaterThan(0);
      expect(['machine-login', 'device-code', 'endpoint']).toContain(d.login);
    }
  });

  it('describes the target capabilities of every provider', () => {
    expect(providerDescriptor('claude')).toMatchObject({
      login: 'machine-login',
      capabilities: { effort: true, contextUsage: 'breakdown', mcpRegistry: true, mcpActions: 'live', utilityTurn: true, limits: 'probe-turn', subscriptions: true },
    });
    expect(providerDescriptor('codex')).toMatchObject({
      login: 'device-code',
      capabilities: { effort: true, contextUsage: 'summary', mcpRegistry: true, mcpActions: 'restart', utilityTurn: true, limits: 'account-read', subscriptions: true, deviceLogin: true },
    });
    expect(providerDescriptor('qwen')).toMatchObject({ login: 'endpoint', capabilities: { mcpRegistry: true, mcpActions: 'restart', utilityTurn: true } });
    expect(providerDescriptor('qwen').capabilities).not.toHaveProperty('subscriptions');
    expect(providerDescriptor('qwen').capabilities).not.toHaveProperty('effort');
  });

  it('derives the old exports with their old values', () => {
    expect([...PROVIDERS]).toEqual(['claude', 'codex', 'qwen']);
    expect(providerSchema.options).toEqual(['claude', 'codex', 'qwen']);
    expect([...SUBSCRIPTION_PROVIDERS]).toEqual(['claude', 'codex']);
    expect(deviceLoginProviderSchema.options).toEqual(['codex']);
    expect(extraProviderSchema.options).toEqual(['codex', 'qwen']);
    expect(PROVIDER_LABELS).toEqual({ claude: 'Claude', codex: 'Codex', qwen: 'Qwen' });
  });

  it('takes the legacy versions from the protocol constants', () => {
    const min = (id: 'claude' | 'codex' | 'qwen') => PROVIDER_DESCRIPTORS[id].minProtocol as Record<string, string>;
    expect(min('claude')).toMatchObject({
      effort: EFFORT_PROTOCOL,
      contextUsage: CONTEXT_PROTOCOL,
      mcpRegistry: MCP_REGISTRY_PROTOCOL,
      mcpActions: MCP_PROTOCOL,
      limits: LIMITS_PROTOCOL,
      subscriptions: SUBSCRIPTIONS_PROTOCOL,
      backgroundCommand: BACKGROUND_COMMAND_PROTOCOL,
      scheduledWork: MANAGED_PROTOCOL,
      sessionSettings: TERMINAL_REATTACH_PROTOCOL,
    });
    expect(min('codex')).toMatchObject({
      provider: PROVIDERS_PROTOCOL,
      deviceLogin: PROVIDERS_PROTOCOL,
      subscriptions: CODEX_SUBSCRIPTIONS_PROTOCOL,
      limits: CODEX_SUBSCRIPTIONS_PROTOCOL,
      contextUsage: CONTEXT_PROTOCOL,
      mcpRegistry: MCP_REGISTRY_PROTOCOL,
    });
    expect(min('qwen')).toMatchObject({ provider: QWEN_PROTOCOL });
  });
});

// compute-providers D6: scheduled work exists only where the vendor has a scheduler in the session
describe('scheduledWork', () => {
  it('is in the descriptor of Claude only, with its first protocol version', () => {
    expect(providerDescriptor('claude').capabilities).toMatchObject({ scheduledWork: true });
    expect(providerDescriptor('codex').capabilities).not.toHaveProperty('scheduledWork');
    expect(providerDescriptor('qwen').capabilities).not.toHaveProperty('scheduledWork');
    expect(PROVIDER_DESCRIPTORS.claude.minProtocol).toMatchObject({ scheduledWork: MANAGED_PROTOCOL });
    expect(providerHas('claude', 'scheduledWork')).toBe(true);
    expect(providerHas('codex', 'scheduledWork')).toBe(false);
    expect(providerHas('qwen', 'scheduledWork')).toBe(false);
  });

  it('is effective when the agent reports it, for Claude only', () => {
    const reported = reportedCapabilitiesSchema.parse({ scheduledWork: true });
    expect(reported).toEqual({ scheduledWork: true });
    expect(effectiveCapabilities('claude', reported)).toEqual({ scheduledWork: true });
    expect(effectiveCapabilities('codex', reported)).toEqual({});
    expect(effectiveCapabilities('qwen', reported)).toEqual({});
    expect(effectiveCapabilities('claude', { scheduledWork: false })).toEqual({});
  });

  it('is known to agents of 1.27 and not before', () => {
    expect(agentSupports('claude', 'scheduledWork', '1.27')).toBe(true);
    expect(agentSupports('claude', 'scheduledWork', '1.26')).toBe(false);
    expect(agentPredates('claude', 'scheduledWork', '1.26')).toBe(true);
    expect(legacyCapabilities('claude', '1.27')).toHaveProperty('scheduledWork', true);
    expect(legacyCapabilities('claude', '1.26')).not.toHaveProperty('scheduledWork');
    expect(legacyCapabilities('codex', '1.27')).not.toHaveProperty('scheduledWork');
    expect(legacyCapabilities('qwen', '1.27')).not.toHaveProperty('scheduledWork');
    for (const id of PROVIDERS) expect(agentSupports(id, 'scheduledWork', '1.27')).toBe(id === 'claude');
  });
});

describe('effectiveCapabilities', () => {
  it('is the descriptor ∩ what the agent reported', () => {
    expect(effectiveCapabilities('claude', { effort: true, subscriptions: true, mcpActions: 'live' })).toEqual({ effort: true, subscriptions: true, mcpActions: 'live' });
    expect(effectiveCapabilities('codex', { contextUsage: 'summary', deviceLogin: true })).toEqual({ contextUsage: 'summary', deviceLogin: true });
  });

  it('never grants what the descriptor does not have', () => {
    expect(effectiveCapabilities('qwen', { subscriptions: true, effort: true, mcpRegistry: true })).toEqual({ mcpRegistry: true });
  });

  it('is empty for nothing reported and drops false', () => {
    expect(effectiveCapabilities('claude', undefined)).toEqual({});
    expect(effectiveCapabilities('claude', null)).toEqual({});
    expect(effectiveCapabilities('claude', { effort: false })).toEqual({});
  });

  it('takes the weaker of two ordered values and nothing for unordered ones', () => {
    expect(effectiveCapabilities('claude', { contextUsage: 'summary' })).toEqual({ contextUsage: 'summary' });
    expect(effectiveCapabilities('codex', { contextUsage: 'breakdown' })).toEqual({ contextUsage: 'summary' });
    expect(effectiveCapabilities('claude', { mcpActions: 'restart' })).toEqual({ mcpActions: 'restart' });
    expect(effectiveCapabilities('claude', { limits: 'account-read' })).toEqual({});
  });

  it('ignores a capability the registry does not know', () => {
    const reported = reportedCapabilitiesSchema.parse({ effort: true, teleport: true, futureMode: 'x' });
    expect(reported).toEqual({ effort: true });
    expect(effectiveCapabilities('claude', reported)).toEqual({ effort: true });
  });

  it('reads a known capability with an unknown value as «cannot»', () => {
    const reported = reportedCapabilitiesSchema.parse({ contextUsage: 'full', effort: true });
    expect(reported.contextUsage).toBeUndefined();
    expect(effectiveCapabilities('claude', reported)).toEqual({ effort: true });
  });
});

describe('legacyCapabilities', () => {
  it('gives Claude of an agent by its protocol version', () => {
    expect(legacyCapabilities('claude', '1.3')).toEqual({});
    expect(legacyCapabilities('claude', '1.4')).toEqual({ subscriptions: true });
    expect(legacyCapabilities('claude', '1.6')).toEqual({ subscriptions: true, limits: 'probe-turn' });
    expect(legacyCapabilities('claude', '1.7')).toEqual({ subscriptions: true, limits: 'probe-turn', mcpActions: 'live' });
    expect(legacyCapabilities('claude', '1.20')).toEqual({ subscriptions: true, limits: 'probe-turn', mcpActions: 'live', mcpRegistry: true, contextUsage: 'breakdown', contextCompact: true });
    expect(legacyCapabilities('claude', '1.21')).not.toHaveProperty('effort');
    expect(legacyCapabilities('claude', '1.22')).toEqual({
      subscriptions: true,
      limits: 'probe-turn',
      mcpActions: 'live',
      mcpRegistry: true,
      contextUsage: 'breakdown',
      contextCompact: true,
      effort: true,
    });
  });

  it('never assumes a utility turn for an agent without the registry field', () => {
    for (const id of PROVIDERS) expect(legacyCapabilities(id, '1.22')).not.toHaveProperty('utilityTurn');
  });

  it('gives Codex nothing before it existed and its parts by version after', () => {
    expect(legacyCapabilities('codex', '1.9')).toEqual({});
    expect(legacyCapabilities('codex', '1.10')).toEqual({ deviceLogin: true });
    expect(legacyCapabilities('codex', '1.11')).toEqual({ deviceLogin: true, subscriptions: true, limits: 'account-read' });
    expect(legacyCapabilities('codex', '1.22')).toEqual({ deviceLogin: true, subscriptions: true, limits: 'account-read', mcpRegistry: true, contextUsage: 'summary' });
  });

  it('gives Qwen nothing', () => {
    expect(legacyCapabilities('qwen', '1.20')).toEqual({});
    expect(legacyCapabilities('qwen', '1.22')).toEqual({});
  });

  it('gives nothing for an unparsable or foreign-major version', () => {
    expect(legacyCapabilities('claude', null)).toEqual({});
    expect(legacyCapabilities('claude', undefined)).toEqual({});
    expect(legacyCapabilities('claude', 'x')).toEqual({});
    expect(legacyCapabilities('claude', '2.30')).toEqual({});
  });
});

// provider-unification 4.3: the one rule «can a session of the provider start on the machine» — the hub refuses and the web disables by it
describe('providerLaunchBlock', () => {
  it('machine-login: nothing to check, with or without a record, whatever its state', () => {
    for (const record of [undefined, { login: 'ok' }, { login: 'missing' }, { login: 'rejected' }]) {
      for (const under of [false, true]) expect(providerLaunchBlock('claude', record, under)).toBeNull();
    }
  });

  it('endpoint: the record must exist and answer; a subscription of the registry does not help', () => {
    expect(providerLaunchBlock('qwen', undefined)).toBe('unavailable');
    expect(providerLaunchBlock('qwen', { login: 'rejected' })).toBe('endpoint-down');
    expect(providerLaunchBlock('qwen', { login: 'unknown' }, true)).toBe('endpoint-down');
    expect(providerLaunchBlock('qwen', { login: 'ok' })).toBeNull();
  });

  it('device-code: the record must exist; signed in, or under a subscription of the registry', () => {
    expect(providerLaunchBlock('codex', undefined, true)).toBe('unavailable');
    expect(providerLaunchBlock('codex', { login: 'missing' })).toBe('login-required');
    expect(providerLaunchBlock('codex', { login: 'missing' }, true)).toBeNull();
    expect(providerLaunchBlock('codex', { login: 'ok' })).toBeNull();
  });
});

// managed-machines-polish D4, D5, D7: session settings of a pool exist for every provider; the expected providers of a machine that never connected
describe('sessionSettings', () => {
  it('is in the descriptor of every provider with the first protocol version 1.28', () => {
    for (const id of PROVIDERS) {
      expect(providerDescriptor(id).capabilities, id).toMatchObject({ sessionSettings: true });
      expect(PROVIDER_DESCRIPTORS[id].minProtocol, id).toMatchObject({ sessionSettings: '1.28' });
      expect(providerHas(id, 'sessionSettings'), id).toBe(true);
    }
    expect(SESSION_SETTINGS_PROVIDERS).toEqual(PROVIDERS);
  });

  it('is effective when the agent reports it', () => {
    const reported = reportedCapabilitiesSchema.parse({ sessionSettings: true });
    expect(reported).toEqual({ sessionSettings: true });
    for (const id of PROVIDERS) expect(effectiveCapabilities(id, reported), id).toEqual({ sessionSettings: true });
    expect(reportedCapabilitiesSchema.parse({ sessionSettings: 'yes' })).toEqual({});
  });

  it('an agent of 1.27 has it for no provider, an agent of 1.28 for every provider', () => {
    for (const id of PROVIDERS) {
      expect(legacyCapabilities(id, '1.27').sessionSettings, id).toBeUndefined();
      expect(agentPredates(id, 'sessionSettings', '1.27'), id).toBe(true);
      expect(legacyCapabilities(id, '1.28').sessionSettings, id).toBe(true);
      expect(agentSupports(id, 'sessionSettings', '1.28'), id).toBe(true);
    }
  });
});

describe('expectedProviders', () => {
  it('lists every provider whose sign-in is not an endpoint, with the capabilities of the protocol and no version or sign-in yet', () => {
    const list = expectedProviders('1.28');
    expect(list.map(e => e.id)).toEqual(PROVIDERS.filter(id => PROVIDER_DESCRIPTORS[id].login !== 'endpoint'));
    expect(list.map(e => e.id)).toEqual(['claude', 'codex']);
    for (const entry of list) {
      expect(entry.version).toBeNull();
      expect(entry.login).toBe('unknown');
      expect(entry.capabilities).toEqual(legacyCapabilities(entry.id, '1.28'));
    }
    expect(list.find(e => e.id === 'claude')!.capabilities).toMatchObject({ subscriptions: true, scheduledWork: true, sessionSettings: true });
  });

  it('has no provider with an endpoint sign-in', () => {
    expect(expectedProviders('1.28').some(e => PROVIDER_DESCRIPTORS[e.id].login === 'endpoint')).toBe(false);
  });

  it('follows the protocol it is given: below 1.28 there are no session settings', () => {
    for (const entry of expectedProviders('1.27')) expect(entry.capabilities.sessionSettings).toBeUndefined();
  });
});

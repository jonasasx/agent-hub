// provider-unification D3 / task 3.3: a hello and an agent.status of 1.23 (with `providerRegistry`) are read by a hub of 1.22 and the
// stored ones of 1.22 by a hub of 1.23. The schema of 1.22 is today's schema without the field of 1.23.
import { describe, expect, it } from 'vitest';
import { agentStatusPayload, envelope, helloPayload, parseAgentMessage, PROTOCOL_VERSION, PROVIDER_REGISTRY_PROTOCOL } from './protocol.js';

const hello122 = {
  protocol: '1.22',
  agentVersion: '0.9.3',
  sdkVersion: '0.3.310',
  claudeCodeVersion: '2.1.311',
  hostname: 'HP-Elitebook',
  os: 'Windows 11 Pro',
  homeDir: 'C:\\Users\\alice',
  vaultRoot: null,
  liveSessions: [],
  files: [],
  claude: { login: 'ok', version: '2.1.311' },
  providers: [
    { id: 'codex', version: '0.166.0', login: 'ok', account: { email: 'a@b.c', plan: 'pro' }, models: [{ value: 'gpt-5.5', displayName: 'GPT 5.5' }] },
    { id: 'qwen', version: '0.27.4', login: 'unknown' },
  ],
  capabilities: ['fs.browse'],
};

const providerRegistry = [
  { id: 'claude', version: '2.1.311', login: 'ok', capabilities: { effort: true, contextUsage: 'breakdown', mcpRegistry: true, mcpActions: 'live', limits: 'probe-turn', subscriptions: true } },
  {
    id: 'codex',
    version: '0.166.0',
    login: 'ok',
    account: { email: 'a@b.c', plan: 'pro' },
    models: [{ value: 'gpt-5.5', displayName: 'GPT 5.5' }],
    capabilities: { contextUsage: 'summary', deviceLogin: true },
  },
  { id: 'qwen', version: '0.27.4', login: 'unknown', capabilities: {} },
];
const hello123 = { ...hello122, protocol: '1.23', providerRegistry };
const status123 = { claude: { login: 'ok', version: '2.1.311' }, providers: hello122.providers, providerRegistry };
const status122 = { claude: { login: 'rejected', version: null }, providers: hello122.providers };

// the schemas of a hub of 1.22: the current ones without the field of 1.23
const oldHello = helloPayload.omit({ providerRegistry: true });
const oldStatus = agentStatusPayload.omit({ providerRegistry: true });

describe('hello and agent.status compatibility, 1.22 and 1.23', () => {
  it('is 1.28 (the provider registry stays from 1.23)', () => {
    expect(PROTOCOL_VERSION).toBe('1.28');
    expect(PROVIDER_REGISTRY_PROTOCOL).toBe('1.23');
  });

  it('reads the hello of 1.23 with the schema of 1.22 (an old hub)', () => {
    const r = oldHello.safeParse(hello123);
    expect(r.success).toBe(true);
    // the old fields are what the old hub reads: unchanged
    if (r.success) expect(r.data).toMatchObject({ claude: hello122.claude, providers: hello122.providers });
  });

  it('reads the hello of 1.22 with the schema of 1.23 (a new hub)', () => {
    const r = helloPayload.safeParse(hello122);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.providerRegistry).toBeUndefined();
  });

  it('reads the agent.status of 1.23 with the schema of 1.22 and the one of 1.22 with the schema of 1.23', () => {
    expect(oldStatus.safeParse(status123).success).toBe(true);
    expect(agentStatusPayload.safeParse(status122).success).toBe(true);
  });

  it('reads the whole message of 1.23 and keeps the new field', () => {
    const r = parseAgentMessage(JSON.stringify(envelope('hello', hello123)));
    expect(r.ok).toBe(true);
    if (r.ok && r.message.type === 'hello') expect(r.message.payload.providerRegistry).toHaveLength(3);
    expect(parseAgentMessage(JSON.stringify(envelope('hello', hello122))).ok).toBe(true);
  });

  it('accepts a capability of the future', () => {
    const future = { ...hello123, providerRegistry: [{ ...providerRegistry[0], capabilities: { ...providerRegistry[0]!.capabilities, teleport: true } }] };
    expect(helloPayload.safeParse(future).success).toBe(true);
  });

  it('drops an entry of an unknown provider and keeps the hello valid', () => {
    const future = { ...hello123, providerRegistry: [providerRegistry[0], providerRegistry[1], { id: 'future', version: '1.0', login: 'ok', capabilities: {} }] };
    const r = helloPayload.safeParse(future);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.providerRegistry?.map(e => e.id)).toEqual(['claude', 'codex']);
  });

  it('drops a malformed entry and keeps the hello and the other entries valid', () => {
    const bad = { ...hello123, providerRegistry: [{ id: 'claude', login: 'ok', capabilities: {} }, providerRegistry[1]] };
    const r = helloPayload.safeParse(bad);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.providerRegistry?.map(e => e.id)).toEqual(['codex']);
    const status = agentStatusPayload.safeParse({ ...status123, providerRegistry: [{ id: 'future' }, providerRegistry[0]] });
    expect(status.success).toBe(true);
    if (status.success) expect(status.data.providerRegistry).toHaveLength(1);
  });

  it('reads a hello without the field', () => {
    expect(helloPayload.safeParse(hello122).success).toBe(true);
  });

  it('distinguishes: with the new field required a hello of 1.22 fails', () => {
    // the guard of the test itself: if the field were required, the hello and status of 1.22 would not pass the new schema
    expect(helloPayload.required({ providerRegistry: true }).safeParse(hello122).success).toBe(false);
    expect(agentStatusPayload.required({ providerRegistry: true }).safeParse(status122).success).toBe(false);
  });
});

// provider-unification 5.5: `efforts` in a model of a record, additive
describe('efforts of a model in the provider registry', () => {
  const withModels = (models: unknown[]) => ({ ...hello123, providerRegistry: [{ ...providerRegistry[0], models }, providerRegistry[1], providerRegistry[2]] });
  const modelsOf = (input: unknown) => {
    const r = helloPayload.safeParse(input);
    expect(r.success).toBe(true);
    return r.success ? r.data.providerRegistry?.[0]?.models : undefined;
  };

  it('a model of the old kind, without efforts, is valid and has none', () => {
    expect(modelsOf(withModels([{ value: 'opus', displayName: 'Opus' }]))).toEqual([{ value: 'opus', displayName: 'Opus' }]);
  });

  it('a model with efforts is valid and keeps them', () => {
    expect(modelsOf(withModels([{ value: 'opus', displayName: 'Opus', efforts: ['low', 'high', 'max'] }]))).toEqual([{ value: 'opus', displayName: 'Opus', efforts: ['low', 'high', 'max'] }]);
  });

  it('a level this hub does not know is dropped, the record and the model stay valid', () => {
    expect(modelsOf(withModels([{ value: 'opus', displayName: 'Opus', efforts: ['high', 'turbo', 7] }]))).toEqual([{ value: 'opus', displayName: 'Opus', efforts: ['high'] }]);
  });

  it('the models of `providers` (1.10) read efforts the same way', () => {
    const r = helloPayload.safeParse({ ...hello122, providers: [{ id: 'codex', version: '1', login: 'ok', models: [{ value: 'm', displayName: 'M', efforts: ['medium', 'x'] }] }] });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.providers?.[0]?.models).toEqual([{ value: 'm', displayName: 'M', efforts: ['medium'] }]);
  });
});

describe('a sloppy field of the registry costs the field or the entry, never the hello', () => {
  const parse = (providerRegistry: unknown) => helloPayload.safeParse({ ...hello123, providerRegistry });
  const codex = { ...providerRegistry[1]! };

  it('a providerRegistry that is not an array is absent, the hello stays valid', () => {
    for (const bad of [null, {}, 'x', 5]) {
      const r = parse(bad);
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.providerRegistry).toBeUndefined();
    }
    const status = agentStatusPayload.safeParse({ ...status123, providerRegistry: null });
    expect(status.success).toBe(true);
    if (status.success) expect(status.data.providerRegistry).toBeUndefined();
  });

  it('an unknown login is `unknown`, the entry stays', () => {
    const r = parse([{ ...codex, login: 'expired' }]);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.providerRegistry).toMatchObject([{ id: 'codex', login: 'unknown' }]);
  });

  it('efforts that are not an array leave the model without them, an empty model value drops only that model', () => {
    const r = parse([
      {
        ...codex,
        models: [
          { value: 'a', displayName: 'A', efforts: 'high' },
          { value: '', displayName: 'Empty' },
          { value: 'b', displayName: 'B', efforts: ['low', 'nope'] },
        ],
      },
    ]);
    expect(r.success).toBe(true);
    if (r.success) {
      const models = r.data.providerRegistry![0]!.models!;
      expect(models.map(m => m.value)).toEqual(['a', 'b']);
      expect(models[0]!.efforts).toBeUndefined();
      expect(models[1]!.efforts).toEqual(['low']);
    }
  });

  it('models that are not an array are absent, the provider stays', () => {
    const r = parse([{ ...codex, models: 'gpt-5' }]);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.providerRegistry).toHaveLength(1);
      expect(r.data.providerRegistry![0]!.models).toBeUndefined();
    }
  });
});

describe('hello gatewayRows compatibility, 1.24 and 1.25 (mcp-status-actualization D3)', () => {
  const rows = [{ serverId: 'a1' }, { serverId: 'a1', sessionId: 'b2' }];
  const hello125 = { ...hello123, protocol: '1.25', gatewayRows: rows };

  it('reads the hello of 1.25 with the schema of 1.24 (an old hub drops the list)', () => {
    const r = helloPayload.omit({ gatewayRows: true }).safeParse(hello125);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).not.toHaveProperty('gatewayRows');
  });

  it('reads the hello of 1.24 with the schema of 1.25: no list', () => {
    const r = helloPayload.safeParse(hello123);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.gatewayRows).toBeUndefined();
  });

  it('keeps the list, and drops a malformed one without failing the hello', () => {
    const ok = helloPayload.safeParse(hello125);
    expect(ok.success && ok.data.gatewayRows).toEqual(rows);
    const bad = helloPayload.safeParse({ ...hello125, gatewayRows: [{ serverId: '' }] });
    expect(bad.success).toBe(true);
    if (bad.success) expect(bad.data.gatewayRows).toBeUndefined();
  });
});

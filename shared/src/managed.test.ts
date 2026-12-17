// managed-machines-polish 1.4: the session settings of a pool and the messages of the terminal between the browser and the hub.
import { describe, expect, it } from 'vitest';
import {
  HELLO_TERMINALS_MAX,
  PROVIDER_SETTINGS_MAX_BYTES,
  PROVIDER_SETTINGS_MAX_DEPTH,
  TERMINAL_REATTACH_CAPABILITY,
  poolSessionSettingsSchema,
  providerSettingsSchema,
  type ManagedPoolPatch,
  type ManagedPoolRequest,
  type ManagedPoolView,
  type TerminalClientMessage,
  type TerminalServerMessage,
} from './managed.js';
import { PROVIDERS } from './providers.js';

function nested(levels: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: true };
  for (let i = 1; i < levels; i++) value = { n: value };
  return value;
}

describe('providerSettingsSchema', () => {
  it('takes an object and keeps it', () => {
    const value = { attribution: { commit: '', pr: '' }, list: [1, { a: null }] };
    expect(providerSettingsSchema.parse(value)).toEqual(value);
    expect(providerSettingsSchema.safeParse({}).success).toBe(true);
  });

  it('refuses what is not an object', () => {
    for (const value of ['x', 1, null, [1], undefined]) expect(providerSettingsSchema.safeParse(value).success, String(value)).toBe(false);
  });

  it('allows ten levels and refuses eleven', () => {
    expect(providerSettingsSchema.safeParse(nested(PROVIDER_SETTINGS_MAX_DEPTH)).success).toBe(true);
    expect(providerSettingsSchema.safeParse(nested(PROVIDER_SETTINGS_MAX_DEPTH + 1)).success).toBe(false);
    expect(providerSettingsSchema.safeParse({ a: [[[[[[[[[[1]]]]]]]]]] }).success).toBe(false);
  });

  it('A8 of the review: an object nested 200 000 levels deep is refused, not a stack overflow', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i++) deep = { d: deep };
    expect(providerSettingsSchema.safeParse(deep).success).toBe(false);
  });

  it('allows 32 KiB of JSON and refuses more', () => {
    const fits = { s: 'x'.repeat(PROVIDER_SETTINGS_MAX_BYTES - JSON.stringify({ s: '' }).length) };
    expect(new TextEncoder().encode(JSON.stringify(fits)).length).toBe(PROVIDER_SETTINGS_MAX_BYTES);
    expect(providerSettingsSchema.safeParse(fits).success).toBe(true);
    expect(providerSettingsSchema.safeParse({ s: `${fits.s}x` }).success).toBe(false);
    // the size is counted in bytes, not in characters
    expect(providerSettingsSchema.safeParse({ s: 'я'.repeat(PROVIDER_SETTINGS_MAX_BYTES / 2) }).success).toBe(false);
  });
});

describe('poolSessionSettingsSchema', () => {
  it('takes a subset of the providers with the capability, empty included', () => {
    expect(poolSessionSettingsSchema.parse({})).toEqual({});
    const all = Object.fromEntries(PROVIDERS.map(id => [id, { k: id }]));
    expect(poolSessionSettingsSchema.parse(all)).toEqual(all);
    expect(poolSessionSettingsSchema.safeParse({ [PROVIDERS[0]]: { k: 1 } }).success).toBe(true);
  });

  it('refuses an unknown provider and names the provider of a bad value in the path', () => {
    expect(poolSessionSettingsSchema.safeParse({ gemini: {} }).success).toBe(false);
    const r = poolSessionSettingsSchema.safeParse({ [PROVIDERS[1]]: nested(PROVIDER_SETTINGS_MAX_DEPTH + 1) });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]!.path[0]).toBe(PROVIDERS[1]);
    expect(poolSessionSettingsSchema.safeParse({ [PROVIDERS[0]]: 'text' }).success).toBe(false);
  });

  it('is in the create request, the patch and the view of a pool', () => {
    const sessionSettings = { [PROVIDERS[0]]: { k: 1 } };
    const request: ManagedPoolRequest = {
      name: 'p',
      providerId: 'process',
      config: {},
      agentEnv: [],
      accessGroups: [],
      sleepAfterMin: 120,
      diskRetentionDays: 30,
      hubUrl: null,
      sessionSettings,
    };
    const patch: ManagedPoolPatch = { sessionSettings };
    const view: Pick<ManagedPoolView, 'sessionSettings'> = { sessionSettings };
    expect(request.sessionSettings).toEqual(patch.sessionSettings);
    expect(view.sessionSettings).toEqual(sessionSettings);
  });
});

describe('open access of a pool (change managed-open-access)', () => {
  it('carries users and the hints in the request, the view and the denied list', () => {
    const request: ManagedPoolRequest = {
      name: 'p',
      providerId: 'process',
      config: {},
      agentEnv: [],
      accessGroups: [],
      accessUsers: ['a@example.org'],
      accessHint: 'Ask the administrator',
      subscriptionHint: 'Subscriptions are handed out by the office',
      sleepAfterMin: 120,
      diskRetentionDays: 30,
      hubUrl: null,
    };
    const view: Pick<ManagedPoolView, 'accessUsers' | 'accessHint' | 'subscriptionHint'> = request;
    const denied: ManagedDeniedResponse = { pools: [{ id: 'p1', name: 'p', hint: 'Ask the administrator' }] };
    expect(view.accessUsers).toEqual(['a@example.org']);
    expect(denied.pools[0]?.hint).toBe(request.accessHint);
  });
});

describe('terminal messages of the browser and the hub', () => {
  it('has the client message `close` and the `ready` status with termId, resumed and skipped', () => {
    const close: TerminalClientMessage = { type: 'close' };
    const ready: TerminalServerMessage = { type: 'status', status: 'ready', termId: 't1', resumed: true, skipped: 12 };
    const fresh: TerminalServerMessage = { type: 'status', status: 'ready', termId: 't2', resumed: false };
    const waking: TerminalServerMessage = { type: 'status', status: 'waking' };
    expect(JSON.parse(JSON.stringify([close, ready, fresh, waking]))).toEqual([close, ready, fresh, waking]);
  });

  it('names the capability and the most shells of a hello', () => {
    expect(TERMINAL_REATTACH_CAPABILITY).toBe('terminal.reattach');
    expect(HELLO_TERMINALS_MAX).toBe(8);
  });
});

// provider-unification 5.4: the router routes every provider the same way, Claude included; the machine's commands go to the
// machine's handler; a command of a capability goes only to a provider that implements it.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MACHINE_LOGIN_PROVIDER, type Provider } from '@agent-hub/shared';
import { ClaudeProvider } from './claude.js';
import { CodexProvider } from './codex/provider.js';
import { QwenProvider } from './qwen/provider.js';
import { ProviderRouter } from './router.js';
import { hasDeviceLogin, hasEffortControl, hasMcpPanel, hasSubscriptionHomes, hasUtilityTurn, type MachineHandler, type SessionProvider } from './types.js';

const cmd = (type: string, payload: unknown) => ({ v: 1, ts: 0, type, id: randomUUID(), payload }) as never;

type Capability = 'effort' | 'mcp' | 'login' | 'homes' | 'utility';

function fake(id: Provider, o: { live?: string[]; requests?: string[]; caps?: Capability[] } = {}) {
  const got: string[] = [];
  const answer = (via: string) => async (m: { type: string }) => (got.push(`${via}:${m.type}`), id);
  const p: SessionProvider & Record<string, unknown> = {
    id,
    handle: answer('handle'),
    has: s => (o.live ?? []).includes(s),
    ownsRequest: r => (o.requests ?? []).includes(r),
    liveSessions: () => (o.live ?? []).map(sessionId => ({ sessionId, state: 'waiting' as const })),
    stopAll: async () => undefined,
    capabilities: () => ({}),
  };
  const caps = o.caps ?? [];
  if (caps.includes('effort')) p.setEffort = answer('effort');
  if (caps.includes('mcp')) p.mcpPanel = answer('mcp');
  if (caps.includes('login')) p.deviceLogin = answer('login');
  if (caps.includes('homes')) p.syncCredentials = answer('homes');
  if (caps.includes('utility')) p.utilityGenerate = answer('utility');
  return { p, got };
}

function machine() {
  const got: string[] = [];
  const h: MachineHandler = { handle: async m => (got.push(m.type), 'machine') };
  return { h, got };
}

describe('ProviderRouter', () => {
  it('routes by payload provider, by live session and by request; machine commands to the machine', async () => {
    const claude = fake('claude', { live: ['c1'], caps: ['effort', 'mcp'] });
    const codex = fake('codex', { live: ['x1'], requests: ['r1'], caps: ['mcp', 'login', 'homes'] });
    const m = machine();
    const r = new ProviderRouter([claude.p, codex.p], m.h);
    expect(await r.handle(cmd('session.start', { provider: 'codex' }))).toBe('codex');
    expect(await r.handle(cmd('session.start', {}))).toBe('claude');
    expect(await r.handle(cmd('session.send', { sessionId: 'x1' }))).toBe('codex');
    expect(await r.handle(cmd('session.send', { sessionId: 'c1' }))).toBe('claude');
    expect(await r.handle(cmd('permission.response', { requestId: 'r1' }))).toBe('codex');
    expect(await r.handle(cmd('permission.response', { requestId: 'r2' }))).toBe('claude');
    expect(await r.handle(cmd('fs.stat', { path: '/' }))).toBe('machine');
    expect(await r.handle(cmd('provider.login.start', { provider: 'codex' }))).toBe('codex');
    expect(r.liveSessions().map(s => s.sessionId)).toEqual(['c1', 'x1']);
  });

  it('a command without a provider (hub below 1.10) goes to the provider of the machine login', async () => {
    const all = (['claude', 'codex', 'qwen'] as const).map(id => fake(id));
    const r = new ProviderRouter(
      all.map(f => f.p),
      machine().h,
    );
    for (const type of ['session.start', 'session.resume', 'session.fork']) expect(await r.handle(cmd(type, { sessionId: 'n' }))).toBe(MACHINE_LOGIN_PROVIDER);
    expect(await r.handle(cmd('session.fork', { provider: 'qwen' }))).toBe('qwen');
  });

  it('limits.probe goes to the provider of the subscription; none named — the provider of the machine login', async () => {
    const [qwen, codex, claude] = [fake('qwen'), fake('codex'), fake('claude')];
    codex.p.capabilities = () => ({ limits: 'account-read' });
    claude.p.capabilities = () => ({ limits: 'probe-turn' });
    const r = new ProviderRouter([qwen.p, codex.p, claude.p], machine().h);
    expect(await r.handle(cmd('limits.probe', { subscription: { id: 's', provider: 'codex', token: 't' }, model: 'm' }))).toBe('codex');
    expect(await r.handle(cmd('limits.probe', { subscription: { id: 's', provider: 'claude', token: 't' }, model: 'm' }))).toBe('claude');
    expect(await r.handle(cmd('limits.probe', { subscription: { id: 's', token: 't' }, model: 'm' }))).toBe(MACHINE_LOGIN_PROVIDER);
    const onlyClaude = new ProviderRouter([fake('claude').p], machine().h);
    await expect(onlyClaude.handle(cmd('limits.probe', { subscription: { id: 's', provider: 'codex', token: 't' }, model: 'm' }))).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it('permission.response goes to the provider that waits for the request, whichever it is', async () => {
    const claude = fake('claude', { requests: ['rc'] });
    const codex = fake('codex', { requests: ['rx'] });
    const qwen = fake('qwen', { requests: ['rq'] });
    // Claude is last: no place in the list is special
    const r = new ProviderRouter([qwen.p, codex.p, claude.p], machine().h);
    expect(await r.handle(cmd('permission.response', { requestId: 'rc' }))).toBe('claude');
    expect(await r.handle(cmd('permission.response', { requestId: 'rx' }))).toBe('codex');
    expect(await r.handle(cmd('permission.response', { requestId: 'rq' }))).toBe('qwen');
    expect(await r.handle(cmd('permission.response', { requestId: 'nobody' }))).toBe(MACHINE_LOGIN_PROVIDER);
  });

  it('a command about a session goes to the provider that runs it, whichever it is', async () => {
    const claude = fake('claude', { live: ['c1'] });
    const codex = fake('codex', { live: ['x1'] });
    const qwen = fake('qwen', { live: ['q1'] });
    const r = new ProviderRouter([qwen.p, codex.p, claude.p], machine().h);
    for (const type of ['session.send', 'session.interrupt', 'session.set_mode', 'session.stop']) {
      expect(await r.handle(cmd(type, { sessionId: 'c1' }))).toBe('claude');
      expect(await r.handle(cmd(type, { sessionId: 'x1' }))).toBe('codex');
      expect(await r.handle(cmd(type, { sessionId: 'q1' }))).toBe('qwen');
      // no live process here: the answer (not_running) comes from the provider of the machine login, as before
      expect(await r.handle(cmd(type, { sessionId: 'gone' }))).toBe(MACHINE_LOGIN_PROVIDER);
    }
  });

  it('the commands of the machine go to the machine handler, never to a provider', async () => {
    const claude = fake('claude', { live: ['c1'] });
    const m = machine();
    const r = new ProviderRouter([claude.p], m.h);
    const types = ['fs.stat', 'fs.list-dirs', 'attachments.fetch', 'handoff.generate', 'mcp.machine.probe'];
    for (const type of types) expect(await r.handle(cmd(type, {}))).toBe('machine');
    expect(m.got).toEqual(types);
    expect(claude.got).toEqual([]);
    // a machine without the provider of the machine login still answers them
    expect(await new ProviderRouter([fake('codex').p], m.h).handle(cmd('fs.stat', { path: '/' }))).toBe('machine');
  });

  it('a provider the machine does not have: provider_unavailable', async () => {
    const r = new ProviderRouter([fake('claude').p], machine().h);
    await expect(r.handle(cmd('session.start', { provider: 'codex' }))).rejects.toMatchObject({ code: 'provider_unavailable' });
    await expect(r.handle(cmd('session.start', { provider: 'nope' }))).rejects.toMatchObject({ code: 'provider_unavailable' });
    const noMachineLogin = new ProviderRouter([fake('codex').p], machine().h);
    await expect(noMachineLogin.handle(cmd('session.send', { sessionId: 'gone' }))).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it('a command of a capability goes to its interface; a provider without it never gets the command', async () => {
    const claude = fake('claude', { live: ['c1'], caps: ['effort', 'mcp'] });
    const codex = fake('codex', { live: ['x1'], caps: ['mcp', 'login', 'homes'] });
    const qwen = fake('qwen', { live: ['q1'] });
    const r = new ProviderRouter([claude.p, codex.p, qwen.p], machine().h);
    await r.handle(cmd('session.set_effort', { sessionId: 'c1', effort: 'high' }));
    await r.handle(cmd('mcp.status.get', { sessionId: 'c1' }));
    await r.handle(cmd('mcp.action', { sessionId: 'x1', server: 's', action: 'reconnect' }));
    await r.handle(cmd('provider.login.start', { provider: 'codex' }));
    await r.handle(cmd('provider.login.cancel', { provider: 'codex', loginId: 'l' }));
    await r.handle(cmd('provider.logout', { provider: 'codex' }));
    await r.handle(cmd('provider.credentials.sync', { provider: 'codex', keep: [] }));
    expect(claude.got).toEqual(['effort:session.set_effort', 'mcp:mcp.status.get']);
    expect(codex.got).toEqual(['mcp:mcp.action', 'login:provider.login.start', 'login:provider.login.cancel', 'login:provider.logout', 'homes:provider.credentials.sync']);

    await expect(r.handle(cmd('session.set_effort', { sessionId: 'x1', effort: 'high' }))).rejects.toMatchObject({ code: 'not_implemented' });
    await expect(r.handle(cmd('mcp.status.get', { sessionId: 'q1' }))).rejects.toMatchObject({ code: 'not_implemented' });
    await expect(r.handle(cmd('provider.login.start', { provider: 'claude' }))).rejects.toMatchObject({ code: 'not_implemented' });
    await expect(r.handle(cmd('provider.credentials.sync', { provider: 'qwen', keep: [] }))).rejects.toMatchObject({ code: 'not_implemented' });
    expect(qwen.got).toEqual([]);
    expect(codex.got).toHaveLength(5);
  });

  it('limits.probe goes only to a provider that reports limits', async () => {
    const qwen = fake('qwen');
    const codex = fake('codex');
    codex.p.capabilities = () => ({ limits: 'account-read' });
    const r = new ProviderRouter([qwen.p, codex.p], machine().h);
    expect(await r.handle(cmd('limits.probe', { subscription: { id: 's', provider: 'codex', token: 't' }, model: 'm' }))).toBe('codex');
    await expect(r.handle(cmd('limits.probe', { subscription: { id: 's', provider: 'qwen', token: 't' }, model: 'm' }))).rejects.toMatchObject({ code: 'not_implemented' });
    expect(qwen.got).toEqual([]);
  });

  it('utility.generate goes to the provider the payload names, by its capability; none without it, none unknown', async () => {
    const claude = fake('claude', { live: ['c1'], caps: ['utility'] });
    const codex = fake('codex', { caps: ['utility'] });
    const qwen = fake('qwen');
    const r = new ProviderRouter([claude.p, codex.p, qwen.p], machine().h);
    expect(await r.handle(cmd('utility.generate', { provider: 'codex', model: 'm', prompt: 'p' }))).toBe('codex');
    expect(await r.handle(cmd('utility.generate', { provider: 'claude', model: 'm', prompt: 'p' }))).toBe('claude');
    expect(codex.got).toEqual(['utility:utility.generate']);
    expect(claude.got).toEqual(['utility:utility.generate']);
    // a provider without the interface answers not_implemented and never gets the command
    await expect(r.handle(cmd('utility.generate', { provider: 'qwen', model: 'm', prompt: 'p' }))).rejects.toMatchObject({ code: 'not_implemented' });
    expect(qwen.got).toEqual([]);
    // a provider the machine does not have
    await expect(new ProviderRouter([claude.p], machine().h).handle(cmd('utility.generate', { provider: 'codex', model: 'm', prompt: 'p' }))).rejects.toMatchObject({
      code: 'provider_unavailable',
    });
    await expect(r.handle(cmd('utility.generate', { provider: 'nope', model: 'm', prompt: 'p' }))).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it('R3: credentials.sync on a machine without the provider is a no-op', async () => {
    const claude = fake('claude');
    const m = machine();
    const r = new ProviderRouter([claude.p], m.h);
    expect(await r.handle(cmd('provider.credentials.sync', { provider: 'codex', keep: [] }))).toEqual({ removed: 0, deferred: 0 });
    expect(claude.got).toEqual([]);
    expect(m.got).toEqual([]);
  });

  it('each adapter implements only its own capability interfaces', () => {
    const of = (proto: object) => {
      const p = Object.create(proto) as SessionProvider;
      return { effort: hasEffortControl(p), mcp: hasMcpPanel(p), login: hasDeviceLogin(p), homes: hasSubscriptionHomes(p), utility: hasUtilityTurn(p) };
    };
    expect(of(ClaudeProvider.prototype)).toEqual({ effort: true, mcp: true, login: false, homes: false, utility: true });
    expect(of(CodexProvider.prototype)).toEqual({ effort: true, mcp: true, login: true, homes: true, utility: true });
    expect(of(QwenProvider.prototype)).toEqual({ effort: false, mcp: true, login: false, homes: false, utility: true });
  });
});

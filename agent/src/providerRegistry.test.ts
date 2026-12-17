// provider-unification 3.5: the agent reports every provider of the machine, Claude included, in `providerRegistry` of hello and
// agent.status, and keeps `claude` and `providers` for hubs below 1.23.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { envelope, helloPayload, providerRegistrySchema, type ClaudeStatus, type ProviderStatus } from '@agent-hub/shared';
import { createAgent } from './agent.js';
import { createLogger } from './log.js';
import { ClaudeProvider } from './providers/claude.js';
import { CodexProvider } from './providers/codex/provider.js';
import { QwenProvider } from './providers/qwen/provider.js';
import { ProviderRouter } from './providers/router.js';
import type { SessionProvider } from './providers/types.js';
import type { SessionManager } from './sessions/manager.js';

const claudeStatus: ClaudeStatus = { login: 'ok', version: '2.1.311' };

const fake = (
  id: 'claude' | 'codex' | 'qwen',
  capabilities: ReturnType<SessionProvider['capabilities']>,
  status: ProviderStatus | null = null,
  reportedModels?: ProviderStatus['models'],
): SessionProvider => ({
  id,
  ...(reportedModels ? { reportedModels: () => reportedModels } : {}),
  handle: async () => undefined,
  has: () => false,
  liveSessions: () => [],
  stopAll: async () => undefined,
  capabilities: () => capabilities,
  status: () => status,
});

describe('ProviderRouter.registry', () => {
  it('lists Claude from the machine login and the others from their status, each with its capabilities', () => {
    const codexStatus: ProviderStatus = { id: 'codex', version: '0.166.0', login: 'ok', account: { email: 'a@b.c', plan: 'pro' }, models: [{ value: 'gpt-5.5', displayName: 'GPT 5.5' }] };
    const qwenStatus: ProviderStatus = { id: 'qwen', version: '0.27.4', login: 'unknown' };
    const router = new ProviderRouter([fake('claude', { effort: true, subscriptions: true }), fake('codex', { contextUsage: 'summary' }, codexStatus), fake('qwen', {}, qwenStatus)], {
      handle: async () => undefined,
    });
    const registry = router.registry(claudeStatus);
    expect(registry).toEqual([
      { id: 'claude', version: '2.1.311', login: 'ok', capabilities: { effort: true, subscriptions: true } },
      { ...codexStatus, capabilities: { contextUsage: 'summary' } },
      { ...qwenStatus, capabilities: {} },
    ]);
    expect(providerRegistrySchema.safeParse(registry).success).toBe(true);
    // the old fields of hello stay what they were: only the providers other than Claude
    expect(router.statuses()).toEqual([codexStatus, qwenStatus]);
  });

  it('Claude carries the models its adapter has read, with their levels; none until a list was read (provider-unification 5.5)', () => {
    const models = [
      { value: 'opus', displayName: 'Opus', efforts: ['low' as const, 'high' as const] },
      { value: 'haiku', displayName: 'Haiku' },
    ];
    const noList = new ProviderRouter([fake('claude', { effort: true })], { handle: async () => undefined });
    expect(noList.registry(claudeStatus)).toEqual([{ id: 'claude', version: '2.1.311', login: 'ok', capabilities: { effort: true } }]);
    const withList = new ProviderRouter([fake('claude', { effort: true }, null, models)], { handle: async () => undefined });
    const registry = withList.registry(claudeStatus);
    expect(registry).toEqual([{ id: 'claude', version: '2.1.311', login: 'ok', models, capabilities: { effort: true } }]);
    expect(providerRegistrySchema.parse(registry)).toEqual(registry);
    // hello.providers of hubs below 1.23 stays without Claude
    expect(withList.statuses()).toEqual([]);
  });

  it('has no entry for a provider that is not installed, nor for Claude while its login is unknown', () => {
    const router = new ProviderRouter([fake('claude', { effort: true }), fake('codex', {}, null)], { handle: async () => undefined });
    expect(router.registry(undefined)).toEqual([]);
    expect(router.registry({ login: 'rejected', version: null })).toEqual([{ id: 'claude', version: null, login: 'rejected', capabilities: { effort: true } }]);
  });
});

describe('what the adapters report now', () => {
  it('Claude: the implemented set', () => {
    expect(new ClaudeProvider({} as SessionManager).capabilities()).toEqual({
      effort: true,
      contextUsage: 'breakdown',
      contextCompact: true,
      mcpRegistry: true,
      mcpActions: 'live',
      utilityTurn: true,
      limits: 'probe-turn',
      subscriptions: true,
      backgroundCommand: true,
      scheduledWork: true,
      sessionSettings: true,
    });
  });
  it('Codex: effort; MCP actions by restart', () => {
    expect(CodexProvider.prototype.capabilities.call({} as CodexProvider)).toEqual({
      effort: true,
      contextUsage: 'summary',
      mcpRegistry: true,
      mcpActions: 'restart',
      utilityTurn: true,
      limits: 'account-read',
      subscriptions: true,
      deviceLogin: true,
      sessionSettings: true,
    });
  });
  it('Qwen: the utility turn, and the registry servers with MCP actions by restart when the agent has a gateway', () => {
    expect(QwenProvider.prototype.capabilities.call({ d: { gateway: {} } } as unknown as QwenProvider)).toEqual({ utilityTurn: true, sessionSettings: true, mcpRegistry: true, mcpActions: 'restart' });
    expect(QwenProvider.prototype.capabilities.call({ d: {} } as unknown as QwenProvider)).toEqual({ utilityTurn: true, sessionSettings: true });
  });
});

describe('hello of the agent', () => {
  let root = '';
  let wss: WebSocketServer | null = null;
  afterEach(async () => {
    wss?.close();
    wss = null;
    if (root) await rm(root, { recursive: true, force: true });
    root = '';
  });

  it('carries providerRegistry with Claude, Codex and Qwen and still claude and providers', async () => {
    root = await mkdtemp(join(tmpdir(), 'agent-registry-hello-'));
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    const first = new Promise<unknown>(resolve => wss!.on('connection', ws => ws.once('message', data => resolve(JSON.parse(String(data))))));
    await new Promise<void>(resolve => wss!.once('listening', resolve));
    const port = (wss.address() as { port: number }).port;
    const agent = createAgent({
      hubUrl: `ws://127.0.0.1:${port}/ws/agent`,
      token: 'test-token',
      vaultRoot: null,
      claudeProjectsDir: join(root, 'claude', 'projects'),
      stateDir: join(root, 'state'),
      codexBin: { command: 'codex-not-started', args: [], version: '0.166.0' },
      qwen: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: null },
      qwenSdk: async () => ({}) as never,
      qwenFetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
      status: { claude: claudeStatus },
      watch: false,
      backoff: { minMs: 60_000, maxMs: 60_000 },
      log: createLogger({ level: 'error', write: () => undefined }),
    });
    try {
      agent.start();
      const msg = (await first) as { type: string; payload: unknown };
      expect(msg.type).toBe('hello');
      const hello = helloPayload.parse(msg.payload);
      expect(hello.providerRegistry?.map(e => e.id)).toEqual(['claude', 'codex', 'qwen']);
      const byId = Object.fromEntries((hello.providerRegistry ?? []).map(e => [e.id, e]));
      expect(byId.claude).toMatchObject({ version: '2.1.311', login: 'ok', capabilities: { effort: true, subscriptions: true } });
      expect(byId.codex).toMatchObject({ version: '0.166.0', capabilities: { deviceLogin: true, subscriptions: true } });
      expect(byId.qwen).toMatchObject({ capabilities: {} });
      // the fields of hubs below 1.23
      expect(hello.claude).toEqual(claudeStatus);
      expect(hello.providers?.map(p => p.id)).toEqual(['codex', 'qwen']);
      // mcp-status-actualization D3: a fresh agent holds no gateway rows and says so, the hub drops what it kept for the machine
      expect(hello.gatewayRows).toEqual([]);
    } finally {
      await agent.stop(100);
    }
  });

  // provider-unification 5.5: the models of Claude without a session
  const OPUS = { value: 'opus', displayName: 'Opus', efforts: ['low', 'high'] };
  const HAIKU = { value: 'haiku', displayName: 'Haiku', efforts: [] };

  /** A fake CLI whose initialize answers when `release()` is called; no turn is ever asked of it. */
  function gatedCli() {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const started: string[] = [];
    const queryFn = (() => {
      started.push('process');
      return {
        initializationResult: async () => {
          await gate;
          return {
            models: [
              { value: 'opus', displayName: 'Opus', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
              { value: 'haiku', displayName: 'Haiku', description: '' },
            ],
          };
        },
        close: () => undefined,
        [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) }),
      } as unknown as Query;
    }) as never;
    return { queryFn, release, started };
  }

  type Seen = Array<{ type: string; payload: Record<string, unknown> }>;
  /** A hub that welcomes every hello (protocol 1.23) and records what the agent sends. */
  async function welcomingHub(): Promise<{ port: number; seen: Seen }> {
    root = await mkdtemp(join(tmpdir(), 'agent-registry-models-'));
    const seen: Seen = [];
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    wss.on('connection', ws =>
      ws.on('message', data => {
        const m = JSON.parse(String(data)) as { type: string; payload: Record<string, unknown> };
        seen.push(m);
        if (m.type === 'hello') ws.send(JSON.stringify(envelope('welcome', { runnerId: 'r1', protocol: '1.23', cursors: [] })));
      }),
    );
    await new Promise<void>(resolve => wss!.once('listening', resolve));
    return { port: (wss.address() as { port: number }).port, seen };
  }
  const claudeOf = (payload: Record<string, unknown>) => (payload.providerRegistry as Array<{ id: string; models?: unknown[] }> | undefined)?.find(e => e.id === 'claude');
  const newAgent = (port: number, queryFn: never) =>
    createAgent({
      hubUrl: `ws://127.0.0.1:${port}/ws/agent`,
      token: 'test-token',
      vaultRoot: null,
      claudeProjectsDir: join(root, 'claude', 'projects'),
      stateDir: join(root, 'state'),
      codexBin: null,
      status: { claude: claudeStatus },
      watch: false,
      claudeModelsProbe: true,
      queryFn,
      backoff: { minMs: 60_000, maxMs: 60_000 },
      log: createLogger({ level: 'error', write: () => undefined }),
    });

  it('a list read before the connection goes in hello with its levels; no session was started, one service process was', async () => {
    const hub = await welcomingHub();
    const cli = gatedCli();
    cli.release();
    const agent = newAgent(hub.port, cli.queryFn);
    try {
      await (agent.providers.get('claude') as ClaudeProvider).refreshModels();
      agent.start();
      await vi.waitFor(() => expect(hub.seen.some(m => m.type === 'hello')).toBe(true));
      const hello = helloPayload.parse(hub.seen.find(m => m.type === 'hello')!.payload);
      expect(hello.providerRegistry?.find(e => e.id === 'claude')?.models).toEqual([OPUS, HAIKU]);
      expect(cli.started).toHaveLength(1);
      expect(hub.seen.some(m => m.type.startsWith('session.'))).toBe(false);
    } finally {
      await agent.stop(100);
    }
  });

  it('a list read after the hello reaches the hub in agent.status once it has welcomed', async () => {
    const hub = await welcomingHub();
    const cli = gatedCli();
    const agent = newAgent(hub.port, cli.queryFn);
    try {
      agent.start();
      await vi.waitFor(() => expect(hub.seen.some(m => m.type === 'hello')).toBe(true));
      // the hello went without the list: the CLI has not answered yet
      expect(claudeOf(hub.seen.find(m => m.type === 'hello')!.payload)?.models).toBeUndefined();
      cli.release();
      await vi.waitFor(() => expect(hub.seen.some(m => m.type === 'agent.status' && claudeOf(m.payload)?.models)).toBe(true));
      expect(claudeOf(hub.seen.find(m => m.type === 'agent.status' && claudeOf(m.payload)?.models)!.payload)?.models).toEqual([OPUS, HAIKU]);
    } finally {
      await agent.stop(100);
    }
  });

  it('a CLI that cannot be started leaves hello without models and the agent connected', async () => {
    const hub = await welcomingHub();
    const agent = newAgent(hub.port, (() => {
      throw new Error('spawn claude ENOENT');
    }) as never);
    try {
      agent.start();
      await vi.waitFor(() => expect(hub.seen.some(m => m.type === 'hello')).toBe(true));
      const claude = claudeOf(hub.seen.find(m => m.type === 'hello')!.payload);
      expect(claude).toMatchObject({ id: 'claude', login: 'ok' });
      expect(claude?.models).toBeUndefined();
    } finally {
      await agent.stop(100);
    }
  });
});

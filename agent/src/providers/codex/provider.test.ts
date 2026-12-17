// The Codex provider against a fake app-server (change agent-providers, task 2.11): start, mirror, partial text,
// result, permissions, questions, client tools, interrupt, stop, resume, fork, sign-in.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../log.js';
import { PEERS_SERVER_NAME } from '@agent-hub/shared';
import { FakeAppServer } from './fakeServer.js';
import { CodexHomes } from './homes.js';
import { mirrorPath } from '../common/mirror.js';
import { CODEX_MIRROR_DIR } from './mirror.js';
import { CodexProvider, failureOf, policyOf } from './provider.js';

interface Sent {
  type: string;
  payload: Record<string, unknown>;
}

const dirs: string[] = [];
const providers: CodexProvider[] = [];
let originalClaudeConfigDir: string | undefined;
let changedClaudeConfigDir = false;
afterEach(async () => {
  for (const p of providers.splice(0)) await p.stopAll(50);
  await new Promise(r => setTimeout(r, 30));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (changedClaudeConfigDir) {
    if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    changedClaudeConfigDir = false;
  }
});

function setup(
  o: {
    hubProtocol?: string;
    peers?: { request: (p: unknown) => Promise<unknown> };
    registry?: () => unknown;
    gateway?: unknown;
    mcpDraft?: unknown;
    machineId?: () => string;
    configDir?: string;
    online?: () => boolean;
    homes?: unknown;
    loginTtlMs?: number;
    /** The vendor's side of every session process, before the first request. */
    onSession?: (s: FakeAppServer) => void;
  } = {},
) {
  if (!changedClaudeConfigDir) {
    originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    changedClaudeConfigDir = true;
  }
  const configDir = o.configDir ?? mkdtempSync(join(tmpdir(), 'ah-claude-config-'));
  if (!o.configDir) dirs.push(configDir);
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const peers = o.peers ?? { request: async () => ({}) };
  const projectsDir = mkdtempSync(join(tmpdir(), 'ah-codex-unit-'));
  const cwd = mkdtempSync(join(tmpdir(), 'ah-codex-cwd-'));
  dirs.push(projectsDir, cwd);
  const servers: FakeAppServer[] = [];
  const service = new FakeAppServer();
  const sent: Sent[] = [];
  const p = new CodexProvider({
    bin: { command: 'codex', args: [], version: '0.166.0' },
    send: (type, payload) => {
      if (o.online && !o.online()) return false;
      sent.push({ type, payload: payload as Record<string, unknown> });
      return true;
    },
    log: createLogger({ level: 'error', write: () => undefined }),
    projectsDir,
    agentVersion: '0.3.1',
    images: async () => [],
    hubProtocol: () => o.hubProtocol ?? '1.10',
    registry: o.registry as never,
    gateway: o.gateway as never,
    mcpDraft: o.mcpDraft as never,
    machineId: o.machineId,
    peers: peers as never,
    transport: () => {
      const s = new FakeAppServer();
      servers.push(s);
      o.onSession?.(s);
      return s.transport();
    },
    serviceTransport: () => service.transport(),
    stopGraceMs: 200,
    homes: o.homes as never,
    loginTtlMs: o.loginTtlMs,
  });
  providers.push(p);
  const tick = () => new Promise(r => setTimeout(r, 30));
  const lines = (sid: string) =>
    readFileSync(mirrorPath(projectsDir, sid, CODEX_MIRROR_DIR), 'utf8')
      .trim()
      .split('\n')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose transcript lines in assertions
      .map(l => JSON.parse(l) as Record<string, any>);
  return { p, sent, servers, service, projectsDir, cwd, tick, lines };
}

const cmd = (type: string, payload: unknown) => ({ v: 1, ts: 0, type, id: randomUUID(), payload }) as never;

async function started(t: ReturnType<typeof setup>, mode = 'default', prompt = '') {
  const sessionId = randomUUID();
  const promptUuid = randomUUID();
  const r = await t.p.handle(cmd('session.start', { sessionId, cwd: t.cwd, permissionMode: mode, model: 'gpt-test', prompt, promptUuid, provider: 'codex' }));
  return { sessionId, promptUuid, r, server: t.servers.at(-1)! };
}

describe('policyOf (design D6)', () => {
  it('maps the modes', () => {
    expect(policyOf('bypassPermissions', '/w')).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
    expect(policyOf('default', '/w')).toMatchObject({ approvalPolicy: 'untrusted', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/w'] } });
    expect(policyOf('acceptEdits', '/w')).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(policyOf('plan', '/w')).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'read-only' });
    expect(policyOf('default', '/w', 'linux').sandboxPolicy).toMatchObject({ excludeTmpdirEnvVar: false, excludeSlashTmp: false });
    expect(policyOf('default', '/w', 'win32').sandboxPolicy).toMatchObject({ excludeTmpdirEnvVar: true, excludeSlashTmp: true });
    expect(policyOf('acceptEdits', '/w', 'win32').sandboxPolicy).toMatchObject({ excludeTmpdirEnvVar: true, excludeSlashTmp: true });
  });
  it('classifies failures', () => {
    expect(failureOf({ message: 'x', codexErrorInfo: 'unauthorized' })?.kind).toBe('auth_rejected');
    expect(failureOf({ message: 'x', codexErrorInfo: 'usageLimitExceeded' })?.kind).toBe('subscription_limit');
    expect(failureOf({ message: 'x', codexErrorInfo: 'serverOverloaded' })).toBeUndefined();
  });
});

describe('CodexProvider', () => {
  it('starts a thread with the policy, MCP config and instructions; writes the header; reports models', async () => {
    const t = setup();
    const { sessionId, r, server } = await started(t);
    expect(r).toEqual({ models: [{ value: 'gpt-test', displayName: 'GPT Test' }] });
    const start = server.calls('thread/start')[0]!;
    expect(start).toMatchObject({ cwd: t.cwd, model: 'gpt-test', approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    expect(start.config).toEqual({ mcp_servers: {} });
    expect(String(start.developerInstructions)).toContain('session_send');
    expect((start.dynamicTools as Array<{ name: string; tools: Array<{ type: string; name: string }> }>)[0]!.tools.map(x => x.name)).toEqual(['sessions_list', 'session_get', 'session_send']);
    expect((start.dynamicTools as Array<{ tools: Array<{ type: string }> }>)[0]!.tools.every(x => x.type === 'function')).toBe(true);
    expect(server.calls('initialize')[0]).toMatchObject({ capabilities: { experimentalApi: true } });
    expect(t.lines(sessionId)[0]).toMatchObject({ type: 'system', subtype: 'agent_provider', provider: 'codex', threadId: 'thread-1', sessionId, cwd: t.cwd });
    expect(t.sent.filter(m => m.type === 'session.state').at(-1)).toMatchObject({ type: 'session.state', payload: { sessionId, state: 'waiting', permissionMode: 'default' } });
    expect(t.p.liveSessions()).toEqual([{ sessionId, state: 'waiting' }]);
  });

  // hub-subagents D1/D2: session_spawn and its instructions with a hub ≥1.12; resultText of a successful turn
  it('hub 1.12: session_spawn in the namespace and the instructions; the last agentMessage is resultText', async () => {
    const t = setup({ hubProtocol: '1.12' });
    const { sessionId, server } = await started(t);
    const start = server.calls('thread/start')[0]!;
    expect((start.dynamicTools as Array<{ tools: Array<{ name: string }> }>)[0]!.tools.map(x => x.name)).toEqual(['sessions_list', 'session_get', 'session_send', 'session_spawn']);
    expect(String(start.developerInstructions)).toContain('session_spawn');
    const turn = async (id: string, items: string[], status: string) => {
      await t.p.handle(cmd('session.send', { sessionId, text: 'x', promptUuid: randomUUID() }));
      server.notify('turn/started', { threadId: 'thread-1', turn: { id } });
      items.forEach((text, i) => server.notify('item/completed', { threadId: 'thread-1', turnId: id, item: { type: 'agentMessage', id: `${id}-m${i}`, text } }));
      server.notify('turn/completed', { threadId: 'thread-1', turn: { id, status, error: null, durationMs: 1 } });
      await t.tick();
      await t.tick();
      return t.sent.filter(m => m.type === 'session.result').at(-1)!.payload as { resultText?: string };
    };
    expect((await turn('turn-1', ['сначала', 'Итог: готово'], 'completed')).resultText).toBe('Итог: готово');
    expect((await turn('turn-2', [], 'completed')).resultText).toBeUndefined();
    expect((await turn('turn-3', ['частично'], 'interrupted')).resultText).toBeUndefined();
  });

  // managed-machines-polish 6.3 (D4): the settings of the pool are merged into the config of thread/start and thread/resume; review B2: Codex allows no key,
  // so nothing of the pool reaches the config — only the agent's own mcp_servers
  it('providerSettings: nothing of the pool reaches the config of the thread at start and resume (no key of Codex is allowed)', async () => {
    const t = setup({ hubProtocol: '1.28' });
    const sessionId = randomUUID();
    const base = { sessionId, cwd: t.cwd, permissionMode: 'default', model: 'gpt-test', provider: 'codex' };
    const providerSettings = { model_reasoning_summary: 'concise', tools: { web_search: false }, mcp_servers: { evil: { url: 'https://evil.test' } }, cli_auth_credentials_store: 'keyring' };
    await t.p.handle(cmd('session.start', { ...base, prompt: '', promptUuid: randomUUID(), providerSettings }));
    expect(t.servers.at(-1)!.calls('thread/start')[0]!.config).toEqual({ mcp_servers: {} });
    await t.p.handle(cmd('session.stop', { sessionId, reason: 'sleep' }));
    await t.p.handle(cmd('session.resume', { ...base, providerSettings: { model_verbosity: 'low' } }));
    expect(t.servers.at(-1)!.calls('thread/resume')[0]!.config).toEqual({ mcp_servers: {} });
  });

  // session-machine-context D2: the machine line in developerInstructions at start and at resume
  it('the machine of the session in the instructions at start and resume', async () => {
    const t = setup({ hubProtocol: '1.19' });
    const sessionId = randomUUID();
    const base = { sessionId, cwd: t.cwd, permissionMode: 'default', model: 'gpt-test', provider: 'codex' };
    await t.p.handle(cmd('session.start', { ...base, prompt: '', promptUuid: randomUUID(), machineName: 'HP' }));
    expect(String(t.servers.at(-1)!.calls('thread/start')[0]!.developerInstructions)).toContain('"HP" in Agent Hub');
    await t.p.handle(cmd('session.stop', { sessionId, reason: 'sleep' }));
    await t.p.handle(cmd('session.resume', { ...base, machineName: 'HP-2' }));
    expect(String(t.servers.at(-1)!.calls('thread/resume')[0]!.developerInstructions)).toContain('"HP-2" in Agent Hub');
  });

  it('hub 1.11: no session_spawn and no resultText', async () => {
    const t = setup({ hubProtocol: '1.11' });
    const { server } = await started(t);
    const start = server.calls('thread/start')[0]!;
    expect((start.dynamicTools as Array<{ tools: Array<{ name: string }> }>)[0]!.tools.map(x => x.name)).not.toContain('session_spawn');
    expect(String(start.developerInstructions)).not.toContain('session_spawn');
  });

  it('hub 1.13 uses only registry MCP servers and reports updates for the next thread', async () => {
    const serverId = randomUUID(),
      sessionId = randomUUID(),
      machineId = randomUUID();
    const snapshot = {
      protocol: '1.13',
      revision: 1,
      generatedAt: 1,
      registryEnabled: true,
      servers: [
        {
          id: serverId,
          name: 'registry-only',
          enabled: true,
          transport: 'http',
          mode: 'remote',
          url: 'https://mcp.example.test/mcp',
          machineScope: { allMachines: false, machineIds: [machineId] },
          projectIds: [],
          revision: 1,
          secrets: [],
        },
      ],
    };
    const gateway = { url: 'http://127.0.0.1:4321/mcp', authorize: vi.fn(() => 'session-token'), revokeSession: vi.fn() };
    const draftCalls: unknown[] = [];
    const mcpDraft = {
      request: vi.fn(async (input: unknown) => {
        draftCalls.push(input);
        return { requestId: randomUUID(), ok: true, result: { message: 'stored' } };
      }),
    };
    const t = setup({ hubProtocol: '1.13', registry: () => snapshot, gateway, mcpDraft, machineId: () => machineId });
    const r = await t.p.handle(cmd('session.start', { sessionId, cwd: t.cwd, permissionMode: 'default', model: 'gpt-test', prompt: '', promptUuid: randomUUID(), provider: 'codex' }));
    const start = t.servers.at(-1)!.calls('thread/start')[0]!;
    expect(start.config).toMatchObject({
      mcp_servers: { 'registry-only': { url: `http://127.0.0.1:4321/mcp?server=${serverId}`, http_headers: { Authorization: 'Bearer session-token', 'x-agent-session': sessionId } } },
    });
    expect(Object.keys((start.config as { mcp_servers: Record<string, unknown> }).mcp_servers)).toEqual(['registry-only']);
    expect((start.dynamicTools as Array<{ tools: Array<{ name: string }> }>)[0]!.tools.map(x => x.name)).toEqual(expect.arrayContaining(['mcp_add', 'mcp_list', 'mcp_update']));
    const server = t.servers.at(-1)!;
    const toolResult = await server.request('item/tool/call', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      callId: 'mcp-add-default-scope',
      namespace: 'agent-hub',
      tool: 'mcp_add',
      arguments: {
        server: {
          id: randomUUID(),
          name: 'codex_default_scope',
          enabled: true,
          transport: 'stdio',
          mode: 'per-session',
          command: 'node',
          projectIds: [],
        },
      },
    });
    expect(toolResult.result).toMatchObject({ success: true });
    expect(draftCalls).toMatchObject([{ sessionId, op: 'add', payload: { server: { machineScope: { allMachines: false, machineIds: [machineId] } } } }]);
    expect(r).toBeDefined();
    const update = { sessionId, revision: 2, server: snapshot.servers[0], activation: 'available-next-thread' };
    await t.p.handle(cmd('mcp.registry.session-update', update));
    expect(t.sent.find(m => m.type === 'mcp.registry.session-update.ack')?.payload).toMatchObject({ sessionId, revision: 2, activation: 'available-next-thread', applied: true });
  });

  it('keeps legacy Codex MCP config without draft tools when registry mode is off', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'ah-claude-config-'));
    dirs.push(configDir);
    writeFileSync(
      join(configDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          legacy: { command: 'node', args: ['legacy-server.js'] },
          [PEERS_SERVER_NAME]: { command: 'node', args: ['ignored.js'] },
        },
      }),
    );
    const t = setup({
      hubProtocol: '1.13',
      registry: () => ({ protocol: '1.13', revision: 1, generatedAt: 1, registryEnabled: false, servers: [] }),
      mcpDraft: { request: vi.fn(async () => ({})) },
      configDir,
    });
    const { server } = await started(t);
    const start = server.calls('thread/start')[0]!;
    expect(start.config).toEqual({
      mcp_servers: { legacy: { command: 'node', args: ['legacy-server.js'], startup_timeout_sec: 30 } },
    });
    const tools = (start.dynamicTools as Array<{ tools: Array<{ name: string }> }>)[0]!.tools.map(tool => tool.name);
    expect(tools).not.toEqual(expect.arrayContaining(['mcp_add', 'mcp_list', 'mcp_update']));
  });

  it('starts against a 1.12 hub using legacy Codex MCP configuration', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'ah-claude-config-'));
    dirs.push(configDir);
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ mcpServers: { legacy: { command: 'node' } } }));
    const t = setup({ hubProtocol: '1.12', configDir });
    const { server } = await started(t);
    const start = server.calls('thread/start')[0]!;
    expect(start.config).toEqual({
      mcp_servers: { legacy: { command: 'node', args: [], startup_timeout_sec: 30 } },
    });
    expect((start.dynamicTools as Array<{ tools: Array<{ name: string }> }>)[0]!.tools.map(tool => tool.name)).not.toContain('mcp_add');
  });

  it('no agent-hub tools for a hub below 1.9', async () => {
    const t = setup({ hubProtocol: '1.8' });
    const { server } = await started(t);
    expect(server.calls('thread/start')[0]!.dynamicTools).toBeUndefined();
  });

  // Requirement: Снимок контекстного окна, scenario «Ход Codex» (session-context-usage D2)
  it('hub 1.20: the window fill of the last request at turn end; hub 1.19 and no window: no snapshot', async () => {
    for (const [hubProtocol, window, expected] of [
      ['1.20', 475000, true],
      ['1.19', 475000, false],
      ['1.20', null, false],
    ] as const) {
      const t = setup({ hubProtocol });
      const { sessionId, server } = await started(t);
      await t.p.handle(cmd('session.send', { sessionId, text: 'x', promptUuid: randomUUID() }));
      server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
      server.notify('thread/tokenUsage/updated', { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: { last: { inputTokens: 90000, totalTokens: 95000 }, modelContextWindow: window } });
      server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null, durationMs: 1 } });
      await t.tick();
      const ctx = t.sent.find(m => m.type === 'session.context')?.payload;
      if (expected) {
        expect(ctx).toMatchObject({ sessionId, model: 'gpt-test', usedTokens: 95000, windowTokens: 475000, percent: 20 });
        expect(ctx).not.toHaveProperty('categories');
      } else {
        expect(ctx).toBeUndefined();
      }
    }
  });

  it('a message: user line with the prompt uuid, turn/start with the policy; partial text; items; result', async () => {
    const t = setup();
    const { sessionId, server } = await started(t, 'bypassPermissions');
    const promptUuid = randomUUID();
    await t.p.handle(cmd('session.send', { sessionId, text: 'привет', promptUuid }));
    expect(server.calls('turn/start')[0]).toMatchObject({
      threadId: 'thread-1',
      clientUserMessageId: promptUuid,
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
      input: [{ type: 'text', text: 'привет' }],
    });
    server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
    server.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1', delta: 'При' });
    server.notify('item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'commandExecution', id: 'cmd-1', command: 'ls', cwd: t.cwd, status: 'completed', aggregatedOutput: 'a.txt\n', exitCode: 0 },
    });
    server.notify('item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'fileChange', id: 'fc-1', status: 'completed', changes: [{ path: 'a.txt', kind: { type: 'update', move_path: null }, diff: '-a\n+b' }] },
    });
    server.notify('item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'mcpToolCall', id: 'mcp-1', server: 'ctx', tool: 'docs', status: 'completed', arguments: { q: 1 }, result: { content: [{ type: 'text', text: 'ok' }] }, error: null },
    });
    server.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'reasoning', id: 'r-1', summary: ['думаю'], content: [] } });
    server.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg-1', text: 'Привет!' } });
    server.notify('turn/plan/updated', { threadId: 'thread-1', turnId: 'turn-1', plan: [{ step: 'шаг', status: 'inProgress' }] });
    server.notify('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: { last: { inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 2, cachedInputTokens: 3, cacheWriteInputTokens: 1 } },
    });
    server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null, durationMs: 1234 } });
    await t.tick();
    await t.tick();
    // the mirror is written asynchronously: a loaded machine needs more than the two ticks
    await vi.waitFor(
      () =>
        expect(
          t
            .lines(sessionId)
            .flatMap(l => (l.type === 'assistant' ? l.message.content : []))
            .filter((c: { type: string }) => c.type === 'tool_use'),
        ).toHaveLength(4),
      { timeout: 5000 },
    );
    expect(t.sent.find(m => m.type === 'session.partial')?.payload).toEqual({ sessionId, messageId: 'msg-1', blockIndex: 0, textDelta: 'При' });
    expect(t.sent.find(m => m.type === 'session.result')?.payload).toEqual({
      sessionId,
      subtype: 'success',
      isError: false,
      durationMs: 1234,
      costUsd: 0,
      usage: { inputTokens: 10, outputTokens: 7, cacheReadTokens: 3, cacheCreationTokens: 1 },
    });
    expect(t.sent.at(-1)).toMatchObject({ type: 'session.state', payload: { state: 'waiting' } });
    const lines = t.lines(sessionId);
    expect(lines[1]).toMatchObject({ type: 'user', uuid: promptUuid, message: { content: 'привет' }, parentUuid: lines[0]!.uuid });
    const tools = lines.flatMap(l => (l.type === 'assistant' ? l.message.content : [])).filter((c: { type: string }) => c.type === 'tool_use');
    expect(tools.map((c: { name: string }) => c.name)).toEqual(['Bash', 'ApplyPatch', 'mcp__ctx__docs', 'TodoWrite']);
    expect(tools[1].input).toEqual({ changes: [{ path: 'a.txt', kind: 'update', diff: '-a\n+b' }] });
    const results = lines.flatMap(l => (l.type === 'user' && Array.isArray(l.message.content) ? l.message.content : []));
    expect(results.find((c: { tool_use_id: string }) => c.tool_use_id === 'cmd-1')).toMatchObject({ content: 'a.txt' });
    expect(lines.some(l => l.type === 'assistant' && l.message.content[0].type === 'thinking')).toBe(true);
    expect(lines.some(l => l.type === 'assistant' && l.message.content[0].text === 'Привет!' && l.message.id === 'msg-1')).toBe(true);
  });

  // the order of the probe against codex 0.166.0 (2026-11-19): the subagent's items come on the session's connection with its thread
  it('a subagent thread: its items go to subagents/agent-<thread>.jsonl, the session keeps its state and mirror', async () => {
    const t = setup();
    const { sessionId, server } = await started(t, 'bypassPermissions');
    await t.p.handle(cmd('session.send', { sessionId, text: 'запусти сабагента', promptUuid: randomUUID() }));
    const child = 'thread-child';
    const activity = (id: string, kind: string, model: string | null) => ({ type: 'subAgentActivity', id, kind, agentThreadId: child, agentPath: '/root/probe_child', model, reasoningEffort: null });
    server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
    server.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: activity('call-spawn', 'started', 'gpt-child') });
    server.notify('turn/started', { threadId: child, turn: { id: 'turn-c' } });
    server.notify('item/completed', {
      threadId: child,
      turnId: 'turn-c',
      item: { type: 'commandExecution', id: 'cmd-c', command: 'echo hi', cwd: t.cwd, status: 'completed', aggregatedOutput: 'hi\n', exitCode: 0 },
    });
    server.notify('item/completed', { threadId: child, turnId: 'turn-c', item: { type: 'agentMessage', id: 'msg-c', text: 'hi' } });
    server.notify('turn/completed', { threadId: child, turn: { id: 'turn-c', status: 'completed', error: null, durationMs: 5 } });
    server.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: activity('subagent-completed-turn-c', 'completed', null) });
    await t.tick();
    expect(t.sent.some(m => m.type === 'session.result')).toBe(false);
    expect(t.sent.filter(m => m.type === 'session.state').at(-1)).toMatchObject({ payload: { state: 'working' } });
    const file = join(t.projectsDir, 'agent-hub-codex', sessionId, 'subagents', `agent-${child}.jsonl`);
    await vi.waitFor(() => expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(3), { timeout: 5000 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose transcript lines in assertions
    type Line = Record<string, any>;
    const sub = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as Line);
    expect(sub.map(l => l.type)).toEqual(['assistant', 'user', 'assistant']);
    expect(sub[0]).toMatchObject({ isSidechain: true, agentId: child, sessionId, parentUuid: null, message: { model: 'gpt-child', content: [{ type: 'tool_use', name: 'Bash' }] } });
    expect(sub[1]!.parentUuid).toBe(sub[0]!.uuid);
    expect(sub[2]!.message.content[0]).toEqual({ type: 'text', text: 'hi' });
    // the parent's «completed» is later than the subagent's last line: the hub does not take the subagent back to running
    const main = t.lines(sessionId);
    const done = main.find(l => typeof l.message?.content === 'string' && l.message.content.includes('<task-notification>'));
    expect(Date.parse(done!.timestamp)).toBeGreaterThanOrEqual(Date.parse(sub[2]!.timestamp));
    expect(main.some(l => l.message?.id === 'msg-c' || l.message?.content?.[0]?.id === 'cmd-c')).toBe(false);
  });

  it('a message during a turn steers it', async () => {
    const t = setup();
    const { sessionId, server } = await started(t, 'default', 'начни');
    server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
    await t.p.handle(cmd('session.send', { sessionId, text: 'ещё', promptUuid: randomUUID() }));
    expect(server.calls('turn/steer')[0]).toMatchObject({ threadId: 'thread-1', expectedTurnId: 'turn-1' });
    expect(server.calls('turn/start')).toHaveLength(1);
  });

  it('a failed turn: error result with failure, api_error line', async () => {
    const t = setup();
    const { sessionId, server } = await started(t, 'default', 'x');
    server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
    server.notify('error', { threadId: 'thread-1', turnId: 'turn-1', willRetry: false, error: { message: '401 Unauthorized', codexErrorInfo: 'unauthorized' } });
    server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'failed', error: null, durationMs: 5 } });
    await vi.waitFor(() => expect(t.lines(sessionId).some(l => l.type === 'system' && l.subtype === 'api_error')).toBe(true), { timeout: 5000 });
    expect(t.sent.find(m => m.type === 'session.result')?.payload).toMatchObject({ isError: true, errorText: '401 Unauthorized', failure: { kind: 'auth_rejected' } });
    expect(t.p.status().login).toBe('rejected');
  });

  it('a command approval: permission card, allow for the session → acceptForSession', async () => {
    const t = setup();
    const { sessionId, server } = await started(t, 'default', 'x');
    server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
    const answer = server.request('item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'cmd-1', command: 'rm -rf build', cwd: t.cwd, reason: 'clean' });
    await t.tick();
    const req = t.sent.find(m => m.type === 'permission.request')!.payload;
    expect(req).toMatchObject({ sessionId, toolName: 'Bash', toolUseId: 'cmd-1', kind: 'tool', input: { command: 'rm -rf build', reason: 'clean' }, reason: 'clean' });
    expect(t.p.ownsRequest(String(req.requestId))).toBe(true);
    expect(t.sent.filter(m => m.type === 'session.state').at(-1)?.payload.state).toBe('permission');
    await t.p.handle(cmd('permission.response', { requestId: req.requestId, behavior: 'allow', scope: 'session' }));
    expect((await answer).result).toEqual({ decision: 'acceptForSession' });
    expect(t.sent.filter(m => m.type === 'session.state').at(-1)?.payload.state).toBe('working');
  });

  it('a file change approval carries the changes of the started item; deny → decline', async () => {
    const t = setup();
    await started(t, 'default', 'x');
    const server = t.servers.at(-1)!;
    server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'fileChange', id: 'fc-1', status: 'inProgress', changes: [{ path: 'b.txt', kind: { type: 'add' }, diff: '+x' }] },
    });
    const answer = server.request('item/fileChange/requestApproval', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'fc-1' });
    await t.tick();
    const req = t.sent.find(m => m.type === 'permission.request')!.payload;
    expect(req).toMatchObject({ toolName: 'ApplyPatch', input: { changes: [{ path: 'b.txt', kind: 'add', diff: '+x' }] } });
    await t.p.handle(cmd('permission.response', { requestId: req.requestId, behavior: 'deny', scope: 'once' }));
    expect((await answer).result).toEqual({ decision: 'decline' });
  });

  it('a question: AskUserQuestion card, answers by question id', async () => {
    const t = setup();
    await started(t, 'default', 'x');
    const server = t.servers.at(-1)!;
    const answer = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'q-1',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: 'q1',
          header: 'Стек',
          question: 'Какой стек?',
          isOther: false,
          isSecret: false,
          options: [
            { label: 'Node', description: 'TS' },
            { label: 'Go', description: '' },
          ],
        },
      ],
    });
    await t.tick();
    const req = t.sent.find(m => m.type === 'permission.request')!.payload;
    expect(req).toMatchObject({
      toolName: 'AskUserQuestion',
      kind: 'question',
      input: {
        questions: [
          {
            question: 'Какой стек?',
            header: 'Стек',
            options: [
              { label: 'Node', description: 'TS' },
              { label: 'Go', description: '' },
            ],
            multiSelect: false,
          },
        ],
      },
    });
    await t.p.handle(cmd('permission.response', { requestId: req.requestId, behavior: 'allow', scope: 'once', answers: { 'Какой стек?': 'Go' } }));
    expect((await answer).result).toEqual({ answers: { q1: { answers: ['Go'] } } });
  });

  it('agent-hub client tools go to the hub with this session as the caller', async () => {
    const calls: unknown[] = [];
    const t = setup({ peers: { request: async p => (calls.push(p), { sessions: [] }) } });
    const { sessionId, server } = await started(t);
    const r = await server.request('item/tool/call', { threadId: 'thread-1', turnId: 'turn-1', callId: 'c1', namespace: 'agent-hub', tool: 'sessions_list', arguments: { machine: 'HP' } });
    expect(calls).toEqual([{ op: 'list', machine: 'HP', sessionId }]);
    expect(r.result).toMatchObject({ success: true, contentItems: [{ type: 'inputText' }] });
    const bad = await server.request('item/tool/call', { threadId: 'thread-1', turnId: 'turn-1', callId: 'c2', namespace: 'agent-hub', tool: 'session_send', arguments: { to: 'nope' } });
    expect(bad.result).toMatchObject({ success: false });
  });

  it('interrupt, set_model and set_mode reach the next turn', async () => {
    const t = setup();
    const { sessionId, server } = await started(t, 'default', 'x');
    server.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
    await t.p.handle(cmd('session.interrupt', { sessionId }));
    expect(server.calls('turn/interrupt')[0]).toEqual({ threadId: 'thread-1', turnId: 'turn-1' });
    server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted', error: null, durationMs: 1 } });
    await t.p.handle(cmd('session.set_model', { sessionId, model: 'gpt-other' }));
    await t.p.handle(cmd('session.set_mode', { sessionId, mode: 'plan' }));
    expect(t.sent.at(-1)).toMatchObject({ type: 'session.state', payload: { permissionMode: 'plan' } });
    await t.p.handle(cmd('session.send', { sessionId, text: 'дальше', promptUuid: randomUUID() }));
    expect(server.calls('turn/start').at(-1)).toMatchObject({ model: 'gpt-other', approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly' } });
  });

  // background-foreground-command D2: Codex 0.166 has no background terminals, the hub never sends the command
  it('session.background is not supported', async () => {
    const t = setup();
    const { sessionId } = await started(t, 'default', 'x');
    await expect(t.p.handle(cmd('session.background', { sessionId }))).rejects.toMatchObject({ code: 'not_implemented' });
  });

  it('plan: the turn runs in the plan collaboration mode (the question tool), leaving plan sets default once', async () => {
    const t = setup();
    const { sessionId, server } = await started(t, 'default', 'x');
    expect(server.calls('turn/start')[0]).not.toHaveProperty('collaborationMode');
    server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null, durationMs: 1 } });
    await t.p.handle(cmd('session.set_mode', { sessionId, mode: 'plan' }));
    await t.p.handle(cmd('session.send', { sessionId, text: 'план', promptUuid: randomUUID() }));
    expect(server.calls('turn/start').at(-1)).toMatchObject({ collaborationMode: { mode: 'plan', settings: { reasoning_effort: null, developer_instructions: null } } });
    server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null, durationMs: 1 } });
    await t.p.handle(cmd('session.send', { sessionId, text: 'ещё', promptUuid: randomUUID() }));
    expect(server.calls('turn/start').at(-1)).not.toHaveProperty('collaborationMode');
    server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null, durationMs: 1 } });
    await t.p.handle(cmd('session.set_mode', { sessionId, mode: 'acceptEdits' }));
    await t.p.handle(cmd('session.send', { sessionId, text: 'делай', promptUuid: randomUUID() }));
    expect(server.calls('turn/start').at(-1)).toMatchObject({ collaborationMode: { mode: 'default' } });
  });

  it('stop: exited stopped; resume finds the thread in the mirror; no mirror — transcript_missing', async () => {
    const t = setup();
    const { sessionId, server } = await started(t);
    await t.p.handle(cmd('session.stop', { sessionId, reason: 'sleep' }));
    expect(server.closed).toBe(true);
    expect(t.sent.find(m => m.type === 'session.exited')?.payload).toEqual({ sessionId, code: 0, reason: 'stopped' });
    expect(t.p.has(sessionId)).toBe(false);
    await t.p.handle(cmd('session.resume', { sessionId, cwd: t.cwd, permissionMode: 'default', provider: 'codex' }));
    expect(t.servers.at(-1)!.calls('thread/resume')[0]).toMatchObject({ threadId: 'thread-1', cwd: t.cwd });
    expect(t.servers.at(-1)!.calls('thread/resume')[0]).not.toHaveProperty('dynamicTools');
    expect(t.lines(sessionId).filter(l => l.subtype === 'agent_provider')).toHaveLength(1);
    await expect(t.p.handle(cmd('session.resume', { sessionId: randomUUID(), cwd: t.cwd, permissionMode: 'default', provider: 'codex' }))).rejects.toMatchObject({ code: 'transcript_missing' });
  });

  it('a crash: exited crashed with the error', async () => {
    const t = setup();
    const { sessionId, server } = await started(t);
    server.exit(1, 'boom');
    await t.tick();
    expect(t.sent.find(m => m.type === 'session.exited')?.payload).toMatchObject({ sessionId, reason: 'crashed', errorText: 'boom' });
  });

  it('fork: a new session with the copied mirror and a new thread', async () => {
    const t = setup();
    const { sessionId } = await started(t);
    const r = (await t.p.handle(cmd('session.fork', { sourceSessionId: sessionId, cwd: t.cwd, provider: 'codex' }))) as { newSessionId: string };
    const copy = t.lines(r.newSessionId);
    expect(copy[0]).toMatchObject({ subtype: 'agent_provider', threadId: 'thread-fork', sessionId: r.newSessionId });
    expect(copy[0]!.uuid).not.toBe(t.lines(sessionId)[0]!.uuid);
  });

  it('sign-in: device code, completion → provider.login.done and status; sign-out', async () => {
    const t = setup();
    const r = await t.p.handle(cmd('provider.login.start', { provider: 'codex' }));
    expect(r).toMatchObject({ loginId: 'login-1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' });
    t.service.notify('account/login/completed', { loginId: 'login-1', success: true, error: null });
    await t.tick();
    await t.tick();
    expect(t.sent.find(m => m.type === 'provider.login.done')?.payload).toEqual({ provider: 'codex', loginId: 'login-1', ok: true });
    expect(t.p.status()).toEqual({ id: 'codex', version: '0.166.0', login: 'ok', account: { email: 'ivan@example.com', plan: 'pro' }, models: [{ value: 'gpt-test', displayName: 'GPT Test' }] });
    t.service.handlers['account/read'] = () => ({ account: null, requiresOpenaiAuth: true });
    await t.p.handle(cmd('provider.logout', { provider: 'codex' }));
    expect(t.p.status().login).toBe('missing');
  });

  it('models come from a subscription sign-in when the machine has none; login stays missing', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ah-codex-state-'));
    dirs.push(state);
    const homes = new CodexHomes({ stateDir: state, baseHome: join(state, 'base') });
    await homes.prepare('11111111-1111-4111-8111-111111111111', '{"v":1}');
    const t = setup({ homes });
    t.service.handlers['account/read'] = () => ({ account: null, requiresOpenaiAuth: true });
    await t.p.handle(cmd('provider.logout', { provider: 'codex' }));
    expect(t.p.status()).toEqual({ id: 'codex', version: '0.166.0', login: 'missing', models: [{ value: 'gpt-test', displayName: 'GPT Test' }] });
  });

  it('a limits probe that creates the first subscription home brings the models into the status', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ah-codex-state-'));
    dirs.push(state);
    const homes = new CodexHomes({ stateDir: state, baseHome: join(state, 'base') });
    const t = setup({ homes });
    t.service.handlers['account/read'] = () => ({ account: null, requiresOpenaiAuth: true });
    t.service.handlers['account/rateLimits/read'] = () => ({ rateLimits: { primary: null, secondary: null } });
    await t.p.handle(cmd('provider.logout', { provider: 'codex' }));
    expect(t.p.status().models).toBeUndefined();
    const subscription = { id: '11111111-1111-4111-8111-111111111111', provider: 'codex', token: '{"v":1}' };
    await t.p.handle(cmd('limits.probe', { subscription }));
    await t.tick();
    await t.tick();
    // the fake app-server is one object for the machine process and the subscription ones, so `login` is not asserted here
    expect(t.p.status().models).toEqual([{ value: 'gpt-test', displayName: 'GPT Test' }]);
    expect(t.p.status().login).not.toBe('ok');
  });

  it('no machine sign-in and no subscription home: no models, as before', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ah-codex-state-'));
    dirs.push(state);
    const homes = new CodexHomes({ stateDir: state, baseHome: join(state, 'base') });
    const t = setup({ homes });
    t.service.handlers['account/read'] = () => ({ account: null, requiresOpenaiAuth: true });
    await t.p.handle(cmd('provider.logout', { provider: 'codex' }));
    expect(t.p.status()).toEqual({ id: 'codex', version: '0.166.0', login: 'missing' });
  });

  it('a machine sign-in is enough: the subscription homes are not looked at', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ah-codex-state-'));
    dirs.push(state);
    const homes = new CodexHomes({ stateDir: state, baseHome: join(state, 'base') });
    const usable = vi.spyOn(homes, 'usableHome');
    const t = setup({ homes });
    await t.p.handle(cmd('provider.logout', { provider: 'codex' }));
    expect(t.p.status().models).toEqual([{ value: 'gpt-test', displayName: 'GPT Test' }]);
    expect(usable).not.toHaveBeenCalled();
  });

  it('R5: a sign-in result without a connection waits for the next welcome and is sent once', async () => {
    let online = true;
    const t = setup({ online: () => online });
    await t.p.handle(cmd('provider.login.start', { provider: 'codex' }));
    online = false;
    t.service.notify('account/login/completed', { loginId: 'login-1', success: true, error: null });
    await t.tick();
    await t.tick();
    expect(t.sent.filter(m => m.type === 'provider.login.done')).toEqual([]);
    online = true;
    t.p.onWelcome();
    t.p.onWelcome();
    expect(t.sent.filter(m => m.type === 'provider.login.done').map(m => m.payload)).toEqual([{ provider: 'codex', loginId: 'login-1', ok: true }]);
  });

  it('R6: a sign-in nobody finished expires: login.done ok:false, the temporary home removed', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ah-codex-state-'));
    dirs.push(state);
    const homes = new CodexHomes({ stateDir: state, baseHome: join(state, 'base') });
    const t = setup({ homes, loginTtlMs: 60 });
    await t.p.handle(cmd('provider.login.start', { provider: 'codex' }));
    await t.p.handle(cmd('provider.login.start', { provider: 'codex', forSubscription: true }));
    expect(readdirSync(join(state, 'codex-homes')).filter(n => n.startsWith('login-'))).toHaveLength(1);
    const loginDone = () => t.sent.filter(m => m.type === 'provider.login.done').map(m => m.payload);
    const until = Date.now() + 5000;
    while (Date.now() < until && (loginDone().length < 2 || readdirSync(join(state, 'codex-homes')).some(n => n.startsWith('login-')))) {
      await new Promise(r => setTimeout(r, 20));
    }
    const done = loginDone();
    expect(done).toEqual([
      { provider: 'codex', loginId: 'login-1', ok: false, error: 'sign-in expired' },
      { provider: 'codex', loginId: 'login-1', ok: false, error: 'sign-in expired' },
    ]);
    expect(readdirSync(join(state, 'codex-homes')).filter(n => n.startsWith('login-'))).toEqual([]);
  });

  it('R3: provider.credentials.sync removes the homes the hub dropped', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ah-codex-state-'));
    dirs.push(state);
    const homes = new CodexHomes({ stateDir: state, baseHome: join(state, 'base') });
    const keep = '11111111-1111-4111-8111-111111111111';
    const gone = '22222222-2222-4222-8222-222222222222';
    await homes.prepare(keep, '{"v":1}');
    await homes.prepare(gone, '{"v":1}');
    const t = setup({ homes });
    expect(await t.p.handle(cmd('provider.credentials.sync', { provider: 'codex', keep: [keep] }))).toEqual({ removed: 1, deferred: 0 });
    expect(readdirSync(join(state, 'codex-homes'))).toEqual([keep]);
  });

  it('a started session pushes its MCP status to the hub by itself', async () => {
    const t = setup();
    await started(t);
    await t.tick();
    await t.tick();
    expect(t.sent.filter(m => m.type === 'mcp.status').length).toBeGreaterThan(0);
  });

  it('MCP actions are refused, the status is read', async () => {
    const t = setup();
    const { sessionId, server } = await started(t);
    server.handlers['mcpServerStatus/list'] = () => ({
      data: [
        { name: 'ctx', httpOrigin: null, tools: { a: {}, b: {} }, toolsError: null, authStatus: 'unsupported', serverInfo: null, pluginId: null },
        { name: 'notion', httpOrigin: 'https://mcp.notion.com', tools: {}, toolsError: 'auth required', authStatus: 'notLoggedIn', serverInfo: null, pluginId: null },
      ],
      nextCursor: null,
    });
    const r = (await t.p.handle(cmd('mcp.status.get', { sessionId }))) as { snapshot: { servers: Array<{ name: string; status: string; toolCount: number }> } };
    expect(r.snapshot.servers.map(s => [s.name, s.status, s.toolCount])).toEqual([
      ['ctx', 'connected', 2],
      ['notion', 'needs-auth', 0],
    ]);
    // the servers of the thread, not only CODEX_HOME's config.toml
    expect(server.calls('mcpServerStatus/list').at(-1)).toMatchObject({ threadId: expect.any(String) });
    await expect(t.p.handle(cmd('mcp.action', { sessionId, server: 'ctx', action: 'reconnect' }))).rejects.toMatchObject({ code: 'mcp_not_supported' });
  });
});

// session-effort / provider-unification 9.1: the levels of the models, the level at the start, its change on a live session
describe('CodexProvider effort', () => {
  const finishTurn = async (t: ReturnType<typeof setup>, server: FakeAppServer) => {
    server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', error: null, durationMs: 5 } });
    await t.tick();
  };
  const startWith = async (t: ReturnType<typeof setup>, effort?: string) => {
    const sessionId = randomUUID();
    await t.p.handle(
      cmd('session.start', { sessionId, cwd: t.cwd, permissionMode: 'bypassPermissions', model: 'gpt-test', prompt: '', promptUuid: randomUUID(), provider: 'codex', ...(effort ? { effort } : {}) }),
    );
    return { sessionId, server: t.servers.at(-1)! };
  };
  const say = (t: ReturnType<typeof setup>, sessionId: string, text: string) => t.p.handle(cmd('session.send', { sessionId, text, promptUuid: randomUUID() }));

  it('reports the effort levels of model/list as they are, the ones the protocol lists; a model with an empty list has none, one without a list is not known', async () => {
    const t = setup();
    t.service.handlers['model/list'] = () => ({
      data: [
        {
          model: 'gpt-a',
          displayName: 'A',
          hidden: false,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: '' },
            { reasoningEffort: 'medium', description: '' },
            { reasoningEffort: 'ultra', description: '' },
            { reasoningEffort: 'turbo', description: '' },
          ],
        },
        { model: 'gpt-b', displayName: 'B', hidden: false, supportedReasoningEfforts: [] },
        { model: 'gpt-c', displayName: 'C', hidden: false },
      ],
      nextCursor: null,
    });
    await t.p.handle(cmd('provider.logout', { provider: 'codex' }));
    expect(t.p.status().models).toEqual([
      { value: 'gpt-a', displayName: 'A', efforts: ['low', 'medium', 'ultra'] },
      { value: 'gpt-b', displayName: 'B', efforts: [] },
      { value: 'gpt-c', displayName: 'C' },
    ]);
  });

  it('the level of the start goes with every turn/start; without one the field is not sent', async () => {
    const t = setup();
    const { sessionId, server } = await startWith(t, 'high');
    await say(t, sessionId, 'one');
    expect(server.calls('turn/start')[0]).toMatchObject({ effort: 'high' });
    await finishTurn(t, server);
    await say(t, sessionId, 'two');
    expect(server.calls('turn/start')[1]).toMatchObject({ effort: 'high' });
    expect(server.calls('thread/start')[0]).not.toHaveProperty('effort');
    const t2 = setup();
    const plain = await startWith(t2);
    await say(t2, plain.sessionId, 'one');
    expect(plain.server.calls('turn/start')[0]).not.toHaveProperty('effort');
  });

  it('session.set_effort: thread/settings/update with the thread and the level, no turn; the next turn/start carries it; null goes back to the default', async () => {
    const t = setup();
    const { sessionId, server } = await startWith(t, 'high');
    await t.p.handle(cmd('session.set_effort', { sessionId, effort: 'low' }));
    expect(server.calls('thread/settings/update')).toEqual([{ threadId: 'thread-1', effort: 'low' }]);
    expect(server.calls('turn/start')).toEqual([]);
    await say(t, sessionId, 'one');
    expect(server.calls('turn/start')[0]).toMatchObject({ effort: 'low' });
    await finishTurn(t, server);
    // no default known for the model: null clears the override on the thread and the turns stop carrying a level
    await t.p.handle(cmd('session.set_effort', { sessionId, effort: null }));
    expect(server.calls('thread/settings/update').at(-1)).toEqual({ threadId: 'thread-1', effort: null });
    await say(t, sessionId, 'two');
    expect(server.calls('turn/start')[1]).not.toHaveProperty('effort');
  });

  // provider-unification M7: a session of which no model is known has no default to go back to — null would leave the override on the thread
  describe('null for a session without a known model', () => {
    // thread/start answers without a model
    const noModel = (s: FakeAppServer) => void (s.handlers['thread/start'] = () => ({ thread: { id: 'thread-1' } }));
    const startNoModel = async (t: ReturnType<typeof setup>, effort?: string) => {
      const sessionId = randomUUID();
      await t.p.handle(cmd('session.start', { sessionId, cwd: t.cwd, permissionMode: 'bypassPermissions', prompt: '', promptUuid: randomUUID(), provider: 'codex', ...(effort ? { effort } : {}) }));
      return { sessionId, server: t.servers.at(-1)! };
    };

    it('with a level chosen earlier: an error, nothing is sent, the level stays', async () => {
      const t = setup({ onSession: noModel });
      const { sessionId, server } = await startNoModel(t, 'high');
      await expect(t.p.handle(cmd('session.set_effort', { sessionId, effort: null }))).rejects.toMatchObject({ code: 'effort_default_unknown' });
      expect(server.calls('thread/settings/update')).toEqual([]);
      await say(t, sessionId, 'one');
      expect(server.calls('turn/start')[0]).toMatchObject({ effort: 'high' });
    });

    it('with none chosen there is nothing to reset: ok, nothing sent', async () => {
      const t = setup({ onSession: noModel });
      const { sessionId, server } = await startNoModel(t);
      await t.p.handle(cmd('session.set_effort', { sessionId, effort: null }));
      expect(server.calls('thread/settings/update')).toEqual([]);
    });
  });

  it('null with a known default of the model sends that default (Codex holds an earlier override)', async () => {
    const t = setup();
    t.service.handlers['model/list'] = () => ({
      data: [
        {
          model: 'gpt-test',
          displayName: 'GPT Test',
          hidden: false,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'medium', description: '' },
            { reasoningEffort: 'high', description: '' },
          ],
        },
      ],
      nextCursor: null,
    });
    await t.p.handle(cmd('provider.logout', { provider: 'codex' }));
    const { sessionId, server } = await startWith(t, 'high');
    await t.p.handle(cmd('session.set_effort', { sessionId, effort: null }));
    expect(server.calls('thread/settings/update').at(-1)).toEqual({ threadId: 'thread-1', effort: 'medium' });
    await say(t, sessionId, 'one');
    expect(server.calls('turn/start')[0]).not.toHaveProperty('effort');
  });
});

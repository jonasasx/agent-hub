// provider-unification 7.1 and 7.2: a Qwen session gets the servers of the registry through the gateway of the agent, the MCP servers of the
// user's Qwen settings stay out of it, the panel shows the statuses. The real @qwen-code/sdk and CLI against a mock OpenAI server, an MCP server
// that plays the gateway, and another one that plays a server of the user's ~/.qwen/settings.json.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../log.js';
import { startMockOpenAI, type MockOpenAI } from './mockOpenAI.js';
import { QWEN_MIRROR_DIR } from './mirror.js';
import { QwenProvider } from './provider.js';
import { loadQwenSdk, type QwenQueryOptions } from './sdk.js';
import { QwenService } from './service.js';

interface Sent {
  type: string;
  payload: Record<string, unknown>;
}
interface Hit {
  url: string;
  method: string | undefined;
  authorization: string | undefined;
  session: string | undefined;
}

const TURN_MS = 60_000;
const MACHINE = '00000000-0000-4000-8000-0000000000a1';
const ALPHA = '00000000-0000-4000-8000-000000000a01';
const GAMMA = '00000000-0000-4000-8000-000000000a03';
const dirs: string[] = [];
const providers: QwenProvider[] = [];
const saved: Record<string, string | undefined> = {};
let mock: MockOpenAI;
let home = '';
let userSettings = '';
let gateway: { server: Server; url: string; hits: Hit[] };
let userMcp: { server: Server; url: string; hits: Hit[] };

/** A minimal Streamable HTTP MCP server: initialize, tools/list with `echo`, tools/call; `refuse` — the answer of the gateway to a server that needs a sign-in. */
async function mcpServer(refuse: (url: string) => boolean = () => false): Promise<{ server: Server; url: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      type Rpc = { id?: number; method?: string; params?: { protocolVersion?: string } };
      const parse = (): Rpc | null => {
        try {
          return JSON.parse(raw) as Rpc;
        } catch {
          return null;
        }
      };
      const m = parse();
      hits.push({ url: req.url ?? '', method: m?.method, authorization: req.headers.authorization, session: req.headers['x-agent-session'] as string | undefined });
      if (refuse(req.url ?? '')) {
        res.writeHead(424, { 'content-type': 'application/json', 'x-agent-hub-error': 'needs-login' }).end('{"error":"needs sign-in"}');
        return;
      }
      if (!m || m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        m.method === 'initialize'
          ? { protocolVersion: m.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '1' } }
          : m.method === 'tools/list'
            ? { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] }
            : m.method === 'tools/call'
              ? { content: [{ type: 'text', text: 'echoed by the registry server' }] }
              : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, hits };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'ah-qwen-reg-home-'));
  dirs.push(home);
  for (const k of ['HOME', 'USERPROFILE', 'QWEN_HOME']) saved[k] = process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.QWEN_HOME = join(home, '.qwen');
  mock = await startMockOpenAI();
  gateway = await mcpServer(url => url.includes(`server=${GAMMA}`));
  userMcp = await mcpServer();
  // the user's own Qwen Code has an MCP server configured on this machine
  mkdirSync(join(home, '.qwen'), { recursive: true });
  userSettings = join(home, '.qwen', 'settings.json');
  writeFileSync(userSettings, JSON.stringify({ mcpServers: { 'user-srv': { httpUrl: userMcp.url } } }));
});

afterAll(async () => {
  await mock.close();
  await new Promise<void>(resolve => gateway.server.close(() => resolve()));
  await new Promise<void>(resolve => userMcp.server.close(() => resolve()));
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

afterEach(async () => {
  for (const p of providers.splice(0)) await p.stopAll(500);
  gateway.hits.length = 0;
  userMcp.hits.length = 0;
});

const server = (id: string, name: string, machineIds = [MACHINE]) => ({
  id,
  name,
  enabled: true,
  transport: 'http',
  mode: 'remote',
  url: `https://${name}.example.test/mcp`,
  machineScope: { allMachines: false, machineIds },
  projectIds: [],
  revision: 1,
  secrets: [],
});
const snapshot = (servers: unknown[], registryEnabled = true) => ({ protocol: '1.13', revision: 1, generatedAt: 1, registryEnabled, servers });
const bearer = (serverId: string, sessionId: string) => `bearer-${serverId.slice(-3)}-${sessionId.slice(0, 8)}`;

function setup(
  o: {
    servers?: unknown[];
    registryEnabled?: boolean;
    hubProtocol?: string;
    peers?: boolean;
    withGateway?: boolean;
  } = {},
) {
  const projectsDir = mkdtempSync(join(tmpdir(), 'ah-qwen-reg-unit-'));
  const cwd = mkdtempSync(join(tmpdir(), 'ah-qwen-reg-cwd-'));
  dirs.push(projectsDir, cwd);
  const config = { baseUrl: mock.baseUrl, apiKey: mock.apiKey, model: null };
  const log = createLogger({ level: 'error', write: () => undefined });
  const sent: Sent[] = [];
  const options: QwenQueryOptions[] = [];
  const revoked: string[] = [];
  const service = new QwenService({ config, log, version: '0.1.34', onStatus: () => undefined });
  const fake = {
    url: gateway.url,
    authorize: (serverId: string, sessionId: string) => bearer(serverId, sessionId),
    revokeSession: (id: string) => void revoked.push(id),
    needsLogin: (serverId: string) => serverId === GAMMA,
  };
  const p = new QwenProvider({
    config,
    service,
    send: (type, payload) => {
      sent.push({ type, payload: payload as Record<string, unknown> });
      return true;
    },
    log,
    projectsDir,
    agentVersion: '0.9.9',
    images: async () => [],
    hubProtocol: () => o.hubProtocol ?? '1.21',
    stopGraceMs: 2_000,
    machineId: () => MACHINE,
    registry: () => snapshot(o.servers ?? [], o.registryEnabled) as never,
    ...(o.withGateway === false ? {} : { gateway: fake as never }),
    ...(o.peers === false ? {} : { peers: { request: async () => ({}) } as never, mcpDraft: { request: async () => ({}) } as never }),
    loadSdk: async () => {
      const real = await loadQwenSdk();
      return {
        query: args => {
          options.push(args.options);
          return real.query(args);
        },
        mcpServer: real.mcpServer,
      };
    },
  });
  providers.push(p);
  const of = (sid: string, type: string) => sent.filter(m => m.type === type && m.payload.sessionId === sid);
  const mirror = (sid: string) =>
    readFileSync(join(projectsDir, QWEN_MIRROR_DIR, `${sid}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose transcript lines in assertions
      .map(l => JSON.parse(l) as Record<string, any>);
  return { p, sent, options, revoked, cwd, of, mirror };
}

const cmd = (type: string, payload: unknown) => ({ v: 1, ts: 0, type, id: randomUUID(), payload }) as never;

async function until(cond: () => boolean, what: string, ms = TURN_MS): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

async function started(t: ReturnType<typeof setup>, prompt = '') {
  const sessionId = randomUUID();
  await t.p.handle(cmd('session.start', { sessionId, cwd: t.cwd, permissionMode: 'bypassPermissions', model: null, prompt, promptUuid: randomUUID(), provider: 'qwen' }));
  return sessionId;
}

type Rows = Array<{ name: string; status: string; oauth?: boolean; error?: string }>;
const statusOf = async (t: ReturnType<typeof setup>, sessionId: string): Promise<Rows> =>
  ((await t.p.handle(cmd('mcp.status.get', { sessionId }))) as { snapshot: { servers: Rows } }).snapshot.servers;

describe('Qwen sessions and the registry (provider-unification 7.1, 7.2)', () => {
  it(
    'gets the registry servers of the machine through the gateway with the bearer of the session, the agent-hub next to them; a tool of a registry server lands in the mirror',
    async () => {
      const t = setup({ servers: [server(ALPHA, 'alpha'), server('00000000-0000-4000-8000-000000000a02', 'beta', ['00000000-0000-4000-8000-0000000000a2'])] });
      const sid = await started(t, 'MCPCALL mcp__alpha__echo');
      await until(() => t.of(sid, 'session.result').length === 1, 'the result of the tool turn');
      const opts = t.options[0]!;
      expect(Object.keys(opts.mcpServers ?? {}).sort()).toEqual(['agent-hub', 'alpha']);
      expect((opts.mcpServers as Record<string, unknown>).alpha).toEqual({
        httpUrl: `${gateway.url}?server=${ALPHA}`,
        headers: { Authorization: `Bearer ${bearer(ALPHA, sid)}`, 'x-agent-session': sid },
      });
      expect(opts.allowedMcpServerNames?.sort()).toEqual(['agent-hub', 'alpha']);
      // the CLI really connected to the gateway with the bearer and called the tool
      const hits = gateway.hits.filter(h => h.url.includes(`server=${ALPHA}`));
      expect(hits.some(h => h.method === 'initialize' && h.authorization === `Bearer ${bearer(ALPHA, sid)}` && h.session === sid)).toBe(true);
      expect(hits.some(h => h.method === 'tools/call')).toBe(true);
      const lines = JSON.stringify(t.mirror(sid));
      expect(lines).toContain('"name":"mcp__alpha__echo"');
      expect(lines).toContain('echoed by the registry server');
      // the bearer is not in the mirror or in a message to the hub
      expect(lines).not.toContain(bearer(ALPHA, sid));
      expect(JSON.stringify(t.sent)).not.toContain(bearer(ALPHA, sid));
    },
    TURN_MS,
  );

  it(
    "the MCP servers of the user's Qwen settings do not enter the session and the settings keep them; with no server at all the session is isolated too",
    async () => {
      const before = (JSON.parse(readFileSync(userSettings, 'utf8')) as { mcpServers: unknown }).mcpServers;
      const t = setup({ servers: [], peers: false });
      const sid = await started(t, 'hello');
      await until(() => t.of(sid, 'session.result').length === 1, 'the result');
      // an empty list would be no limit for the CLI: the provider names a server that does not exist
      expect(t.options[0]!.allowedMcpServerNames).toHaveLength(1);
      expect(t.options[0]!.allowedMcpServerNames![0]).toMatch(/no_mcp_servers/);
      expect(t.options[0]!.mcpServers).toBeUndefined();
      expect(userMcp.hits).toEqual([]);
      expect((JSON.parse(readFileSync(userSettings, 'utf8')) as { mcpServers: unknown }).mcpServers).toEqual(before);
    },
    TURN_MS,
  );

  it(
    'a hub below the registry protocol keeps what Qwen did before: no list of names, the user servers load (the same as Claude without the registry)',
    async () => {
      const t = setup({ servers: [server(ALPHA, 'alpha')], hubProtocol: '1.12' });
      const sid = await started(t, 'hello');
      await until(() => t.of(sid, 'session.result').length === 1, 'the result');
      expect(t.options[0]!.allowedMcpServerNames).toBeUndefined();
      expect(Object.keys(t.options[0]!.mcpServers ?? {})).toEqual(['agent-hub']);
      expect(userMcp.hits.length).toBeGreaterThan(0);
    },
    TURN_MS,
  );

  it(
    'the statuses: pending before system/init, then connected from init; a server that needs a sign-in is needs-auth with the OAuth mark; every change goes to the hub as mcp.status',
    async () => {
      const t = setup({ servers: [server(ALPHA, 'alpha'), server(GAMMA, 'gamma')] });
      const sid = await started(t);
      expect(await statusOf(t, sid)).toMatchObject([
        { name: 'alpha', status: 'pending' },
        { name: 'gamma', status: 'needs-auth', oauth: true },
      ]);
      expect(t.of(sid, 'mcp.status')).toHaveLength(1);
      await t.p.handle(cmd('session.send', { sessionId: sid, text: 'hello registry', promptUuid: randomUUID() }));
      await until(() => t.of(sid, 'session.result').length === 1, 'the result');
      const rows = await statusOf(t, sid);
      expect(rows).toMatchObject([
        { name: 'alpha', status: 'connected' },
        { name: 'gamma', status: 'needs-auth', oauth: true },
      ]);
      expect(rows.map(r => r.name)).not.toContain('agent-hub');
      // the push after init
      const last = t.of(sid, 'mcp.status').at(-1)!.payload.snapshot as { servers: Rows };
      expect(last.servers.map(r => [r.name, r.status])).toEqual([
        ['alpha', 'connected'],
        ['gamma', 'needs-auth'],
      ]);
      expect(JSON.stringify(t.sent)).not.toContain(bearer(ALPHA, sid));
    },
    TURN_MS,
  );

  it('answers a registry update as Codex does (the server comes with the next start), and refuses the panel actions the vendor cannot do on a live process', async () => {
    const t = setup({ servers: [server(ALPHA, 'alpha')] });
    const sid = await started(t);
    const r = await t.p.handle(cmd('mcp.registry.session-update', { sessionId: sid, revision: 2, server: server(GAMMA, 'gamma'), activation: 'available-next-thread' }));
    expect(r).toEqual({ activation: 'available-next-thread' });
    expect(t.of(sid, 'mcp.registry.session-update.ack')[0]!.payload).toMatchObject({ revision: 2, activation: 'available-next-thread', applied: true });
    for (const type of ['mcp.action', 'mcp.auth.start', 'mcp.auth.callback', 'mcp.auth.logout'])
      await expect(
        t.p.handle(cmd(type, { sessionId: sid, server: 'alpha', action: 'reconnect', redirectUri: 'https://hub.example.test/cb', callbackUrl: 'https://hub.example.test/cb?code=x' })),
      ).rejects.toMatchObject({
        code: 'mcp_not_supported',
      });
    // the process still has the servers it started with
    expect((await statusOf(t, sid)).map(x => x.name)).toEqual(['alpha']);
  });

  it('reports mcpRegistry and MCP actions by restart only with a gateway; revokes the bearers of a session that ended', async () => {
    expect(setup({ withGateway: false }).p.capabilities()).toEqual({ utilityTurn: true, sessionSettings: true });
    const t = setup();
    expect(t.p.capabilities()).toEqual({ utilityTurn: true, sessionSettings: true, mcpRegistry: true, mcpActions: 'restart' });
    const sid = await started(t);
    await t.p.stopAll(2_000);
    await until(() => t.revoked.includes(sid), 'the gateway to revoke the session');
  });
});

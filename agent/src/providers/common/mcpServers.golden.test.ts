// provider-unification 7.1: the MCP servers a session gets from the registry are the same, byte for byte, as before they came
// from one function in providers/common. ./golden/mcp-session-servers.json was written by the code of e2cc2aa6 (Claude: the options
// of the SDK query, Codex: `config` of thread/start); tokens are stand-ins. `GOLDEN_WRITE=1` rewrites the file (only for a deliberate change).
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../log.js';
import { AsyncQueue } from '../../sessions/asyncQueue.js';
import { SessionManager, type QueryFn } from '../../sessions/manager.js';
import { FakeAppServer } from '../codex/fakeServer.js';
import { CodexProvider } from '../codex/provider.js';

const MACHINE = '00000000-0000-4000-8000-0000000000a1';
const OTHER_MACHINE = '00000000-0000-4000-8000-0000000000a2';
const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const OTHER_PROJECT = '00000000-0000-4000-8000-0000000000b2';
const SESSION = '00000000-0000-4000-8000-0000000000c1';
const id = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const GATEWAY_URL = 'http://127.0.0.1:4321/mcp';
const gateway = () => ({ url: GATEWAY_URL, authorize: (serverId: string, sessionId: string) => `tok-${serverId.slice(-3)}-${sessionId.slice(-3)}`, revokeSession: () => undefined });
const CWD = process.platform === 'win32' ? 'C:' + String.fromCharCode(92) + 'w' : '/w';

type Srv = Record<string, unknown>;
const server = (n: number, name: string, o: Srv = {}): Srv => ({
  id: id(n),
  name,
  enabled: true,
  transport: 'http',
  mode: 'remote',
  url: `https://mcp${n}.example.test/mcp`,
  machineScope: { allMachines: true, machineIds: [] },
  projectIds: [],
  revision: 1,
  secrets: [],
  ...o,
});
const snap = (servers: Srv[], o: Srv = {}) => ({ protocol: '1.13', revision: 1, generatedAt: 1, registryEnabled: true, servers, ...o });

interface Case {
  key: string;
  snapshot: unknown;
  protocol?: string;
  projectId?: string;
  gateway?: boolean;
}

const cases: Case[] = [
  { key: 'empty registry', snapshot: snap([]) },
  { key: 'two http servers', snapshot: snap([server(1, 'alpha'), server(2, 'beta', { transport: 'stdio', mode: 'machine-shared', command: 'node' })]) },
  {
    key: 'disabled, off this machine, needs a secret',
    snapshot: snap([
      server(1, 'alpha'),
      server(2, 'disabled', { enabled: false }),
      server(3, 'other-machine', { machineScope: { allMachines: false, machineIds: [OTHER_MACHINE] } }),
      server(4, 'this-machine', { machineScope: { allMachines: false, machineIds: [MACHINE] } }),
      server(5, 'secret', { secrets: [{ name: 'API_KEY', state: 'needs-secret' }] }),
    ]),
  },
  {
    key: 'project scope and override',
    projectId: PROJECT,
    snapshot: snap([server(1, 'global'), server(2, 'mine', { projectIds: [PROJECT] }), server(3, 'theirs', { projectIds: [OTHER_PROJECT] }), server(4, 'muted')], {
      projectOverrides: [{ projectId: PROJECT, serverId: id(4), enabled: false }],
    }),
  },
  { key: 'project scope without a project', snapshot: snap([server(1, 'global'), server(2, 'mine', { projectIds: [PROJECT] })]) },
  { key: 'registry off', snapshot: snap([server(1, 'alpha')], { registryEnabled: false }) },
  { key: 'no gateway', gateway: false, snapshot: snap([server(1, 'alpha')]) },
  { key: 'hub below 1.13', protocol: '1.12', snapshot: snap([server(1, 'alpha')]) },
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const serial = (v: unknown) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (k === 'instance' ? '<sdk instance>' : x))) as unknown;

async function claudeOf(c: Case): Promise<unknown> {
  let options: Options | undefined;
  const queryFn: QueryFn = ({ prompt, options: o }) => {
    options = o;
    const out = new AsyncQueue<never>();
    void (async () => {
      for await (const m of prompt as AsyncIterable<unknown>) void m;
      out.close();
    })();
    return {
      [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
      initializationResult: async () => ({}),
      supportedModels: async () => [],
      close: () => out.close(),
    } as unknown as Query;
  };
  const mgr = new SessionManager({
    send: () => undefined,
    log: createLogger({ level: 'error', write: () => undefined }),
    queryFn,
    stopGraceMs: 50,
    hubProtocol: () => c.protocol ?? '1.21',
    registry: () => c.snapshot as never,
    ...(c.gateway === false ? {} : { gateway: gateway() as never }),
    machineId: () => MACHINE,
    peers: { request: async () => ({}) } as never,
    mcpDraft: { request: async () => ({}) } as never,
  } as never);
  await mgr.handle({
    v: 1,
    ts: 0,
    id: randomUUID(),
    type: 'session.start',
    payload: { sessionId: SESSION, cwd: CWD, permissionMode: 'default', model: 'haiku', prompt: 'hi', promptUuid: randomUUID(), ...(c.projectId ? { projectId: c.projectId } : {}) },
  } as never);
  await mgr.stopAll(50);
  return serial({ mcpServers: options?.mcpServers, strictMcpConfig: options?.strictMcpConfig });
}

async function codexOf(c: Case): Promise<unknown> {
  const projectsDir = mkdtempSync(join(tmpdir(), 'ah-mcpgold-proj-'));
  const cwd = mkdtempSync(join(tmpdir(), 'ah-mcpgold-cwd-'));
  const configDir = mkdtempSync(join(tmpdir(), 'ah-mcpgold-cfg-'));
  dirs.push(projectsDir, cwd, configDir);
  writeFileSync(
    join(configDir, '.claude.json'),
    JSON.stringify({ mcpServers: { legacy: { command: 'node', args: ['legacy-server.js'] }, 'http-legacy': { type: 'http', url: 'https://legacy.example.test/mcp', headers: { A: 'b' } } } }),
  );
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const servers: FakeAppServer[] = [];
  const p = new CodexProvider({
    bin: { command: 'codex', args: [], version: '0.166.0' },
    send: () => true,
    log: createLogger({ level: 'error', write: () => undefined }),
    projectsDir,
    agentVersion: '0.3.1',
    images: async () => [],
    hubProtocol: () => c.protocol ?? '1.21',
    registry: () => c.snapshot as never,
    ...(c.gateway === false ? {} : { gateway: gateway() as never }),
    machineId: () => MACHINE,
    mcpDraft: { request: async () => ({}) } as never,
    peers: { request: async () => ({}) } as never,
    transport: () => {
      const s = new FakeAppServer();
      servers.push(s);
      return s.transport();
    },
    serviceTransport: () => new FakeAppServer().transport(),
    stopGraceMs: 100,
  });
  try {
    await p.handle({
      v: 1,
      ts: 0,
      type: 'session.start',
      id: randomUUID(),
      payload: { sessionId: SESSION, cwd, permissionMode: 'default', model: 'gpt-test', prompt: '', promptUuid: randomUUID(), provider: 'codex', ...(c.projectId ? { projectId: c.projectId } : {}) },
    } as never);
    return serial(servers.at(-1)!.calls('thread/start')[0]!.config);
  } finally {
    await p.stopAll(50);
    await new Promise(r => setTimeout(r, 30));
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
}

const file = new URL('./golden/mcp-session-servers.json', import.meta.url);

describe('session MCP servers: the same configuration as before the common function', () => {
  it('Claude and Codex get the golden configurations', async () => {
    const got: Record<string, unknown> = {};
    for (const c of cases) {
      got[`claude|${c.key}`] = await claudeOf(c);
      got[`codex|${c.key}`] = await codexOf(c);
    }
    if (process.env.GOLDEN_WRITE === '1') writeFileSync(file, `${JSON.stringify(got, null, 2)}\n`);
    const golden = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(golden)).toHaveLength(cases.length * 2);
    expect(got).toEqual(golden);
    expect(JSON.stringify(got, null, 2)).toBe(JSON.stringify(golden, null, 2));
  });
});

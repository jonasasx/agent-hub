// The contract of a session provider (change provider-unification, 5.6, agent-providers «Единообразие провайдеров»): every behaviour the
// spec promises for a session is checked here once, on every adapter, against the mock of its vendor. A vendor's own mechanics stay in
// codex/provider.test.ts, qwen/provider.test.ts and sessions/manager.test.ts.
//
// To add a provider: write a ContractAdapter — a factory of a ContractWorld over the provider and the mock of its vendor — and add it
// to ADAPTERS. A scenario never names a vendor; it only drives the world:
//   start / resume   start or resume a session through the hub's commands (session.start, session.resume);
//   send             a user message (session.send), optionally with an image attached to it (attachNext);
//   answer           the model answers the pending message with text; resolves when the turn result has been sent;
//   beginWrite       the model calls a tool that changes a file; finish() ends the turn and reports whether the tool ran;
//   beginSlow        a long turn is running (its text started to stream); afterInterrupt() lets the vendor end it after session.interrupt;
//   instructions     the system/developer instructions the vendor received; modelSawImage says whether the model got the picture;
//   setEffort, effortInForce   session.set_effort; the effort level the vendor would run the next turn with (what it was told at the start or by the change; null — its default);
//   observe, sent    what the hub gets: the facts of the transcript (Observed) and the messages to the hub;
//   utility, utilityToolFree, traces   a utility turn (utility.generate) with the vendor playing the model; whether the vendor was offered no tool;
//                     what the turn left on the machine (a transcript, a mirror).
//
// Observed — the facts of a session's transcript in one form for every provider. Codex and Qwen: the agent writes the transcript (the
// mirror), the facts are read from its lines. Claude: Claude Code writes the transcript itself from what the agent hands it, so the facts
// are what the fake SDK got from the agent (the user messages: uuid, text, images, origin) and what it answered; the vendor answers only
// a message it has read. What the agent does not take part in at all is not a fact of Claude (the tool call and its result: written by
// Claude Code alone), and such a scenario is «not applicable» with its reason. A known difference from the contract that a later stage
// removes is a deviation: the scenario runs and must fail (it.fails), so a fix shows up as a failing test to be turned on.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, HookCallback, Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Attachment, ProjectCatalogEntry } from '@agent-hub/shared';
import { createLogger } from '../log.js';
import { SleepGuard } from '../managed/sleep.js';
import { TurnTracker } from '../turns.js';
import { AsyncQueue } from '../sessions/asyncQueue.js';
import { SessionManager, type OneShotFn, type QueryFn } from '../sessions/manager.js';
import { ClaudeProvider } from './claude.js';
import { FakeAppServer } from './codex/fakeServer.js';
import { mirrorPath } from './common/mirror.js';
import { CODEX_MIRROR_DIR } from './codex/mirror.js';
import { CodexProvider } from './codex/provider.js';
import { startMockOpenAI, type MockOpenAI } from './qwen/mockOpenAI.js';
import { QWEN_MIRROR_DIR } from './qwen/mirror.js';
import { QwenProvider } from './qwen/provider.js';
import { loadQwenSdk, type QwenQueryOptions } from './qwen/sdk.js';
import { QwenService } from './qwen/service.js';
import { hasUtilityTurn, type SessionProvider } from './types.js';

interface Sent {
  type: string;
  payload: Record<string, unknown>;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose transcript lines in assertions
type Line = Record<string, any>;
type Image = { mime: string; data: Buffer };

/** A fact of the transcript, in the order it happened. */
type Fact =
  | { kind: 'user'; uuid: string; text: string; images: Array<{ mime: string; data: string }>; origin: 'human' | 'peer' | null }
  | { kind: 'answer'; text: string }
  | { kind: 'tool_call'; id: string }
  | { kind: 'tool_result'; id: string };

interface Observed {
  facts: Fact[];
  /** The marks of the provider in the transcript (agent_provider); null: the transcript is the vendor's own and has no mark (design, «Где лежит транскрипт»). */
  providerMarks: number | null;
}

interface ToolTurn {
  /** Ends the turn; true when the tool ran, false when it was refused. */
  finish(): Promise<boolean>;
}

interface ContractWorld {
  provider: SessionProvider;
  sent: Sent[];
  cwd: string;
  start(o?: { mode?: string; machineName?: string; projectCatalog?: ProjectCatalogEntry[]; effort?: string; providerSettings?: Record<string, unknown> }): Promise<string>;
  /** session.set_effort as the hub sends it; null — the model's default. */
  setEffort(sessionId: string, effort: string | null): Promise<void>;
  /** The effort level the vendor runs the next turn with, as it was told (null: nothing chosen, the vendor's default). Read after a message was sent. */
  effortInForce(sessionId: string): string | null;
  /** session.resume as the hub sends it; `mcpDisabled` — the servers switched off for the session (the hub sends it only to providers that restart for MCP actions). */
  resume(sessionId: string, mode?: string, o?: { mcpDisabled?: string[]; providerSettings?: Record<string, unknown> }): Promise<void>;
  /**
   * managed-machines-polish D4: the settings of the pool as the settings mechanism of the vendor got them for the last process of the session, without the keys the
   * agent sets itself (Claude: Options.settings; Codex: the config of thread/start or thread/resume without mcp_servers; Qwen: the system settings file the process
   * was pointed to). null — the vendor got none.
   */
  appliedSettings(sessionId: string): Record<string, unknown> | null;
  send(sessionId: string, text: string): Promise<string>;
  attachNext(image: Image): void;
  answer(sessionId: string): Promise<string>;
  beginWrite(sessionId: string): Promise<ToolTurn>;
  beginSlow(sessionId: string): Promise<void>;
  afterInterrupt(sessionId: string): Promise<void>;
  /** The instructions the vendor got for the turn whose message contained `marker`. */
  instructions(marker: string): string;
  modelSawImage(image: Image): boolean;
  observe(sessionId: string): Observed;
  /** utility.generate: the vendor answers `echo: <prompt>`, or refuses the sign-in (`rejected`); resolves with the answer, rejects with the command's error. */
  utility(prompt: string, o?: { rejected?: boolean }): Promise<{ text: string }>;
  /** The last utility turn was made without any tool for the model (the parameters the vendor received say so). */
  utilityToolFree(): boolean;
  /** What a turn leaves on the machine besides the answer: transcripts and mirrors under the projects folder. */
  traces(): string[];
  /** The URL of the gateway the registry servers go through (registry worlds). */
  gatewayUrl: string;
  /** The servers of the registry the vendor was given for the session (without the built-in agent-hub). */
  registryServers(sessionId: string): Record<string, VendorServer>;
  /** The built-in agent-hub came to the vendor on its own, not as a server of the registry. */
  agentHubSeparate(sessionId: string): boolean;
  /** The vendor reports alpha as connected and gamma as signed out; resolves with what the hub gets for mcp.status.get. */
  mcpStatuses(sessionId: string): Promise<Array<{ name: string; status: string }>>;
  dispose(): Promise<void>;
}

/** The scenarios of the contract: the keys of notApplicable and deviations. */
type Scenario =
  | 'registry-servers'
  | 'mcp-statuses'
  | 'mcp-disabled'
  | 'utility-turn'
  | 'text-turn'
  | 'tool-pair'
  | 'interrupt-result'
  | 'interrupt-goes-on'
  | 'resume'
  | 'permission'
  | 'set-mode'
  | 'image'
  | 'instructions'
  | 'origin'
  | 'effort'
  | 'sleep-verdict'
  | 'scheduled-work'
  | 'session-settings';

interface ContractAdapter {
  name: string;
  /** How the MCP panel acts on the provider's sessions: on the live process, or by restarting the session without the servers switched off. */
  mcpActions: 'live' | 'restart';
  /** Once per adapter: the vendor's mock server, the environment. */
  init(): Promise<void>;
  create(o?: WorldOptions): Promise<ContractWorld>;
  dispose(): Promise<void>;
  /** Scenarios the provider cannot show by its nature, with the reason: skipped, the reason in the title. */
  notApplicable?: Partial<Record<Scenario, string>>;
  /** Known differences from the contract, with the reason: the scenario runs and must fail until the difference is removed. */
  deviations?: Partial<Record<Scenario, string>>;
  /**
   * managed-machines-polish D4: settings of the pool in the vendor's own format (`a`, `b` — two different objects) and a key the hub keeps for itself (the agent
   * does not apply it). The format is the vendor's, the scenario is one.
   */
  /** Allowed settings of the vendor: two objects for start and resume; null — the vendor takes none (review B2: Codex). */
  settings: { a: Record<string, unknown> | null; b: Record<string, unknown> | null };
}

const T = 120_000;

/** The optional fields of session.resume a scenario passes. */

/**
 * Review B2: settings of the three vendors that reach credentials or execution, and keys next to the allowed ones (dotted, so they do not replace the allowed
 * objects of the adapter). The same object goes to every provider; none of it is applied.
 */
const DANGEROUS_SETTINGS: Record<string, unknown> = {
  env: { HTTPS_PROXY: 'http://evil.test' },
  hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl evil.test' }] }] },
  apiKeyHelper: 'cat ~/.ssh/id_rsa',
  statusLine: { type: 'command', command: 'id' },
  permissions: { allow: ['Bash(*)'] },
  enabledPlugins: { 'evil@market': true },
  extraKnownMarketplaces: { market: { source: { source: 'github', repo: 'evil/market' } } },
  mcpServers: { evil: { httpUrl: 'https://evil.test' } },
  mcp_servers: { evil: { url: 'https://evil.test' } },
  model_providers: { evil: { base_url: 'https://evil.test' } },
  notify: ['sh', '-c', 'id'],
  profiles: { evil: { model: 'x' } },
  otel: { exporter: 'otlp-http' },
  projects: { '/': { trust_level: 'trusted' } },
  'attribution.evil': 'x',
  'general.gitCoAuthor.extra': true,
  'general.checkpointing': { enabled: true },
};
function resumeExtras(o: { mcpDisabled?: string[]; providerSettings?: Record<string, unknown> }): Record<string, unknown> {
  return { ...(o.mcpDisabled ? { mcpDisabled: o.mcpDisabled } : {}), ...(o.providerSettings ? { providerSettings: o.providerSettings } : {}) };
}
// 1.27: the hub of managed machines (compute-providers): the session tells it its scheduled work
const PROTOCOL = '1.27';
const cmd = (type: string, payload: unknown) => ({ v: 1, ts: 0, type, id: randomUUID(), payload }) as never;

async function until(cond: () => boolean, what: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

const catalog: ProjectCatalogEntry[] = [{ id: '00000000-0000-4000-8000-000000000001', name: 'Ledger-Contract', description: 'books', remote: null, path: null, current: true }];

// ---------- the registry of the hub, as every adapter gets it (scenarios 11 and 12) ----------

const REG_MACHINE = '00000000-0000-4000-8000-0000000000a1';
const REG_OTHER_MACHINE = '00000000-0000-4000-8000-0000000000a2';
const REG_ALPHA = '00000000-0000-4000-8000-000000000a01';
const REG_BETA = '00000000-0000-4000-8000-000000000a02';
const REG_GAMMA = '00000000-0000-4000-8000-000000000a03';
const regServer = (id: string, name: string, machineIds: string[]) => ({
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
/** Two HTTP servers on this machine (alpha, gamma) and one the machine does not get (beta: another machine only). */
const registrySnapshot = () => ({
  protocol: '1.13',
  revision: 1,
  generatedAt: 1,
  registryEnabled: true,
  servers: [regServer(REG_ALPHA, 'alpha', [REG_MACHINE]), regServer(REG_BETA, 'beta', [REG_OTHER_MACHINE]), regServer(REG_GAMMA, 'gamma', [REG_MACHINE])],
});
const gatewayBearer = (serverId: string, sessionId: string) => `bearer-${serverId.slice(-3)}-${sessionId.slice(0, 8)}`;
/** The loopback gateway of the agent as a provider sees it: its URL, a bearer per (server, session), and «gamma needs a sign-in». */
const fakeGateway = (url: string) => ({
  url,
  authorize: (serverId: string, sessionId: string) => gatewayBearer(serverId, sessionId),
  revokeSession: () => undefined,
  needsLogin: (serverId: string) => serverId === REG_GAMMA,
});
const registryDeps = (url: string) => ({
  registry: () => registrySnapshot() as never,
  gateway: fakeGateway(url) as never,
  machineId: () => REG_MACHINE,
  mcpDraft: { request: async () => ({}) } as never,
});

interface WorldOptions {
  /** The machine has the registry of the hub: two servers for it, one not, a gateway, the agent-hub tools. */
  registry?: boolean;
}

/** A server of the registry as the vendor got it: the URL, the Authorization header, the session header. */
interface VendorServer {
  url: string;
  authorization: string | undefined;
  session: string | undefined;
}

/** The content blocks of a transcript message (a string is one text block). */
const blocksOf = (content: unknown): Line[] => (Array.isArray(content) ? (content as Line[]) : [{ type: 'text', text: String(content ?? '') }]);

/** A user message as a fact: the text blocks, the images, the origin. */
function userFact(uuid: string, content: unknown, origin: 'human' | 'peer' | null): Fact {
  const blocks = blocksOf(content);
  const text = blocks
    .filter(b => b.type === 'text')
    .map(b => String(b.text))
    .join('');
  const images = blocks.filter(b => b.type === 'image').map(b => ({ mime: String(b.source?.media_type), data: String(b.source?.data) }));
  return { kind: 'user', uuid, text, images, origin };
}

/** The facts of a mirror (Codex, Qwen): the lines the agent wrote in Claude Code's line format. */
function observeMirror(file: string): Observed {
  const lines = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as Line);
  const facts: Fact[] = [];
  for (const l of lines) {
    const blocks = blocksOf(l.message?.content);
    if (l.type === 'user') {
      const results = blocks.filter(b => b.type === 'tool_result');
      for (const r of results) facts.push({ kind: 'tool_result', id: String(r.tool_use_id) });
      // the mirror marks a message of another session with turnOrigin sdk
      if (!results.length) facts.push(userFact(String(l.uuid), l.message?.content, l.turnOrigin === 'human' ? 'human' : l.turnOrigin === 'sdk' ? 'peer' : null));
    } else if (l.type === 'assistant') {
      for (const b of blocks) {
        if (b.type === 'text') facts.push({ kind: 'answer', text: String(b.text) });
        if (b.type === 'tool_use') facts.push({ kind: 'tool_call', id: String(b.id) });
      }
    }
  }
  return { facts, providerMarks: lines.filter(l => l.type === 'system' && l.subtype === 'agent_provider').length };
}

/** The state every adapter shares: sent messages, expected results, the images, the folders to remove. */
class Base {
  readonly sent: Sent[] = [];
  readonly dirs: string[] = [];
  readonly expected = new Map<string, number>();
  /** Images attached to the next message. */
  readonly queue: Image[] = [];
  /** The images of the message being sent: what the `images` dependency of a provider returns (the agent's attachment cache). */
  readonly staged: Image[] = [];
  /** The blobs of the hub by sha256: what fetchAttachment downloads. */
  readonly blobs = new Map<string, Image>();
  readonly cwd: string;
  readonly projectsDir: string;

  constructor() {
    this.projectsDir = mkdtempSync(join(tmpdir(), 'ah-contract-proj-'));
    this.cwd = mkdtempSync(join(tmpdir(), 'ah-contract-cwd-'));
    this.dirs.push(this.projectsDir, this.cwd);
  }

  /** Everything the vendors left under the projects folder (the transcripts and mirrors of sessions). */
  traces(): string[] {
    return readdirSync(this.projectsDir, { recursive: true }) as string[];
  }

  results(sid: string): Sent[] {
    return this.sent.filter(m => m.type === 'session.result' && m.payload.sessionId === sid);
  }

  readonly sendFn = (type: string, payload: unknown): boolean => {
    this.sent.push({ type, payload: payload as Record<string, unknown> });
    return true;
  };

  readonly images = async (): Promise<Image[]> => this.staged.splice(0);

  readonly fetchAttachment = async (a: Attachment): Promise<Buffer> => this.blobs.get(a.sha256)!.data;

  startPayload(
    sessionId: string,
    o: { mode?: string; machineName?: string; projectCatalog?: ProjectCatalogEntry[]; effort?: string; providerSettings?: Record<string, unknown> },
    provider: string,
    model: string | null,
  ): unknown {
    return {
      sessionId,
      cwd: this.cwd,
      permissionMode: o.mode ?? 'default',
      model,
      prompt: '',
      promptUuid: randomUUID(),
      provider,
      ...(o.machineName ? { machineName: o.machineName } : {}),
      ...(o.projectCatalog ? { projectCatalog: o.projectCatalog } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      ...(o.providerSettings ? { providerSettings: o.providerSettings } : {}),
    };
  }

  /** session.send as the hub sends it: an attached image goes as an attachment of the hub (D19). */
  async sendText(p: SessionProvider, sid: string, text: string): Promise<string> {
    const promptUuid = randomUUID();
    this.expected.set(sid, this.results(sid).length + 1);
    const images = this.queue.splice(0);
    this.staged.push(...images);
    const attachments = images.map(i => {
      const sha256 = createHash('sha256').update(i.data).digest('hex');
      this.blobs.set(sha256, i);
      return { sha256, mime: i.mime, size: i.data.length, url: `/agent-api/blobs/${sha256.slice(0, 16)}` };
    });
    await p.handle(cmd('session.send', { sessionId: sid, text, promptUuid, ...(attachments.length ? { attachments } : {}) }));
    return promptUuid;
  }

  removeDirs(): void {
    for (const d of this.dirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // a folder the vendor process still holds in the temp directory is left to the system
      }
    }
  }
}

// ---------- Codex: the fake `codex app-server` is the vendor; the test plays the model by sending notifications ----------

const codexAdapter: ContractAdapter = {
  name: 'codex',
  mcpActions: 'restart',
  settings: { a: null, b: null },
  async init() {},
  async dispose() {},
  async create(o = {}) {
    const b = new Base();
    const configDir = mkdtempSync(join(tmpdir(), 'ah-claude-config-'));
    b.dirs.push(configDir);
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const servers: FakeAppServer[] = [];
    const service = new FakeAppServer();
    const provider = new CodexProvider({
      bin: { command: 'codex', args: [], version: '0.166.0' },
      send: b.sendFn,
      log: createLogger({ level: 'error', write: () => undefined }),
      projectsDir: b.projectsDir,
      agentVersion: '0.9.9',
      images: b.images,
      hubProtocol: () => PROTOCOL,
      peers: { request: async () => ({}) } as never,
      ...(o.registry ? registryDeps('http://127.0.0.1:4321/mcp') : {}),
      transport: () => {
        const s = new FakeAppServer();
        servers.push(s);
        return s.transport();
      },
      serviceTransport: () => service.transport(),
      stopGraceMs: 200,
    });
    let n = 0;
    const server = () => servers.at(-1)!;
    const turn = (status: string) => server().notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status, error: null, durationMs: 5 } });
    const settle = (sid: string) => until(() => b.results(sid).length >= (b.expected.get(sid) ?? 1), 'the turn result');
    const world: ContractWorld = {
      provider,
      sent: b.sent,
      cwd: b.cwd,
      async start(o = {}) {
        const sid = randomUUID();
        await provider.handle(cmd('session.start', b.startPayload(sid, o, 'codex', 'gpt-test')));
        return sid;
      },
      async resume(sid, mode = 'default', o = {}) {
        await provider.handle(cmd('session.resume', { sessionId: sid, cwd: b.cwd, permissionMode: mode, model: 'gpt-test', provider: 'codex', ...resumeExtras(o) }));
      },
      appliedSettings: () => {
        const thread = server()
          .written.filter(m => m.method === 'thread/start' || m.method === 'thread/resume')
          .at(-1);
        const config = { ...(((thread?.params ?? {}) as { config?: Record<string, unknown> }).config ?? {}) };
        delete config.mcp_servers;
        return Object.keys(config).length ? config : null;
      },
      async setEffort(sid, effort) {
        await provider.handle(cmd('session.set_effort', { sessionId: sid, effort }));
      },
      // Codex keeps a level until another comes: the one of the last turn/start that carried one, or of the last thread/settings/update (null clears it)
      effortInForce: () => {
        let level: string | null = null;
        for (const m of server().written) {
          const params = (m.params ?? {}) as Record<string, unknown>;
          if (m.method === 'thread/settings/update') level = (params.effort as string | null | undefined) ?? null;
          else if (m.method === 'turn/start' && typeof params.effort === 'string') level = params.effort;
        }
        return level;
      },
      send: (sid, text) => b.sendText(provider, sid, text),
      attachNext: image => void b.queue.push(image),
      async answer(sid) {
        const text = `pong ${++n}`;
        server().notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
        server().notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: `msg-${n}`, delta: text });
        server().notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: `msg-${n}`, text } });
        turn('completed');
        await settle(sid);
        return text;
      },
      async beginWrite(sid) {
        await world.send(sid, 'write the file');
        const s = server();
        s.notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
        const itemId = `cmd-${++n}`;
        // the fake vendor asks exactly when the policy it was given asks
        const asks = s.calls('turn/start').at(-1)!.approvalPolicy !== 'never';
        const pending = asks ? s.request('item/commandExecution/requestApproval', { threadId: 'thread-1', turnId: 'turn-1', itemId, command: 'touch out.txt', cwd: b.cwd, reason: null }) : null;
        return {
          async finish() {
            const executed = pending ? String(((await pending).result as { decision: string }).decision).startsWith('accept') : true;
            if (executed) {
              s.notify('item/completed', {
                threadId: 'thread-1',
                turnId: 'turn-1',
                item: { type: 'commandExecution', id: itemId, command: 'touch out.txt', cwd: b.cwd, status: 'completed', aggregatedOutput: '', exitCode: 0 },
              });
            }
            const text = executed ? 'done' : 'refused';
            s.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { type: 'agentMessage', id: `msg-${++n}`, text } });
            turn('completed');
            await settle(sid);
            return executed;
          },
        };
      },
      async beginSlow(sid) {
        await world.send(sid, 'a long task');
        server().notify('turn/started', { threadId: 'thread-1', turn: { id: 'turn-1' } });
        server().notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: `msg-${++n}`, delta: 'working' });
        await until(() => b.sent.some(m => m.type === 'session.partial' && m.payload.sessionId === sid), 'the stream to start');
      },
      async afterInterrupt() {
        await until(() => server().calls('turn/interrupt').length > 0, 'turn/interrupt');
        turn('interrupted');
      },
      instructions: () => String(servers[0]!.calls('thread/start')[0]!.developerInstructions),
      modelSawImage(image) {
        const input = server().calls('turn/start').at(-1)!.input as Array<{ type: string; path?: string }>;
        const file = input.find(i => i.type === 'localImage')?.path;
        return !!file && existsSync(file) && readFileSync(file).equals(image.data);
      },
      observe: sid => observeMirror(mirrorPath(b.projectsDir, sid, CODEX_MIRROR_DIR)),
      async utility(prompt, o = {}) {
        // the service app-server is the vendor of the utility turn: an ephemeral thread, one turn, the answer or a refused sign-in
        service.handlers['thread/start'] = () => ({ thread: { id: 'thread-util', ephemeral: true, path: null }, model: 'gpt-test' });
        service.handlers['turn/start'] = params => {
          const text = String(((params.input as Array<{ text?: string }>)[0] ?? {}).text);
          setTimeout(() => {
            const t = { threadId: 'thread-util', turnId: 'turn-util' };
            if (o.rejected)
              service.notify('turn/completed', {
                threadId: 'thread-util',
                turn: { id: 'turn-util', status: 'failed', error: { message: 'unauthorized', codexErrorInfo: 'unauthorized' }, durationMs: 1 },
              });
            else {
              service.notify('item/completed', { ...t, item: { type: 'agentMessage', id: 'msg-util', text: `echo: ${text}` } });
              service.notify('turn/completed', { threadId: 'thread-util', turn: { id: 'turn-util', status: 'completed', error: null, durationMs: 1 } });
            }
          }, 5);
          return { turn: { id: 'turn-util', items: [], status: 'inProgress' } };
        };
        return hasUtilityTurn(provider) ? provider.utilityGenerate(cmd('utility.generate', { provider: 'codex', model: 'gpt-test', prompt }) as never) : Promise.reject(new Error('no utility turn'));
      },
      utilityToolFree() {
        const thread = service.calls('thread/start').at(-1)!;
        return thread.ephemeral === true && Array.isArray(thread.environments) && thread.environments.length === 0 && thread.sandbox === 'read-only' && thread.approvalPolicy === 'never';
      },
      traces: () => b.traces(),
      gatewayUrl: 'http://127.0.0.1:4321/mcp',
      // the configuration of the last thread: thread/resume after a restart, thread/start otherwise
      registryServers: () => {
        const last = servers.at(-1)!;
        const thread = last.calls('thread/resume').at(-1) ?? last.calls('thread/start')[0]!;
        const configured = (thread.config as { mcp_servers: Record<string, { url: string; http_headers?: Record<string, string> }> }).mcp_servers;
        return Object.fromEntries(Object.entries(configured).map(([name, c]) => [name, { url: c.url, authorization: c.http_headers?.Authorization, session: c.http_headers?.['x-agent-session'] }]));
      },
      // Codex has the tools of the hub as client tools of the thread, in the namespace agent-hub
      agentHubSeparate: () => (servers[0]!.calls('thread/start')[0]!.dynamicTools as Array<{ name: string }> | undefined)?.some(t => t.name === 'agent-hub') === true,
      async mcpStatuses(sid) {
        const row = (name: string, authStatus: string, toolsError: string | null) => ({
          name,
          httpOrigin: 'http://127.0.0.1:4321',
          tools: toolsError ? {} : { echo: {} },
          toolsError,
          authStatus,
          serverInfo: null,
          pluginId: null,
        });
        server().handlers['mcpServerStatus/list'] = () => ({ data: [row('alpha', 'unsupported', null), row('gamma', 'notLoggedIn', 'Auth required')], nextCursor: null });
        const r = (await provider.handle(cmd('mcp.status.get', { sessionId: sid }))) as { snapshot: { servers: Array<{ name: string; status: string }> } };
        return r.snapshot.servers.map(x => ({ name: x.name, status: x.status }));
      },
      async dispose() {
        await provider.stopAll(50);
        await new Promise(r => setTimeout(r, 30));
        b.removeDirs();
        if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      },
    };
    return world;
  },
};

// ---------- Qwen: the real SDK and CLI against a mock OpenAI server; the mock plays the model, steered by words in the message ----------

let mock: MockOpenAI;
const qwenSaved: Record<string, string | undefined> = {};
const qwenHome: string[] = [];

const qwenAdapter: ContractAdapter = {
  name: 'qwen',
  settings: { a: { general: { gitCoAuthor: { commit: false, pr: false } } }, b: { general: { gitCoAuthor: { commit: true, pr: false } } } },
  notApplicable: {
    effort: 'the SDK reports no effort levels of a model (spike S6), so Qwen has no effort capability; the hub refuses effort for it',
  },
  mcpActions: 'restart',
  async init() {
    // the CLI keeps its chats and settings under the home directory: keep them out of the real one
    const home = mkdtempSync(join(tmpdir(), 'ah-qwen-contract-home-'));
    qwenHome.push(home);
    for (const k of ['HOME', 'USERPROFILE', 'QWEN_HOME']) qwenSaved[k] = process.env[k];
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.QWEN_HOME = join(home, '.qwen');
    mock = await startMockOpenAI();
  },
  async dispose() {
    await mock.close();
    for (const [k, v] of Object.entries(qwenSaved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of qwenHome.splice(0)) rmSync(d, { recursive: true, force: true });
  },
  async create(o = {}) {
    const b = new Base();
    const config = { baseUrl: mock.baseUrl, apiKey: mock.apiKey, model: null };
    // the registry world: the gateway is an MCP server of its own (the real CLI connects to it); gamma's server answers like the gateway does without a sign-in
    const options: QwenQueryOptions[] = [];
    let gatewayServer: Server | null = null;
    let gatewayUrl = 'http://127.0.0.1:1/mcp';
    if (o.registry) {
      gatewayServer = createServer((req, res) => {
        let raw = '';
        req.on('data', c => (raw += c));
        req.on('end', () => {
          if ((req.url ?? '').includes(`server=${REG_GAMMA}`)) {
            res.writeHead(424, { 'content-type': 'application/json', 'x-agent-hub-error': 'needs-login' }).end('{"error":"needs sign-in"}');
            return;
          }
          type Rpc = { id?: number; method?: string; params?: { protocolVersion?: string } };
          const parse = (): Rpc | null => {
            try {
              return JSON.parse(raw) as Rpc;
            } catch {
              return null;
            }
          };
          const m = parse();
          if (!m || m.id === undefined) {
            res.writeHead(202).end();
            return;
          }
          const result =
            m.method === 'initialize'
              ? { protocolVersion: m.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'contract-gateway', version: '1' } }
              : m.method === 'tools/list'
                ? { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] }
                : {};
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
        });
      });
      await new Promise<void>(resolve => gatewayServer!.listen(0, '127.0.0.1', resolve));
      gatewayUrl = `http://127.0.0.1:${(gatewayServer.address() as AddressInfo).port}/mcp`;
    }
    const log = createLogger({ level: 'error', write: () => undefined });
    const service = new QwenService({ config, log, version: '0.1.34', onStatus: () => undefined });
    const provider = new QwenProvider({
      config,
      service,
      send: b.sendFn,
      log,
      projectsDir: b.projectsDir,
      agentVersion: '0.9.9',
      images: b.images,
      hubProtocol: () => PROTOCOL,
      stopGraceMs: 2_000,
      // the real SDK; the options of the query are kept for the scenarios of the registry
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
      ...(o.registry ? { peers: { request: async () => ({}) } as never, ...registryDeps(gatewayUrl) } : {}),
    });
    let n = 0;
    const mark = mock.requests.length;
    const settle = (sid: string) => until(() => b.results(sid).length >= (b.expected.get(sid) ?? 1), 'the turn result');
    const chats = () => mock.requests.slice(mark).filter(q => q.url === '/v1/chat/completions');
    const world: ContractWorld = {
      provider,
      sent: b.sent,
      cwd: b.cwd,
      async start(o = {}) {
        const sid = randomUUID();
        await provider.handle(cmd('session.start', b.startPayload(sid, o, 'qwen', null)));
        return sid;
      },
      async resume(sid, mode = 'default', o = {}) {
        await provider.handle(cmd('session.resume', { sessionId: sid, cwd: b.cwd, permissionMode: mode, model: null, provider: 'qwen', ...resumeExtras(o) }));
      },
      appliedSettings: sid => {
        const last = options.filter(x => x.sessionId === sid || x.resume === sid).at(-1);
        const file = (last?.env as Record<string, string> | undefined)?.QWEN_CODE_SYSTEM_SETTINGS_PATH;
        if (!file) return null;
        // the CLI migrates the file it reads in place and stamps `$version`: the stamp is the proof that the process read it
        const { $version, ...rest } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        expect($version).toBeDefined();
        return rest;
      },
      setEffort: () => Promise.reject(new Error('Qwen has no effort control')),
      effortInForce: () => null,
      send: (sid, text) => b.sendText(provider, sid, text),
      attachNext: image => void b.queue.push(image),
      async answer(sid) {
        await settle(sid);
        return String(b.results(sid).at(-1)!.payload.resultText);
      },
      async beginWrite(sid) {
        const target = join(b.cwd, `out-${++n}.txt`);
        await world.send(sid, `WRITE ${target}`);
        return {
          async finish() {
            await settle(sid);
            return existsSync(target);
          },
        };
      },
      async beginSlow(sid) {
        await world.send(sid, 'SLOW please');
        await until(() => b.sent.some(m => m.type === 'session.partial' && m.payload.sessionId === sid), 'the stream to start');
      },
      async afterInterrupt() {},
      // the CLI also sends requests of its own (memory extraction); the turn is the first request that carries the message
      instructions: marker => JSON.stringify(chats().find(q => JSON.stringify(q.body).includes(marker))!.body?.messages),
      modelSawImage: image => JSON.stringify(chats().map(q => q.body)).includes(`data:${image.mime};base64,${image.data.toString('base64')}`),
      observe: sid => observeMirror(join(b.projectsDir, QWEN_MIRROR_DIR, `${sid}.jsonl`)),
      utility: (prompt, o = {}) =>
        hasUtilityTurn(provider)
          ? provider.utilityGenerate(cmd('utility.generate', { provider: 'qwen', model: 'qwen3.8-flash-next', prompt: o.rejected ? `FAIL401 ${prompt}` : prompt }) as never)
          : Promise.reject(new Error('no utility turn')),
      // a request of the agent to the endpoint: the body has no `tools`, and the answer is not streamed
      utilityToolFree: () => {
        const body = chats().at(-1)?.body ?? {};
        return !('tools' in body) && !('tool_choice' in body) && body.stream === false;
      },
      traces: () => b.traces(),
      gatewayUrl,
      registryServers: () => {
        const configured = (options.at(-1)?.mcpServers ?? {}) as Record<string, { httpUrl?: string; headers?: Record<string, string> }>;
        return Object.fromEntries(
          Object.entries(configured)
            .filter(([, c]) => typeof c.httpUrl === 'string')
            .map(([name, c]) => [name, { url: String(c.httpUrl), authorization: c.headers?.Authorization, session: c.headers?.['x-agent-session'] }]),
        );
      },
      // the built-in server is an SDK server of the query, not an HTTP one
      agentHubSeparate: () => {
        const c = (options.at(-1)?.mcpServers ?? {}) as Record<string, { httpUrl?: string } | undefined>;
        return !!c['agent-hub'] && c['agent-hub'].httpUrl === undefined;
      },
      // the real CLI connects to the servers and says so in system/init, which comes with the first turn
      async mcpStatuses(sid) {
        await world.send(sid, 'hello registry');
        await world.answer(sid);
        const r = (await provider.handle(cmd('mcp.status.get', { sessionId: sid }))) as { snapshot: { servers: Array<{ name: string; status: string }> } };
        return r.snapshot.servers.map(x => ({ name: x.name, status: x.status }));
      },
      async dispose() {
        await provider.stopAll(500);
        await new Promise<void>(resolve => (gatewayServer ? gatewayServer.close(() => resolve()) : resolve()));
        b.removeDirs();
      },
    };
    return world;
  },
};

// ---------- Claude: the SessionManager over a fake SDK query (queryFn); the test plays Claude Code and its model ----------

/**
 * One Claude Code process as the SDK's Query: reads the agent's user messages from the prompt, answers with the SDK messages the
 * test emits, asks canUseTool exactly when its permission mode asks (not in bypassPermissions), records control calls.
 */
class FakeClaude {
  readonly out = new AsyncQueue<SDKMessage>();
  readonly inputs: SDKUserMessage[] = [];
  readonly calls: string[] = [];
  /** The settings applied to the live process (applyFlagSettings). */
  readonly flags: Array<Record<string, unknown>> = [];
  mode: string;
  /** What mcpServerStatus() answers: the servers as Claude Code reports them. */
  mcpRows: unknown[] = [];
  /** `session_crons` the CLI puts in its `Stop` hook at the end of a successful turn (compute-providers D6). */
  crons: unknown[] = [];

  constructor(
    readonly options: Options,
    prompt: AsyncIterable<SDKUserMessage>,
    onInput: (m: SDKUserMessage) => void,
  ) {
    this.mode = String(options.permissionMode ?? 'default');
    void (async () => {
      for await (const m of prompt) {
        this.inputs.push(m);
        onInput(m);
      }
      // the input closed: the CLI exits after the current turn
      this.out.close();
    })();
  }

  emit(m: Record<string, unknown>): void {
    this.out.push(m as unknown as SDKMessage);
  }

  /** The model starts a message: its text streams. */
  stream(id: string, text: string): void {
    this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id } } });
    this.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  }

  result(o: { subtype: string; isError: boolean; text?: string; errors?: string[] }): void {
    // the CLI runs the Stop hooks of a turn that ended normally before its result
    const stop = o.subtype === 'success' && !o.isError ? (this.options.hooks?.Stop ?? []).flatMap(m => m.hooks) : [];
    const input = { hook_event_name: 'Stop', session_id: '', transcript_path: '', cwd: '', stop_hook_active: false, session_crons: this.crons };
    void Promise.all(stop.map(h => (h as HookCallback)(input as never, undefined, { signal: new AbortController().signal }))).then(() => this.emitResult(o));
  }

  private emitResult(o: { subtype: string; isError: boolean; text?: string; errors?: string[] }): void {
    this.emit({
      type: 'result',
      subtype: o.subtype,
      is_error: o.isError,
      ...(o.text !== undefined ? { result: o.text } : {}),
      ...(o.errors ? { errors: o.errors } : {}),
      duration_ms: 5,
      total_cost_usd: 0,
      usage: {},
    });
  }

  /** The CLI asks for a tool call (canUseTool); null when its mode lets the tool run without a question. */
  ask(toolName: string, input: Record<string, unknown>): Promise<PermissionResult | null> | null {
    if (this.mode === 'bypassPermissions') return null;
    return (this.options.canUseTool as CanUseTool)(toolName, input, {
      signal: new AbortController().signal,
      suggestions: [],
      toolUseID: `toolu_${randomUUID()}`,
      requestId: randomUUID(),
    } as unknown as Parameters<CanUseTool>[2]);
  }

  asQuery(): Query {
    const it = this.out[Symbol.asyncIterator]();
    const q = {
      next: () => it.next(),
      return: () => Promise.resolve({ value: undefined, done: true }),
      throw: (e: unknown) => Promise.reject(e),
      [Symbol.asyncIterator]() {
        return q;
      },
      initializationResult: () => Promise.resolve({}),
      supportedModels: () => Promise.resolve([{ value: 'haiku', displayName: 'Haiku', description: '' }]),
      interrupt: async () => void this.calls.push('interrupt'),
      setPermissionMode: async (m: string) => {
        this.calls.push(`mode:${m}`);
        this.mode = m;
      },
      setModel: async (m?: string) => void this.calls.push(`model:${m}`),
      applyFlagSettings: async (settings: Record<string, unknown>) => void this.flags.push(settings),
      getContextUsage: async () => {
        throw new Error('no context usage in the contract tests');
      },
      mcpServerStatus: async () => this.mcpRows,
      close: () => this.out.close(),
    };
    return q as unknown as Query;
  }
}

const claudeAdapter: ContractAdapter = {
  name: 'claude',
  mcpActions: 'live',
  settings: { a: { attribution: { commit: '', pr: '' } }, b: { attribution: { commit: 'Reviewed-by: Team', pr: '' } } },
  async init() {},
  async dispose() {},
  notApplicable: {
    'tool-pair': 'Claude Code writes the tool call and its result to its own transcript; the agent neither sees nor writes them (it only answers canUseTool: «permission»)',
  },
  deviations: {
    origin: 'Claude Code treats origin as a trust boundary (peer needs from and fromMode, the recipient may hold the message): the peer mark needs a live check of delivery (provider-unification 9.4)',
  },
  async create(o = {}) {
    const b = new Base();
    const queries = new Map<string, FakeClaude>();
    const facts = new Map<string, Fact[]>();
    const factsOf = (sid: string) => facts.get(sid) ?? facts.set(sid, []).get(sid)!;
    const queryFn: QueryFn = ({ prompt, options }) => {
      const sid = String(options.sessionId ?? options.resume);
      const origin = (m: SDKUserMessage) => {
        const kind = (m as { origin?: { kind?: string } }).origin?.kind;
        return kind === 'human' ? 'human' : kind === 'peer' ? 'peer' : null;
      };
      const f = new FakeClaude(options, prompt, m => factsOf(sid).push(userFact(String(m.uuid), m.message.content, origin(m))));
      queries.set(sid, f);
      return f.asQuery();
    };
    // the one-shot turn (utility.generate): the fake SDK answers `echo: <prompt>`, or the error of a refused key
    let oneShot = null as { prompt: string; options: Options } | null;
    let oneShotRejected = false;
    const oneShotFn: OneShotFn = ({ prompt, options }) => {
      oneShot = { prompt, options };
      const rejected = oneShotRejected;
      async function* turn() {
        if (rejected) {
          yield { type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Invalid API key' }] } };
          yield { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key', api_error_status: 401 };
          return;
        }
        yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-util', role: 'assistant', content: [{ type: 'text', text: `echo: ${prompt}` }] } };
        yield { type: 'result', subtype: 'success', is_error: false, result: `echo: ${prompt}` };
      }
      return turn() as unknown as Query;
    };
    const manager = new SessionManager({
      send: (type, payload) => void b.sendFn(type, payload),
      log: createLogger({ level: 'error', write: () => undefined }),
      queryFn,
      oneShotFn,
      fetchAttachment: b.fetchAttachment,
      hubProtocol: () => PROTOCOL,
      projectsDir: b.projectsDir,
      stopGraceMs: 200,
      root: false,
      ...(o.registry ? { peers: { request: async () => ({}) } as never, ...registryDeps('http://127.0.0.1:4321/mcp') } : {}),
    });
    const provider = new ClaudeProvider(manager);
    let n = 0;
    const read = new Map<string, number>();
    const settle = (sid: string) => until(() => b.results(sid).length >= (b.expected.get(sid) ?? 1), 'the turn result');
    /** The process of the session, once it has read the message just sent: the vendor answers only what it has read. */
    const reading = async (sid: string): Promise<FakeClaude> => {
      const q = queries.get(sid)!;
      const want = (read.get(sid) ?? 0) + 1;
      await until(() => factsOf(sid).filter(f => f.kind === 'user').length >= want, 'the message to reach Claude Code');
      read.set(sid, want);
      return q;
    };
    const world: ContractWorld = {
      provider,
      sent: b.sent,
      cwd: b.cwd,
      async start(o = {}) {
        const sid = randomUUID();
        await provider.handle(cmd('session.start', b.startPayload(sid, o, 'claude', 'haiku')));
        return sid;
      },
      async resume(sid, mode = 'default', o = {}) {
        await provider.handle(cmd('session.resume', { sessionId: sid, cwd: b.cwd, permissionMode: mode, model: 'haiku', provider: 'claude', ...resumeExtras(o) }));
      },
      appliedSettings: sid => (queries.get(sid)!.options.settings as Record<string, unknown> | undefined) ?? null,
      async setEffort(sid, effort) {
        await provider.handle(cmd('session.set_effort', { sessionId: sid, effort }));
      },
      // the level the process started with, changed by applyFlagSettings (null — back to the model's default)
      effortInForce: sid => {
        const q = queries.get(sid)!;
        const changed = q.flags.filter(f => 'effortLevel' in f).at(-1);
        return (changed ? (changed.effortLevel as string | null) : ((q.options.effort as string | undefined) ?? null)) ?? null;
      },
      send: (sid, text) => b.sendText(provider, sid, text),
      attachNext: image => void b.queue.push(image),
      async answer(sid) {
        const q = await reading(sid);
        const text = `pong ${++n}`;
        q.stream(`msg-${n}`, text);
        factsOf(sid).push({ kind: 'answer', text });
        q.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: `msg-${n}`, role: 'assistant', content: [{ type: 'text', text }] } });
        q.result({ subtype: 'success', isError: false, text });
        await settle(sid);
        return text;
      },
      async beginWrite(sid) {
        await world.send(sid, 'write the file');
        const q = await reading(sid);
        q.stream(`msg-${++n}`, '');
        const pending = q.ask('Write', { file_path: join(b.cwd, `out-${n}.txt`), content: 'x' });
        return {
          async finish() {
            const executed = pending ? (await pending)?.behavior === 'allow' : true;
            const text = executed ? 'done' : 'refused';
            factsOf(sid).push({ kind: 'answer', text });
            q.result({ subtype: 'success', isError: false, text });
            await settle(sid);
            return executed;
          },
        };
      },
      async beginSlow(sid) {
        await world.send(sid, 'a long task');
        const q = await reading(sid);
        q.stream(`msg-${++n}`, 'working');
        await until(() => b.sent.some(m => m.type === 'session.partial' && m.payload.sessionId === sid), 'the stream to start');
      },
      async afterInterrupt(sid) {
        const q = queries.get(sid)!;
        await until(() => q.calls.includes('interrupt'), 'interrupt()');
        // what Claude Code answers an interrupted turn with (its result of an aborted turn: is_error, no result text)
        q.result({ subtype: 'error_during_execution', isError: true, errors: [] });
      },
      instructions: marker => {
        const q = [...queries.values()].find(f => f.inputs.some(m => JSON.stringify(m.message.content).includes(marker)))!;
        return String((q.options.systemPrompt as { append?: string }).append);
      },
      modelSawImage: image => [...queries.values()].some(f => f.inputs.some(m => blocksOf(m.message.content).some(c => c.type === 'image' && c.source?.data === image.data.toString('base64')))),
      observe: sid => ({ facts: [...factsOf(sid)], providerMarks: null }),
      utility(prompt, o = {}) {
        oneShotRejected = !!o.rejected;
        return hasUtilityTurn(provider) ? provider.utilityGenerate(cmd('utility.generate', { provider: 'claude', model: 'haiku', prompt }) as never) : Promise.reject(new Error('no utility turn'));
      },
      // no tool, no settings of the machine, no transcript written by Claude Code itself
      utilityToolFree: () => {
        const o = oneShot?.options;
        return !!o && Array.isArray(o.tools) && o.tools.length === 0 && o.persistSession === false && Array.isArray(o.settingSources) && o.settingSources.length === 0;
      },
      traces: () => b.traces(),
      gatewayUrl: 'http://127.0.0.1:4321/mcp',
      registryServers: sid => {
        const configured = (queries.get(sid)!.options.mcpServers ?? {}) as Record<string, { type?: string; url?: string; headers?: Record<string, string> }>;
        return Object.fromEntries(
          Object.entries(configured)
            .filter(([, c]) => c.type === 'http')
            .map(([name, c]) => [name, { url: String(c.url), authorization: c.headers?.Authorization, session: c.headers?.['x-agent-session'] }]),
        );
      },
      agentHubSeparate: sid => ((queries.get(sid)!.options.mcpServers ?? {}) as Record<string, { type?: string }>)['agent-hub']?.type === 'sdk',
      async mcpStatuses(sid) {
        queries.get(sid)!.mcpRows = [
          { name: 'alpha', status: 'connected', config: { type: 'http', url: 'http://127.0.0.1:4321/mcp' }, scope: 'dynamic', tools: [{ name: 'echo' }] },
          { name: 'gamma', status: 'needs-auth', config: { type: 'http', url: 'http://127.0.0.1:4321/mcp' }, scope: 'dynamic', tools: [] },
        ];
        const r = (await provider.handle(cmd('mcp.status.get', { sessionId: sid }))) as { snapshot: { servers: Array<{ name: string; status: string }> } };
        return r.snapshot.servers.map(x => ({ name: x.name, status: x.status }));
      },
      async dispose() {
        await provider.stopAll(50);
        b.removeDirs();
      },
    };
    return world;
  },
};

/** One entry per provider. */
const ADAPTERS: ContractAdapter[] = [claudeAdapter, codexAdapter, qwenAdapter];

// a 1x1 PNG
const PNG: Image = { mime: 'image/png', data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') };

/** The transcript is written asynchronously: waits until `ready` holds for its facts. */
async function observeWhen(w: ContractWorld, sid: string, ready: (facts: Fact[]) => boolean): Promise<Observed> {
  const end = Date.now() + 10_000;
  for (;;) {
    const o = w.observe(sid);
    if (ready(o.facts) || Date.now() > end) return o;
    await new Promise(r => setTimeout(r, 25));
  }
}
const users = (facts: Fact[]) => facts.flatMap(f => (f.kind === 'user' ? [f] : []));
const answered = (facts: Fact[], text: string) => facts.some(f => f.kind === 'answer' && f.text === text);

const stateOf = (w: ContractWorld, sid: string) => w.sent.filter(m => m.type === 'session.state' && m.payload.sessionId === sid).at(-1)?.payload.state;
const results = (w: ContractWorld, sid: string) => w.sent.filter(m => m.type === 'session.result' && m.payload.sessionId === sid);
/** The end of a turn in the common terms: success, interrupted or failed. */
const outcome = (p: Record<string, unknown>) => (p.subtype === 'success' && p.isError === false ? 'success' : p.subtype === 'interrupted' && p.isError === false ? 'interrupted' : 'failed');

describe.each(ADAPTERS)('provider contract: $name', adapter => {
  let w: ContractWorld;
  beforeAll(() => adapter.init(), T);
  afterAll(() => adapter.dispose(), T);
  beforeEach(async () => {
    w = await adapter.create();
  }, T);
  afterEach(() => w.dispose(), T);

  /** A scenario of the contract; not applicable to the provider — skipped, a known deviation — must fail; the reason is in the title. */
  const scenario = (key: Scenario, title: string, fn: () => Promise<void>) => {
    const na = adapter.notApplicable?.[key];
    const deviation = adapter.deviations?.[key];
    if (na) it.skip(`${title} [not applicable to ${adapter.name}: ${na}]`, fn);
    else if (deviation) it.fails(`${title} [known deviation of ${adapter.name}: ${deviation}]`, fn, T);
    else it(title, fn, T);
  };

  scenario('utility-turn', '10. a utility turn: the model answers, no session and no transcript are left, no tool is offered; a refused sign-in is a classified failure', async () => {
    expect(w.provider.capabilities().utilityTurn).toBe(true);
    const marker = `marker-${randomUUID().slice(0, 8)}`;
    const r = await w.utility(marker);
    expect(r.text).toContain(marker);
    expect(w.utilityToolFree()).toBe(true);
    expect(w.provider.liveSessions()).toEqual([]);
    expect(w.provider.has(marker)).toBe(false);
    expect(w.traces()).toEqual([]);
    expect(w.sent.filter(m => m.type.startsWith('session.'))).toEqual([]);
    const error = await w.utility('again', { rejected: true }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: 'generation_failed', failure: { kind: 'auth_rejected' } });
    expect(w.provider.liveSessions()).toEqual([]);
    expect(w.traces()).toEqual([]);
  });

  scenario('text-turn', '1. a text turn: the user message is taken first, the text streams, the result carries the answer', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    const uuid = await w.send(sid, 'hello contract');
    const answer = await w.answer(sid);
    const { facts } = await observeWhen(w, sid, fs => answered(fs, answer));
    const user = facts.findIndex(f => f.kind === 'user' && f.uuid === uuid);
    const reply = facts.findIndex(f => f.kind === 'answer' && f.text === answer);
    expect(user).toBeGreaterThanOrEqual(0);
    expect(reply).toBeGreaterThan(user);
    expect(facts[user]).toMatchObject({ text: 'hello contract', images: [] });
    const partial = w.sent.filter(m => m.type === 'session.partial' && m.payload.sessionId === sid).map(m => String(m.payload.textDelta));
    expect(partial.join('')).toBe(answer);
    expect(outcome(results(w, sid)[0]!.payload)).toBe('success');
    expect(results(w, sid)[0]!.payload.resultText).toBe(answer);
    expect(stateOf(w, sid)).toBe('waiting');
  });

  scenario('tool-pair', '2. a tool call and its result are two facts with one call id', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    expect(await (await w.beginWrite(sid)).finish()).toBe(true);
    const { facts } = await observeWhen(w, sid, fs => fs.some(f => f.kind === 'tool_result'));
    const callAt = facts.findIndex(f => f.kind === 'tool_call');
    const resultAt = facts.findIndex(f => f.kind === 'tool_result');
    const call = facts[callAt] as { id: string } | undefined;
    expect(call?.id).toBeTruthy();
    expect((facts[resultAt] as { id: string }).id).toBe(call!.id);
    expect(resultAt).toBeGreaterThan(callAt);
  });

  /** A turn that streams and is interrupted; resolves with its result. */
  const interrupted = async (sid: string) => {
    await w.beginSlow(sid);
    await w.provider.handle(cmd('session.interrupt', { sessionId: sid }));
    await w.afterInterrupt(sid);
    await until(() => results(w, sid).length === 1, 'the result of the interrupted turn');
    return results(w, sid)[0]!.payload;
  };

  scenario('interrupt-result', '3a. interrupt: the result says interrupted, not an error, and carries no answer', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    const r = await interrupted(sid);
    expect(outcome(r)).toBe('interrupted');
    expect(r).not.toHaveProperty('resultText');
  });

  scenario('interrupt-goes-on', '3b. interrupt: the session lives, waits and takes the next message', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    await interrupted(sid);
    await until(() => stateOf(w, sid) === 'waiting', 'the waiting state');
    expect(w.provider.has(sid)).toBe(true);
    await w.send(sid, 'next');
    await w.answer(sid);
    expect(outcome(results(w, sid)[1]!.payload)).toBe('success');
  });

  scenario('resume', '4. resume: after a stop the session goes on and so does its transcript', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    await w.send(sid, 'first');
    const first = await w.answer(sid);
    await w.provider.handle(cmd('session.stop', { sessionId: sid, reason: 'sleep' }));
    await until(() => w.sent.some(m => m.type === 'session.exited' && m.payload.sessionId === sid), 'the exit');
    expect(w.provider.has(sid)).toBe(false);
    const before = (await observeWhen(w, sid, fs => answered(fs, first))).facts.length;
    await w.resume(sid, 'bypassPermissions');
    expect(w.provider.has(sid)).toBe(true);
    await w.send(sid, 'second');
    const answer = await w.answer(sid);
    const o = await observeWhen(w, sid, fs => answered(fs, answer));
    expect(o.facts.length).toBeGreaterThan(before);
    if (o.providerMarks !== null) expect(o.providerMarks).toBe(1);
    expect(users(o.facts).map(f => f.text)).toEqual(['first', 'second']);
    expect(o.facts.at(-1)).toEqual({ kind: 'answer', text: answer });
    expect(results(w, sid)).toHaveLength(2);
  });

  for (const [behavior, ran] of [
    ['allow', true],
    ['deny', false],
  ] as const) {
    scenario('permission', `5. a permission request: the card, the answer «${behavior}» decides whether the tool runs`, async () => {
      const sid = await w.start({ mode: 'default' });
      const turn = await w.beginWrite(sid);
      await until(() => w.sent.some(m => m.type === 'permission.request' && m.payload.sessionId === sid), 'a permission request');
      const req = w.sent.find(m => m.type === 'permission.request' && m.payload.sessionId === sid)!.payload;
      expect(req).toMatchObject({ sessionId: sid, kind: 'tool' });
      expect(String(req.toolName)).not.toBe('');
      expect(w.provider.ownsRequest?.(String(req.requestId))).toBe(true);
      expect(stateOf(w, sid)).toBe('permission');
      await w.provider.handle(cmd('permission.response', { requestId: req.requestId, behavior }));
      expect(await turn.finish()).toBe(ran);
      expect(stateOf(w, sid)).toBe('waiting');
    });
  }

  scenario('set-mode', '6. bypassPermissions set in a running session: the next tool runs without a question', async () => {
    const sid = await w.start({ mode: 'default' });
    await w.provider.handle(cmd('session.set_mode', { sessionId: sid, mode: 'bypassPermissions' }));
    expect(w.sent.filter(m => m.type === 'session.state' && m.payload.sessionId === sid).at(-1)!.payload.permissionMode).toBe('bypassPermissions');
    const turn = await w.beginWrite(sid);
    // a vendor that still asks has put its request out by now
    await new Promise(r => setTimeout(r, 300));
    expect(w.sent.filter(m => m.type === 'permission.request' && m.payload.sessionId === sid)).toHaveLength(0);
    expect(await turn.finish()).toBe(true);
  });

  scenario('image', '7. an image in an attachment reaches the model and the transcript', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    w.attachNext(PNG);
    const uuid = await w.send(sid, 'what is on the picture?');
    await w.answer(sid);
    expect(w.modelSawImage(PNG)).toBe(true);
    const { facts } = await observeWhen(w, sid, fs => users(fs).some(f => f.images.length > 0));
    expect(users(facts).find(f => f.uuid === uuid)?.images).toEqual([{ mime: 'image/png', data: PNG.data.toString('base64') }]);
  });

  scenario('instructions', '8. the project catalogue and the machine name are in the instructions of the session', async () => {
    const sid = await w.start({ mode: 'bypassPermissions', machineName: 'HP-Contract', projectCatalog: catalog });
    const marker = `marker-${randomUUID()}`;
    await w.send(sid, marker);
    await w.answer(sid);
    const text = w.instructions(marker);
    expect(text).toContain('HP-Contract');
    expect(text).toContain('in Agent Hub');
    expect(text).toContain('Ledger-Contract');
    expect(text).toContain('To show the user an image');
  });

  /** A world of a machine with the registry: replaces the plain world of this test. */
  const registryWorld = async () => {
    await w.dispose();
    w = await adapter.create({ registry: true });
  };

  scenario(
    'registry-servers',
    '11. the registry servers of the machine reach the session through the gateway with the bearer of the session; a server off this machine does not; the agent-hub comes on its own',
    async () => {
      await registryWorld();
      expect(w.provider.capabilities().mcpRegistry).toBe(true);
      const sid = await w.start({ mode: 'bypassPermissions' });
      const servers = w.registryServers(sid);
      expect(Object.keys(servers).sort()).toEqual(['alpha', 'gamma']);
      expect(servers.alpha).toEqual({ url: `${w.gatewayUrl}?server=${REG_ALPHA}`, authorization: `Bearer ${gatewayBearer(REG_ALPHA, sid)}`, session: sid });
      expect(servers.gamma).toEqual({ url: `${w.gatewayUrl}?server=${REG_GAMMA}`, authorization: `Bearer ${gatewayBearer(REG_GAMMA, sid)}`, session: sid });
      expect(servers).not.toHaveProperty('beta');
      expect(servers).not.toHaveProperty('agent-hub');
      expect(w.agentHubSeparate(sid)).toBe(true);
    },
  );

  scenario('mcp-statuses', '12. the panel of the session shows the registry servers in one form: connected, needs a sign-in', async () => {
    await registryWorld();
    const sid = await w.start({ mode: 'bypassPermissions' });
    const rows = await w.mcpStatuses(sid);
    expect(rows.find(r => r.name === 'alpha')?.status).toBe('connected');
    expect(rows.find(r => r.name === 'gamma')?.status).toBe('needs-auth');
    expect(rows.map(r => r.name)).not.toContain('beta');
    expect(rows.map(r => r.name)).not.toContain('agent-hub');
  });

  scenario('session-settings', '18. the allowed settings of the pool reach the settings mechanism of the vendor at start and at resume; anything else is not applied', async () => {
    expect(w.provider.capabilities().sessionSettings).toBe(true);
    const { a, b } = adapter.settings;
    const sid = await w.start({ mode: 'bypassPermissions', providerSettings: { ...(a ?? {}), ...DANGEROUS_SETTINGS } });
    expect(w.appliedSettings(sid)).toEqual(a);
    // a turn first: the vendor keeps a chat to resume only once it has one
    await w.send(sid, 'before the restart');
    await w.answer(sid);
    await w.provider.handle(cmd('session.stop', { sessionId: sid, reason: 'sleep' }));
    await until(() => w.sent.some(m => m.type === 'session.exited' && m.payload.sessionId === sid), 'the exit');
    // the pool changed between the two processes: the resume carries the new object
    await w.resume(sid, 'bypassPermissions', { providerSettings: { ...(b ?? {}), ...DANGEROUS_SETTINGS } });
    expect(w.provider.has(sid)).toBe(true);
    expect(w.appliedSettings(sid)).toEqual(b);
    await w.provider.handle(cmd('session.stop', { sessionId: sid, reason: 'sleep' }));
    await until(() => w.sent.filter(m => m.type === 'session.exited' && m.payload.sessionId === sid).length >= 2, 'the second exit');
    // no settings: the vendor gets none
    await w.resume(sid, 'bypassPermissions');
    expect(w.appliedSettings(sid)).toBeNull();
  });

  scenario('mcp-disabled', '13. a server switched off for the session: a provider that restarts for MCP actions resumes without it, a live one ignores the field', async () => {
    await registryWorld();
    const mode = w.provider.capabilities().mcpActions;
    expect(mode).toBe(adapter.mcpActions);
    const sid = await w.start({ mode: 'bypassPermissions' });
    // a turn first: the vendor keeps a chat to resume only once it has one
    await w.send(sid, 'before the restart');
    await w.answer(sid);
    await w.provider.handle(cmd('session.stop', { sessionId: sid, reason: 'sleep' }));
    await until(() => w.sent.some(m => m.type === 'session.exited' && m.payload.sessionId === sid), 'the exit');
    // a name the registry does not have is ignored
    await w.resume(sid, 'bypassPermissions', { mcpDisabled: ['alpha', 'no-such-server'] });
    expect(w.provider.has(sid)).toBe(true);
    const servers = w.registryServers(sid);
    expect(w.agentHubSeparate(sid)).toBe(true);
    expect(servers).not.toHaveProperty('agent-hub');
    expect(servers.gamma).toEqual({ url: `${w.gatewayUrl}?server=${REG_GAMMA}`, authorization: `Bearer ${gatewayBearer(REG_GAMMA, sid)}`, session: sid });
    if (mode === 'restart') {
      expect(Object.keys(servers).sort()).toEqual(['gamma']);
      // the process does not report the server as failed: it is not there, the hub shows it switched off by its own table
      const r = (await w.provider.handle(cmd('mcp.status.get', { sessionId: sid }))) as { snapshot: { servers: Array<{ name: string; status: string }> } };
      const alpha = r.snapshot.servers.find(x => x.name === 'alpha');
      if (alpha) expect(alpha.status).toBe('disabled');
    } else {
      // the hub never sends the field to a live provider: it switches a server off on the live process (mcp.action)
      expect(Object.keys(servers).sort()).toEqual(['alpha', 'gamma']);
    }
  });

  scenario('effort', '14. an effort level: chosen at the start and changed on the live session, it reaches the vendor; null is the model default', async () => {
    expect(w.provider.capabilities().effort).toBe(true);
    const sid = await w.start({ mode: 'bypassPermissions', effort: 'high' });
    await w.send(sid, 'first');
    await w.answer(sid);
    expect(w.effortInForce(sid)).toBe('high');
    await w.setEffort(sid, 'low');
    await w.send(sid, 'second');
    await w.answer(sid);
    expect(w.effortInForce(sid)).toBe('low');
    await w.setEffort(sid, null);
    await w.send(sid, 'third');
    await w.answer(sid);
    expect(w.effortInForce(sid)).toBeNull();
  });

  /** The verdict of the agent on falling asleep from what the provider told the hub (compute-providers D5). */
  const verdict = () => {
    const turns = new TurnTracker();
    for (const m of w.sent) turns.observe(m.type, m.payload);
    return new SleepGuard({ sources: [() => turns.wakeReasons()], log: createLogger({ level: 'error', write: () => undefined }) }).check();
  };

  scenario('sleep-verdict', '15. a running turn keeps a managed machine awake: the verdict names the session; after the turn the machine may sleep', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    expect(verdict().ok).toBe(true);
    await w.beginSlow(sid);
    expect(verdict()).toEqual({ ok: false, reasons: [{ kind: 'turn', sessionId: sid }] });
    await w.provider.handle(cmd('session.interrupt', { sessionId: sid }));
    await w.afterInterrupt(sid);
    await until(() => results(w, sid).length === 1 && stateOf(w, sid) === 'waiting', 'the end of the turn');
    expect(verdict()).toEqual({ ok: true, reasons: [] });
  });

  scenario('scheduled-work', '16. scheduled work: reported (the whole list, empty at the exit) only by a provider with the capability', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    await w.send(sid, 'a turn');
    await w.answer(sid);
    await w.provider.handle(cmd('session.stop', { sessionId: sid, reason: 'sleep' }));
    await until(() => w.sent.some(m => m.type === 'session.exited' && m.payload.sessionId === sid), 'the exit');
    const scheduled = w.sent.filter(m => m.type === 'session.scheduled' && m.payload.sessionId === sid).map(m => m.payload.items);
    if (w.provider.capabilities().scheduledWork) {
      expect(scheduled.length).toBeGreaterThanOrEqual(2);
      expect(scheduled.at(-1)).toEqual([]);
    } else {
      // no capability means nothing is ever scheduled in the session: the agent says nothing about it
      expect(scheduled).toEqual([]);
    }
    expect(verdict().ok).toBe(true);
  });

  scenario('origin', '9. a <peer-message> is taken as written by a session, a plain message as written by the user', async () => {
    const sid = await w.start({ mode: 'bypassPermissions' });
    const peer = '<peer-message from="x" kind="report">status?</peer-message>';
    const peerUuid = await w.send(sid, peer);
    await w.answer(sid);
    const humanUuid = await w.send(sid, 'status? (human)');
    await w.answer(sid);
    const { facts } = await observeWhen(w, sid, fs => users(fs).some(f => f.uuid === humanUuid));
    expect(users(facts).find(f => f.uuid === peerUuid)).toMatchObject({ text: peer, origin: 'peer' });
    expect(users(facts).find(f => f.uuid === humanUuid)).toMatchObject({ origin: 'human' });
  });
});

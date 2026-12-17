// Qwen Code as a provider of sessions (change qwen-provider, design D1-D10): one SDK query per live session, the hub's
// commands mapped to the SDK, the mirror transcript written for the hub. The model is an OpenAI-compatible endpoint
// (llama-server); there is no sign-in, the endpoint status is the sign-in status.
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CONTEXT_PROTOCOL,
  PEERS_PROTOCOL,
  PEERS_SERVER_NAME,
  PROJECT_TOOLS_PROTOCOL,
  MANAGED_PROTOCOL,
  protocolAtLeast,
  SPAWN_PROTOCOL,
  type Attachment,
  type HubMessage,
  type LiveSessionState,
  type McpServerSnapshot,
  type McpSnapshot,
  type PayloadOf,
  type PermissionMode,
  type ProviderStatus,
  type ReportedCapabilities,
  type TurnFailure,
} from '@agent-hub/shared';
import type { QwenConfig } from '../../config.js';
import type { Logger } from '../../log.js';
import { CmdError } from '../common/errors.js';
import { assertLocalPath } from '../common/paths.js';
import { buildTurnResult, recordUserInput, stageImages, type Image } from '../common/input.js';
import { MirrorWriter, readLines } from '../common/mirror.js';
import { normalizePermissionMode } from '../common/permissions.js';
import { composeSystemAppend } from '../common/prompt.js';
import { qwenMcpServers, sessionRegistryServers, type SessionMcpServer } from '../common/mcpServers.js';
import { allowedSettings } from '../common/sessionSettings.js';
import { projectRootOf } from '../../sessions/mcp.js';
import { redactText } from '../../sessions/mcpRedact.js';
import type { PeersClient } from '../../peers/client.js';
import type { McpGateway } from '../../mcp/gateway.js';
import type { McpDraftClient } from '../../mcp/draftClient.js';
import type { RegistrySnapshot } from '../../mcp/registryCache.js';
import { peersToolDefs, runPeerTool, type PeerToolDef } from '../../peers/tools.js';
import { renderMachineContext } from '../../machineContext.js';
import { renderProjectCatalog } from '../../projectContext.js';
import type { McpPanel, McpPanelCommand, SessionProvider, UtilityCommand, UtilityTurn } from '../types.js';
import { mirrorMessage, normalizeTool, QWEN_MIRROR, QWEN_MIRROR_DIR, readResumePlan } from './mirror.js';
import { loadQwenSdk, type QwenMessage, type QwenPermissionMode, type QwenQuery, type QwenQueryOptions, type QwenSdk, type QwenUserMessage } from './sdk.js';
import { redactKey, type QwenModel, type QwenService } from './service.js';

type StartPayload = PayloadOf<HubMessage, 'session.start'>;
type ResumePayload = PayloadOf<HubMessage, 'session.resume'>;

/** Design D6: a tool permission request waits for the user this long (the SDK default is a minute). */
const CAN_USE_TOOL_TIMEOUT_MS = 24 * 3_600_000;
const START_TIMEOUT_MS = 120_000;
/**
 * CLI `--allowed-mcp-server-names` is a whitelist only when it is not empty. A session of the hub with no servers at all still must not load the
 * servers of the user's settings.json: this name matches nothing.
 */
const NO_MCP_SERVERS = '__agent_hub_no_mcp_servers__';

/** The folder of the system settings files: the private run folder of a managed agent, else the state folder of the agent. */
function defaultSettingsDir(): string {
  const base = process.env.AGENT_HUB_RUN_DIR?.trim() || process.env.AGENT_STATE_DIR?.trim() || join(homedir(), '.agent-hub');
  return join(base, 'provider-settings');
}

/** Writes the settings as `qwen-<sha256>.json` (0600; the same object — the same file) and returns its path. */
export async function writeQwenSettings(dir: string, settings: Record<string, unknown>): Promise<string> {
  const text = JSON.stringify(settings, null, 2);
  const file = join(dir, `qwen-${createHash('sha256').update(text).digest('hex')}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // A7 of the review: the file holds this object already (the CLI only stamped `$version` into it) — no write under a CLI that may be reading it
  if (await holds(file, settings)) return file;
  // a temporary file renamed over: a CLI reading the file sees the old or the new one, never half of it
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  try {
    await rename(tmp, file);
  } catch {
    // Windows: the file is open in another process — write it in place
    await rm(tmp, { force: true });
    await writeFile(file, text, { mode: 0o600 });
  }
  // an existing file keeps its mode on writeFile
  await chmod(file, 0o600);
  return file;
}

/** Does the settings file hold `settings` (apart from the `$version` stamp of the CLI)? */
async function holds(file: string, settings: Record<string, unknown>): Promise<boolean> {
  try {
    const read = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    delete read.$version;
    return isDeepStrictEqual(read, settings);
  } catch {
    return false;
  }
}

/** Design D6: the hub's permission mode → the permission mode of Qwen Code. */
export function qwenModeOf(mode: PermissionMode): QwenPermissionMode {
  switch (normalizePermissionMode(mode)) {
    case 'bypassPermissions':
      return 'yolo';
    case 'acceptEdits':
      return 'auto-edit';
    case 'plan':
      return 'plan';
    default:
      return 'default';
  }
}

/** The input of a query: the user's messages wait here until the SDK takes them. */
class InputQueue implements AsyncIterable<QwenUserMessage> {
  private readonly items: QwenUserMessage[] = [];
  private waiter: ((r: IteratorResult<QwenUserMessage>) => void) | null = null;
  private closed = false;

  push(m: QwenUserMessage): void {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: m, done: false });
      return;
    }
    this.items.push(m);
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<QwenUserMessage> {
    return {
      next: () => {
        const m = this.items.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => {
          this.waiter = resolve;
        });
      },
    };
  }
}

interface Pending {
  resolve: (r: { behavior: 'allow' | 'deny' }) => void;
}

class QwenSession {
  state: LiveSessionState = 'waiting';
  /** Turns sent and not yet answered by a `result`: the session waits when it is 0. */
  outstanding = 0;
  turnStartedAt = 0;
  lastText = '';
  lastUsage: { input: number; output: number; cacheRead: number; cacheCreation: number } | null = null;
  interrupted = false;
  stopping: 'sleep' | 'user' | null = null;
  seq = 0;
  partialMessageId = '';
  readonly pending = new Map<string, Pending>();
  readonly input = new InputQueue();
  readonly abort = new AbortController();
  query!: QwenQuery;
  mirror!: MirrorWriter;
  done!: Promise<void>;
  sdkSessionId = '';
  exitError: string | null = null;
  peers: PeerToolDef[] = [];
  /** provider-unification 7.1: the servers of the registry this process was started with (through the gateway) and whether it runs in registry mode. */
  registryServers: SessionMcpServer[] = [];
  registryMode = false;
  /** managed-machines-polish D4: the system settings file of the pool for this process; null — none. */
  settingsPath: string | null = null;
  /** `system/init`: the state of the servers at the start of the process; null until it came. */
  mcpInit: Map<string, string> | null = null;
  /** Images of the turns as files: the CLI reads them by @path (it turns base64 image blocks into text). */
  imageDir: string;
  imageSeq = 0;

  constructor(
    readonly id: string,
    readonly cwd: string,
    public mode: PermissionMode,
    public model: string | null,
  ) {
    this.imageDir = join(tmpdir(), 'agent-hub-qwen', id);
  }
}

export interface QwenProviderDeps {
  config: QwenConfig;
  service: QwenService;
  /** false — the hub is not connected, the message is dropped. */
  send: (type: string, payload: unknown) => boolean | void;
  log: Logger;
  /** ~/.claude/projects: the mirrors are written into its agent-hub-qwen folder. */
  projectsDir: string;
  agentVersion: string;
  images: (attachments: Attachment[] | undefined) => Promise<Image[]>;
  hubProtocol?: () => string | null;
  peers?: Pick<PeersClient, 'request'>;
  /** provider-unification 7.1: the registry of the hub, the loopback gateway of the agent and the draft client of the mcp_* tools. */
  registry?: () => RegistrySnapshot | null;
  gateway?: McpGateway;
  mcpDraft?: Pick<McpDraftClient, 'request'>;
  onSessionStarted?: (sessionId: string, dir: string) => void;
  onSessionExited?: (sessionId: string) => void;
  onActivity?: (sessionId: string, at: number) => void;
  stopGraceMs?: number;
  machineId?: () => string | null;
  now?: () => number;
  /** managed-machines-polish D4: the folder of the system settings files of the sessions (default: `<AGENT_HUB_RUN_DIR or the state folder>/provider-settings`). */
  settingsDir?: string;
  /** Tests: a fake SDK. */
  loadSdk?: () => Promise<QwenSdk>;
}

/** A turn error → the failure the hub knows: a refused key. */
export function failureOf(text: string): TurnFailure | undefined {
  return /\b401\b|\b403\b|unauthori[sz]ed|invalid api key|incorrect api key/i.test(text) ? { kind: 'auth_rejected', message: text.slice(0, 2000) } : undefined;
}

export class QwenProvider implements SessionProvider, McpPanel, UtilityTurn {
  readonly id = 'qwen' as const;
  private readonly sessions = new Map<string, QwenSession>();
  private sdk: Promise<QwenSdk> | null = null;

  constructor(private readonly d: QwenProviderDeps) {}

  private clock(): number {
    return this.d.now?.() ?? Date.now();
  }

  private loadSdk(): Promise<QwenSdk> {
    if (!this.sdk) {
      this.sdk = (this.d.loadSdk ?? loadQwenSdk)().catch((err: unknown) => {
        this.sdk = null;
        throw err;
      });
    }
    return this.sdk;
  }

  status(): ProviderStatus {
    return this.d.service.status;
  }

  /**
   * The provider exists only when the endpoint is configured; the registry servers reach a session through the gateway of the agent (no gateway - no
   * registry). MCP actions restart the session (S4): the servers of a query are fixed at its start, so the hub restarts it with `mcpDisabled`.
   */
  capabilities(): ReportedCapabilities {
    return { utilityTurn: true, sessionSettings: true, ...(this.d.gateway ? { mcpRegistry: true, mcpActions: 'restart' as const } : {}) };
  }

  /** provider-unification D4: a request of the agent to the endpoint, no SDK, no session. */
  async utilityGenerate(m: UtilityCommand): Promise<{ text: string }> {
    return { text: await this.d.service.chat(m.payload.model, m.payload.prompt) };
  }

  onWelcome(): void {
    void this.d.service.refresh(true).catch((err: unknown) => this.d.log.warn('qwen status refresh failed', { error: this.clean(err) }));
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  ownsRequest(requestId: string): boolean {
    for (const s of this.sessions.values()) if (s.pending.has(requestId)) return true;
    return false;
  }

  liveSessions(): Array<{ sessionId: string; state: LiveSessionState }> {
    return [...this.sessions.values()].filter(s => !s.stopping).map(s => ({ sessionId: s.id, state: s.state }));
  }

  async stopAll(graceMs?: number): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(id => this.stop(id, 'user', graceMs).catch(() => undefined)));
  }

  async handle(m: HubMessage): Promise<unknown> {
    switch (m.type) {
      case 'session.start':
        return this.start(m.payload, false);
      case 'session.resume':
        return this.start(m.payload, true);
      case 'session.send':
        return this.sendInput(this.live(m.payload.sessionId), m.payload.text, m.payload.promptUuid, await this.d.images(m.payload.attachments));
      case 'session.interrupt': {
        const s = this.live(m.payload.sessionId);
        if (s.outstanding > 0) {
          s.interrupted = true;
          await s.query.interrupt();
        }
        return {};
      }
      case 'session.set_mode': {
        const s = this.live(m.payload.sessionId);
        s.mode = m.payload.mode;
        await s.query.setPermissionMode(qwenModeOf(s.mode));
        this.sendState(s);
        return {};
      }
      case 'session.set_model': {
        const s = this.live(m.payload.sessionId);
        s.model = m.payload.model;
        await s.query.setModel(m.payload.model);
        return {};
      }
      case 'session.stop':
        return this.stop(m.payload.sessionId, m.payload.reason);
      case 'permission.response':
        this.answer(m.payload);
        return undefined;
      case 'session.fork':
        return this.fork(m.payload);
      case 'mcp.status.get':
      case 'mcp.registry.session-update':
      case 'mcp.action':
      case 'mcp.auth.start':
      case 'mcp.auth.callback':
      case 'mcp.auth.logout':
        return this.mcpPanel(m);
      default:
        throw new CmdError('not_implemented', `${m.type} is not supported by Qwen sessions`);
    }
  }

  async mcpPanel(m: McpPanelCommand): Promise<unknown> {
    switch (m.type) {
      case 'mcp.status.get':
        return { snapshot: this.mcpSnapshot(this.live(m.payload.sessionId)) };
      case 'mcp.registry.session-update':
        // as with Codex: the set of servers of a running Qwen process cannot change (S4); the server comes with the next start of the session
        this.d.send('mcp.registry.session-update.ack', {
          sessionId: m.payload.sessionId,
          revision: m.payload.revision,
          activation: 'available-next-thread',
          applied: true,
          error: 'This server will appear after this Qwen session restarts or in a new session.',
        });
        return { activation: 'available-next-thread' };
      case 'mcp.action':
      case 'mcp.auth.start':
      case 'mcp.auth.callback':
      case 'mcp.auth.logout':
        // sign-in of a registry server belongs to the hub, the gateway and the agent (mcp.oauth.*), not to the provider; as with Codex
        throw new CmdError('mcp_not_supported', 'The MCP panel of a Qwen session shows statuses only');
    }
  }

  // ---------- MCP status (provider-unification 7.2, S3) ----------

  /**
   * The servers of the registry in the form of the panel: `system/init` of the process says connected / connecting / disconnected (S3), the gateway says a
   * sign-in is needed (upstream 401). `Query.mcpServerStatus()` sees SDK servers only and is not used. Before `init` every server is `pending`.
   */
  private mcpSnapshot(s: QwenSession): McpSnapshot {
    const servers: McpServerSnapshot[] = s.registryServers.map(x => {
      const init = s.mcpInit?.get(x.name);
      const needsLogin = !!this.d.gateway?.needsLogin(x.id) && init !== 'connected';
      const status: McpServerSnapshot['status'] = needsLogin
        ? 'needs-auth'
        : !s.mcpInit
          ? 'pending'
          : init === 'connected'
            ? 'connected'
            : init === 'connecting'
              ? 'pending'
              : init === 'disconnected'
                ? 'failed'
                : 'unknown';
      return {
        name: x.name,
        status,
        ...(status === 'failed' ? { error: 'The Qwen CLI could not connect to this server' } : {}),
        ...(needsLogin ? { error: 'The server needs a sign-in in Agent Hub' } : {}),
        transport: 'http' as const,
        scope: 'user',
        toolCount: 0,
        ...(needsLogin ? { oauth: true } : {}),
      };
    });
    return { servers: servers.slice(0, 100), observedAt: this.clock(), projectRoot: projectRootOf(s.cwd) };
  }

  /** The panel hears of the live process by itself, as with Codex and Claude Code (otherwise it keeps the sleeping state). */
  private pushMcpStatus(s: QwenSession): void {
    if (!s.registryMode || s.stopping) return;
    this.d.send('mcp.status', { sessionId: s.id, snapshot: this.mcpSnapshot(s) });
  }

  private live(sessionId: string): QwenSession {
    const s = this.sessions.get(sessionId);
    if (!s || s.stopping) throw new CmdError('not_running', `session ${sessionId} has no live process on this machine`);
    return s;
  }

  // ---------- start / resume ----------

  private spawnOn(): boolean {
    return protocolAtLeast(this.d.hubProtocol?.() ?? null, SPAWN_PROTOCOL);
  }

  private systemAppend(peersOn: boolean, mode: PermissionMode, spawnOn: boolean, catalog: string, projectsOn: boolean, machine: string): string {
    return composeSystemAppend({ peersOn, spawnOn, projectsOn, catalog, machine, imageHint: 'by its path (read_file)', plan: mode === 'plan' });
  }

  private models(): QwenModel[] {
    return this.d.service.listModels();
  }

  private async start(p: StartPayload | ResumePayload, resume: boolean): Promise<{ models: QwenModel[] }> {
    assertLocalPath(p.cwd);
    const existing = this.sessions.get(p.sessionId);
    if (existing && !existing.stopping) {
      if (!resume) throw new CmdError('already_running', `session ${p.sessionId} is already running`);
      const imgs = await this.d.images(p.attachments);
      if (p.prompt || imgs.length) await this.sendInput(existing, p.prompt ?? '', p.promptUuid ?? randomUUID(), imgs);
      return { models: this.models() };
    }
    if (existing) await existing.done;
    const images = await this.d.images(p.attachments);
    const plan = resume ? await readResumePlan(this.d.projectsDir, p.sessionId) : null;
    if (resume && !plan) throw new CmdError('transcript_missing', 'The history of a Qwen session exists only on the machine where it ran');
    let sdk: QwenSdk;
    try {
      sdk = await this.loadSdk();
    } catch (err) {
      throw new CmdError('start_failed', `Qwen did not start: ${this.clean(err)}`);
    }

    await this.d.service.refresh().catch(() => undefined);
    const model = p.model ?? this.d.config.model ?? this.models()[0]?.value ?? null;
    const s = new QwenSession(p.sessionId, p.cwd, p.permissionMode, model);
    s.sdkSessionId = plan && !plan.fork ? plan.resume : s.id;
    s.mirror = new MirrorWriter(
      QWEN_MIRROR,
      this.d.projectsDir,
      s.id,
      s.cwd,
      () => this.clock(),
      err => this.d.log.error('qwen mirror write failed', { sessionId: s.id, error: err.message }),
    );
    await mkdir(s.imageDir, { recursive: true });
    // the long form: the CLI compares @paths with its workspace directories after resolving them (Windows 8.3 names)
    s.imageDir = await realpath(s.imageDir);
    this.sessions.set(s.id, s);
    this.d.log.info(resume ? 'resuming qwen session' : 'starting qwen session', { sessionId: s.id, cwd: s.cwd, mode: s.mode, model: s.model });

    try {
      const peersOn = !!this.d.peers && protocolAtLeast(this.d.hubProtocol?.() ?? null, PEERS_PROTOCOL);
      const spawnOn = peersOn && this.spawnOn();
      const projectsOn = peersOn && protocolAtLeast(this.d.hubProtocol?.() ?? null, PROJECT_TOOLS_PROTOCOL);
      const homeRepoOn = peersOn && protocolAtLeast(this.d.hubProtocol?.() ?? null, MANAGED_PROTOCOL);
      const registry = sessionRegistryServers({
        registry: this.d.registry?.(),
        hubProtocol: this.d.hubProtocol?.() ?? null,
        gateway: this.d.gateway,
        machineId: this.d.machineId?.(),
        projectId: p.projectId,
        sessionId: s.id,
        disabled: p.mcpDisabled,
      });
      s.registryMode = registry.registryMode;
      s.registryServers = registry.servers;
      const machineId = this.d.machineId?.();
      s.peers = peersOn
        ? peersToolDefs(s.id, this.d.peers!, {
            spawn: spawnOn,
            projects: projectsOn,
            homeRepo: homeRepoOn,
            ...(registry.registryMode && this.d.mcpDraft && machineId ? { mcpDraft: this.d.mcpDraft, machineId } : {}),
          })
        : [];
      // review B2: only the allowed leaves of Qwen (general.gitCoAuthor) go to the system settings file of the session
      const poolSettings = allowedSettings('qwen', p.providerSettings, this.d.log, s.id);
      if (poolSettings) s.settingsPath = await writeQwenSettings(this.d.settingsDir ?? defaultSettingsDir(), poolSettings);
      const options = this.optionsOf(s, sdk, plan, this.systemAppend(peersOn, s.mode, spawnOn, renderProjectCatalog(p.projectCatalog), projectsOn, renderMachineContext(p.machineName)));
      s.query = sdk.query({ prompt: s.input, options });
      s.done = this.pump(s);
      void s.done.then(() => this.onExit(s));
      await s.mirror.open();
      await withTimeout(s.query.initialized, START_TIMEOUT_MS, 'the Qwen CLI did not initialise in time');
      if (!resume) {
        s.mirror.header(s.id, s.model);
        await s.mirror.flush();
      } else if (plan?.fork) {
        s.mirror.system('qwen_fork_materialized', `Qwen chat forked from ${plan.resume}`);
        await s.mirror.flush();
      }
    } catch (err) {
      const message = this.clean(err);
      s.abort.abort();
      s.input.close();
      this.sessions.delete(s.id);
      void s.query?.close().catch(() => undefined);
      // the bearers were issued before the process; nothing else will revoke them, and the images folder has no owner any more
      this.d.gateway?.revokeSession(s.id);
      // awaited: a retry of the hub with the same id makes the folder again at once
      await rm(s.imageDir, { recursive: true, force: true }).catch(() => undefined);
      throw new CmdError('start_failed', `Qwen did not start: ${message}`);
    }
    this.d.onSessionStarted?.(s.id, QWEN_MIRROR_DIR);
    if (p.prompt || images.length) await this.sendInput(s, p.prompt ?? '', p.promptUuid ?? randomUUID(), images);
    else this.sendState(s);
    this.pushMcpStatus(s);
    return { models: this.models() };
  }

  private optionsOf(s: QwenSession, sdk: QwenSdk, plan: { resume: string; fork: boolean } | null, append: string): QwenQueryOptions {
    const env: Record<string, string> = { OPENAI_API_KEY: this.d.config.apiKey, OPENAI_BASE_URL: this.d.config.baseUrl };
    if (s.model) env.OPENAI_MODEL = s.model;
    if (s.settingsPath) env.QWEN_CODE_SYSTEM_SETTINGS_PATH = s.settingsPath;
    const options: QwenQueryOptions = {
      cwd: s.cwd,
      env,
      authType: 'openai',
      systemPrompt: { type: 'preset', preset: 'qwen_code', append },
      permissionMode: qwenModeOf(s.mode),
      canUseTool: (toolName, input) => this.canUseTool(s, toolName, input),
      timeout: { canUseTool: CAN_USE_TOOL_TIMEOUT_MS },
      includePartialMessages: true,
      abortController: s.abort,
      stderr: line => this.d.log.debug('qwen cli', { sessionId: s.id, line: this.clean(line).slice(0, 500) }),
      includeDirectories: [s.imageDir],
    };
    if (s.model) options.model = s.model;
    const mcpServers: Record<string, unknown> = { ...qwenMcpServers(s.registryServers) };
    if (s.peers.length)
      mcpServers[PEERS_SERVER_NAME] = sdk.mcpServer(
        PEERS_SERVER_NAME,
        s.peers.map(d => ({ name: d.name, description: d.description, shape: d.shape, run: (a: unknown) => runPeerTool(s.peers, d.name, a) })),
      );
    if (Object.keys(mcpServers).length) options.mcpServers = mcpServers;
    // registry mode: only the servers the agent passed - the MCP servers of the user's Qwen settings do not enter the session of the hub (and stay as they are)
    if (s.registryMode) options.allowedMcpServerNames = Object.keys(mcpServers).length ? Object.keys(mcpServers) : [NO_MCP_SERVERS];
    if (plan) {
      options.resume = plan.resume;
      if (plan.fork) {
        options.forkSession = true;
        options.sessionId = s.id;
      }
    } else {
      options.sessionId = s.id;
    }
    return options;
  }

  private clean(err: unknown): string {
    return redactKey(redactText(err instanceof Error ? err.message : String(err)), this.d.config.apiKey);
  }

  /**
   * Images go to the CLI as @path references to files in the session's image folder (an include directory): the CLI
   * reads them as inline image parts. Base64 image blocks of the SDK message are turned into JSON text by the CLI.
   */
  private async imageRefs(s: QwenSession, images: Image[]): Promise<string[]> {
    const files = await stageImages(images, s.imageDir, (_i, ext) => `${++s.imageSeq}.${ext}`);
    return files.map(file => '@' + file.replace(/\\/g, '/').replace(/ /g, '\\ '));
  }

  /** A user message: a new turn or more input of the running one; the SDK queues it itself. */
  private async sendInput(s: QwenSession, text: string, uuid: string, images: Image[]): Promise<unknown> {
    recordUserInput(s.mirror, text, uuid, images);
    const refs = await this.imageRefs(s, images);
    const content = refs.length ? [...refs, text].filter(Boolean).join(' ') : text;
    if (s.outstanding === 0) {
      s.turnStartedAt = this.clock();
      s.lastText = '';
      s.interrupted = false;
    }
    s.outstanding++;
    if (s.state !== 'permission') {
      s.state = 'working';
      this.sendState(s);
    }
    s.input.push({ type: 'user', session_id: s.sdkSessionId, message: { role: 'user', content }, parent_tool_use_id: null });
    return {};
  }

  // ---------- messages of the SDK ----------

  private async pump(s: QwenSession): Promise<void> {
    try {
      for await (const msg of s.query) this.onMessage(s, msg);
    } catch (err) {
      if (!s.stopping) this.d.log.warn('qwen stream failed', { sessionId: s.id, error: this.clean(err) });
      s.exitError = this.clean(err);
    }
  }

  private onMessage(s: QwenSession, msg: QwenMessage): void {
    this.d.onActivity?.(s.id, this.clock());
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init' && typeof msg.model === 'string' && !s.model) s.model = msg.model;
        if (msg.subtype === 'init' && Array.isArray(msg.mcp_servers)) {
          s.mcpInit = new Map(msg.mcp_servers.flatMap(x => (typeof x?.name === 'string' && typeof x.status === 'string' ? [[x.name, x.status] as [string, string]] : [])));
          this.pushMcpStatus(s);
        }
        return;
      case 'stream_event':
        this.onStreamEvent(s, msg);
        return;
      case 'assistant':
      case 'user': {
        const usage = msg.message?.usage;
        if (msg.type === 'assistant' && usage) {
          s.lastUsage = {
            input: usage.input_tokens ?? 0,
            output: usage.output_tokens ?? 0,
            cacheRead: usage.cache_read_input_tokens ?? 0,
            cacheCreation: usage.cache_creation_input_tokens ?? 0,
          };
        }
        const r = mirrorMessage(s.mirror, msg, s.model, () => s.seq++);
        if (r?.text) s.lastText = r.text;
        return;
      }
      case 'result':
        this.onResult(s, msg);
        return;
      default:
        return;
    }
  }

  private onStreamEvent(s: QwenSession, msg: QwenMessage): void {
    if (msg.parent_tool_use_id) return;
    const ev = msg.event;
    if (ev?.type === 'message_start' && ev.message?.id) s.partialMessageId = ev.message.id;
    if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
      this.d.send('session.partial', { sessionId: s.id, messageId: s.partialMessageId || s.id, blockIndex: ev.index ?? 0, textDelta: ev.delta.text });
    }
  }

  private onResult(s: QwenSession, msg: QwenMessage): void {
    const interrupted = s.interrupted;
    const failed = msg.is_error === true && !interrupted;
    const rawError = failed ? this.clean(msg.error?.message ?? msg.result ?? 'The Qwen turn ended with an error') : undefined;
    const failure = rawError ? failureOf(rawError) : undefined;
    if (failure) this.d.service.markRejected();
    if (rawError) s.mirror.system('api_error', rawError, `error-${s.seq++}`);
    const u = msg.usage;
    this.d.send(
      'session.result',
      buildTurnResult({
        sessionId: s.id,
        failed,
        interrupted,
        durationMs: msg.duration_ms ?? this.clock() - s.turnStartedAt,
        errorText: rawError,
        lastText: s.lastText,
        reportOn: this.spawnOn(),
        usage: {
          inputTokens: u?.input_tokens ?? s.lastUsage?.input ?? 0,
          outputTokens: u?.output_tokens ?? s.lastUsage?.output ?? 0,
          cacheReadTokens: u?.cache_read_input_tokens ?? s.lastUsage?.cacheRead ?? 0,
          cacheCreationTokens: u?.cache_creation_input_tokens ?? s.lastUsage?.cacheCreation ?? 0,
        },
        failure,
      }),
    );
    this.sendContext(s, msg);
    s.lastText = '';
    s.lastUsage = null;
    s.outstanding = Math.max(0, s.outstanding - 1);
    if (s.outstanding > 0) return;
    s.interrupted = false;
    for (const q of s.pending.values()) q.resolve({ behavior: 'deny' });
    s.pending.clear();
    s.state = 'waiting';
    this.sendState(s);
  }

  /** The fill of the window: the last request's tokens and the window of the model, once per turn, to hubs ≥1.20. */
  private sendContext(s: QwenSession, msg: QwenMessage): void {
    if (!s.lastUsage || !protocolAtLeast(this.d.hubProtocol?.() ?? null, CONTEXT_PROTOCOL)) return;
    const window = Math.max(0, ...Object.values(msg.modelUsage ?? {}).map(m => m.contextWindow ?? 0));
    if (window <= 0) return;
    const used = s.lastUsage.input + s.lastUsage.cacheRead + s.lastUsage.cacheCreation;
    this.d.send('session.context', {
      sessionId: s.id,
      observedAt: this.clock(),
      model: s.model ? s.model.slice(0, 200) : null,
      usedTokens: used,
      windowTokens: window,
      percent: Math.min(100, Math.round((used / window) * 100)),
    });
  }

  // ---------- permissions ----------

  /** A tool call that needs the user: a permission card of the hub; resolves with the decision (design D6). */
  private canUseTool(s: QwenSession, toolName: string, input: Record<string, unknown>): Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }> {
    const requestId = randomUUID();
    const shown = normalizeTool(toolName, input);
    return new Promise(resolve => {
      s.pending.set(requestId, {
        resolve: r => resolve(r.behavior === 'allow' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Denied in Agent Hub' }),
      });
      s.state = 'permission';
      this.sendState(s);
      this.d.send('permission.request', { requestId, sessionId: s.id, toolName: shown.name, toolUseId: randomUUID(), input: shown.input, suggestions: [], kind: 'tool' });
    });
  }

  private answer(p: PayloadOf<HubMessage, 'permission.response'>): void {
    for (const s of this.sessions.values()) {
      const q = s.pending.get(p.requestId);
      if (!q) continue;
      s.pending.delete(p.requestId);
      q.resolve({ behavior: p.behavior === 'deny' ? 'deny' : 'allow' });
      if (s.pending.size === 0 && !s.stopping) {
        s.state = s.outstanding > 0 ? 'working' : 'waiting';
        this.sendState(s);
      }
      return;
    }
    this.d.log.info('permission response for an unknown qwen request ignored', { requestId: p.requestId });
  }

  // ---------- fork (design D4) ----------

  private async fork(p: PayloadOf<HubMessage, 'session.fork'>): Promise<{ newSessionId: string }> {
    assertLocalPath(p.cwd);
    const plan = await readResumePlan(this.d.projectsDir, p.sourceSessionId);
    if (!plan) throw new CmdError('fork_failed', 'The history of a Qwen session exists only on the machine where it ran');
    try {
      const newSessionId = randomUUID();
      const w = new MirrorWriter(QWEN_MIRROR, this.d.projectsDir, newSessionId, p.cwd, () => this.clock());
      // the chat of the CLI is forked at the first resume of the copy (the SDK forks only while resuming)
      w.copyFrom(await readLines(this.d.projectsDir, p.sourceSessionId, QWEN_MIRROR_DIR), newSessionId, { forkedFrom: plan.resume });
      if (p.title) w.system('custom-title', p.title);
      await w.flush();
      this.d.log.info('qwen session forked', { source: p.sourceSessionId, copy: newSessionId });
      return { newSessionId };
    } catch (err) {
      throw new CmdError('fork_failed', this.clean(err));
    }
  }

  // ---------- stop / exit ----------

  private async stop(sessionId: string, reason: 'sleep' | 'user', graceMs?: number): Promise<unknown> {
    const s = this.sessions.get(sessionId);
    if (!s) return { alreadyStopped: true };
    s.stopping = reason;
    for (const q of s.pending.values()) q.resolve({ behavior: 'deny' });
    s.pending.clear();
    if (s.outstanding > 0) await s.query.interrupt().catch(() => undefined);
    s.input.close();
    const grace = graceMs ?? this.d.stopGraceMs ?? 10_000;
    const timer = setTimeout(() => {
      this.d.log.warn('qwen session did not stop in time, killing', { sessionId, graceMs: grace });
      s.abort.abort();
    }, grace);
    try {
      await s.query.close().catch(() => undefined);
      await s.done;
    } finally {
      clearTimeout(timer);
    }
    return {};
  }

  private onExit(s: QwenSession): void {
    for (const q of s.pending.values()) q.resolve({ behavior: 'deny' });
    s.pending.clear();
    // a process whose start failed ends late: if the hub has started the session again under the same id, the bearers, the images folder and
    // the exit message belong to the new one
    const current = this.sessions.get(s.id);
    if (current !== undefined && current !== s) {
      this.d.log.info('a qwen process of a replaced session ended', { sessionId: s.id });
      return;
    }
    this.d.gateway?.revokeSession(s.id);
    if (current === s) this.sessions.delete(s.id);
    void rm(s.imageDir, { recursive: true, force: true }).catch(() => undefined);
    const stopped = !!s.stopping;
    const errorText = stopped ? undefined : redactText(s.exitError ?? 'The Qwen process exited unexpectedly');
    this.d.log.info('qwen session exited', { sessionId: s.id, reason: stopped ? 'stopped' : 'crashed', ...(errorText ? { error: errorText } : {}) });
    this.d.send('session.exited', { sessionId: s.id, code: stopped ? 0 : null, reason: stopped ? 'stopped' : 'crashed', ...(errorText ? { errorText } : {}) });
    this.d.onSessionExited?.(s.id);
  }

  private sendState(s: QwenSession): void {
    this.d.send('session.state', { sessionId: s.id, state: s.state, processAlive: !s.stopping, permissionMode: s.mode });
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

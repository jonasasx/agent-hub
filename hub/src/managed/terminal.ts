// Managed machines (change `compute-providers`, design D7): `WS /ws/terminal/:machineId?cwd=&cols=&rows=` — a terminal of the user's own managed machine.
// The shell runs in the agent of the machine (terminal.open/input/resize/close ↔ terminal.output/exit); the hub only bridges the browser and the agent.
// The handshake needs the browser session cookie and an allowed Origin; a machine of another user answers as a missing one. A sleeping machine is woken.
// Close codes: 4001 machine_asleep, 4002 session_ended, 4003 machine_gone, 4004 hub_restart; 1013 — too many terminals on the machine or the browser does
// not read the output, 1008 — the agent has no terminal or the terminal was attached from another socket. Neither the input nor the output is logged.
// managed-machines-polish D2: the terminal lives apart from the browser socket. A socket closed without `{type:'close'}` detaches the terminal for
// TERMINAL_REATTACH_GRACE_MS while the output piles up in a ring of TERMINAL_REATTACH_BUFFER bytes; `?attach=<termId>` of the same user and machine takes it
// back (`ready {resumed: true, skipped}`, then the ring in one binary frame); an unknown `attach` first waits up to TERMINAL_ATTACH_WAIT_MS for the agent to
// list its shells (B1 of the review), `attach=<termId>&close=1` ends the terminal and opens nothing (a tab closed while reconnecting, A3). D3: the shells an
// agent with `terminal.reattach` kept across a lost connection (`hello.terminals`) become detached terminals of the owner with the same deadline; the stop of
// the hub closes the browsers with 4004 and leaves the shells.
// Requirements: Терминал управляемой машины; Закрытие терминала; Терминал живёт, пока открыта его вкладка; Переподключение терминала после обрыва
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  TERMINAL_INPUT_MAX,
  TERMINAL_PTY_CAPABILITY,
  TERMINAL_REATTACH_CAPABILITY,
  TerminalCloseCode,
  type AgentMessage,
  type PayloadOf,
  type RunnerView,
  type TerminalServerMessage,
} from '@agent-hub/shared';
import type { Db } from '../db/db.js';
import type { HubBus } from '../bus.js';
import { CommandError, type AgentConnection, type AgentGateway } from '../runners/agentGateway.js';
import { SESSION_COOKIE, findSession } from '../auth/sessions.js';
import type { ManagedLog } from './provider.js';
import type { ManagedService, ManagedTerminalsPort } from './service.js';

interface Terminal {
  termId: string;
  runnerId: string;
  userId: string;
  /** The browser socket; null — detached, waiting for `attach` (D2). */
  ws: WebSocket | null;
  conn: AgentConnection | null;
  /** The agent opened the shell (`ready` was said once). */
  ready: boolean;
  closed: boolean;
  /** Output that came while no browser was attached, oldest first, at most the ring limit in bytes. */
  ring: Buffer[];
  ringBytes: number;
  /** Bytes dropped from the start of the ring since the last attach. */
  skipped: number;
  /** The deadline of a terminal nobody is attached to, or whose agent is away. */
  timer: NodeJS.Timeout | null;
}

export interface TerminalBridgeOptions {
  db: Db;
  bus: HubBus;
  agents: AgentGateway;
  managed: ManagedService;
  log: ManagedLog;
  publicOrigins: string[];
  parseCookie: (header: string) => Record<string, string | undefined>;
  /** Tests: the browser buffer limit (TERMINAL_BROWSER_BUFFER_MAX). */
  bufferMax?: number;
  /** Tests: TERMINAL_REATTACH_GRACE_MS. */
  graceMs?: number;
  /** Tests: TERMINAL_REATTACH_BUFFER. */
  ringMax?: number;
  /** Tests: TERMINAL_ATTACH_WAIT_MS. */
  attachWaitMs?: number;
}

const PATH_RE = /^\/ws\/terminal\/([a-z0-9][a-z0-9-]{0,62})$/;

/**
 * A5 of the review: output the browser has not taken yet (bytes of the socket) past which the terminal closes with 1013 «try again later»: the protocol has
 * no pause of the agent's output, and a browser that does not read must not grow the memory of the hub.
 */
export const TERMINAL_BROWSER_BUFFER_MAX = 4 * 1024 * 1024;
/** How long a terminal waits for its browser (or its agent) to come back (managed-machines-polish D2). */
export const TERMINAL_REATTACH_GRACE_MS = 60_000;
/** The output a detached terminal keeps for its browser; older output is dropped and counted in `skipped` (D2). */
export const TERMINAL_REATTACH_BUFFER = 256 * 1024;
/**
 * How long an `attach` of a terminal the hub does not know waits for the agent of the machine to say which shells it holds (review B1): after a restart of the
 * hub the tab reconnects within a second, the agent later; without the wait the tab would get a new shell and the old one would end after its deadline.
 */
export const TERMINAL_ATTACH_WAIT_MS = 12_000;
/** How long the close of a terminal the hub did not know yet is remembered for the agent to say its shells (review advisory: sign-out during a reconnect). */
export const TERMINAL_PENDING_CLOSE_MS = 15_000;
/** The attaches that wait for the agent of one machine at most; one more is refused with 1013. */
export const TERMINAL_ATTACH_WAITERS_MAX = 16;
/** The shape of a terminal id (`randomUUID`): an `attach` of anything else is not waited for, a new terminal opens at once. */
const TERMINAL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** WebSocket close code «Try Again Later» (RFC 6455 registry): the browser reads slower than the shell writes. */
export const CLOSE_TRY_AGAIN_LATER = 1013;
/** Policy violation: the agent of the machine has no terminal, or another socket took the terminal over. */
const CLOSE_POLICY = 1008;
/** The tab closed the terminal (`{type:'close'}`). */
const CLOSE_NORMAL = 1000;

/** The close code and reason of a terminal the agent did not open (A10 of the review): a refusal of the agent is named, anything else is a gone machine. */
export function openFailure(err: unknown): { code: number; reason: string } {
  if (err instanceof CommandError && err.code === 'too_many_terminals') return { code: CLOSE_TRY_AGAIN_LATER, reason: 'too_many_terminals' };
  if (err instanceof CommandError && err.code === 'terminal_unavailable') return { code: CLOSE_POLICY, reason: 'terminal_unavailable' };
  return { code: TerminalCloseCode.MachineGone, reason: 'machine_gone' };
}

/** Is this the path of a terminal WebSocket? */
export function isTerminalPath(path: string): boolean {
  return PATH_RE.test(path);
}

/** Is this text frame of the browser `{type:'close'}`? */
function isCloseMessage(data: RawData): boolean {
  try {
    const msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) as { type?: unknown };
    return msg.type === 'close';
  } catch {
    return false;
  }
}

function size(v: string | null, fallback: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : fallback;
}

export class TerminalBridge implements ManagedTerminalsPort {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  private readonly terms = new Map<string, Terminal>();
  private readonly graceMs: number;
  private readonly ringMax: number;
  private readonly attachWaitMs: number;
  /** The agent connections whose `hello.terminals` this bridge took over (B1): an attach to an unknown terminal of such a machine does not wait. */
  private readonly adopted = new WeakSet<AgentConnection>();
  /** The attaches waiting for the agent of a machine to say its shells (B1). */
  private readonly adoptWaiters = new Map<string, Set<() => void>>();
  /** Closes asked for a terminal nobody knew yet: `userId|runnerId|termId` → the time they lapse; applied when the agent says that shell (`adopt`). */
  private readonly pendingClose = new Map<string, number>();
  private stopped = false;
  private readonly onAgentMessage = (runnerId: string, m: AgentMessage): void => {
    if (m.type === 'terminal.output') this.onOutput(runnerId, m.payload);
    else if (m.type === 'terminal.exit') this.onExit(runnerId, m.payload);
  };
  private readonly onRunnerStatus = (_userId: string, r: RunnerView): void => {
    if (!r.online) this.onAgentGone(r.id);
  };
  private readonly onAgentTerminals = (runnerId: string, userId: string, terminals: Array<{ termId: string }>): void => this.adopt(runnerId, userId, terminals);

  constructor(private readonly o: TerminalBridgeOptions) {
    this.graceMs = o.graceMs ?? TERMINAL_REATTACH_GRACE_MS;
    this.ringMax = o.ringMax ?? TERMINAL_REATTACH_BUFFER;
    this.attachWaitMs = o.attachWaitMs ?? TERMINAL_ATTACH_WAIT_MS;
    o.bus.on('agent.message', this.onAgentMessage);
    // the agent of a machine went away: its terminals wait for it (an agent with `terminal.reattach`) or are gone
    o.bus.on('runner.status', this.onRunnerStatus);
    // D3: the shells an agent kept across a lost connection, said before its welcome
    o.bus.on('agent.terminals', this.onAgentTerminals);
  }

  /** Open and detached terminals of the machine: each keeps it awake (D2, `managed-machine-sleep`). */
  count(runnerId: string): number {
    let n = 0;
    for (const t of this.terms.values()) if (t.runnerId === runnerId && !t.closed) n++;
    return n;
  }

  closeAll(runnerId: string, code: number, reason: string): void {
    for (const t of [...this.terms.values()]) if (t.runnerId === runnerId) this.close(t, code, reason);
  }

  /** Hub shutdown: every browser closes with 4004; the agents keep the shells (D2, D3), the next hub takes them over from `hello.terminals`. */
  close4004(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.o.bus.off('agent.message', this.onAgentMessage);
    this.o.bus.off('runner.status', this.onRunnerStatus);
    this.o.bus.off('agent.terminals', this.onAgentTerminals);
    for (const t of [...this.terms.values()]) {
      t.closed = true;
      this.stopTimer(t);
      if (t.ws && (t.ws.readyState === t.ws.OPEN || t.ws.readyState === t.ws.CONNECTING)) t.ws.close(TerminalCloseCode.HubRestart, 'hub_restart');
    }
    this.terms.clear();
    // the woken attaches close their browsers with 4004 in `open`
    for (const waiters of this.adoptWaiters.values()) for (const wake of [...waiters]) wake();
    this.adoptWaiters.clear();
    this.pendingClose.clear();
    this.wss.close();
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const reject = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(req.url ?? '/', 'http://x');
    const m = PATH_RE.exec(url.pathname);
    if (!m) return reject(404, 'Not Found');
    const runnerId = m[1]!;
    const token = this.o.parseCookie(req.headers.cookie ?? '')[SESSION_COOKIE];
    void (async () => {
      const session = await findSession(this.o.db, token);
      if (!session) return reject(401, 'Unauthorized');
      // cross-site WebSocket hijacking: a browser always sends Origin on a WebSocket handshake
      if (!this.o.publicOrigins.includes(req.headers.origin ?? '')) return reject(403, 'Forbidden');
      // another user's machine, an ordinary machine and a missing one answer alike
      if (!(await this.o.managed.visible(session.user.id, runnerId))) return reject(404, 'Not Found');
      this.wss.handleUpgrade(req, socket, head, ws => void this.open(ws, session.user.id, runnerId, url.searchParams));
    })().catch((err: unknown) => {
      this.o.log.error({ err: (err as Error).message, runnerId }, 'terminal upgrade failed');
      reject(500, 'Internal Server Error');
    });
  }

  private send(ws: WebSocket, msg: TerminalServerMessage): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  private bind(t: Terminal, ws: WebSocket): void {
    t.ws = ws;
    ws.on('close', () => this.onBrowserClose(t, ws));
    ws.on('error', () => undefined);
    ws.on('message', (data, isBinary) => this.onBrowser(t, ws, data, isBinary));
  }

  private async open(ws: WebSocket, userId: string, runnerId: string, q: URLSearchParams): Promise<void> {
    const asked = q.get('attach');
    // an id of another shape is no terminal of ours: nothing to wait for, nothing to find
    const attach = asked && TERMINAL_ID_RE.test(asked) ? asked : null;
    let found = attach ? this.terms.get(attach) : undefined;
    let closeAsked = q.get('close') === '1';
    // B1: a terminal the hub does not know yet may be a shell the agent kept across a restart of the hub and has not said yet — wait for its hello
    if (attach && !found) {
      // a tab closed meanwhile sends `{type:'close'}` on this socket before the wait is over (A3)
      const early = (data: RawData, isBinary: boolean): void => {
        if (!isBinary && isCloseMessage(data)) closeAsked = true;
      };
      ws.on('message', early);
      const waited = await this.adoption(runnerId, ws);
      ws.off('message', early);
      if (!waited) {
        if (ws.readyState === ws.OPEN) ws.close(CLOSE_TRY_AGAIN_LATER, 'too_many_waiters');
        return;
      }
      if (this.stopped) {
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(TerminalCloseCode.HubRestart, 'hub_restart');
        return;
      }
      found = this.terms.get(attach);
      // the agent has not said that shell (yet): the close waits for it, the socket going away does not cancel it
      if (!found && closeAsked) this.rememberClose(userId, runnerId, attach);
    }
    const mine = !!found && found.userId === userId && found.runnerId === runnerId;
    // A3 of the review: `close=1` — the tab was closed while it was reconnecting; it ends its terminal and opens nothing
    if (closeAsked) {
      if (found && mine && !found.closed) this.close(found, CLOSE_NORMAL, 'closed');
      if (ws.readyState === ws.OPEN) ws.close(CLOSE_NORMAL, 'closed');
      return;
    }
    if (ws.readyState !== ws.OPEN) return;
    // D2: only a terminal of the same user on the same machine; anything else opens a new one (`resumed: false`)
    if (found && mine && found.ready && !found.closed) return this.reattach(found, ws, q);
    const t: Terminal = { termId: randomUUID(), runnerId, userId, ws: null, conn: null, ready: false, closed: false, ring: [], ringBytes: 0, skipped: 0, timer: null };
    this.terms.set(t.termId, t);
    this.bind(t, ws);
    // an open terminal keeps the machine awake from the first moment
    this.o.managed.markDirty(runnerId);
    try {
      let conn = await this.o.managed.connected(runnerId);
      if (!conn) {
        this.send(ws, { type: 'status', status: 'waking' });
        conn = await this.o.managed.ensureRunning(userId, runnerId);
      }
      if (t.closed) return;
      if (!conn.capabilities.includes(TERMINAL_PTY_CAPABILITY)) return this.close(t, CLOSE_POLICY, 'terminal_unavailable');
      t.conn = conn;
      const cwd = q.get('cwd');
      await conn.request('terminal.open', { termId: t.termId, cols: size(q.get('cols'), 80), rows: size(q.get('rows'), 24), ...(cwd ? { cwd: cwd.slice(0, 4096) } : {}) }, 30_000);
      if (t.closed || !t.ws) return;
      t.ready = true;
      this.o.log.info({ runnerId, termId: t.termId }, 'terminal opened');
      this.send(t.ws, { type: 'status', status: 'ready', termId: t.termId, resumed: false });
    } catch (err) {
      this.o.log.warn({ runnerId, termId: t.termId, err: (err as Error).message }, 'terminal not opened');
      const f = openFailure(err);
      this.close(t, f.code, f.reason);
    }
  }

  private pendingKey(userId: string, runnerId: string, termId: string): string {
    return `${userId}|${runnerId}|${termId}`;
  }

  private rememberClose(userId: string, runnerId: string, termId: string): void {
    const now = Date.now();
    for (const [key, until] of this.pendingClose) if (until <= now) this.pendingClose.delete(key);
    this.pendingClose.set(this.pendingKey(userId, runnerId, termId), now + TERMINAL_PENDING_CLOSE_MS);
  }

  /** Was the close of this terminal asked for within the last TERMINAL_PENDING_CLOSE_MS? Taken once. */
  private takePendingClose(userId: string, runnerId: string, termId: string): boolean {
    const key = this.pendingKey(userId, runnerId, termId);
    const until = this.pendingClose.get(key);
    if (until === undefined) return false;
    this.pendingClose.delete(key);
    return until > Date.now();
  }

  /**
   * B1: resolves once the agent of the machine said the shells it holds (`hello.terminals` reached `adopt`), at once when its connection was already taken
   * over or cannot keep shells, at the latest after TERMINAL_ATTACH_WAIT_MS or when the browser goes. False — too many attaches wait for this machine.
   */
  private adoption(runnerId: string, ws: WebSocket): Promise<boolean> {
    const conn = this.o.agents.get(runnerId);
    if (conn && (this.adopted.has(conn) || !conn.capabilities.includes(TERMINAL_REATTACH_CAPABILITY))) return Promise.resolve(true);
    let waiters = this.adoptWaiters.get(runnerId);
    if (waiters && waiters.size >= TERMINAL_ATTACH_WAITERS_MAX) return Promise.resolve(false);
    if (!waiters) {
      waiters = new Set();
      this.adoptWaiters.set(runnerId, waiters);
    }
    const set = waiters;
    return new Promise<boolean>(resolve => {
      const wake = (): void => {
        clearTimeout(timer);
        ws.off('close', wake);
        set.delete(wake);
        if (!set.size && this.adoptWaiters.get(runnerId) === set) this.adoptWaiters.delete(runnerId);
        resolve(true);
      };
      const timer = setTimeout(wake, this.attachWaitMs);
      timer.unref?.();
      ws.on('close', wake);
      set.add(wake);
    });
  }

  /** D2: the browser is back — `ready {resumed: true}`, then the output kept meanwhile in one frame; the size of the tab reaches the shell (A2). */
  private reattach(t: Terminal, ws: WebSocket, q: URLSearchParams): void {
    const previous = t.ws;
    // the same terminal from another socket (a second window, or a dead socket the hub did not notice yet): the newest wins
    if (previous && previous.readyState === previous.OPEN) previous.close(CLOSE_POLICY, 'attached_elsewhere');
    this.bind(t, ws);
    // the agent is away: its own deadline keeps running
    if (t.conn) this.stopTimer(t);
    const kept = t.ringBytes ? Buffer.concat(t.ring) : null;
    const skipped = t.skipped;
    t.ring = [];
    t.ringBytes = 0;
    t.skipped = 0;
    this.o.log.info({ runnerId: t.runnerId, termId: t.termId, skipped }, 'terminal reattached');
    // the status first: the tab writes «part of the output was skipped» above the kept output
    this.send(ws, { type: 'status', status: 'ready', termId: t.termId, resumed: true, ...(skipped > 0 ? { skipped } : {}) });
    if (kept) ws.send(kept);
    const cols = size(q.get('cols'), 0);
    const rows = size(q.get('rows'), 0);
    if (t.conn && cols && rows) t.conn.send('terminal.resize', { termId: t.termId, cols, rows });
  }

  private onBrowser(t: Terminal, ws: WebSocket, data: RawData, isBinary: boolean): void {
    if (t.ws !== ws || t.closed || isBinary) return;
    let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
    try {
      msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) as typeof msg;
    } catch {
      return;
    }
    // D2: the tab is closed — the shell ends now, nobody waits for it
    if (msg.type === 'close') return this.close(t, CLOSE_NORMAL, 'closed');
    if (!t.conn) return;
    if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length <= TERMINAL_INPUT_MAX) {
      t.conn.send('terminal.input', { termId: t.termId, data: msg.data });
      return;
    }
    if (msg.type === 'resize') {
      const cols = Number(msg.cols);
      const rows = Number(msg.rows);
      if (Number.isInteger(cols) && Number.isInteger(rows) && cols >= 1 && cols <= 1000 && rows >= 1 && rows <= 1000) t.conn.send('terminal.resize', { termId: t.termId, cols, rows });
    }
  }

  private onOutput(runnerId: string, p: PayloadOf<AgentMessage, 'terminal.output'>): void {
    const t = this.terms.get(p.termId);
    if (!t || t.runnerId !== runnerId || t.closed) return;
    const bytes = Buffer.from(p.data, 'base64');
    if (!t.ws || t.ws.readyState !== t.ws.OPEN) return this.keep(t, bytes);
    // the browser does not keep up: the terminal closes rather than buffer without a bound (the shell ends; «Открыть заново» opens a new one)
    if (t.ws.bufferedAmount > (this.o.bufferMax ?? TERMINAL_BROWSER_BUFFER_MAX)) {
      this.o.log.warn({ runnerId, termId: t.termId, buffered: t.ws.bufferedAmount }, 'terminal output not read by the browser, closed');
      this.close(t, CLOSE_TRY_AGAIN_LATER, 'output_overflow');
      return;
    }
    t.ws.send(bytes);
  }

  /** D2: output for a detached terminal goes to its ring; past the limit the oldest bytes go and `skipped` grows. */
  private keep(t: Terminal, bytes: Buffer): void {
    t.ring.push(bytes);
    t.ringBytes += bytes.length;
    while (t.ringBytes > this.ringMax && t.ring.length) {
      const head = t.ring[0]!;
      const excess = t.ringBytes - this.ringMax;
      if (head.length <= excess) {
        t.ring.shift();
        t.ringBytes -= head.length;
        t.skipped += head.length;
      } else {
        t.ring[0] = head.subarray(excess);
        t.ringBytes -= excess;
        t.skipped += excess;
      }
    }
  }

  private onExit(runnerId: string, p: PayloadOf<AgentMessage, 'terminal.exit'>): void {
    const t = this.terms.get(p.termId);
    if (!t || t.runnerId !== runnerId) return;
    t.conn = null;
    this.close(t, TerminalCloseCode.SessionEnded, 'session_ended');
  }

  private onBrowserClose(t: Terminal, ws: WebSocket): void {
    if (t.ws !== ws) return;
    t.ws = null;
    if (t.closed) return;
    // D2: a socket that closed without `{type:'close'}` (network, sleep of the laptop, a reload) detaches the terminal
    if (t.ready) {
      this.o.log.info({ runnerId: t.runnerId, termId: t.termId }, 'terminal detached');
      // A5 of the review: the deadline counts from this detach, also when one was running for an agent that is away
      this.stopTimer(t);
      this.startTimer(t);
      return;
    }
    // still opening: the browser never learnt the id of the terminal and cannot attach to it — it ends
    this.close(t, CLOSE_NORMAL, 'closed');
  }

  /** The agent of the machine is gone: an agent with `terminal.reattach` keeps the shells (D3) — the terminals wait for it; otherwise they are gone. */
  private onAgentGone(runnerId: string): void {
    if (this.o.agents.get(runnerId)) return;
    for (const t of [...this.terms.values()]) {
      if (t.runnerId !== runnerId || !t.conn) continue;
      if (t.ready && t.conn.capabilities.includes(TERMINAL_REATTACH_CAPABILITY)) {
        t.conn = null;
        this.startTimer(t);
        continue;
      }
      this.close(t, TerminalCloseCode.MachineGone, 'machine_gone');
    }
  }

  /**
   * D3: the hello of an agent with `terminal.reattach` lists the shells it holds. A terminal the hub knows gets the new connection; one it does not (the hub
   * restarted) becomes a detached terminal of the owner; a terminal of the machine the agent no longer has is gone.
   */
  private adopt(runnerId: string, userId: string, terminals: Array<{ termId: string }>): void {
    const conn = this.o.agents.get(runnerId) ?? null;
    if (!conn) return;
    this.adopted.add(conn);
    const held = new Set(terminals.map(x => x.termId));
    for (const t of [...this.terms.values()]) {
      if (t.runnerId !== runnerId || !t.ready || t.conn === conn || held.has(t.termId)) continue;
      t.conn = null;
      this.close(t, TerminalCloseCode.MachineGone, 'machine_gone');
    }
    for (const termId of held) {
      const t = this.terms.get(termId);
      if (t && t.runnerId !== runnerId) continue;
      if (t) {
        t.conn = conn;
        if (t.ws) this.stopTimer(t);
        continue;
      }
      // a close asked for while the hub did not know this shell: the agent is told to end it, no terminal is made
      if (this.takePendingClose(userId, runnerId, termId)) {
        conn.send('terminal.close', { termId });
        this.o.log.info({ runnerId, termId }, 'terminal closed as asked before the agent said it');
        continue;
      }
      const fresh: Terminal = { termId, runnerId, userId, ws: null, conn, ready: true, closed: false, ring: [], ringBytes: 0, skipped: 0, timer: null };
      this.terms.set(termId, fresh);
      this.startTimer(fresh);
      this.o.log.info({ runnerId, termId }, 'terminal kept by the agent, waiting for its browser');
    }
    if (held.size) this.o.managed.markDirty(runnerId);
    this.wakeAttaches(runnerId);
  }

  private wakeAttaches(runnerId: string): void {
    const waiters = this.adoptWaiters.get(runnerId);
    if (!waiters) return;
    for (const wake of [...waiters]) wake();
  }

  private startTimer(t: Terminal): void {
    if (t.timer || t.closed) return;
    t.timer = setTimeout(() => {
      t.timer = null;
      this.o.log.info({ runnerId: t.runnerId, termId: t.termId }, 'terminal not reattached in time');
      this.close(t, TerminalCloseCode.MachineGone, 'machine_gone');
    }, this.graceMs);
    t.timer.unref?.();
  }

  private stopTimer(t: Terminal): void {
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
  }

  private close(t: Terminal, code: number, reason: string): void {
    this.stopTimer(t);
    if (!t.closed) {
      t.closed = true;
      if (t.conn && code !== TerminalCloseCode.SessionEnded) t.conn.send('terminal.close', { termId: t.termId });
    }
    const ws = t.ws;
    if (ws && (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING)) ws.close(code, reason);
    if (this.terms.get(t.termId) === t) {
      this.terms.delete(t.termId);
      this.o.log.info({ runnerId: t.runnerId, termId: t.termId, reason }, 'terminal closed');
      this.o.managed.markDirty(t.runnerId);
    }
  }
}

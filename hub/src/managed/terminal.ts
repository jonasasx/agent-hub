// Managed machines (change `compute-providers`, design D7): `WS /ws/terminal/:machineId?cwd=&cols=&rows=` — a terminal of the user's own managed machine.
// The shell runs in the agent of the machine (terminal.open/input/resize/close ↔ terminal.output/exit); the hub only bridges the browser and the agent.
// The handshake needs the browser session cookie and an allowed Origin; a machine of another user answers as a missing one. A sleeping machine is woken.
// Close codes: 4001 machine_asleep, 4002 session_ended, 4003 machine_gone, 4004 hub_restart; 1013 — too many terminals on the machine or the browser does
// not read the output, 1008 — the agent has no terminal. Neither the input nor the output is logged.
// Requirements: Терминал управляемой машины; Закрытие терминала
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { TERMINAL_INPUT_MAX, TERMINAL_PTY_CAPABILITY, TerminalCloseCode, type AgentMessage, type PayloadOf, type TerminalServerMessage } from '@agent-hub/shared';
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
  ws: WebSocket;
  conn: AgentConnection | null;
  closed: boolean;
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
}

const PATH_RE = /^\/ws\/terminal\/([a-z0-9][a-z0-9-]{0,62})$/;

/**
 * A5 of the review: output the browser has not taken yet (bytes of the socket) past which the terminal closes with 1013 «try again later»: the protocol has
 * no pause of the agent's output, and a browser that does not read must not grow the memory of the hub.
 */
export const TERMINAL_BROWSER_BUFFER_MAX = 4 * 1024 * 1024;
/** WebSocket close code «Try Again Later» (RFC 6455 registry): the browser reads slower than the shell writes. */
export const CLOSE_TRY_AGAIN_LATER = 1013;
/** Policy violation: the agent of the machine has no terminal. */
const CLOSE_POLICY = 1008;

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

function size(v: string | null, fallback: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : fallback;
}

export class TerminalBridge implements ManagedTerminalsPort {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  private readonly terms = new Map<string, Terminal>();

  constructor(private readonly o: TerminalBridgeOptions) {
    o.bus.on('agent.message', (runnerId, m) => {
      if (m.type === 'terminal.output') this.onOutput(runnerId, m.payload);
      else if (m.type === 'terminal.exit') this.onExit(runnerId, m.payload);
    });
    // the agent of a machine went away: its terminals are gone
    o.bus.on('runner.status', (_userId, r) => {
      if (r.online) return;
      for (const t of this.terms.values()) if (t.runnerId === r.id && t.conn && !this.o.agents.get(r.id)) this.close(t, TerminalCloseCode.MachineGone, 'machine_gone');
    });
  }

  count(runnerId: string): number {
    let n = 0;
    for (const t of this.terms.values()) if (t.runnerId === runnerId && !t.closed) n++;
    return n;
  }

  closeAll(runnerId: string, code: number, reason: string): void {
    for (const t of [...this.terms.values()]) if (t.runnerId === runnerId) this.close(t, code, reason);
  }

  /** Hub shutdown: every terminal closes with 4004. */
  close4004(): void {
    for (const t of [...this.terms.values()]) this.close(t, TerminalCloseCode.HubRestart, 'hub_restart');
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

  private async open(ws: WebSocket, userId: string, runnerId: string, q: URLSearchParams): Promise<void> {
    const t: Terminal = { termId: randomUUID(), runnerId, userId, ws, conn: null, closed: false };
    this.terms.set(t.termId, t);
    ws.on('close', () => this.onBrowserClose(t));
    ws.on('error', () => undefined);
    ws.on('message', (data, isBinary) => this.onBrowser(t, data, isBinary));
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
      this.o.log.info({ runnerId, termId: t.termId }, 'terminal opened');
      this.send(ws, { type: 'status', status: 'ready' });
    } catch (err) {
      this.o.log.warn({ runnerId, termId: t.termId, err: (err as Error).message }, 'terminal not opened');
      const f = openFailure(err);
      this.close(t, f.code, f.reason);
    }
  }

  private onBrowser(t: Terminal, data: RawData, isBinary: boolean): void {
    if (!t.conn || t.closed || isBinary) return;
    let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
    try {
      msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)) as typeof msg;
    } catch {
      return;
    }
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
    if (!t || t.runnerId !== runnerId || t.closed || t.ws.readyState !== t.ws.OPEN) return;
    // the browser does not keep up: the terminal closes rather than buffer without a bound (the shell ends; «Открыть заново» opens a new one)
    if (t.ws.bufferedAmount > (this.o.bufferMax ?? TERMINAL_BROWSER_BUFFER_MAX)) {
      this.o.log.warn({ runnerId, termId: t.termId, buffered: t.ws.bufferedAmount }, 'terminal output not read by the browser, closed');
      this.close(t, CLOSE_TRY_AGAIN_LATER, 'output_overflow');
      return;
    }
    t.ws.send(Buffer.from(p.data, 'base64'));
  }

  private onExit(runnerId: string, p: PayloadOf<AgentMessage, 'terminal.exit'>): void {
    const t = this.terms.get(p.termId);
    if (!t || t.runnerId !== runnerId) return;
    t.conn = null;
    this.close(t, TerminalCloseCode.SessionEnded, 'session_ended');
  }

  private onBrowserClose(t: Terminal): void {
    if (!t.closed) {
      t.closed = true;
      t.conn?.send('terminal.close', { termId: t.termId });
    }
    if (this.terms.delete(t.termId)) {
      this.o.log.info({ runnerId: t.runnerId, termId: t.termId }, 'terminal closed');
      this.o.managed.markDirty(t.runnerId);
    }
  }

  private close(t: Terminal, code: number, reason: string): void {
    if (!t.closed) {
      t.closed = true;
      if (t.conn && code !== TerminalCloseCode.SessionEnded) t.conn.send('terminal.close', { termId: t.termId });
    }
    if (t.ws.readyState === t.ws.OPEN || t.ws.readyState === t.ws.CONNECTING) t.ws.close(code, reason);
    if (this.terms.delete(t.termId)) {
      this.o.log.info({ runnerId: t.runnerId, termId: t.termId, reason }, 'terminal closed');
      this.o.managed.markDirty(t.runnerId);
    }
  }
}

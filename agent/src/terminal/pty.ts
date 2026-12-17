// The terminal of a managed machine (change compute-providers, design D7): the agent runs the shell in a pseudo-terminal (`node-pty`, loaded
// lazily — without it the agent does not offer `terminal.pty`) under the same user and environment as the sessions (the home directory, the
// git credential helper). The hub bridges the browser: `terminal.open` (a command), `terminal.input/resize/close` (messages); the agent sends
// `terminal.output` (base64, pieces of at most 32 KiB, at most 1 MiB/s per terminal; reading pauses while the queue is full) and `terminal.exit`.
// Neither input nor output is ever logged. managed-machines-polish D3: a lost hub connection does not end the shells — each waits
// TERMINAL_DETACH_GRACE_MS for the hub, its output waits in the queue (the pty pauses when it is full), `hello.terminals` lists them; a hub of 1.28+
// takes them over with its welcome, an older hub's welcome ends them.
// Requirement: Терминал управляемой машины; Закрытие терминала; Переподключение терминала после обрыва
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { HELLO_TERMINALS_MAX, TERMINAL_CHUNK_MAX, type HubMessage, type PayloadOf, type WakeReason } from '@agent-hub/shared';
import { CmdError } from '../providers/common/errors.js';
import { assertLocalPath } from '../providers/common/paths.js';
import { expandHome } from '../workspace/clone.js';
import type { Logger } from '../log.js';

/** The part of `node-pty` the agent uses (its types are not a dependency of the build: the module is optional). */
export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
}
export interface PtyModule {
  spawn(file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): PtyProcess;
}

/** `node-pty` when it is installed and its native part loads; null otherwise. The name is a variable: the bundle leaves the import to run time. */
export async function loadNodePty(name = 'node-pty'): Promise<PtyModule | null> {
  try {
    const m = (await import(name)) as { default?: PtyModule; spawn?: PtyModule['spawn'] };
    const mod = typeof m.spawn === 'function' ? (m as PtyModule) : m.default;
    return mod && typeof mod.spawn === 'function' ? mod : null;
  } catch {
    return null;
  }
}

/** The output of one terminal per second at most (D7). */
export const TERMINAL_BYTES_PER_SEC = 1024 * 1024;
/** Output waiting to be sent past which the reading of the pty pauses; it resumes below a quarter of it. */
export const TERMINAL_QUEUE_MAX = 1024 * 1024;
/** Terminals of one machine at once. */
export const TERMINALS_MAX = 8;
/** How long a shell waits for the hub after the connection is lost (managed-machines-polish D3). */
export const TERMINAL_DETACH_GRACE_MS = 60_000;
/** The hub connection holds this much unsent data: the output waits. */
const SOCKET_BACKLOG_MAX = 4 * 1024 * 1024;
const TICK_MS = 20;

type OpenPayload = PayloadOf<HubMessage, 'terminal.open'>;

export interface TerminalManagerOptions {
  send: (type: string, payload: unknown) => boolean;
  log: Logger;
  load?: () => Promise<PtyModule | null>;
  /** Data the hub connection has not sent yet (bytes); the output waits above SOCKET_BACKLOG_MAX. */
  backlog?: () => number;
  home?: string;
  shell?: string;
  env?: NodeJS.ProcessEnv;
  bytesPerSec?: number;
  maxTerminals?: number;
  now?: () => number;
  /** Tests: TERMINAL_DETACH_GRACE_MS. */
  graceMs?: number;
}

interface Terminal {
  id: string;
  pty: PtyProcess;
  queue: Buffer[];
  queued: number;
  paused: boolean;
  tokens: number;
  at: number;
  timer: NodeJS.Timeout | null;
  /** The deadline of a shell while the hub is away (D3). */
  grace: NodeJS.Timeout | null;
  exited: { code: number | null } | null;
}

/** The shell of the user: $SHELL, else bash, else sh; Windows (the tests of the agent) — cmd.exe. */
export function defaultShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return env.ComSpec || 'cmd.exe';
  if (env.SHELL && existsSync(env.SHELL)) return env.SHELL;
  return existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
}

/** The environment of the shell: the agent's own (its token is already gone, main.ts), a colour terminal. */
export function shellEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && k !== 'AGENT_TOKEN') out[k] = v;
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  return out;
}

export class TerminalManager {
  private module: PtyModule | null = null;
  private readonly terms = new Map<string, Terminal>();
  private readonly now: () => number;
  private readonly rate: number;
  /** The hub connection is up (or never was lost): the output goes out. */
  private connected = true;

  constructor(private readonly o: TerminalManagerOptions) {
    this.now = o.now ?? Date.now;
    this.rate = o.bytesPerSec ?? TERMINAL_BYTES_PER_SEC;
  }

  /** Loads `node-pty`; true — the agent may offer `terminal.pty`. */
  async init(): Promise<boolean> {
    this.module = await (this.o.load ?? (() => loadNodePty()))();
    this.o.log.info(this.module ? 'terminal available' : 'terminal unavailable: node-pty is not installed');
    return this.module !== null;
  }

  get available(): boolean {
    return this.module !== null;
  }

  get count(): number {
    return this.terms.size;
  }

  /** An open terminal keeps the machine awake (D5): the hub sees it too, the agent says it again in its verdict. */
  wakeReasons(): WakeReason[] {
    return this.terms.size ? [{ kind: 'terminal', detail: `${this.terms.size} open` }] : [];
  }

  async open(p: OpenPayload): Promise<{ termId: string; pid: number }> {
    if (!this.module) throw new CmdError('terminal_unavailable', 'the terminal is not available on this machine');
    if (this.terms.has(p.termId)) throw new CmdError('already_open', 'a terminal with this id is open');
    if (this.terms.size >= (this.o.maxTerminals ?? TERMINALS_MAX)) throw new CmdError('too_many_terminals', 'too many terminals are open on this machine');
    const home = this.o.home ?? homedir();
    const cwd = p.cwd ? expandHome(p.cwd, home) : home;
    assertLocalPath(cwd);
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new CmdError('cwd_not_found', 'the folder of the terminal does not exist');
    const env = shellEnv(this.o.env ?? process.env);
    const pty = this.module.spawn(this.o.shell ?? defaultShell(this.o.env ?? process.env), [], { name: 'xterm-256color', cols: p.cols, rows: p.rows, cwd, env });
    const t: Terminal = { id: p.termId, pty, queue: [], queued: 0, paused: false, tokens: this.rate, at: this.now(), timer: null, grace: null, exited: null };
    this.terms.set(t.id, t);
    pty.onData(data => this.onData(t, data));
    pty.onExit(e => {
      t.exited = { code: e.signal ? null : e.exitCode };
      this.pump(t);
    });
    this.o.log.info('terminal opened', { termId: t.id, pid: pty.pid });
    return { termId: t.id, pid: pty.pid };
  }

  input(p: PayloadOf<HubMessage, 'terminal.input'>): void {
    const t = this.terms.get(p.termId);
    if (t && !t.exited) t.pty.write(p.data);
  }

  resize(p: PayloadOf<HubMessage, 'terminal.resize'>): void {
    const t = this.terms.get(p.termId);
    if (!t || t.exited) return;
    try {
      t.pty.resize(p.cols, p.rows);
    } catch {
      // the process is ending
    }
  }

  /** `terminal.close`: the shell ends; `terminal.exit` follows. */
  close(termId: string): void {
    const t = this.terms.get(termId);
    if (!t || t.exited) return;
    try {
      t.pty.kill();
    } catch {
      // already gone
    }
  }

  /** The agent stops: every shell ends. */
  closeAll(): void {
    for (const t of [...this.terms.values()]) {
      if (this.connected) this.close(t.id);
      else this.drop(t);
    }
  }

  /** The live shells for `hello.terminals` (D3): those that did not end, at most HELLO_TERMINALS_MAX. */
  list(): Array<{ termId: string }> {
    const out: Array<{ termId: string }> = [];
    for (const t of this.terms.values()) if (!t.exited && out.length < HELLO_TERMINALS_MAX) out.push({ termId: t.id });
    return out;
  }

  /** The hub connection is lost (D3): the shells keep running, their output waits, each ends unless the hub is back within the grace. */
  detach(): void {
    if (!this.connected) return;
    this.connected = false;
    for (const t of this.terms.values()) {
      if (t.timer) clearTimeout(t.timer);
      t.timer = null;
      t.grace = setTimeout(() => {
        t.grace = null;
        this.o.log.info('terminal closed: the hub did not come back', { termId: t.id });
        this.drop(t);
      }, this.o.graceMs ?? TERMINAL_DETACH_GRACE_MS);
      t.grace.unref?.();
    }
  }

  /**
   * The welcome of the hub (D3). `reattach` — the hub is of 1.28+ and took over the shells of `hello.terminals`: their deadlines are its now, the waiting
   * output goes out. Otherwise (an older hub) nobody can reach them again: they end.
   */
  attach(reattach: boolean): void {
    this.connected = true;
    for (const t of [...this.terms.values()]) {
      if (t.grace) clearTimeout(t.grace);
      t.grace = null;
      if (reattach) this.pump(t);
      else this.drop(t);
    }
  }

  /** Ends a shell without a word to the hub (it does not know the shell or is not there). */
  private drop(t: Terminal): void {
    if (this.terms.get(t.id) !== t) return;
    this.terms.delete(t.id);
    if (t.timer) clearTimeout(t.timer);
    if (t.grace) clearTimeout(t.grace);
    t.timer = null;
    t.grace = null;
    t.queue = [];
    t.queued = 0;
    if (t.exited) return;
    try {
      t.pty.kill();
    } catch {
      // already gone
    }
  }

  private onData(t: Terminal, data: string): void {
    const bytes = Buffer.from(data, 'utf8');
    t.queue.push(bytes);
    t.queued += bytes.length;
    if (!t.paused && t.queued >= TERMINAL_QUEUE_MAX) {
      t.paused = true;
      t.pty.pause();
    }
    this.pump(t);
  }

  /** Sends what the budget of the terminal allows, in pieces of at most TERMINAL_CHUNK_MAX; the rest waits for the next tick. */
  private pump(t: Terminal): void {
    if (t.timer || this.terms.get(t.id) !== t) return;
    // D3: without the hub the output waits for it (and the pty stays paused once the queue is full)
    if (!this.connected) return;
    const now = this.now();
    t.tokens = Math.min(this.rate, t.tokens + ((now - t.at) * this.rate) / 1000);
    t.at = now;
    const blocked = (this.o.backlog?.() ?? 0) > SOCKET_BACKLOG_MAX;
    while (!blocked && t.queued > 0 && t.tokens > 0) {
      const piece = take(t, Math.min(TERMINAL_CHUNK_MAX, Math.max(1, Math.floor(t.tokens))));
      t.tokens -= piece.length;
      this.o.send('terminal.output', { termId: t.id, data: piece.toString('base64') });
    }
    if (t.paused && t.queued <= TERMINAL_QUEUE_MAX / 4) {
      t.paused = false;
      t.pty.resume();
    }
    if (t.queued > 0) {
      t.timer = setTimeout(() => {
        t.timer = null;
        this.pump(t);
      }, TICK_MS);
      return;
    }
    if (t.exited) this.finish(t);
  }

  private finish(t: Terminal): void {
    if (this.terms.get(t.id) !== t) return;
    this.terms.delete(t.id);
    this.o.log.info('terminal closed', { termId: t.id, code: t.exited?.code ?? null });
    this.o.send('terminal.exit', { termId: t.id, code: t.exited?.code ?? null });
  }
}

/** The first `max` bytes of the queue. */
function take(t: Terminal, max: number): Buffer {
  const parts: Buffer[] = [];
  let size = 0;
  while (size < max && t.queue.length) {
    const head = t.queue[0]!;
    const need = max - size;
    if (head.length <= need) {
      parts.push(head);
      size += head.length;
      t.queue.shift();
    } else {
      parts.push(head.subarray(0, need));
      t.queue[0] = head.subarray(need);
      size += need;
    }
  }
  t.queued -= size;
  return Buffer.concat(parts);
}

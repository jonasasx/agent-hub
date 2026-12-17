/**
 * The terminals of the window outside React (change managed-machines-polish, design D1; spec machine-terminal): one entry per terminal tab
 * (`term:<machine>[:<folder>]`) holds its xterm with `FitAddon`, its own container, the WebSocket to `/ws/terminal/:machineId`, the `termId` of the hub and
 * the phase. `TerminalView` only puts the container into its box and takes it out: switching tabs, moving a tab to another pane, a split or the phone layout
 * keep the shell, its scrollback and the output that came while the tab was hidden. An entry ends (`{type:'close'}`, then close 1000) only when its tab is in no
 * pane any more, on the sign-out and on «Открыть заново» (the old one ends, a new one opens in the same entry). The `termId` is kept in `sessionStorage`
 * by tab: a reload within 60 s attaches to the same shell.
 * A socket closed by a drop (1006, 1001, 1011) or by a restart of the hub (4004) after the shell was open → phase `reconnecting` and `attach=<termId>`
 * again after 1, 2, 4, 8, 8… s until 65 s from the first drop; then a new session. `ready {resumed: false}` after an attach writes «Прежний сеанс завершён,
 * открыт новый», `skipped` — «Часть вывода пропущена». The codes of an end (4001, 4002, 4003, 1008, 1013, …) close the entry's terminal as before.
 * Review of managed-machines-polish: the size is fitted once the container is in the document (the next frame and the first render, A1) and sent with every
 * `ready` (A2); a tab closed while its socket is not open ends its shell — on the opening socket, else by a short socket `attach=<termId>&close=1` (A3);
 * the sign-out waits until the close messages left the window.
 * Requirements: Терминал живёт, пока открыта его вкладка; Переподключение терминала после обрыва; Закрытие терминала.
 */
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { TERMINAL_INPUT_MAX, TerminalCloseCode, type MessageKey, type TerminalClientMessage, type TerminalServerMessage } from '../../api/types';
import { t } from '../../i18n';
import { useStore } from '../../store';
import { allTabs } from '../layout/layout';
import { clearTermPhase, setTermPhase, setTerminalCloser } from './termPhase';

export type HostPhase = { kind: 'connecting' } | { kind: 'waking' } | { kind: 'open' } | { kind: 'reconnecting' } | { kind: 'closed'; code: number };

/** What a view of a terminal reads: the phase and the Ctrl of the phone's key bar. */
export interface TerminalSnapshot {
  phase: HostPhase;
  ctrl: boolean;
}

export interface TerminalEntry {
  readonly tabId: string;
  readonly machineId: string;
  readonly cwd: string | null;
  /** The container xterm renders into; moved between the boxes of the views. */
  readonly el: HTMLDivElement;
  xterm: Terminal;
  fit: FitAddon;
  ws: WebSocket | null;
  termId: string | null;
  snapshot: TerminalSnapshot;
  listeners: Set<() => void>;
  /** The first drop of the current recovery (ms), the number of attempts since, the pending attempt. */
  lostAt: number | null;
  attempt: number;
  retry: ReturnType<typeof setTimeout> | null;
  /** The socket being opened recovers a lost one: `attach` — to the same shell, `fresh` — a new session after the window. */
  recovering: 'attach' | 'fresh' | null;
  ro: ResizeObserver | null;
  disposers: Array<{ dispose(): void }>;
}

/** Close codes after which the tab reconnects (a drop or a restart of the hub), when its shell was open. */
export const RECONNECT_CODES: ReadonlySet<number> = new Set([1006, 1001, 1011, TerminalCloseCode.HubRestart]);
/** The pauses between the attempts; the last one repeats. */
export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000] as const;
/** From the first drop: attach until then, a new session after (the hub keeps a terminal 60 s). */
export const RECONNECT_WINDOW_MS = 65_000;
const STORAGE_PREFIX = 'agenthub.term.';

/** How long the sign-out waits for the close messages of the terminals to leave the window. */
export const FLUSH_MAX_MS = 1000;
/** How long a socket that only carries the close of a tab may take (the hub may wait up to 12 s for the agent of the machine, B1 of the review). */
export const CLOSE_SOCKET_MAX_MS = 15_000;

/** The address of the terminal socket of the machine; `attach` — the terminal to take back; `close` — only end that terminal (A3). */
export function terminalUrl(
  machineId: string,
  cwd: string | null,
  cols: number,
  rows: number,
  loc: Pick<Location, 'protocol' | 'host'> = window.location,
  attach: string | null = null,
  close = false,
): string {
  const q = new URLSearchParams({ cols: String(cols), rows: String(rows) });
  if (cwd) q.set('cwd', cwd);
  if (attach) q.set('attach', attach);
  if (attach && close) q.set('close', '1');
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}/ws/terminal/${encodeURIComponent(machineId)}?${q.toString()}`;
}

/** Keystrokes in frames the hub accepts: a long paste goes in pieces of at most `TERMINAL_INPUT_MAX` characters. */
export function inputFrames(data: string): TerminalClientMessage[] {
  const frames: TerminalClientMessage[] = [];
  for (let i = 0; i < data.length; i += TERMINAL_INPUT_MAX) frames.push({ type: 'input', data: data.slice(i, i + TERMINAL_INPUT_MAX) });
  return frames;
}

/** A key typed with the Ctrl of the key bar: a letter or one of `@[\]^_` becomes its control character (Ctrl+C — `\x03`); anything else as typed. */
export function withCtrl(data: string): string {
  if (data.length !== 1) return data;
  const code = data.toUpperCase().charCodeAt(0);
  return code >= 64 && code <= 95 ? String.fromCharCode(code - 64) : data;
}

/** The key of the text of a close code. */
export function closeReasonKey(code: number) {
  switch (code) {
    case TerminalCloseCode.MachineAsleep:
      return 'managed.terminal.closed.asleep' as const;
    case TerminalCloseCode.SessionEnded:
    case 1000:
      return 'managed.terminal.closed.ended' as const;
    case TerminalCloseCode.MachineGone:
      return 'managed.terminal.closed.gone' as const;
    case TerminalCloseCode.HubRestart:
    case 1001:
      return 'managed.terminal.closed.hubRestart' as const;
    default:
      return 'managed.terminal.closed.unavailable' as const;
  }
}

/**
 * The 16 ANSI colours of each theme: every one reaches 4.5:1 on the background of the theme (`--bg`), so `ls --color`, git and prompts stay
 * readable; in the dark theme «black» is a grey and in the light one «white» is a dark grey for the same reason.
 */
export const ANSI_PALETTE: Record<'dark' | 'light', Omit<ITheme, 'background' | 'foreground' | 'cursor' | 'cursorAccent' | 'selectionBackground'>> = {
  dark: {
    black: '#8a93a5',
    red: '#ff7b72',
    green: '#4fc58a',
    yellow: '#f2b544',
    blue: '#6aa7ff',
    magenta: '#d58bff',
    cyan: '#4fd1e0',
    white: '#d5dae3',
    brightBlack: '#a1a9b8',
    brightRed: '#ff9a92',
    brightGreen: '#7ee0a8',
    brightYellow: '#ffd27a',
    brightBlue: '#94c0ff',
    brightMagenta: '#e4b0ff',
    brightCyan: '#8ae6f0',
    brightWhite: '#f4f6fa',
  },
  light: {
    black: '#1b1f27',
    red: '#b42828',
    green: '#12703f',
    yellow: '#7d5200',
    blue: '#1f5bbf',
    magenta: '#8a2aa8',
    cyan: '#006b7d',
    white: '#4d5564',
    brightBlack: '#5d6676',
    brightRed: '#c43030',
    brightGreen: '#157a46',
    brightYellow: '#8f5c00',
    brightBlue: '#2a63d0',
    brightMagenta: '#9b33bb',
    brightCyan: '#007588',
    brightWhite: '#3a4252',
  },
};

/** The colours of the terminal from the tokens of the theme and its ANSI palette. */
export function xtermTheme(theme: 'dark' | 'light'): ITheme {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    ...ANSI_PALETTE[theme],
    background: v('--bg', '#12151a'),
    foreground: v('--fg', '#e4e8ef'),
    cursor: v('--accent', '#f2b544'),
    cursorAccent: v('--bg', '#12151a'),
    selectionBackground: v('--accent-soft', 'rgba(242,181,68,.13)'),
  };
}

const entries = new Map<string, TerminalEntry>();
let layoutWatch: (() => void) | null = null;

function stored(tabId: string): string | null {
  try {
    return sessionStorage.getItem(STORAGE_PREFIX + tabId);
  } catch {
    return null;
  }
}

function store(tabId: string, termId: string | null): void {
  try {
    if (termId) sessionStorage.setItem(STORAGE_PREFIX + tabId, termId);
    else sessionStorage.removeItem(STORAGE_PREFIX + tabId);
  } catch {
    // storage unavailable: a reload opens a new session
  }
}

function emit(e: TerminalEntry, patch: Partial<TerminalSnapshot>): void {
  e.snapshot = { ...e.snapshot, ...patch };
  const phase = e.snapshot.phase;
  const reason: MessageKey | undefined = phase.kind === 'closed' ? closeReasonKey(phase.code) : undefined;
  setTermPhase(e.tabId, phase.kind, reason);
  for (const l of [...e.listeners]) l();
}

function setPhase(e: TerminalEntry, phase: HostPhase): void {
  const cur = e.snapshot.phase;
  if (cur.kind === phase.kind && (cur.kind !== 'closed' || (phase.kind === 'closed' && cur.code === phase.code))) return;
  emit(e, { phase });
}

/** A line of the tab itself in the terminal (dim), between the output of the shell. */
function note(e: TerminalEntry, text: string): void {
  e.xterm.write(`\r\n\x1b[2m${text}\x1b[0m\r\n`);
}

function send(e: TerminalEntry, msg: TerminalClientMessage): void {
  const ws = e.ws;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** Keystrokes of the tab (the keyboard, the key bar, a paste). */
export function typeInto(e: TerminalEntry, data: string): void {
  for (const msg of inputFrames(data)) send(e, msg);
}

/** The Ctrl of the phone's key bar: applies to the next key. */
export function setCtrl(e: TerminalEntry, on: boolean): void {
  if (e.snapshot.ctrl !== on) emit(e, { ctrl: on });
}

function createXterm(e: TerminalEntry, theme: 'dark' | 'light'): void {
  const xterm = new Terminal({ cursorBlink: true, fontFamily: 'JetBrains Mono, ui-monospace, Consolas, monospace', fontSize: 13, theme: xtermTheme(theme), scrollback: 5000 });
  const fit = new FitAddon();
  xterm.loadAddon(fit);
  xterm.open(e.el);
  e.xterm = xterm;
  e.fit = fit;
  e.disposers = [
    xterm.onData(d => {
      if (!e.snapshot.ctrl) return typeInto(e, d);
      setCtrl(e, false);
      typeInto(e, withCtrl(d));
    }),
    xterm.onResize(size => send(e, { type: 'resize', cols: size.cols, rows: size.rows })),
  ];
}

function fitNow(e: TerminalEntry): void {
  try {
    e.fit.fit();
  } catch {
    // no layout yet (a hidden tab): the default size goes first, the observer sends the real one
  }
}

function connect(e: TerminalEntry, attach: string | null): void {
  const ws = new WebSocket(terminalUrl(e.machineId, e.cwd, e.xterm.cols, e.xterm.rows, window.location, attach));
  // the output of the shell comes as binary frames: the bytes go to xterm as they are (UTF-8 split between two frames included)
  ws.binaryType = 'arraybuffer';
  e.ws = ws;
  ws.onmessage = (m: MessageEvent) => {
    if (e.ws !== ws) return;
    if (typeof m.data !== 'string') {
      if (e.snapshot.phase.kind !== 'reconnecting') setPhase(e, { kind: 'open' });
      e.xterm.write(new Uint8Array(m.data as ArrayBuffer));
      return;
    }
    let msg: TerminalServerMessage;
    try {
      msg = JSON.parse(m.data) as TerminalServerMessage;
    } catch {
      return;
    }
    if (msg.type !== 'status') return;
    if (msg.status === 'waking') {
      if (e.snapshot.phase.kind === 'connecting') setPhase(e, { kind: 'waking' });
      return;
    }
    if (msg.termId) {
      e.termId = msg.termId;
      store(e.tabId, msg.termId);
    }
    if (e.recovering && !msg.resumed) note(e, t('managed.terminal.freshSession'));
    if (msg.skipped) note(e, t('managed.terminal.skipped'));
    e.recovering = null;
    e.lostAt = null;
    e.attempt = 0;
    setPhase(e, { kind: 'open' });
    // A2: the shell gets the size of the tab, also after an attach (another window may have resized it, or it opened before the fit)
    send(e, { type: 'resize', cols: e.xterm.cols, rows: e.xterm.rows });
  };
  ws.onclose = (c: CloseEvent) => {
    if (e.ws !== ws) return;
    e.ws = null;
    if (RECONNECT_CODES.has(c.code) && e.termId && e.recovering !== 'fresh') return reconnect(e);
    e.recovering = null;
    e.lostAt = null;
    setPhase(e, { kind: 'closed', code: c.code });
  };
}

/** D1: the next attempt after a drop — `attach` within the window, then a new session. */
function reconnect(e: TerminalEntry): void {
  const now = Date.now();
  if (e.lostAt === null) e.lostAt = now;
  setPhase(e, { kind: 'reconnecting' });
  const delay = RECONNECT_DELAYS_MS[Math.min(e.attempt, RECONNECT_DELAYS_MS.length - 1)]!;
  e.attempt++;
  e.retry = setTimeout(() => {
    e.retry = null;
    const late = Date.now() - (e.lostAt ?? now) >= RECONNECT_WINDOW_MS;
    e.recovering = late ? 'fresh' : 'attach';
    connect(e, late ? null : e.termId);
  }, delay);
}

const CLOSE_FRAME = JSON.stringify({ type: 'close' } satisfies TerminalClientMessage);

/** Resolves once the socket sent what it had (or closed), at the latest after `maxMs`. */
function flushed(ws: WebSocket, maxMs: number): Promise<void> {
  const start = Date.now();
  return new Promise(resolve => {
    const check = () => {
      const done = ws.readyState === WebSocket.CLOSED || !ws.bufferedAmount;
      if (done || Date.now() - start >= maxMs) return resolve();
      setTimeout(check, 25);
    };
    check();
  });
}

/** A3: a short socket that only ends the terminal `termId` of the machine; the hub answers with close 1000 and opens nothing. */
function closeByAttach(machineId: string, termId: string, maxMs: number): Promise<void> {
  return new Promise(resolve => {
    const ws = new WebSocket(terminalUrl(machineId, null, 80, 24, window.location, termId, true));
    const timer = setTimeout(() => {
      ws.close(1000);
      resolve();
    }, maxMs);
    ws.onclose = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/**
 * Ends the socket of an entry: the hub closes the shell at once (`{type:'close'}`). A socket still opening sends it once it opens; no socket while reconnecting
 * (the pause between two attempts) — a short socket ends the terminal (A3). Resolves when the close left the window (or could not be sent).
 */
function hangUp(e: TerminalEntry): Promise<void> {
  if (e.retry) clearTimeout(e.retry);
  e.retry = null;
  const ws = e.ws;
  e.ws = null;
  if (!ws) return e.termId && e.snapshot.phase.kind === 'reconnecting' ? closeByAttach(e.machineId, e.termId, CLOSE_SOCKET_MAX_MS) : Promise.resolve();
  ws.onmessage = null;
  ws.onclose = null;
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(CLOSE_FRAME);
    ws.close(1000);
    return flushed(ws, FLUSH_MAX_MS);
  }
  if (ws.readyState !== WebSocket.CONNECTING) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      ws.close(1000);
      resolve();
    }, CLOSE_SOCKET_MAX_MS);
    ws.onopen = () => {
      clearTimeout(timer);
      ws.send(CLOSE_FRAME);
      ws.close(1000);
      void flushed(ws, FLUSH_MAX_MS).then(resolve);
    };
  });
}

/** Resolves with `p` or after `ms`, whichever is first. */
function atMost(p: Promise<void>, ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    void p.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function disposeXterm(e: TerminalEntry): void {
  for (const d of e.disposers) d.dispose();
  e.disposers = [];
  e.xterm.dispose();
}

/** The tabs of the layout decide: an entry whose tab is in no pane any more ends (D1). */
function watchLayout(): void {
  if (layoutWatch) return;
  layoutWatch = useStore.subscribe((s, prev) => {
    if (s.ws === prev.ws || !entries.size) return;
    const tabs = new Set(allTabs(s.ws));
    for (const id of [...entries.keys()]) if (!tabs.has(id)) void releaseTerminal(id);
  });
  setTerminalCloser(releaseAllTerminals);
}

/** The entry of a terminal tab; the first call opens its socket (to the shell of the same tab before a reload, if the hub still holds it). */
export function acquireTerminal(tabId: string, machineId: string, cwd: string | null, theme: 'dark' | 'light'): TerminalEntry {
  watchLayout();
  const known = entries.get(tabId);
  if (known) return known;
  const el = document.createElement('div');
  el.className = 'term-host';
  const termId = stored(tabId);
  const e: TerminalEntry = {
    tabId,
    machineId,
    cwd,
    el,
    xterm: null as unknown as Terminal,
    fit: null as unknown as FitAddon,
    ws: null,
    termId,
    snapshot: { phase: { kind: 'connecting' }, ctrl: false },
    listeners: new Set(),
    lostAt: null,
    attempt: 0,
    retry: null,
    recovering: termId ? 'attach' : null,
    ro: null,
    disposers: [],
  };
  entries.set(tabId, e);
  createXterm(e, theme);
  setTermPhase(tabId, 'connecting');
  connect(e, termId);
  return e;
}

/** The next frame of the window (a timer where there are no frames). */
function nextFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fn());
  else setTimeout(fn, 0);
}

/** The view shows the entry in its box: the size follows the box, the hub learns it. */
export function attachView(e: TerminalEntry, box: HTMLElement): void {
  if (e.el.parentNode !== box) box.appendChild(e.el);
  fitNow(e);
  send(e, { type: 'resize', cols: e.xterm.cols, rows: e.xterm.rows });
  // A1: the cell size is measured once xterm renders in the document — fit again in the next frame and after the first render (a change of the size reaches
  // the hub through onResize)
  nextFrame(() => {
    if (e.el.isConnected) fitNow(e);
  });
  const rendered = e.xterm.onRender(() => {
    rendered.dispose();
    if (e.el.isConnected) fitNow(e);
  });
  e.ro?.disconnect();
  e.ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => fitNow(e));
  e.ro?.observe(box);
  e.xterm.focus();
}

/** The view goes (another tab, another pane): the container leaves its box, the terminal stays. */
export function detachView(e: TerminalEntry, box: HTMLElement): void {
  if (e.el.parentNode !== box) return;
  e.ro?.disconnect();
  e.ro = null;
  box.removeChild(e.el);
}

export function subscribeTerminal(e: TerminalEntry, fn: () => void): () => void {
  e.listeners.add(fn);
  return () => e.listeners.delete(fn);
}

/** «Открыть заново»: the old session ends, a new one opens in the same entry. */
export function reopenTerminal(e: TerminalEntry, theme: 'dark' | 'light'): void {
  void hangUp(e);
  disposeXterm(e);
  e.el.replaceChildren();
  e.termId = null;
  e.recovering = null;
  e.lostAt = null;
  e.attempt = 0;
  store(e.tabId, null);
  createXterm(e, theme);
  fitNow(e);
  emit(e, { phase: { kind: 'connecting' }, ctrl: false });
  connect(e, null);
  e.xterm.focus();
}

/** The tab is closed: the shell ends now. Resolves when the close left the window. */
export function releaseTerminal(tabId: string): Promise<void> {
  const e = entries.get(tabId);
  if (!e) return Promise.resolve();
  entries.delete(tabId);
  const done = hangUp(e);
  e.ro?.disconnect();
  e.ro = null;
  disposeXterm(e);
  e.el.remove();
  e.listeners.clear();
  store(tabId, null);
  clearTermPhase(tabId);
  return done;
}

/** The sign-out: every terminal of the window ends; resolves when their close messages left the window, at the latest after FLUSH_MAX_MS. */
export function releaseAllTerminals(): Promise<void> {
  const all = Promise.all([...entries.keys()].map(id => releaseTerminal(id))).then(() => undefined);
  return atMost(all, FLUSH_MAX_MS);
}

/** The entries of the window (tests). */
export function terminalEntries(): ReadonlyMap<string, TerminalEntry> {
  return entries;
}

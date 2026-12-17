/**
 * The terminal tab of a managed machine (change compute-providers, design D7; spec machine-terminal): xterm.js over `WS /ws/terminal/:machineId`
 * (`cwd` — the folder of a session, `cols`/`rows` — the size fitted to the tab). Keystrokes go as `{type:'input'}`, the size as `{type:'resize'}`
 * (`TerminalClientMessage`); the hub sends the output of the shell as binary frames (the bytes of the pty) and its own state as
 * `{type:'status', status:'waking'|'ready'}` (`TerminalServerMessage`). A sleeping machine is woken by the hub: the tab says «Машина просыпается»
 * until the shell is open. The close code says why the terminal ended («Машина уснула», «Сеанс завершён», «Машина остановилась», «Хаб
 * перезапускается»), with «Открыть заново» first. UI review 1: the colours of the ANSI palette are of the theme (≥ 4.5:1 on its background), the
 * phone has a key bar (Esc, Tab, Ctrl, arrows) over the keyboard, the state of the terminal is on its tab (`termPhase.ts`).
 * Requirements: Терминал управляемой машины; Закрытие терминала.
 */
import { useEffect, useRef, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { TERMINAL_INPUT_MAX, TerminalCloseCode, type TerminalClientMessage, type TerminalServerMessage } from '../../api/types';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import { parseTermTabId } from '../layout/layout';
import { useTheme } from '../theme/theme';
import { usePhone } from '../toolwindows/usePhone';
import { isManaged, machineUp } from './model';
import { clearTermPhase, setTermPhase } from './termPhase';

type Phase = { kind: 'connecting' } | { kind: 'waking' } | { kind: 'open' } | { kind: 'closed'; code: number };

/** The address of the terminal socket of the machine. */
export function terminalUrl(machineId: string, cwd: string | null, cols: number, rows: number, loc: Pick<Location, 'protocol' | 'host'> = window.location): string {
  const q = new URLSearchParams({ cols: String(cols), rows: String(rows) });
  if (cwd) q.set('cwd', cwd);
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

/** The keys of the phone's key bar and what they send. */
export const KEY_BAR = [
  { id: 'esc', label: 'Esc', data: '\x1b' },
  { id: 'tab', label: 'Tab', data: '\t' },
  { id: 'up', label: '↑', data: '\x1b[A' },
  { id: 'down', label: '↓', data: '\x1b[B' },
  { id: 'left', label: '←', data: '\x1b[D' },
  { id: 'right', label: '→', data: '\x1b[C' },
] as const;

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
function xtermTheme(theme: 'dark' | 'light'): ITheme {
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

export function TerminalView({ tabId }: { tabId: string }) {
  const t = useT();
  const target = parseTermTabId(tabId);
  const runner = useStore(s => s.runners.find(r => r.id === target?.machineId));
  const theme = useTheme();
  const phone = usePhone();
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const sendRef = useRef<((data: string) => void) | null>(null);
  const ctrlRef = useRef(false);
  const [ctrl, setCtrl] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'connecting' });
  const [attempt, setAttempt] = useState(0);
  const machineId = target?.machineId ?? '';
  const cwd = target?.cwd ?? null;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    const el = box.current;
    if (!el || !machineId) return;
    const xterm = new Terminal({ cursorBlink: true, fontFamily: 'JetBrains Mono, ui-monospace, Consolas, monospace', fontSize: 13, theme: xtermTheme(themeRef.current), scrollback: 5000 });
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.open(el);
    term.current = xterm;
    try {
      fit.fit();
    } catch {
      // no layout yet (a hidden tab): the default size goes first, the observer sends the real one
    }
    setPhase({ kind: 'connecting' });
    const ws = new WebSocket(terminalUrl(machineId, cwd, xterm.cols, xterm.rows));
    // the output of the shell comes as binary frames: the bytes go to xterm as they are (UTF-8 split between two frames included)
    ws.binaryType = 'arraybuffer';
    const send = (msg: TerminalClientMessage) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    const type = (data: string) => {
      for (const msg of inputFrames(data)) send(msg);
    };
    sendRef.current = type;
    ws.onmessage = (e: MessageEvent) => {
      if (typeof e.data !== 'string') {
        setPhase(p => (p.kind === 'open' ? p : { kind: 'open' }));
        xterm.write(new Uint8Array(e.data as ArrayBuffer));
        return;
      }
      let msg: TerminalServerMessage;
      try {
        msg = JSON.parse(e.data) as TerminalServerMessage;
      } catch {
        return;
      }
      if (msg.type !== 'status') return;
      if (msg.status === 'waking') setPhase(p => (p.kind === 'connecting' ? { kind: 'waking' } : p));
      if (msg.status === 'ready') setPhase(p => (p.kind === 'closed' ? p : { kind: 'open' }));
    };
    ws.onclose = e => setPhase({ kind: 'closed', code: e.code });
    const input = xterm.onData(d => {
      // the Ctrl of the phone's key bar applies to the next key
      if (ctrlRef.current) {
        ctrlRef.current = false;
        setCtrl(false);
        type(withCtrl(d));
        return;
      }
      type(d);
    });
    const resized = xterm.onResize(size => send({ type: 'resize', cols: size.cols, rows: size.rows }));
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            try {
              fit.fit();
            } catch {
              // the tab is hidden
            }
          });
    ro?.observe(el);
    xterm.focus();
    return () => {
      ro?.disconnect();
      input.dispose();
      resized.dispose();
      ws.onclose = null;
      ws.close();
      xterm.dispose();
      term.current = null;
      sendRef.current = null;
    };
  }, [machineId, cwd, attempt]);

  useEffect(() => {
    if (term.current) term.current.options.theme = xtermTheme(theme);
  }, [theme]);

  const closeKey = phase.kind === 'closed' ? closeReasonKey(phase.code) : undefined;
  useEffect(() => {
    setTermPhase(tabId, phase.kind, closeKey);
  }, [tabId, phase.kind, closeKey]);
  useEffect(() => () => clearTermPhase(tabId), [tabId]);

  if (!target) return null;
  const name = runner?.name ?? machineId;
  const waking = phase.kind === 'waking' || (isManaged(runner) && !machineUp(runner));
  const where = cwd ?? t('managed.terminal.home');
  const closed = phase.kind === 'closed';
  const key = (data: string) => {
    sendRef.current?.(data);
    term.current?.focus();
  };
  return (
    <section className="term-view" aria-label={t('managed.terminal.label', { name })}>
      <div className={`term-bar${closed ? ' closed' : ''}`}>
        {closed && (
          <button type="button" className="btn primary" onClick={() => setAttempt(a => a + 1)}>
            {t('managed.terminal.reopen')}
          </button>
        )}
        {/* re-review N8: on the phone the strip shows either the folder or the state, never both cut */}
        {!(phone && phase.kind !== 'open') && (
          <span className="term-where" title={`${name} · ${where}`}>
            <b className="term-name">{name}</b>
            <span className="term-sep" aria-hidden="true">
              {' · '}
            </span>
            {where}
          </span>
        )}
        {(phase.kind === 'connecting' || phase.kind === 'waking') && (
          <span className="term-state" role="status">
            <span className="spinner" aria-hidden="true" /> {waking ? (phone ? t('managed.terminal.wakingShort') : t('managed.terminal.waking', { name })) : t('managed.terminal.connecting')}
          </span>
        )}
        {closed && (
          <span className="term-state closed" role="status">
            {t(closeReasonKey(phase.code))}
          </span>
        )}
      </div>
      <div className={`term-box${closed ? ' ended' : ''}`} ref={box} data-testid="terminal" />
      {phone && !closed && (
        <div className="term-keys" role="toolbar" aria-label={t('managed.terminal.keys')}>
          <button type="button" className="term-key" onMouseDown={e => e.preventDefault()} onClick={() => key(KEY_BAR[0].data)}>
            {KEY_BAR[0].label}
          </button>
          <button type="button" className="term-key" onMouseDown={e => e.preventDefault()} onClick={() => key(KEY_BAR[1].data)}>
            {KEY_BAR[1].label}
          </button>
          <button
            type="button"
            className={`term-key${ctrl ? ' on' : ''}`}
            aria-pressed={ctrl}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              ctrlRef.current = !ctrlRef.current;
              setCtrl(ctrlRef.current);
              term.current?.focus();
            }}
          >
            Ctrl
          </button>
          {KEY_BAR.slice(2).map(k => (
            <button key={k.id} type="button" className="term-key" aria-label={t(`managed.terminal.key.${k.id}`)} onMouseDown={e => e.preventDefault()} onClick={() => key(k.data)}>
              {k.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

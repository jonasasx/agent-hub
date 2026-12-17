/**
 * The terminal tab of a managed machine (change compute-providers, design D7; spec machine-terminal): xterm.js over `WS /ws/terminal/:machineId`
 * (`cwd` — the folder of a session, `cols`/`rows` — the size fitted to the tab). Keystrokes go as `{type:'input'}`, the size as `{type:'resize'}`
 * (`TerminalClientMessage`); the hub sends the output of the shell as binary frames (the bytes of the pty) and its own state as
 * `{type:'status', status:'waking'|'ready'}` (`TerminalServerMessage`). A sleeping machine is woken by the hub: the tab says «Машина просыпается»
 * until the shell is open. The close code says why the terminal ended («Машина уснула», «Сеанс завершён», «Машина остановилась», «Хаб
 * перезапускался, сеанс не восстановлен»), with «Открыть заново» first. UI review 1: the colours of the ANSI palette are of the theme (≥ 4.5:1 on its
 * background), the phone has a key bar (Esc, Tab, Ctrl, arrows) over the keyboard, the state of the terminal is on its tab (`termPhase.ts`).
 * managed-machines-polish D1: the xterm and the socket live in the registry of the window (`terminalHost.ts`), this view only shows them: a hidden tab
 * keeps its connection and its output; after a drop the tab says «Переподключение…».
 * Requirements: Терминал управляемой машины; Закрытие терминала; Терминал живёт, пока открыта его вкладка; Переподключение терминала после обрыва.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import '@xterm/xterm/css/xterm.css';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import { parseTermTabId } from '../layout/layout';
import { useTheme } from '../theme/theme';
import { usePhone } from '../toolwindows/usePhone';
import { isManaged, machineUp } from './model';
import { acquireTerminal, attachView, closeReasonKey, detachView, reopenTerminal, setCtrl, subscribeTerminal, typeInto, xtermTheme, type TerminalEntry, type TerminalSnapshot } from './terminalHost';

export { ANSI_PALETTE, closeReasonKey, inputFrames, terminalUrl, withCtrl } from './terminalHost';

/** The keys of the phone's key bar and what they send. */
export const KEY_BAR = [
  { id: 'esc', label: 'Esc', data: '\x1b' },
  { id: 'tab', label: 'Tab', data: '\t' },
  { id: 'up', label: '↑', data: '\x1b[A' },
  { id: 'down', label: '↓', data: '\x1b[B' },
  { id: 'left', label: '←', data: '\x1b[D' },
  { id: 'right', label: '→', data: '\x1b[C' },
] as const;

const INITIAL: TerminalSnapshot = { phase: { kind: 'connecting' }, ctrl: false };
const NO_SUBSCRIPTION = () => () => undefined;

export function TerminalView({ tabId }: { tabId: string }) {
  const t = useT();
  const target = parseTermTabId(tabId);
  const runner = useStore(s => s.runners.find(r => r.id === target?.machineId));
  const theme = useTheme();
  const phone = usePhone();
  const box = useRef<HTMLDivElement>(null);
  const [entry, setEntry] = useState<TerminalEntry | null>(null);
  const machineId = target?.machineId ?? '';
  const cwd = target?.cwd ?? null;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    const el = box.current;
    if (!el || !machineId) return;
    // the registry keeps the terminal; this view only shows it (D1)
    const e = acquireTerminal(tabId, machineId, cwd, themeRef.current);
    attachView(e, el);
    setEntry(e);
    return () => detachView(e, el);
  }, [tabId, machineId, cwd]);

  useEffect(() => {
    if (entry) entry.xterm.options.theme = xtermTheme(theme);
  }, [entry, theme]);

  const subscribe = useCallback((fn: () => void) => (entry ? subscribeTerminal(entry, fn) : NO_SUBSCRIPTION()), [entry]);
  const snap = useSyncExternalStore(subscribe, () => entry?.snapshot ?? INITIAL);
  const phase = snap.phase;

  if (!target) return null;
  const name = runner?.name ?? machineId;
  const waking = phase.kind === 'waking' || (isManaged(runner) && !machineUp(runner));
  const where = cwd ?? t('managed.terminal.home');
  const closed = phase.kind === 'closed';
  const busy = phase.kind === 'connecting' || phase.kind === 'waking' || phase.kind === 'reconnecting';
  const key = (data: string) => {
    if (!entry) return;
    typeInto(entry, data);
    entry.xterm.focus();
  };
  const stateText = () => {
    if (phase.kind === 'reconnecting') return t('managed.terminal.reconnecting');
    if (!waking) return t('managed.terminal.connecting');
    return phone ? t('managed.terminal.wakingShort') : t('managed.terminal.waking', { name });
  };
  return (
    <section className="term-view" aria-label={t('managed.terminal.label', { name })}>
      <div className={`term-bar${closed ? ' closed' : ''}`}>
        {closed && (
          <button type="button" className="btn primary" onClick={() => entry && reopenTerminal(entry, themeRef.current)}>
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
        {busy && (
          <span className="term-state" role="status">
            <span className="spinner" aria-hidden="true" /> {stateText()}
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
            className={`term-key${snap.ctrl ? ' on' : ''}`}
            aria-pressed={snap.ctrl}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              if (!entry) return;
              setCtrl(entry, !entry.snapshot.ctrl);
              entry.xterm.focus();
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

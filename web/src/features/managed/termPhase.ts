/**
 * The state of each open terminal tab (UI review 1 of compute-providers: the tab shows whether its terminal is connected, waking the machine or
 * closed); the terminal registry (`terminalHost.ts`) writes it — also for a hidden tab —, the tab strip and the phone header read it. The sign-out reaches
 * the registry through `closeAllTerminals` here: the registry is in the lazy chunk of the terminal, this module is not.
 */
import { create } from 'zustand';
import type { MessageKey } from '@agent-hub/shared';

export type TermPhase = 'connecting' | 'waking' | 'open' | 'reconnecting' | 'closed';

/** The state of each terminal tab and, for a closed one, the words of its close reason (re-review N9: the tab says what the strip says). */
export const useTermPhase = create<{ phases: Record<string, TermPhase | undefined>; reasons: Record<string, MessageKey | undefined> }>(() => ({ phases: {}, reasons: {} }));

export function setTermPhase(tabId: string, phase: TermPhase, reason?: MessageKey): void {
  const st = useTermPhase.getState();
  if (st.phases[tabId] === phase && st.reasons[tabId] === reason) return;
  useTermPhase.setState(s => ({ phases: { ...s.phases, [tabId]: phase }, reasons: { ...s.reasons, [tabId]: reason } }));
}

export function clearTermPhase(tabId: string): void {
  if (!useTermPhase.getState().phases[tabId]) return;
  useTermPhase.setState(s => ({ phases: { ...s.phases, [tabId]: undefined }, reasons: { ...s.reasons, [tabId]: undefined } }));
}

/** The word of a state for the tab («подключён», «подключение», «машина просыпается», «закрыт»). */
export const TERM_PHASE_TEXT: Record<TermPhase, MessageKey> = {
  connecting: 'managed.terminal.state.connecting',
  waking: 'managed.terminal.state.waking',
  open: 'managed.terminal.state.open',
  reconnecting: 'managed.terminal.state.reconnecting',
  closed: 'managed.terminal.state.closed',
};

/** The dot of a state on the tab: green — connected, amber — connecting, waking or reconnecting, grey — closed. */
export const TERM_PHASE_DOT: Record<TermPhase, string> = { connecting: 'warn', waking: 'warn', open: 'ok', reconnecting: 'warn', closed: 'off' };

let closer: (() => Promise<void>) | null = null;

/** The registry of terminals registers how it closes them all (managed-machines-polish D1). */
export function setTerminalCloser(fn: (() => Promise<void>) | null): void {
  closer = fn;
}

/**
 * The sign-out: every terminal of the window ends (its shell too); nothing happens when no terminal was ever opened. Resolves when the close messages left the
 * window (at most about a second), so a navigation after it does not cut them off.
 */
export function closeAllTerminals(): Promise<void> {
  return closer ? closer() : Promise.resolve();
}

/**
 * The state of each open terminal tab (UI review 1 of compute-providers: the tab shows whether its terminal is connected, waking the machine or
 * closed); `TerminalView` writes it, the tab strip and the phone header read it.
 */
import { create } from 'zustand';
import type { MessageKey } from '@agent-hub/shared';

export type TermPhase = 'connecting' | 'waking' | 'open' | 'closed';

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
  closed: 'managed.terminal.state.closed',
};

/** The dot of a state on the tab: green — connected, amber — connecting or waking, grey — closed. */
export const TERM_PHASE_DOT: Record<TermPhase, string> = { connecting: 'warn', waking: 'warn', open: 'ok', closed: 'off' };

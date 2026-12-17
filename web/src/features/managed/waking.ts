/**
 * The sessions the hub answered with `waking` (compute-providers D4: 202 to a message or a resume while the managed machine sleeps); the
 * session shows «Бужу машину» until its machine is up (`WakeBanner`).
 */
import { create } from 'zustand';

/** Sessions that sent a message or a resume the hub answered with `waking`. */
export const useWaking = create<{ ids: Record<string, true | undefined> }>(() => ({ ids: {} }));

export function markWaking(sessionId: string): void {
  useWaking.setState(s => ({ ids: { ...s.ids, [sessionId]: true } }));
}

export function clearWaking(sessionId: string): void {
  if (!useWaking.getState().ids[sessionId]) return;
  useWaking.setState(s => ({ ids: { ...s.ids, [sessionId]: undefined } }));
}

/** The answer of a send or a resume: `status: 'waking'` — the machine is being woken for it. */
export function noteWakeAnswer(sessionId: string, answer: unknown): void {
  if (answer && typeof answer === 'object' && (answer as { status?: unknown }).status === 'waking') markWaking(sessionId);
}

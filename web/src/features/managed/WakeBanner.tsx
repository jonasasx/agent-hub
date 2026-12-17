/**
 * «Машина просыпается» in a session of a managed machine (Requirement «Пробуждение машины», scenario «Сообщение в спящую машину»): a message to a
 * session whose machine sleeps is taken by the hub at once (202 `waking`) and goes to the model when the agent connects. Until then the session
 * shows one banner with the usual time (UI review 1: the sleeping banner and «Продолжить» give way to it, the same on the phone and the desktop);
 * a machine that failed to start shows the reason and «Повторить» (`wake` once more).
 */
import { useEffect } from 'react';
import type { SessionView } from '../../api/types';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import { wake } from '../workspace/actions';
import { isManaged, machineUp } from './model';
import { clearWaking, useWaking } from './waking';

/**
 * The banner of the machine the session shows: `waking` — the machine is being woken for it (the hub answered `waking`, or the machine is
 * starting), `failed` — the wake it asked for failed; null — none. While there is one, the sleeping banner and «Продолжить» give way.
 */
export function useWakeState(s: SessionView): 'waking' | 'failed' | null {
  const runner = useStore(st => st.runners.find(r => r.id === s.runnerId));
  const asked = useWaking(w => !!w.ids[s.id]);
  if (!isManaged(runner) || machineUp(runner)) return null;
  const phase = runner.managed.phase;
  if (phase === 'failed') return asked ? 'failed' : null;
  return phase === 'starting' || asked ? 'waking' : null;
}

/** The machine of the session is being woken for it, or its wake failed: the session shows only the banner of the machine. */
export function useMachineWaking(s: SessionView): boolean {
  return useWakeState(s) !== null;
}

export function WakeBanner({ s }: { s: SessionView }) {
  const t = useT();
  const runner = useStore(st => st.runners.find(r => r.id === s.runnerId));
  const asked = useWaking(w => !!w.ids[s.id]);
  const state = useWakeState(s);
  const admin = useStore(st => st.auth.kind === 'signed_in' && st.auth.me.user.role === 'admin');
  const up = isManaged(runner) && machineUp(runner);
  useEffect(() => {
    if (up && asked) clearWaking(s.id);
  }, [up, asked, s.id]);
  if (!isManaged(runner) || up) return null;
  if (state === 'failed')
    return (
      <div className="banner warn mg-wake-failed" role="alert">
        <span className="dot bad" aria-hidden="true" />
        <div className="b-text">
          <b>{t('managed.wake.failedTitle', { name: runner.name })}</b> <span className="mg-b-more">{runner.managed.failure ?? t('managed.wake.failedNoReason')}</span>
          {/* re-review N1: a user cannot fix the pool — who can */}
          {!admin && <span className="mg-b-more mg-b-hint"> {t('managed.wake.failedHint')}</span>}
        </div>
        <button type="button" className="btn primary" onClick={() => void wake(s.id)}>
          {t('managed.wake.retry')}
        </button>
      </div>
    );
  if (state !== 'waking') return null;
  return (
    <div className="banner mg-waking" role="status">
      <span className="spinner" aria-hidden="true" />
      <div className="b-text">
        <b>{t('managed.wake.title', { name: runner.name })}</b> <span className="mg-b-more">{t('managed.wake.body')}</span>
      </div>
    </div>
  );
}

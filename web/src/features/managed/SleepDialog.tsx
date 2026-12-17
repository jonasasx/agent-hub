/**
 * «Усыпить «X»?» with «Машина занята.» first in the body (Requirement «Ручное усыпление машины», scenario «Усыпить занятую машину»): the reasons of the hub's 409
 * `machine_busy` counted («1 запланированная работа, 1 фоновая задача») and listed with links to their sessions; «Всё равно усыпить» is the
 * destructive action, the focus starts on «Отмена» (as RestartConfirm). While the machine is being put to sleep neither the scrim nor Esc closes it.
 */
import { useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../i18n';
import { useDialog } from '../ui/a11y';
import { cancelMachineSleep, forceMachineSleep, useMachineSleep } from './sleep';
import { reasonCounts } from './model';
import { ReasonList } from './WakeReasons';

export function MachineSleepDialog() {
  const p = useMachineSleep(s => s.pending);
  if (!p) return null;
  return <Dialog key={p.runnerId} />;
}

function Dialog() {
  const t = useT();
  const p = useMachineSleep(s => s.pending)!;
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = () => {
    if (!useMachineSleep.getState().pending?.busy) cancelMachineSleep();
  };
  useDialog(ref, close);
  return createPortal(
    <div className="scrim modal-top" onMouseDown={e => e.target === e.currentTarget && close()}>
      <div className="modal confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={`${titleId}-d`} ref={ref}>
        <div className="modal-head">
          <h2 id={titleId}>{t('managed.sleep.busyTitle', { name: p.name })}</h2>
          <p id={`${titleId}-d`}>
            {/* re-review N15: the title asks, the first line of the body says why */}
            <b className="mg-busy-lead">{t('managed.sleep.busyLead')}</b> {p.reasons.length > 0 && <b>{t('managed.sleep.busyCounts', { list: reasonCounts(p.reasons) })} </b>}
            {t('managed.sleep.busyBody')}
          </p>
        </div>
        <div className="modal-body">
          {p.reasons.length > 0 && <ReasonList reasons={p.reasons} onOpen={cancelMachineSleep} />}
          {p.error && (
            <div className="err-box" role="alert">
              {p.error}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn ghost" autoFocus disabled={p.busy} onClick={cancelMachineSleep}>
            {t('managed.sleep.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={p.busy} onClick={() => void forceMachineSleep()}>
            {p.busy ? t('managed.sleep.sleeping') : t('managed.sleep.force')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

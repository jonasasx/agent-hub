/**
 * What keeps a managed machine awake (Requirement «Причины бодрствования видны»): the summary — the first reason and «ещё N», or «уснёт
 * через N мин» while idle — and «Почему не спит» unfolding every reason with a link to its session. The same block in the card on
 * «Машины», the menu of the machine chip and the sleep dialog (`list` only).
 */
import { useEffect, useId, useState, type ReactNode } from 'react';
import type { ManagedMachineView, WakeReason } from '../../api/types';
import { useT } from '../../i18n';
import { openSession } from '../workspace/actions';
import { reasonText, wakeSummary } from './model';

/**
 * The reasons as a list (UI review 1, M1–M2): a reason of a session is one clickable row — its words styled as a link and the detail under
 * them — that opens the session; the row is a touch target of 44 px on the phone.
 */
export function ReasonList({ reasons, onOpen }: { reasons: WakeReason[]; onOpen?: () => void }) {
  return (
    <ul className="mg-reasons">
      {reasons.map((r, i) => (
        <li key={`${r.kind}:${r.sessionId ?? ''}:${i}`}>
          {r.sessionId ? (
            <button
              type="button"
              className="mg-reason"
              onClick={() => {
                onOpen?.();
                openSession(r.sessionId!);
              }}
            >
              <span className="mg-r-title">{reasonText(r)}</span>
              {r.detail && <span className="mg-detail">{r.detail}</span>}
            </button>
          ) : (
            <span className="mg-reason">
              <span>{reasonText(r)}</span>
              {r.detail && <span className="mg-detail">{r.detail}</span>}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** A clock for «уснёт через N мин»: redraws once a minute while the machine counts down. */
function useMinuteClock(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** The summary line of the machine: «Не спит: … · Почему не спит · [action]» or «Уснёт через N мин»; the action (UI review 1, M3) sits in the same line. */
export function WakeReasons({ m, onOpen, action }: { m: ManagedMachineView; onOpen?: () => void; action?: ReactNode }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const now = useMinuteClock(!!m.sleepsAt);
  const summary = wakeSummary(m, now);
  if (!summary && !action) return null;
  const many = m.phase === 'running' && m.reasons.length > 0;
  return (
    <div className="mg-wake">
      <div className="mg-wake-line">
        {summary && <span className="mg-sum">{summary}</span>}
        {/* re-review N6: the actions keep one row; the separator is drawn by CSS only while they share the line with the summary */}
        {(many || action) && (
          <span className="mg-acts">
            {many && (
              <button type="button" className="linkish mg-why" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
                {open ? t('managed.whyHide') : t('managed.why')}
              </button>
            )}
            {action}
          </span>
        )}
      </div>
      {many && open && (
        <div id={id}>
          <ReasonList reasons={m.reasons} onOpen={onOpen} />
        </div>
      )}
    </div>
  );
}

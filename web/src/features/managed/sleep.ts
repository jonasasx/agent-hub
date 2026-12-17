/**
 * «Усыпить машину» (Requirement «Ручное усыпление машины»): `POST /api/managed/machines/:id/sleep`; a 409 `machine_busy` opens the dialog with the
 * reasons and «Всё равно усыпить» (`force`), which interrupts turns, stops background tasks and closes the terminals of the machine.
 */
import { create } from 'zustand';
import type { WakeReason } from '../../api/types';
import { t } from '../../i18n';
import { useStore } from '../../store';
import { busyReasons, errorText, managedApi } from './managedApi';

export interface PendingSleep {
  runnerId: string;
  name: string;
  reasons: WakeReason[];
  busy: boolean;
  error: string | null;
}

export const useMachineSleep = create<{ pending: PendingSleep | null }>(() => ({ pending: null }));

function done(name: string): void {
  useMachineSleep.setState({ pending: null });
  useStore.getState().pushToast({ title: t('managed.sleep.doneTitle'), text: t('managed.sleep.doneText', { name }) });
}

/** The menu item: the machine falls asleep at once when nothing keeps it awake; otherwise the dialog. */
export async function requestMachineSleep(runnerId: string, name: string): Promise<void> {
  try {
    await managedApi.sleepMachine(runnerId);
    done(name);
  } catch (err) {
    const reasons = busyReasons(err);
    if (reasons) {
      useMachineSleep.setState({ pending: { runnerId, name, reasons, busy: false, error: null } });
      return;
    }
    useStore.getState().pushToast({ title: t('managed.sleep.failedTitle', { name }), text: errorText(err, t('managed.sleep.failed')), color: 'var(--bad)' });
  }
}

/** «Всё равно усыпить». */
export async function forceMachineSleep(): Promise<void> {
  const p = useMachineSleep.getState().pending;
  if (!p || p.busy) return;
  useMachineSleep.setState({ pending: { ...p, busy: true, error: null } });
  try {
    await managedApi.sleepMachine(p.runnerId, true);
    done(p.name);
  } catch (err) {
    useMachineSleep.setState({ pending: { ...p, busy: false, error: errorText(err, t('managed.sleep.failed')) } });
  }
}

export function cancelMachineSleep(): void {
  useMachineSleep.setState({ pending: null });
}

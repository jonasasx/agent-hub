/**
 * The managed machine of a pool as the UI shows it (change compute-providers, design D3–D5, D12): the state of the row, the dot, whether a
 * session may be launched on it, the wake reasons in words and the summary «уснёт через N мин» / «Не спит: …, ещё N».
 * Requirements: Личная машина пользователя в списке машин; Причины бодрствования видны; Обновление версии машины.
 */
import type { ManagedMachineView, RunnerView, WakeReason } from '../../api/types';
import { t } from '../../i18n';

export type ManagedRunner = RunnerView & { kind: 'managed'; managed: ManagedMachineView };

export function isManaged(r: RunnerView | null | undefined): r is ManagedRunner {
  return !!r && r.kind === 'managed' && !!r.managed;
}

/** The pool of the machine does not start machines (disabled, in error, no provider). */
export function poolOff(m: ManagedMachineView): boolean {
  return !!m.poolStatus && m.poolStatus !== 'ok';
}

/** The machine is up and its agent connected. */
export function machineUp(r: ManagedRunner): boolean {
  return r.online && r.managed.phase === 'running';
}

/**
 * A session may be launched or resumed: the hub creates or wakes the machine itself (202 `machine_starting` / `waking`). A failed machine is
 * started again by the next action («Повторить»); a pool that is off and a machine being deleted are not.
 */
export function canWake(r: RunnerView | null | undefined): boolean {
  if (!isManaged(r)) return false;
  if (poolOff(r.managed)) return false;
  return r.managed.phase !== 'deleting';
}

/** The machine can take a session now or by waking: an online machine of any kind, or a managed one that wakes. */
export function reachable(r: RunnerView | null | undefined): boolean {
  return !!r && (r.online || canWake(r));
}

/** The terminal is offered: a managed machine whose agent declared `terminal.pty` (unknown — offered, the hub answers). */
export function terminalOffered(r: RunnerView | null | undefined): r is ManagedRunner {
  return isManaged(r) && r.managed.terminal !== false && canWake(r);
}

/** The state of a machine in words (spec: «Будет создана при первой сессии», «Запускается», «В сети», «Спит», «Сбой», «Площадка отключена»). */
export function machinePhaseText(m: ManagedMachineView, online: boolean): string {
  if (m.poolStatus === 'disabled') return t('managed.state.poolOff');
  if (poolOff(m)) return t('managed.state.poolUnavailable');
  switch (m.phase) {
    case 'absent':
      return t('managed.state.absent');
    case 'starting':
      return t('managed.state.starting');
    case 'running':
      return online ? t('managed.state.online') : t('managed.state.starting');
    case 'stopping':
      return t('managed.state.stopping');
    case 'asleep':
      return t('managed.state.asleep');
    case 'failed':
      return m.failure ? t('managed.state.failedWhy', { reason: m.failure }) : t('managed.state.failed');
    default:
      return t('managed.state.deleting');
  }
}

/** The state of the row of a managed machine of the user. */
export function phaseText(r: ManagedRunner): string {
  return machinePhaseText(r.managed, r.online);
}

/** Why a session cannot be launched on the machine now (the hint under a disabled «Новая сессия», the title of disabled menu items); null — it can. */
export function launchBlockedText(m: ManagedMachineView): string | null {
  if (m.poolStatus === 'disabled') return t('managed.state.poolOffReason');
  if (poolOff(m)) return t('managed.state.poolUnavailable');
  if (m.phase === 'deleting') return t('managed.state.deleting');
  return null;
}

/** The state in a short line (the chip of the «Машины» window): a failure without its reason, which the tooltip and the menu give. */
export function phaseShort(r: ManagedRunner): string {
  return r.managed.phase === 'failed' && !poolOff(r.managed) ? t('managed.state.failed') : phaseText(r);
}

/**
 * The dot of the row (UI review 1, M4: the meaning is not only the colour): green — online, amber — starting or falling asleep, a hollow ring —
 * asleep (as a sleeping session), a dashed ring — not created yet, grey — the administrator paused the pool (re-review N11: not an error),
 * red — a failure or a pool that does not work.
 */
export type PhaseDot = 'ok' | 'warn' | 'sleep' | 'none' | 'off' | 'bad';

export function phaseDot(r: ManagedRunner): PhaseDot {
  const m = r.managed;
  if (m.poolStatus === 'disabled') return 'off';
  if (poolOff(m) || m.phase === 'failed') return 'bad';
  if (machineUp(r)) return 'ok';
  if (m.phase === 'starting' || m.phase === 'stopping' || m.phase === 'running') return 'warn';
  if (m.phase === 'absent') return 'none';
  return 'sleep';
}

/** One wake reason in words; with the title of the session when the hub knows it. */
export function reasonText(reason: WakeReason): string {
  if (reason.kind === 'terminal') return t('managed.reason.terminal');
  const title = reason.title?.trim();
  return title ? t(`managed.reason.${reason.kind}In`, { title }) : t(`managed.reason.${reason.kind}`);
}

/** The reasons counted by kind in words: «1 запланированная работа, 1 фоновая задача» (the dialog «Машина занята» names the consequences). */
export function reasonCounts(reasons: WakeReason[]): string {
  const counts = new Map<WakeReason['kind'], number>();
  for (const r of reasons) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => t(`managed.count.${kind}`, { count })).join(', ');
}

/** Minutes until the idle machine falls asleep; null — it does not count down. */
export function sleepsInMin(m: ManagedMachineView, now = Date.now()): number | null {
  if (m.phase !== 'running' || m.reasons.length || !m.sleepsAt) return null;
  return Math.max(0, Math.ceil((Date.parse(m.sleepsAt) - now) / 60_000));
}

/** «Не спит: <первая причина>», «, ещё N» for the rest; «уснёт через N мин» while idle; null otherwise. */
export function wakeSummary(m: ManagedMachineView, now = Date.now()): string | null {
  const first = m.reasons[0];
  if (first && m.phase === 'running') {
    const head = t('managed.awake', { reason: reasonText(first) });
    const rest = m.reasons.length - 1;
    return rest > 0 ? `${head}${t('managed.awakeMore', { count: rest })}` : head;
  }
  const mins = sleepsInMin(m, now);
  return mins === null ? null : t('managed.sleepsIn', { count: mins });
}

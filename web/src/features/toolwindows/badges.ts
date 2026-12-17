/**
 * Badges of the rail icons (Requirement «Счётчики на значках»): sessions — how many are active, machines — a red dot when
 * one needs attention (`machineAlert`: an ordinary machine offline or updating, a managed one failed or on a pool that is off),
 * subscriptions — the highest percent with a warning style once a window crosses the threshold. The text is also the tail of the icon's tooltip.
 */
import { usableRunner, useStore } from '../../store';
import { runnerIndex, nowList } from '../sessions/status';
import { machineAlert, type MachineAlert } from '../machines/alert';
import type { RunnerView } from '../../api/types';
import { effectivePct, fmtPct, topWindow, windowLevel } from '../limits/limitsModel';
import { windowText } from '../limits/limitTexts';
import { useHubNow, useLimitRows } from '../limits/parts';
import type { WinId } from './dock';
import { useT } from '../../i18n';

export interface Badge {
  kind: 'count' | 'dot' | 'warn';
  text: string;
  tip: string;
}

export type Badges = Partial<Record<WinId, Badge>>;

const ALERT_TIPS: Record<MachineAlert, 'workspace.toolwindows.badgeOffline' | 'workspace.toolwindows.badgeUpdating' | 'workspace.toolwindows.badgeFailed' | 'workspace.toolwindows.badgePoolOff'> = {
  offline: 'workspace.toolwindows.badgeOffline',
  updating: 'workspace.toolwindows.badgeUpdating',
  failed: 'workspace.toolwindows.badgeFailed',
  poolOff: 'workspace.toolwindows.badgePoolOff',
};

/** The red dot of «Машины» and its tooltip: the names of the machines of each kind of alert, in the order of `ALERT_TIPS`; null — nothing to show. */
export function machinesBadge(runners: RunnerView[], t: (key: (typeof ALERT_TIPS)[MachineAlert], params: { names: string }) => string): Badge | null {
  const parts: string[] = [];
  for (const kind of Object.keys(ALERT_TIPS) as MachineAlert[]) {
    const names = runners.filter(r => machineAlert(r) === kind).map(r => r.name);
    if (names.length) parts.push(t(ALERT_TIPS[kind], { names: names.join(', ') }));
  }
  return parts.length ? { kind: 'dot', text: '', tip: parts.join('; ') } : null;
}

export function useBadges(): Badges {
  const t = useT();
  const sessions = useStore(s => s.sessions);
  const runners = useStore(s => s.runners);
  const showCron = useStore(s => s.showCron);
  const limits = useStore(s => s.limits);
  const now = useHubNow();
  const rows = useLimitRows(now);
  const out: Badges = {};
  const live = nowList(Object.values(sessions), runnerIndex(runners), showCron).length;
  if (live > 0) out.sessions = { kind: 'count', text: String(live), tip: t('workspace.toolwindows.badgeActive', { n: live }) };
  const machines = machinesBadge(runners.filter(usableRunner), t);
  if (machines) out.machines = machines;
  if (rows && limits) {
    let best: { pct: number; type: string } | null = null;
    for (const { sub } of rows) {
      const lim = limits.limits.find(l => l.subscriptionId === sub.id);
      const w = lim ? topWindow(lim, now) : null;
      const pct = w ? effectivePct(w) : null;
      if (w && pct != null && windowLevel(w) !== 'ok' && (!best || pct > best.pct)) best = { pct, type: w.type };
    }
    if (best) out.subs = { kind: 'warn', text: fmtPct(best.pct), tip: `${windowText(best.type).short} — ${fmtPct(best.pct)}%` };
  }
  return out;
}

// Managed machines (change `compute-providers`, design D5): what keeps a machine awake, from what the hub already knows of the sessions of the machine —
// a turn or a permission request, working subagents, running background tasks, live child sessions of the hub, the scheduled work of a live session
// (only of a provider with the capability `scheduledWork`), and the open terminals of the machine. The rules are the same for every provider.
// Requirement: Активность управляемой машины; Причины бодрствования видны
import { sql } from 'kysely';
import type { WakeReason } from '@agent-hub/shared';
import type { Db } from '../db/db.js';
import { bgExpired } from '../subagents/background.js';
import { selectSessions } from '../sessions/repo.js';
import { runnerCapabilities } from '../runners/providerRegistry.js';
import type { RunnerRow } from '../runners/repo.js';

/** The detail of the scheduled work: the schedules of its items, shortened. */
function scheduledDetail(items: Array<{ cron: string; prompt: string }>): string {
  const first = items[0]!;
  const more = items.length > 1 ? ` (+${items.length - 1})` : '';
  return `${first.cron} ${first.prompt}`.trim().slice(0, 200) + more;
}

/**
 * The wake reasons of a machine, in the order of the list: turns and permission requests, then subagents, background tasks, children of the hub,
 * scheduled work, and the terminals last. `terminals` — how many terminals of the machine are open now.
 */
export async function wakeReasons(db: Db, runner: RunnerRow, terminals: number): Promise<WakeReason[]> {
  const rows = await selectSessions(db).where('s.runner_id', '=', runner.id).where('s.process_alive', '=', true).orderBy('s.created_at').execute();
  const ids = rows.map(r => r.id);
  const background = new Map<string, number>();
  if (ids.length) {
    const bg = await db
      .selectFrom('background_tasks as b')
      .innerJoin('sessions as s', 's.id', 'b.session_id')
      .select(['b.session_id', sql<string>`count(*)`.as('n')])
      .where('b.session_id', 'in', ids)
      .where('b.state', '=', 'running')
      .where(sql<boolean>`NOT ${bgExpired('b')}`)
      // tasks of an earlier process of the session are gone with it (the rule of children_working)
      .where(sql<boolean>`COALESCE(b.started_at, '-infinity') >= COALESCE(s.process_started_at, s.slept_at, '-infinity') - interval '60 seconds'`)
      .groupBy('b.session_id')
      .execute();
    for (const b of bg) background.set(b.session_id, Number(b.n));
  }
  const reasons: WakeReason[] = [];
  const of = (s: (typeof rows)[number]) => ({ sessionId: s.id, ...(s.title ? { title: s.title.slice(0, 200) } : {}) });
  for (const s of rows) {
    if (s.status === 'working') reasons.push({ kind: 'turn', ...of(s) });
    if (s.status === 'permission') reasons.push({ kind: 'permission', ...of(s), ...(s.pending_tool ? { detail: s.pending_tool.slice(0, 500) } : {}) });
  }
  for (const s of rows) {
    const running = Number(s.subagents_running ?? 0);
    if (running > 0) reasons.push({ kind: 'subagents', ...of(s), detail: String(running) });
  }
  for (const s of rows) {
    const n = background.get(s.id) ?? 0;
    if (n > 0) reasons.push({ kind: 'background', ...of(s), detail: String(n) });
  }
  for (const s of rows) {
    const n = Number(s.hub_children_working ?? 0);
    if (n > 0) reasons.push({ kind: 'hub-child', ...of(s), detail: String(n) });
  }
  for (const s of rows) {
    const items = s.scheduled_work ?? [];
    // only a provider that has scheduled work reports it; the hub follows the capability, not the name
    if (items.length && runnerCapabilities(runner, s.provider).scheduledWork === true) reasons.push({ kind: 'scheduled', ...of(s), detail: scheduledDetail(items) });
  }
  if (terminals > 0) reasons.push({ kind: 'terminal', detail: String(terminals) });
  return reasons;
}

/** Two lists of reasons say the same (the order of the computation is stable). */
export function sameReasons(a: WakeReason[], b: WakeReason[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * `idle_since` after a recount: a machine with reasons is not idle; one that just lost its last reason is idle from now; an idle one keeps its start
 * (a recount without a change does not move the countdown).
 */
export function nextIdleSince(reasons: WakeReason[], prev: Date | null, now: Date): Date | null {
  if (reasons.length) return null;
  return prev ?? now;
}

/** When an idle machine falls asleep: the start of the idle time plus the sleep time of the pool, not earlier than a deferral. */
export function machineSleepsAt(idleSince: Date | null, sleepAfterMin: number, deferredUntil: Date | null): Date | null {
  if (!idleSince) return null;
  const at = new Date(idleSince.getTime() + sleepAfterMin * 60_000);
  return deferredUntil && deferredUntil > at ? deferredUntil : at;
}

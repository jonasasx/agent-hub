// The verdict of a managed agent on falling asleep (change compute-providers, design D5): the hub asks `machine.sleep.check` when it sees no
// reason to keep the machine awake; the agent answers by its own state, which it knows before the hub does (the SDK level of background tasks,
// the scheduled work of the last turn end, open terminals). On consent the agent refuses new sessions (`machine_sleeping`) until the machine
// stops or the hub takes the sleep back (`machine.sleep.cancel`, a new welcome).
// Requirement: Засыпание машины по простою
import { WAKE_REASONS_MAX, type MachineSleepCheckResult, type WakeReason } from '@agent-hub/shared';
import { CmdError } from '../providers/common/errors.js';
import type { Logger } from '../log.js';

/** The commands that start a session process: refused while the machine falls asleep. */
const STARTS: ReadonlySet<string> = new Set(['session.start', 'session.resume']);

export interface SleepGuardOptions {
  /** Every source of wake reasons: the turns, background tasks and scheduled work of all providers, the open terminals. */
  sources: Array<() => WakeReason[]>;
  log: Logger;
}

export class SleepGuard {
  private flag = false;

  constructor(private readonly o: SleepGuardOptions) {}

  /** The machine agreed to fall asleep and has not been woken since. */
  get sleeping(): boolean {
    return this.flag;
  }

  /** `machine.sleep.check`: the reasons found now; none — consent, and the flag is set. A refusal takes an earlier consent back. */
  check(): MachineSleepCheckResult {
    const reasons = this.o.sources.flatMap(source => source());
    if (reasons.length) {
      this.flag = false;
      this.o.log.info('sleep check: machine is busy', { reasons: reasons.length, kinds: [...new Set(reasons.map(r => r.kind))] });
      return { ok: false, reasons: reasons.slice(0, WAKE_REASONS_MAX) };
    }
    this.flag = true;
    this.o.log.info('sleep check: machine may fall asleep; new sessions are refused');
    return { ok: true, reasons: [] };
  }

  /** `machine.sleep.cancel`, or a new welcome: the hub decides again. */
  cancel(): void {
    if (this.flag) this.o.log.info('sleep taken back; sessions start again');
    this.flag = false;
  }

  /** Throws `machine_sleeping` for a command that would start a session process while the machine falls asleep. */
  assertAwake(type: string): void {
    if (this.flag && STARTS.has(type)) throw new CmdError('machine_sleeping', 'the machine is falling asleep; start the session again after it wakes');
  }
}

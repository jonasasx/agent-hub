/**
 * What lights the red dot of «Машины» (managed-machines-polish D6, tool-windows «Служебные окна и полосы значков»): an ordinary machine that is not online or
 * updates its agent; a managed machine in «Сбой» or on a pool that is off. The normal phases of a managed machine (will be created, starting, falling asleep,
 * asleep, being deleted, online while its agent reconnects) light nothing: the hub wakes it by itself.
 */
import type { RunnerView } from '../../api/types';
import { isManaged, poolOff } from '../managed/model';
import { agentMark } from './runnerInfo';

export type MachineAlert = 'offline' | 'updating' | 'failed' | 'poolOff';

export function machineAlert(r: RunnerView): MachineAlert | null {
  if (isManaged(r)) {
    if (poolOff(r.managed)) return 'poolOff';
    return r.managed.phase === 'failed' ? 'failed' : null;
  }
  if (!r.online) return 'offline';
  return agentMark(r) === 'updating' ? 'updating' : null;
}

// managed-machines-polish 8.3 (D6, tool-windows «Служебные окна и полосы значков»): the red dot of «Машины» — an ordinary machine offline or updating, a managed
// machine in «Сбой» or on a pool that is off; the normal phases of a managed machine light nothing.
import { describe, expect, it } from 'vitest';
import { MACHINE_PHASES } from '../../api/types';
import { t } from '../../i18n';
import { runner } from '../../test/factories';
import { managedRunner } from '../managed/fixtures';
import { machineAlert } from '../machines/alert';
import { machinesBadge } from './badges';

const VM = runner({ id: 'vm', name: 'ВМ', online: true });

describe('machineAlert and the dot of «Машины»', () => {
  it.each(MACHINE_PHASES.filter(p => p !== 'failed'))('a managed machine in phase %s: no dot', phase => {
    const r = managedRunner({ phase });
    expect(machineAlert(r)).toBeNull();
    expect(machinesBadge([VM, r], t)).toBeNull();
  });

  it('a managed machine online whose agent reconnects (phase running, not online): no dot', () => {
    const r = managedRunner({ phase: 'running' }, { online: false });
    expect(machinesBadge([VM, r], t)).toBeNull();
  });

  it('a managed machine in «Сбой»: the dot, «Корпоративные машины: сбой»', () => {
    expect(machinesBadge([VM, managedRunner({ phase: 'failed', failure: 'x' })], t)).toEqual({ kind: 'dot', text: '', tip: 'Корпоративные машины: сбой' });
  });

  it('a managed machine on a pool that is off: the dot, «площадка отключена»', () => {
    const r = managedRunner({ phase: 'asleep', poolStatus: 'disabled' });
    expect(machineAlert(r)).toBe('poolOff');
    expect(machinesBadge([r], t)?.tip).toBe('Корпоративные машины: площадка отключена');
  });

  it('an ordinary machine not online: the dot, «ВМ не в сети»; with a failed managed machine both are named', () => {
    const off = { ...VM, online: false };
    expect(machinesBadge([off, managedRunner({ phase: 'asleep' })], t)).toEqual({ kind: 'dot', text: '', tip: 'ВМ не в сети' });
    expect(machinesBadge([off, managedRunner({ phase: 'failed' })], t)?.tip).toBe('ВМ не в сети; Корпоративные машины: сбой');
  });

  it('an ordinary machine updating its agent: the dot, «обновляется»', () => {
    const upd = { ...VM, update: { status: 'downloading', to: '0.14.0' } } as unknown as typeof VM;
    expect(machineAlert(upd)).toBe('updating');
    expect(machinesBadge([upd], t)?.tip).toBe('ВМ обновляется');
  });
});

// The managed machine as the UI shows it (Requirements «Личная машина пользователя в списке машин», «Причины бодрствования видны»).
import { describe, expect, it } from 'vitest';
import { runner } from '../../test/factories';
import { displayStatus, runnerIndex } from '../sessions/status';
import { session } from '../../test/factories';
import { canWake, isManaged, phaseDot, phaseShort, phaseText, reachable, reasonCounts, reasonText, terminalOffered, wakeSummary } from './model';
import { machineView, managedRunner, SID_CI } from './fixtures';

const managed = (m: Parameters<typeof managedRunner>[0] = {}, over: Parameters<typeof managedRunner>[1] = {}) => {
  const r = managedRunner(m, over);
  if (!isManaged(r)) throw new Error('not managed');
  return r;
};

describe('managed machine model', () => {
  it.each([
    [{ phase: 'absent' as const }, 'Будет создана при первой сессии', 'none'],
    [{ phase: 'starting' as const }, 'Запускается', 'warn'],
    [{ phase: 'running' as const }, 'В сети', 'ok'],
    [{ phase: 'stopping' as const }, 'Засыпает', 'warn'],
    [{ phase: 'asleep' as const }, 'Спит', 'sleep'],
    [{ phase: 'failed' as const, failure: 'машина не подключилась за 180 с' }, 'Сбой: машина не подключилась за 180 с', 'bad'],
    [{ phase: 'failed' as const }, 'Сбой', 'bad'],
    [{ phase: 'asleep' as const, poolStatus: 'disabled' as const }, 'Площадка отключена', 'off'],
    [{ phase: 'absent' as const, poolStatus: 'provider_missing' as const }, 'Площадка недоступна', 'bad'],
  ])('state %o reads «%s»', (m, text, dot) => {
    const r = managed(m);
    expect(phaseText(r)).toBe(text);
    expect(phaseDot(r)).toBe(dot);
  });

  it('a running phase without the agent connected is still starting', () => {
    const r = managed({ phase: 'running' }, { online: false });
    expect(phaseText(r)).toBe('Запускается');
    expect(phaseDot(r)).toBe('warn');
  });

  it('a sleeping, absent or failed machine wakes by a session; a pool that is off or a deleting machine does not', () => {
    expect(canWake(managedRunner({ phase: 'asleep' }))).toBe(true);
    expect(canWake(managedRunner({ phase: 'absent' }))).toBe(true);
    expect(canWake(managedRunner({ phase: 'failed' }))).toBe(true);
    expect(canWake(managedRunner({ phase: 'asleep', poolStatus: 'disabled' }))).toBe(false);
    expect(canWake(managedRunner({ phase: 'deleting' }))).toBe(false);
    expect(canWake(runner({ online: false }))).toBe(false);
    expect(reachable(runner({ online: true }))).toBe(true);
    expect(reachable(runner({ online: false }))).toBe(false);
  });

  it('a session of a sleeping managed machine is asleep, not «не в сети»; of an ordinary offline machine — offline', () => {
    const r = managedRunner({ phase: 'asleep' });
    const s = session({ runnerId: r.id, status: 'sleeping' });
    expect(displayStatus(s, runnerIndex([r]))).toBe('sleeping');
    const off = runner({ id: 'hp', online: false });
    expect(displayStatus(session({ runnerId: 'hp', status: 'sleeping' }), runnerIndex([off]))).toBe('offline');
  });

  it('the terminal is offered on a managed machine unless its agent said no; never on an ordinary one', () => {
    expect(terminalOffered(managedRunner({ phase: 'running', terminal: true }))).toBe(true);
    expect(terminalOffered(managedRunner({ phase: 'asleep' }))).toBe(true);
    expect(terminalOffered(managedRunner({ phase: 'running', terminal: false }))).toBe(false);
    expect(terminalOffered(runner({ online: true }))).toBe(false);
  });

  it('reasons in words, with the session and without', () => {
    expect(reasonText({ kind: 'scheduled', sessionId: SID_CI, title: 'CI' })).toBe('запланированная работа в сессии «CI»');
    expect(reasonText({ kind: 'turn', title: 'Деплой' })).toBe('идёт ход в сессии «Деплой»');
    expect(reasonText({ kind: 'background' })).toBe('фоновая задача');
    expect(reasonText({ kind: 'hub-child', title: 'Ревью' })).toBe('работает субагент хаба сессии «Ревью»');
    expect(reasonText({ kind: 'terminal' })).toBe('открыт терминал');
  });

  it('the summary: the first reason and «ещё N»; «уснёт через N мин» while idle; nothing for a sleeping machine', () => {
    const now = Date.parse('2026-12-16T10:00:00Z');
    expect(wakeSummary(machineView({ reasons: [{ kind: 'scheduled', title: 'CI' }, { kind: 'terminal' }, { kind: 'turn', title: 'X' }] }), now)).toBe(
      'Не спит: запланированная работа в сессии «CI», ещё 2',
    );
    expect(wakeSummary(machineView({ reasons: [{ kind: 'terminal' }] }), now)).toBe('Не спит: открыт терминал');
    expect(wakeSummary(machineView({ sleepsAt: '2026-12-16T11:30:00Z' }), now)).toBe('Уснёт через 90 мин');
    expect(wakeSummary(machineView({ phase: 'asleep', sleepsAt: '2026-12-16T11:30:00Z' }), now)).toBeNull();
  });

  it('the chip says «Сбой» without the reason, the menu and the tooltip give it (UI review 1, M4)', () => {
    expect(phaseShort(managed({ phase: 'failed', failure: 'квота площадки исчерпана' }))).toBe('Сбой');
    expect(phaseShort(managed({ phase: 'asleep' }))).toBe('Спит');
    expect(phaseShort(managed({ phase: 'failed', poolStatus: 'disabled' }))).toBe('Площадка отключена');
  });

  it('the reasons counted by kind for the dialog «Машина занята» (UI review 1, M3)', () => {
    expect(
      reasonCounts([
        { kind: 'scheduled', title: 'CI' },
        { kind: 'background', title: 'CI' },
      ]),
    ).toBe('1 запланированная работа, 1 фоновая задача');
    expect(reasonCounts([{ kind: 'turn' }, { kind: 'turn' }, { kind: 'terminal' }])).toBe('2 идущих хода, 1 открытый терминал');
    expect(reasonCounts([{ kind: 'background' }, { kind: 'background' }, { kind: 'background' }, { kind: 'background' }, { kind: 'background' }])).toBe('5 фоновых задач');
  });

  it('the reason «cloning»: the remote as the detail, the session in the words, counted for the dialog', () => {
    expect(reasonText({ kind: 'cloning', detail: 'git@example.com:team/app.git' })).toBe('клонируется репозиторий');
    expect(reasonText({ kind: 'cloning', title: 'CI' })).toBe('клонируется репозиторий для сессии «CI»');
    expect(wakeSummary(machineView({ reasons: [{ kind: 'cloning' }] }))).toBe('Не спит: клонируется репозиторий');
    expect(reasonCounts([{ kind: 'cloning' }, { kind: 'cloning' }])).toBe('2 клонируемых репозитория');
  });
});

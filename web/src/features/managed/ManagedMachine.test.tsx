// The managed machine in the «Машины» window, on «Настройки → Машины» and «Усыпить машину» (change compute-providers, tasks 10.1, 10.4).
// Requirements: Личная машина пользователя в списке машин; Причины бодрствования видны; Ручное усыпление машины; Терминал управляемой машины.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useStore } from '../../store';
import { mockFetch, resetStore, runner } from '../../test/factories';
import { MachinesWindow } from '../machines/MachinesWindow';
import { MachinesPage } from '../settings/MachinesPage';
import { allTabs } from '../layout/layout';
import { handleServerMessage } from '../workspace/actions';
import { MachineSleepDialog } from './SleepDialog';
import { machineView, managedRunner, MANAGED_ID, SID_CI, SID_DEPLOY } from './fixtures';

const REASONS = [
  { kind: 'scheduled' as const, sessionId: SID_CI, title: 'CI', detail: '*/30 * * * *' },
  { kind: 'background' as const, sessionId: SID_DEPLOY, title: 'Деплой' },
  { kind: 'terminal' as const },
];

function chipOf(name: string) {
  return screen.getByRole('button', { name: new RegExp(`^${name}`) });
}

describe('managed machine: the «Машины» window', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('the row of the pool before the first session: the state, «Новая сессия» works, no folder picker and no terminal sleep', async () => {
    useStore.setState({ runners: [runner({ id: 'x1', name: 'X1' }), managedRunner({ phase: 'absent' })] });
    render(<MachinesWindow />);
    const chip = chipOf('Корпоративные машины');
    expect(chip).toHaveTextContent('Будет создана при первой сессии');
    await userEvent.click(chip);
    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Новая сессия' })).not.toHaveAttribute('aria-disabled');
    expect(within(menu).getByRole('menuitem', { name: 'Терминал' })).toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: 'Усыпить машину' })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: /Папка по умолчанию/ })).not.toBeInTheDocument();
    // a new session from the menu opens a draft on the managed machine
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Новая сессия' }));
    expect(allTabs(useStore.getState().ws).some(id => id.startsWith('draft:'))).toBe(true);
  });

  it('an ordinary machine has no «Терминал» and keeps «Папка по умолчанию…»', async () => {
    useStore.setState({ runners: [runner({ id: 'x1', name: 'X1' }), managedRunner()] });
    render(<MachinesWindow />);
    await userEvent.click(chipOf('X1'));
    const menu = screen.getByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Терминал' })).not.toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Папка по умолчанию…' })).toBeInTheDocument();
  });

  it('an awake machine: the first reason and «ещё N», the whole list with links to the sessions, «Терминал» opens the tab', async () => {
    useStore.setState({ runners: [managedRunner({ reasons: REASONS, terminal: true })] });
    render(<MachinesWindow />);
    await userEvent.click(chipOf('Корпоративные машины'));
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('Не спит: запланированная работа в сессии «CI», ещё 2')).toBeInTheDocument();
    await userEvent.click(within(menu).getByRole('button', { name: 'Почему не спит' }));
    expect(within(menu).getByRole('button', { name: 'фоновая задача в сессии «Деплой»' })).toBeInTheDocument();
    expect(within(menu).getByText('*/30 * * * *')).toBeInTheDocument();
    expect(within(menu).getByText('открыт терминал')).toBeInTheDocument();
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Терминал' }));
    expect(allTabs(useStore.getState().ws)).toContain(`term:${MANAGED_ID}`);
  });

  it('the chip: the name and the state on two lines; asleep — a hollow ring, not created — a dashed one, a failure — red with «Сбой» (M4–M5)', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'asleep' })] });
    const view = render(<MachinesWindow />);
    const chip = chipOf('Корпоративные машины');
    expect(chip.querySelector('.mg-chip-name')).toHaveTextContent('Корпоративные машины');
    expect(chip.querySelector('.mg-chip-state')).toHaveTextContent('Спит');
    expect(chip.querySelector('.tw-st')).toHaveClass('sleep');
    expect(chip).toHaveAttribute('title', expect.stringContaining('Корпоративные машины'));
    act(() => handleServerMessage({ type: 'managed.machine', runnerId: MANAGED_ID, machine: machineView({ phase: 'absent' }) }));
    expect(chipOf('Корпоративные машины').querySelector('.tw-st')).toHaveClass('none');
    act(() => handleServerMessage({ type: 'managed.machine', runnerId: MANAGED_ID, machine: machineView({ phase: 'failed', failure: 'квота исчерпана' }) }));
    expect(chipOf('Корпоративные машины').querySelector('.tw-st')).toHaveClass('bad');
    expect(chipOf('Корпоративные машины').querySelector('.mg-chip-state')).toHaveTextContent(/^Сбой$/);
    view.unmount();
  });

  it('managed.machine over /ws/ui updates the row without a reload', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'asleep' })] });
    render(<MachinesWindow />);
    expect(chipOf('Корпоративные машины')).toHaveTextContent('Спит');
    act(() => handleServerMessage({ type: 'managed.machine', runnerId: MANAGED_ID, machine: machineView({ phase: 'starting' }) }));
    expect(chipOf('Корпоративные машины')).toHaveTextContent('Запускается');
  });
});

describe('managed machine: «Усыпить машину»', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('an idle machine falls asleep at once', async () => {
    const calls = mockFetch({ [`POST /api/managed/machines/${MANAGED_ID}/sleep`]: () => ({ status: 202, body: {} }) });
    useStore.setState({ runners: [managedRunner()] });
    render(
      <>
        <MachinesWindow />
        <MachineSleepDialog />
      </>,
    );
    await userEvent.click(chipOf('Корпоративные машины'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Усыпить машину' }));
    expect(calls.filter(c => c.url.endsWith('/sleep'))).toEqual([{ url: `/api/managed/machines/${MANAGED_ID}/sleep`, method: 'POST', body: {} }]);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(useStore.getState().toasts.at(-1)?.title).toBe('Машина засыпает');
  });

  it('a busy machine: 409 machine_busy shows the reasons and «Всё равно усыпить» sends force', async () => {
    const calls = mockFetch({
      [`POST /api/managed/machines/${MANAGED_ID}/sleep`]: init =>
        JSON.parse(String(init?.body)).force ? { status: 202, body: {} } : { status: 409, body: { error: 'machine_busy', reasons: [{ kind: 'turn', sessionId: SID_CI, title: 'CI' }] } },
    });
    useStore.setState({ runners: [managedRunner({ reasons: [{ kind: 'turn', sessionId: SID_CI, title: 'CI' }] })] });
    render(
      <>
        <MachinesWindow />
        <MachineSleepDialog />
      </>,
    );
    await userEvent.click(chipOf('Корпоративные машины'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Усыпить машину' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Усыпить «Корпоративные машины»?' });
    expect(within(dialog).getByRole('button', { name: 'идёт ход в сессии «CI»' })).toBeInTheDocument();
    // the consequences in numbers (UI review 1, M3)
    expect(dialog).toHaveTextContent('Машина занята. Сейчас на машине: 1 идущий ход.');
    expect(within(dialog).getByRole('button', { name: 'Отмена' })).toHaveFocus();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Всё равно усыпить' }));
    expect(calls.filter(c => c.url.endsWith('/sleep')).map(c => c.body)).toEqual([{}, { force: true }]);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('a reason of a session is one row: its words and the detail under them, the click opens the session (M1–M2)', async () => {
    useStore.setState({ runners: [managedRunner({ reasons: REASONS })] });
    render(<MachinesWindow />);
    await userEvent.click(chipOf('Корпоративные машины'));
    const menu = screen.getByRole('menu');
    await userEvent.click(within(menu).getByRole('button', { name: 'Почему не спит' }));
    const row = within(menu).getByRole('button', { name: /^запланированная работа в сессии «CI»/ });
    expect(row).toHaveTextContent('*/30 * * * *');
    await userEvent.click(row);
    expect(allTabs(useStore.getState().ws)).toContain(SID_CI);
  });
});

describe('managed machine: «Настройки → Машины»', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  const page = (m: Parameters<typeof managedRunner>[0]) => {
    const r = managedRunner(m);
    mockFetch({
      'GET /api/runners': () => ({ status: 200, body: { runners: [runner({ id: 'x1', name: 'X1', state: 'active' }), r], agentVersion: '0.13.0' } }),
      'GET /api/mcp/registry/status': () => ({ status: 200, body: { agents: [] } }),
    });
    useStore.setState({ runners: [r] });
    render(<MachinesPage />);
  };

  it('the card of the managed machine: state, reasons, update, home repository, disk; no rename, reconnect or disable', async () => {
    page({ reasons: REASONS, updateTo: '0.13.1', homeRepoError: 'войдите в gitlab.example.com в «Настройки → Git»', diskDeleteAfter: '2027-01-15T10:00:00Z' });
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    expect(within(card).getByText('В сети')).toBeInTheDocument();
    expect(within(card).getByText('управляется хабом')).toBeInTheDocument();
    expect(within(card).getByText('Не спит: запланированная работа в сессии «CI», ещё 2')).toBeInTheDocument();
    // M3: «Усыпить машину» in the same line as the reason
    expect(within(card.querySelector<HTMLElement>('.mg-wake-line')!).getByRole('button', { name: 'Усыпить машину' })).toBeInTheDocument();
    // the providers the agent does not have yet: one line, the hub brings them
    expect(within(card).getByText('Codex, Qwen: появятся после обновления до 0.13.1')).toBeInTheDocument();
    // the hint of managed machines is once on the page, not in the card
    expect(within(card).queryByText(/Машину выдаёт хаб/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/Машину выдаёт хаб/)).toHaveLength(1);
    expect(within(card).getByText('Обновится до 0.13.1, когда освободится')).toBeInTheDocument();
    expect(within(card).getByText('Домашний репозиторий не склонирован: войдите в gitlab.example.com в «Настройки → Git»')).toBeInTheDocument();
    expect(within(card).getByText('Диск будет удалён 15 янв 2027')).toBeInTheDocument();
    expect(within(card).getByText(/Пользователь отключён или потерял допуск к площадке/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Новая сессия' })).toBeEnabled();
    expect(within(card).getByRole('button', { name: 'Терминал' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Усыпить машину' })).toBeInTheDocument();
    for (const name of ['Переименовать', 'Переподключить', 'Отключить', 'Импортировать MCP']) expect(within(card).queryByRole('button', { name })).not.toBeInTheDocument();
    // the ordinary machine keeps its card
    expect(screen.getByRole('listitem', { name: 'X1' })).toBeInTheDocument();
  });

  it('an update the machine did not take: the line under the card, no «Обновится до …» for the same build', async () => {
    page({ updateTo: '0.13.1', updateFailedTo: '0.13.1' });
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    expect(within(card).getByText('Обновление до 0.13.1 не применилось: образ площадки отстаёт от хаба')).toBeInTheDocument();
    expect(within(card).queryByText('Обновится до 0.13.1, когда освободится')).not.toBeInTheDocument();
  });

  it.each([
    [{ phase: 'absent' as const }, 'Будет создана при первой сессии', true],
    [{ phase: 'asleep' as const, sleepsAt: null }, 'Спит', true],
    [{ phase: 'failed' as const, failure: 'машина не подключилась за 180 с' }, 'Сбой: машина не подключилась за 180 с', true],
    [{ phase: 'asleep' as const, poolStatus: 'disabled' as const }, 'Площадка отключена', false],
  ])('state %o: «%s», «Новая сессия» enabled %s, no «Усыпить машину»', async (m, text, launch) => {
    page(m);
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    expect(within(card).getByText(text)).toBeInTheDocument();
    if (launch) expect(within(card).getByRole('button', { name: 'Новая сессия' })).toBeEnabled();
    else {
      expect(within(card).getByRole('button', { name: 'Новая сессия' })).toBeDisabled();
      // the reason is under the disabled button and is its description
      expect(within(card).getByRole('button', { name: 'Новая сессия' })).toHaveAccessibleDescription('Выдача машин приостановлена администратором');
    }
    expect(within(card).queryByRole('button', { name: 'Усыпить машину' })).not.toBeInTheDocument();
  });

  it('idle: «Уснёт через N мин»', async () => {
    page({ sleepsAt: new Date(Date.now() + 90 * 60_000 - 1000).toISOString() });
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    expect(within(card).getByText('Уснёт через 90 мин')).toBeInTheDocument();
  });
});

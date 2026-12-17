// A session of a managed machine (change compute-providers, tasks 10.3, 10.7): «Машина просыпается» after a message to a sleeping machine, the notes of
// the hub about the sleep and the restart of the hub, «Терминал в папке сессии» in «⋯». Requirements: Пробуждение машины; Терминал управляемой машины.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HubEvent, SessionView } from '../../api/types';
import { useStore } from '../../store';
import { mockFetch, resetStore, runner, session } from '../../test/factories';
import { allTabs } from '../layout/layout';
import { Chat } from '../chat/Chat';
import { machineView, managedRunner, MANAGED_ID } from './fixtures';

function show(s: SessionView, runners = [managedRunner({ phase: 'asleep' })], events: HubEvent[] = []) {
  useStore.setState({ runners, models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
  useStore.getState().upsertSessions([s]);
  useStore.setState({ logs: { [s.id]: { events, before: null, loaded: true, loading: false, error: null } } });
  return render(<Chat session={s} paneId="p1" />);
}

const note = (id: string, key: string, text: string, params?: Record<string, string>): HubEvent => ({
  kind: 'note',
  id,
  ts: '2026-12-16T10:00:00Z',
  text,
  i18n: { key, ...(params ? { params } : {}) },
});

describe('a session on a managed machine', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('a sleeping machine: the session is not «не в сети», the composer works; the hub answers `waking` → «Машина просыпается» until the machine is up', async () => {
    const s = session({ runnerId: MANAGED_ID, status: 'sleeping', processAlive: false });
    const calls = mockFetch({ 'POST /api/sessions/': () => ({ status: 202, body: { session: s, status: 'waking' } }) });
    show(s);
    expect(screen.queryByText(/не в сети/)).not.toBeInTheDocument();
    const box = screen.getByRole('textbox', { name: 'Сообщение' });
    expect(box).toBeEnabled();
    await userEvent.type(box, 'ещё{Enter}');
    await vi.waitFor(() => expect(calls.some(c => c.url.endsWith('/messages'))).toBe(true));
    const banner = (await screen.findByText('Машина «Корпоративные машины» просыпается…')).closest('.banner')!;
    expect(banner).toHaveTextContent('Сообщение принято и уйдёт модели, когда машина подключится. Обычно 1–2 минуты.');
    // one banner while the machine wakes: the sleeping banner and its «Продолжить» give way (UI review 1)
    expect(screen.queryByText(/^Спит с/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Продолжить' })).not.toBeInTheDocument();
    act(() => useStore.getState().upsertRunner({ ...useStore.getState().runners[0]!, online: true, managed: machineView({ phase: 'running' }) }));
    await vi.waitFor(() => expect(screen.queryByText('Машина «Корпоративные машины» просыпается…')).not.toBeInTheDocument());
  });

  it('the machine failed to wake: the reason and «Повторить» resumes once more', async () => {
    const s = session({ runnerId: MANAGED_ID, status: 'sleeping', processAlive: false });
    const calls = mockFetch({ 'POST /api/sessions/': () => ({ status: 202, body: { session: s, status: 'waking' } }) });
    show(s);
    await userEvent.type(screen.getByRole('textbox', { name: 'Сообщение' }), 'ещё{Enter}');
    await screen.findByText('Машина «Корпоративные машины» просыпается…');
    act(() => useStore.getState().upsertRunner({ ...useStore.getState().runners[0]!, managed: machineView({ phase: 'failed', failure: 'машина не подключилась за 180 с' }) }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Машина «Корпоративные машины» не запустилась. машина не подключилась за 180 с');
    expect(within(alert).getByRole('button', { name: 'Повторить' })).toHaveClass('primary');
    // re-review N1, N7, N12: who can help, no «Продолжить» beside it, the head agrees with the banner
    expect(alert).toHaveTextContent('Если сбой повторяется, обратитесь к администратору.');
    expect(screen.queryByRole('button', { name: 'Продолжить' })).not.toBeInTheDocument();
    expect(document.querySelector('.head-controls .pill')).toHaveTextContent('машина не запустилась');
    await userEvent.click(within(alert).getByRole('button', { name: 'Повторить' }));
    await vi.waitFor(() => expect(calls.some(c => c.url.endsWith('/wake'))).toBe(true));
  });

  it('the notes of the hub about the machine read in the language of the interface', () => {
    const s = session({ runnerId: MANAGED_ID, status: 'sleeping' });
    show(
      s,
      [managedRunner({ phase: 'asleep' })],
      [
        note('n1', 'hub.managed.noteHubRestart', 'The machine was starting while the hub restarted — send the message again'),
        note('n2', 'hub.managed.noteWaking', 'Waking up the machine'),
        note('n3', 'hub.managed.noteStoppedOutside', 'The machine stopped outside the hub'),
        note('n4', 'hub.managed.noteCloning', 'Cloning x', { remote: 'https://gitlab.example.com/team/app.git' }),
        note('n5', 'hub.managed.noteCloneFailed', 'The repository was not cloned: x', { reason: 'Authentication failed' }),
        note('n6', 'hub.managed.machineFailed', 'The machine did not start: x', { reason: 'quota exceeded' }),
      ],
    );
    expect(screen.getByText('Машина запускалась во время перезапуска хаба — отправьте сообщение ещё раз')).toBeInTheDocument();
    expect(screen.getByText('Машина просыпается')).toBeInTheDocument();
    expect(screen.getByText('Машина остановилась вне хаба')).toBeInTheDocument();
    expect(screen.getByText('Клонируется https://gitlab.example.com/team/app.git')).toBeInTheDocument();
    expect(screen.getByText('Репозиторий не склонирован: Authentication failed')).toBeInTheDocument();
    expect(screen.getByText('Машина не запустилась: quota exceeded')).toBeInTheDocument();
  });

  it('«⋯» → «Терминал в папке сессии» opens the terminal tab of the machine in the folder of the session', async () => {
    const s = session({ runnerId: MANAGED_ID, status: 'waiting', processAlive: true, cwd: '/home/agent/app' });
    mockFetch({});
    show(s, [managedRunner({ phase: 'running', terminal: true })]);
    await userEvent.click(screen.getByRole('button', { name: 'Меню сессии' }));
    await userEvent.click(within(screen.getByRole('menu', { name: 'Меню сессии' })).getByRole('menuitem', { name: 'Терминал в папке сессии' }));
    expect(allTabs(useStore.getState().ws)).toContain(`term:${MANAGED_ID}:/home/agent/app`);
  });

  it('a new session without a folder yet: the head says «домашняя папка», never «undefined» (UI review 1, B1)', () => {
    const s = session({ runnerId: MANAGED_ID, status: 'working', processAlive: true, cwd: null });
    mockFetch({});
    show(s, [managedRunner({ phase: 'running' })]);
    const head = document.querySelector<HTMLElement>('.chat-head .sub')!;
    expect(head).toHaveTextContent('Корпоративные машины · домашняя папка');
    expect(head.textContent).not.toMatch(/undefined|null|NaN|\[object/);
  });

  it('an ordinary machine and an agent without the terminal: no «Терминал в папке сессии»', async () => {
    mockFetch({});
    const s = session({ runnerId: 'x1', status: 'waiting', processAlive: true, cwd: '/home/u/app' });
    show(s, [runner({ id: 'x1' })]);
    await userEvent.click(screen.getByRole('button', { name: 'Меню сессии' }));
    expect(within(screen.getByRole('menu', { name: 'Меню сессии' })).queryByRole('menuitem', { name: 'Терминал в папке сессии' })).not.toBeInTheDocument();
  });
});

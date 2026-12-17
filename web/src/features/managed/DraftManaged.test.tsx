// The draft on a managed machine (change compute-providers, task 10.2; Requirement «Создание машины при первой сессии», «Подписки на управляемой
// машине», «Клон репозитория проекта при первой сессии»): 202 machine_starting → «Машина запускается» → `managed.machine` running → «Машина подключилась»
// and the launch once more; a failure → the banner with «Повторить», the text kept.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useStore } from '../../store';
import { PROTOCOL_VERSION, expectedProviders, type ManagedMachineView, type UserProjectView } from '../../api/types';
import { mockFetch, providerRecord, resetStore, session } from '../../test/factories';
import { isDraftTab } from '../layout/layout';
import { handleServerMessage, openDraft } from '../workspace/actions';
import { DraftView } from '../newSession/DraftView';
import { SUB_C, subsResponse, subView } from '../subscriptions/fixtures';
import { machineView, managedRunner, MANAGED_ID } from './fixtures';

const APP = '0f0e0d0c-0b0a-4908-8706-050403020100';
const DIR = [{ id: APP, kind: 'project', title: 'App', path: '', areaPath: null, colorKey: 'personal', archived: false }];
const CATALOG: UserProjectView[] = [
  { id: APP, name: 'App', description: '', remote: 'https://gitlab.example.com/team/app.git', archived: false, lastEventAt: null, folder: null, colorKey: 'personal' },
];

function Host() {
  const ws = useStore(s => s.ws);
  const sid = ws.panes[ws.focus]?.active;
  return sid && isDraftTab(sid) ? <DraftView draftId={sid} paneId={ws.focus} /> : <div data-testid="tab">{sid}</div>;
}

function show(r = managedRunner({ phase: 'absent' })) {
  useStore.setState({ runners: [r], models: [{ value: 'opus', displayName: 'Opus 5.5' }], subs: subsResponse() });
  render(<Host />);
  act(() => openDraft(MANAGED_ID));
}

const field = () => screen.getByLabelText('Первое сообщение');
const posts = (calls: ReturnType<typeof mockFetch>) => calls.filter(c => c.url === '/api/sessions' && c.method === 'POST');

describe('draft on a managed machine', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('first session: «Машина запускается», then «Машина подключилась» and the launch is repeated with the same text', async () => {
    let n = 0;
    const calls = mockFetch({
      'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
      'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
      'POST /api/sessions': () =>
        ++n === 1 ? { status: 202, body: { error: 'machine_starting', message: 'Машина запускается' } } : { status: 201, body: session({ id: 'new-1', runnerId: MANAGED_ID }) },
    });
    show();
    expect(screen.getByRole('button', { name: 'Машина: Корпоративные машины' })).toBeInTheDocument();
    await userEvent.type(field(), 'Привет');
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }));
    expect(await screen.findByText('Машина «Корпоративные машины» запускается… Обычно 1–2 минуты.')).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(1);
    expect(field()).toHaveValue('Привет');
    // the machine is starting: no second launch yet
    act(() => handleServerMessage({ type: 'managed.machine', runnerId: MANAGED_ID, machine: machineView({ phase: 'starting' }) }));
    expect(posts(calls)).toHaveLength(1);
    // the agent connected: runner.status online + managed.machine running
    act(() => {
      useStore.getState().upsertRunner({ ...useStore.getState().runners[0]!, online: true, managed: machineView({ phase: 'running' }) });
    });
    await vi.waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls)[1]!.body).toMatchObject({ runnerId: MANAGED_ID, prompt: 'Привет' });
    await vi.waitFor(() => expect(screen.getByTestId('tab')).toHaveTextContent('new-1'));
  });

  it('the machine failed to start: the banner with the reason and «Повторить», the text kept', async () => {
    mockFetch({
      'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
      'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
      'POST /api/sessions': () => ({ status: 202, body: { error: 'machine_starting' } }),
    });
    show();
    await userEvent.type(field(), 'Привет');
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }));
    await screen.findByText('Машина «Корпоративные машины» запускается… Обычно 1–2 минуты.');
    act(() => handleServerMessage({ type: 'managed.machine', runnerId: MANAGED_ID, machine: machineView({ phase: 'failed', failure: 'машина не подключилась за 180 с' }) }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Сбой: машина не подключилась за 180 с');
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeEnabled();
    expect(screen.getByRole('button', { name: /^Машина:/ })).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveValue('Привет');
  });

  it('a pool that is off: 409 pool_unavailable lights the machine chip with the reason', async () => {
    mockFetch({
      'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
      'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
      'POST /api/sessions': () => ({ status: 409, body: { error: 'pool_unavailable', message: 'Площадка недоступна: проверка не прошла' } }),
    });
    show();
    await userEvent.type(field(), 'Привет');
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Площадка недоступна: проверка не прошла');
    expect(screen.getByRole('button', { name: /^Машина:/ })).toHaveAttribute('aria-invalid', 'true');
  });

  it('the clone of the project: «Клонируется <remote>» while the launch takes long; 502 workspace_prepare_failed — the project chip and «Повторить»', async () => {
    let release: (v: { status: number; body: unknown }) => void = () => undefined;
    mockFetch({
      'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
      'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
      '/api/projects': () => ({ status: 200, body: DIR }),
    });
    const fetchMock = vi.mocked(globalThis.fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url) === '/api/sessions' && init?.method === 'POST') {
        const r = await new Promise<{ status: number; body: unknown }>(res => (release = res));
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
      }
      return base(url, init);
    });
    show(managedRunner({ phase: 'running' }));
    await vi.waitFor(() => expect(useStore.getState().runners).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: /^Проект:/ }));
    await userEvent.click(await screen.findByRole('option', { name: /App/ }));
    await userEvent.type(field(), 'Привет');
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }));
    expect(await screen.findByText('Клонируется https://gitlab.example.com/team/app.git…', {}, { timeout: 4000 })).toBeInTheDocument();
    act(() => release({ status: 502, body: { error: 'workspace_prepare_failed', message: 'Не удалось склонировать: доступ запрещён' } }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось склонировать: доступ запрещён');
    expect(screen.getByRole('button', { name: /^Проект:/ })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });

  it('no subscription of the provider and no sign-in of the machine: «Добавьте подписку …», no launch', async () => {
    const calls = mockFetch({
      'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
      'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
    });
    const r = { ...managedRunner({ phase: 'running' }), providerRegistry: [providerRecord('claude', { login: 'missing', capabilities: { subscriptions: true } })] };
    useStore.setState({ runners: [r], models: [{ value: 'opus', displayName: 'Opus 5.5' }], subs: subsResponse({ subscriptions: [] }) });
    render(<Host />);
    act(() => openDraft(MANAGED_ID));
    expect(screen.getByRole('note')).toHaveTextContent('Добавьте подписку Claude в «Подписки»');
    await userEvent.type(field(), 'Привет');
    await userEvent.click(screen.getByRole('button', { name: 'Запустить' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Добавьте подписку Claude в «Подписки»');
    expect(posts(calls)).toHaveLength(0);
  });

  // managed-open-access, spec managed-pool-access «Подсказка подписки площадки»
  it('the hint of the pool for a user without a subscription stands beside «Открыть «Подписки»»; without a hint only the general text', async () => {
    mockFetch({
      'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
      'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
    });
    const registry = [providerRecord('claude', { login: 'missing', capabilities: { subscriptions: true } })];
    const hinted = { ...managedRunner({ phase: 'running', subscriptionHint: 'Подписки выдаёт отдел ИТ' }), providerRegistry: registry };
    useStore.setState({ runners: [hinted], models: [{ value: 'opus', displayName: 'Opus 5.5' }], subs: subsResponse({ subscriptions: [] }) });
    render(<Host />);
    act(() => openDraft(MANAGED_ID));
    expect(screen.getByRole('note')).toHaveTextContent('Добавьте подписку Claude в «Подписки»');
    expect(screen.getByRole('note')).toHaveTextContent('Подписки выдаёт отдел ИТ');
    expect(screen.getByRole('button', { name: 'Открыть «Подписки»' })).toBeInTheDocument();
  });

  it('no hint on the pool: the note has the general text only', async () => {
    mockFetch({
      'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
      'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
    });
    const registry = [providerRecord('claude', { login: 'missing', capabilities: { subscriptions: true } })];
    useStore.setState({
      runners: [{ ...managedRunner({ phase: 'running' }), providerRegistry: registry }],
      models: [{ value: 'opus', displayName: 'Opus 5.5' }],
      subs: subsResponse({ subscriptions: [] }),
    });
    render(<Host />);
    act(() => openDraft(MANAGED_ID));
    expect(screen.getByRole('note').textContent).toBe('Добавьте подписку Claude в «Подписки» Открыть «Подписки»');
  });

  // managed-machines-polish 8.2 (D5): a managed machine is never «outdated» — absent (the hub gives the providers of its build) and asleep (the last report)
  describe.each([
    ['absent', { providerRegistry: expectedProviders(PROTOCOL_VERSION), protocolVersion: null }],
    // an old report without the capability: an ordinary machine would be «outdated», a managed one is not
    ['asleep', { providerRegistry: [providerRecord('claude', { capabilities: {} }), providerRecord('codex', { capabilities: {} })], protocolVersion: '1.27' }],
  ] as const)('the draft on a managed machine in phase %s', (phase, over) => {
    const subs = () =>
      subsResponse({
        subscriptions: [subView(), subView({ id: SUB_C, name: 'Codex рабочая', provider: 'codex', tokenHint: 'e5f6' })],
        byProvider: { claude: { lastChoiceId: null, defaultId: null }, codex: { lastChoiceId: null, defaultId: SUB_C } },
      });
    const showOn = () => {
      mockFetch({
        'GET /api/catalog/projects': () => ({ status: 200, body: CATALOG }),
        'GET /api/preferences/launch': () => ({ status: 200, body: { runnerId: null, provider: null } }),
      });
      const r = managedRunner({ phase: phase as ManagedMachineView['phase'] }, { ...over, providerRegistry: [...over.providerRegistry] });
      useStore.setState({ runners: [r], models: [{ value: 'opus', displayName: 'Opus 5.5' }], subs: subs() });
      render(<Host />);
      act(() => openDraft(MANAGED_ID));
    };

    it('Claude and Codex: the field «Подписка», no «агент устарел»', async () => {
      showOn();
      expect(screen.getByRole('button', { name: /^Подписка/ })).toBeInTheDocument();
      expect(screen.queryByText(/устарел/)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
      await userEvent.click(screen.getByRole('menuitemradio', { name: /Codex/ }));
      expect(screen.getByRole('button', { name: /^Подписка/ })).toHaveTextContent('Codex рабочая');
      expect(screen.queryByText(/устарел/)).not.toBeInTheDocument();
    });
  });
});

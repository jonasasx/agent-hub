// Component tests of «Настройки → Машины» (change `multi-user`, spec runner-enrollment «Экран «Машины»»).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RunnerView } from '../../api/types';
import { useStore } from '../../store';
import { mcpImportPreview, mockFetch, providerRecord, resetStore, runner, withRegistry } from '../../test/factories';
import { MachinesPage } from './MachinesPage';
import { SUB_C, subView, subsResponse } from '../subscriptions/fixtures';

const machines = (): RunnerView[] => [
  runner({ id: 'x1', name: 'X1', state: 'active', claudeLogin: 'ok', agentVersion: '0.3.0', outdated: false }),
  runner({ id: 'hp', name: 'HP', os: 'Ubuntu 24.04', online: false, lastSeenAt: '2026-10-25T06:41:00Z', state: 'active', claudeLogin: 'missing', agentVersion: '0.2.0', outdated: true }),
  runner({ id: 'mac', name: 'MacBook', os: 'macOS 15.1', state: 'active', claudeLogin: 'ok', protectedDirsOk: false, update: { version: '0.3.0', status: 'failed', error: 'sha_mismatch', at: '' } }),
  runner({ id: 'r-new', name: 'Моя машина', os: null, online: false, lastSeenAt: null, state: 'pending' }),
  runner({ id: 'old', name: 'Старый', os: 'Ubuntu 24.04', online: false, state: 'disabled' }),
];

const card = (name: string) => screen.getByRole('listitem', { name });

describe('MachinesPage', () => {
  beforeEach(() => {
    resetStore();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists the machines with status, version, Claude login and warnings', async () => {
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }) });
    render(<MachinesPage />);
    expect(screen.getByRole('status')).toHaveTextContent('Загрузка');
    await screen.findByRole('listitem', { name: 'X1' });
    expect(within(card('X1')).getByText('в сети')).toBeInTheDocument();
    expect(within(card('X1')).getByText('вход есть')).toBeInTheDocument();
    expect(within(card('HP')).getByText(/не в сети с/)).toBeInTheDocument();
    expect(within(card('HP')).getByText('устарела')).toBeInTheDocument();
    // scenario «Нет входа в Claude»: the plaque with the command
    expect(within(card('HP')).getByText('нет входа')).toBeInTheDocument();
    expect(within(card('HP')).getByText('~/.agent-hub/bin/agent-hub login')).toBeInTheDocument();
    expect(within(card('MacBook')).getByText('Нет доступа к защищённым папкам macOS.')).toBeInTheDocument();
    expect(within(card('MacBook')).getByText('обновление не удалось')).toBeInTheDocument();
    expect(within(card('Моя машина')).getByText('ожидает подключения')).toBeInTheDocument();
    expect(within(card('Моя машина')).getByRole('button', { name: 'Показать команду' })).toBeInTheDocument();
    expect(within(card('Старый')).getByText('отключена')).toBeInTheDocument();
    expect(within(card('Старый')).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText('Отключённые')).toBeInTheDocument();
  });

  // change machine-login-subscriptions: «"Машины" при активных подписках»
  it('a machine without the Claude login: the softer plaque while a Claude subscription is active', async () => {
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }) });
    useStore.setState({ subs: subsResponse() });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'HP' });
    expect(within(card('HP')).getByText('нет входа (сессии под подпиской работают)')).toBeInTheDocument();
    expect(within(card('HP')).getByText(/Сессии под подпиской работают, вход нужен только сессиям без подписки/)).toBeInTheDocument();
    expect(within(card('HP')).getByText('~/.agent-hub/bin/agent-hub login')).toBeInTheDocument();
  });

  it.each([
    ['retired', () => subsResponse({ subscriptions: [subView({ retired: true })] })],
    ['Codex only', () => subsResponse({ subscriptions: [subView({ id: SUB_C, provider: 'codex' })] })],
    ['tokens not kept', () => subsResponse({ enabled: false })],
  ])('the plaque stays as before with no active Claude subscription (%s)', async (_name, subs) => {
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }) });
    useStore.setState({ subs: subs() });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'HP' });
    expect(within(card('HP')).getByText('нет входа')).toBeInTheDocument();
    expect(within(card('HP')).getByText(/Сессии на этой машине не запустятся/)).toBeInTheDocument();
  });

  // Change qwen-provider: the status of the endpoint, no sign-in buttons
  it('a machine with Qwen shows the endpoint status without buttons of sign-in', async () => {
    mockFetch({
      'GET /api/runners': () => ({
        status: 200,
        body: {
          runners: [
            runner({ id: 'gpu', name: 'GPU', state: 'active', providers: [{ id: 'qwen', version: '0.27.4', login: 'ok' }] }),
            runner({ id: 'bad', name: 'Bad', state: 'active', providers: [{ id: 'qwen', version: '0.27.4', login: 'rejected' }] }),
          ],
          agentVersion: null,
        },
      }),
    });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'GPU' });
    expect(within(card('GPU')).getByText('эндпоинт доступен')).toBeInTheDocument();
    expect(within(card('GPU')).queryByRole('button', { name: /Войти/ })).not.toBeInTheDocument();
    // the note is under the badge in any state; the red state is short and says what to do
    expect(within(card('GPU')).getByText('Вход не нужен — адрес и ключ заданы в agent.env машины')).toBeInTheDocument();
    expect(within(card('Bad')).getByText('эндпоинт недоступен')).toBeInTheDocument();
    expect(within(card('Bad')).getByText(/проверьте agent\.env/)).toBeInTheDocument();
  });

  // provider-unification 4.4: every provider of the registry is one row of one kind, the state and the actions follow the kind of the sign-in
  it('providerRegistry: a row per provider with the mark, the version and the state by the kind of the sign-in', async () => {
    const all = withRegistry(runner({ id: 'all', name: 'Все', state: 'active', protocolVersion: '1.23' }), [
      providerRecord('claude', { version: '2.1.296', login: 'ok' }),
      providerRecord('codex', { version: '0.166.0', login: 'ok', account: { email: 'ivan@example.com', plan: 'pro' } }),
      providerRecord('qwen', { version: '0.27.4', login: 'ok' }),
    ]);
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: [all], agentVersion: null } }) });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'Все' });
    const rows = [...card('Все').querySelectorAll<HTMLElement>('.prov-row')];
    expect(rows.map(r => r.dataset.provider)).toEqual(['claude', 'codex', 'qwen']);
    // the same slots in every row: the label, the version, the state
    for (const row of rows) expect([...row.querySelectorAll('dt, .mc-ver, .mc-state')]).toHaveLength(3);
    // the same shape of every row: the mark and the label, the version, the state
    for (const [row, label, version] of [
      [rows[0]!, 'Claude', '2.1.296'],
      [rows[1]!, 'Codex', '0.166.0'],
      [rows[2]!, 'Qwen', '0.27.4'],
    ] as const) {
      expect(row.querySelector('dt svg, dt img')).not.toBeNull();
      expect(row.querySelector('dt')).toHaveTextContent(label);
      expect(row.querySelector('.mc-ver .num')).toHaveTextContent(version);
      expect(row.querySelector('.tag.ok')).not.toBeNull();
    }
    // machine-login: the state only; device-code: the account and the way to the subscriptions; endpoint: the reachability and its hint
    expect(within(rows[0]!).getByText('вход есть')).toBeInTheDocument();
    expect(within(rows[0]!).queryByRole('button')).not.toBeInTheDocument();
    expect(within(rows[1]!).getByText('ivan@example.com · pro')).toBeInTheDocument();
    // one link, not a hint and a second button
    expect(within(rows[1]!).getAllByRole('button')).toHaveLength(1);
    expect(within(rows[1]!).getByRole('button', { name: 'Войти в «Подписки»' })).toHaveClass('mc-link');
    expect(within(rows[2]!).getByText('эндпоинт доступен')).toBeInTheDocument();
    expect(within(rows[2]!).getByText(/Вход не нужен — адрес и ключ заданы в agent.env/)).toBeInTheDocument();
  });

  it('providerRegistry: a provider the machine does not report is a row too, «нет на машине» in the slot of the state; an unknown state is a dash', async () => {
    const only = withRegistry(runner({ id: 'one', name: 'Одна', state: 'active' }), [providerRecord('codex', { login: 'unknown', version: null })]);
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: [only], agentVersion: null } }) });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'Одна' });
    const rows = [...card('Одна').querySelectorAll<HTMLElement>('.prov-row')];
    expect(rows.map(r => r.dataset.provider)).toEqual(['claude', 'codex', 'qwen']);
    // not reported: the same slots, muted words of the form's menu (one key)
    expect(rows[2]!.querySelector('.mc-state .tag.mute')).toHaveTextContent('нет на машине — обновите агента');
    // a state the machine did not report or check: the badge says so, never a dash
    expect(rows[0]!.querySelector('.mc-state .tag')).toHaveTextContent('вход не проверен');
    expect(rows[1]!.querySelector('.tag.ok')).toBeNull();
    expect(rows[1]!.querySelector('.mc-state .tag')).toHaveTextContent('вход не проверен');
  });

  it('Codex (device-code): the badge is «вход есть», «нет входа» or «вход не проверен» — every row has one', async () => {
    const m = (id: string, login: 'ok' | 'missing' | 'unknown') => withRegistry(runner({ id, name: id, state: 'active' }), [providerRecord('codex', { login })]);
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: [m('okm', 'ok'), m('nom', 'missing'), m('unm', 'unknown')], agentVersion: null } }) });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'okm' });
    const badge = (name: string) => card(name).querySelector('.prov-row[data-provider="codex"] .mc-state .tag')!;
    expect(badge('okm')).toHaveTextContent('вход есть');
    expect(badge('nom')).toHaveTextContent('нет входа');
    expect(badge('unm')).toHaveTextContent('вход не проверен');
  });

  // review F3 (L6): the same wording and colour for every kind of sign-in once a subscription of the registry carries the sessions
  it('Codex (device-code) not signed in: the softer badge and the explanation while a Codex subscription is active, the plain one without', async () => {
    const m = withRegistry(runner({ id: 'm', name: 'М', state: 'active' }), [providerRecord('codex', { login: 'missing' })]);
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: [m], agentVersion: null } }) });
    useStore.setState({ subs: subsResponse({ subscriptions: [subView({ id: SUB_C, provider: 'codex' })] }) });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'М' });
    const badge = () => card('М').querySelector('.prov-row[data-provider="codex"] .mc-state .tag')!;
    expect(badge()).toHaveTextContent('нет входа (сессии под подпиской работают)');
    expect(badge()).toHaveClass('warn');
    act(() => useStore.setState({ subs: subsResponse({ subscriptions: [] }) }));
    expect(badge()).toHaveTextContent(/^нет входа$/);
    expect(badge()).toHaveClass('bad');
  });

  // review F3 (M4): the label of a provider row is its visible name, the mark has none of its own
  it('a provider row: the mark is decorative', async () => {
    const m = withRegistry(runner({ id: 'm', name: 'М', state: 'active' }), [providerRecord('codex')]);
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: [m], agentVersion: null } }) });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'М' });
    const row = card('М').querySelector('.prov-row[data-provider="codex"] dt')!;
    expect(row).toHaveTextContent('Codex');
    expect(within(row as HTMLElement).queryAllByRole('img')).toHaveLength(0);
  });

  it('only a provider with the machine login that is not signed in gets the plaque with the command; the others never do', async () => {
    const m = withRegistry(runner({ id: 'm', name: 'М', state: 'active', os: 'Ubuntu 24.04' }), [
      providerRecord('claude', { login: 'rejected' }),
      providerRecord('codex', { login: 'missing' }),
      providerRecord('qwen', { login: 'rejected' }),
    ]);
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: [m], agentVersion: null } }) });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'М' });
    expect(within(card('М')).getAllByText('~/.agent-hub/bin/agent-hub login')).toHaveLength(1);
    expect(within(card('М')).getByText('Нет входа в Claude.')).toBeInTheDocument();
  });

  // Requirement (runner-enrollment): Запуск под root
  it('a machine whose agent runs as root shows the bypassPermissions warning; others do not', async () => {
    mockFetch({
      'GET /api/runners': () => ({
        status: 200,
        body: {
          runners: [runner({ id: 'c', name: 'Контейнер', os: 'Ubuntu 24.04', state: 'active', runsAsRoot: true }), runner({ id: 'x1', name: 'X1', state: 'active', runsAsRoot: false })],
          agentVersion: null,
        },
      }),
    });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'Контейнер' });
    expect(within(card('Контейнер')).getByText('Работает под root — режим bypassPermissions недоступен.')).toBeInTheDocument();
    expect(within(card('X1')).queryByText(/Работает под root/)).not.toBeInTheDocument();
  });

  it('empty list and a load error with «Повторить»', async () => {
    let fail = true;
    mockFetch({ 'GET /api/runners': () => (fail ? { status: 500, body: {} } : { status: 200, body: { runners: [], agentVersion: null } }) });
    const user = userEvent.setup();
    render(<MachinesPage />);
    expect(await screen.findByText(/Список машин не загружен/)).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Машин пока нет. Нажмите «Добавить машину».')).toBeInTheDocument();
  });

  it('«Переименовать»: saved name, and «уже есть» for a taken one', async () => {
    let taken = true;
    const calls = mockFetch({
      'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }),
      'PATCH /api/runners/x1': () => (taken ? { status: 409, body: { error: 'name_taken' } } : { status: 200, body: runner({ id: 'x1', name: 'Рабочий', state: 'active' }) }),
    });
    const user = userEvent.setup();
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'X1' });
    await user.click(within(card('X1')).getByRole('button', { name: 'Переименовать' }));
    const input = screen.getByLabelText('Новое имя для X1');
    await user.clear(input);
    await user.type(input, 'HP');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Машина с таким именем уже есть')).toBeInTheDocument();
    taken = false;
    await user.clear(input);
    await user.type(input, 'Рабочий');
    await user.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByRole('heading', { name: 'Рабочий' })).toBeInTheDocument();
    expect(calls.filter(c => c.method === 'PATCH').at(-1)?.body).toEqual({ name: 'Рабочий' });
  });

  it('scenario «Отключение машины»: confirm → the uninstall command, the card stays', async () => {
    const calls = mockFetch({
      'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }),
      'POST /api/runners/x1/disable': () => ({
        status: 200,
        body: {
          ...runner({ id: 'x1', name: 'X1', online: false, state: 'disabled' }),
          hostname: 'x1',
          createdAt: '',
          enroll: null,
          uninstallCommand: { unix: '~/.agent-hub/uninstall.sh', windows: 'Uninstall-AgentHub' },
        },
      }),
    });
    const user = userEvent.setup();
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'X1' });
    await user.click(within(card('X1')).getByRole('button', { name: 'Отключить' }));
    expect(screen.getByRole('alertdialog', { name: 'Отключить X1?' })).toBeInTheDocument();
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Отключить' }));
    // X1 runs Windows: the PowerShell command
    expect(await screen.findByText('Uninstall-AgentHub')).toBeInTheDocument();
    expect(within(card('X1')).getByText('отключена')).toBeInTheDocument();
    expect(calls.some(c => c.url === '/api/runners/x1/disable')).toBe(true);
  });

  it('Esc closes the confirmation «Отключить» without disabling (focus is on «Отмена»)', async () => {
    const calls = mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }) });
    const user = userEvent.setup();
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'X1' });
    await user.click(within(card('X1')).getByRole('button', { name: 'Отключить' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Отключить X1?' });
    expect(within(dialog).getByRole('button', { name: 'Отмена' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(within(card('X1')).getByRole('button', { name: 'Отключить' })).toBeInTheDocument();
    expect(calls.some(c => c.url === '/api/runners/x1/disable')).toBe(false);
  });

  it('«Переподключить» and «Добавить машину» open the enrollment window', async () => {
    mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }) });
    const user = userEvent.setup();
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'HP' });
    await user.click(within(card('HP')).getByRole('button', { name: 'Переподключить' }));
    expect(useStore.getState().modal).toEqual({ type: 'enroll', runnerId: 'hp' });
    await user.click(screen.getByRole('button', { name: 'Добавить машину' }));
    expect(useStore.getState().modal).toEqual({ type: 'enroll' });
  });

  // change client-versions: spec «Версии агентов на экране «Машины»», design D8
  it('«Список машин»: «Актуальная версия агента 0.3.0» over the list, the agent and protocol in each card', async () => {
    mockFetch({
      'GET /api/runners': () => ({
        status: 200,
        body: {
          runners: [
            runner({ id: 'x1', name: 'X1', state: 'active', agentVersion: '0.3.0', protocolVersion: '1.6' }),
            runner({ id: 'hp', name: 'HP', state: 'active', agentVersion: '0.1.2', protocolVersion: '1.5', outdated: true }),
          ],
          agentVersion: '0.3.0',
        },
      }),
    });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'X1' });
    expect(screen.getByText(/Актуальная версия агента/)).toHaveTextContent('Актуальная версия агента 0.3.0');
    expect(card('X1').querySelector('.mc-ver')).toHaveTextContent('0.3.0 · протокол 1.6');
    expect(card('HP').querySelector('.mc-ver')).toHaveTextContent('0.1.2 · протокол 1.5');
    expect(within(card('HP')).getByText('устарела')).toBeInTheDocument();
  });

  it('«Сборки агента нет»: no line of the current version, no «устарела»', async () => {
    mockFetch({
      'GET /api/runners': () => ({
        status: 200,
        body: { runners: [runner({ id: 'x1', name: 'X1', state: 'active', agentVersion: '0.1.2', protocolVersion: '1.5', outdated: false })], agentVersion: null },
      }),
    });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'X1' });
    expect(screen.queryByText(/Актуальная версия агента/)).not.toBeInTheDocument();
    expect(within(card('X1')).queryByText('устарела')).not.toBeInTheDocument();
  });

  // Requirement (machine-mcp-onboarding): Повторный импорт со страницы машины
  it('the MCP block: auto-import state, skipped servers, «Импортировать MCP» only for an agent with mcp.import.v2', async () => {
    const agent = (machineId: string, over: object = {}) => ({
      machineId,
      machineName: machineId,
      online: true,
      protocolVersion: '1.17',
      capabilities: ['mcp.import.v2'],
      registryEnabled: true,
      ...over,
    });
    mockFetch({
      'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }),
      'GET /api/mcp/registry/status': () => ({
        status: 200,
        body: {
          revision: 1,
          agents: [agent('x1', { importState: 'done', importReport: { imported: ['a'], skipped: ['plugin:x', 'dup'] } }), agent('mac', { capabilities: [], importState: 'auto-pending' })],
          gateways: [],
          oauth: [],
        },
      }),
      'POST /api/mcp/registry/import/preview': () => ({ status: 200, body: mcpImportPreview({ machineId: 'x1' }) }),
    });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'X1' });
    const x1 = await within(card('X1')).findByTestId('machine-mcp');
    expect(within(x1).getByText('из реестра')).toBeInTheDocument();
    expect(within(x1).getByText('Не импортированы автоматически (2): plugin:x, dup')).toBeInTheDocument();
    const mac = within(card('MacBook')).getByTestId('machine-mcp');
    expect(within(mac).getByText('ждёт импорта')).toBeInTheDocument();
    expect(within(mac).getByRole('button', { name: 'Импортировать MCP' })).toBeDisabled();
    expect(within(mac).getByText('Обновите агента, чтобы импортировать MCP.')).toBeInTheDocument();
    await userEvent.click(within(x1).getByRole('button', { name: 'Импортировать MCP' }));
    expect(await screen.findByText('Импорт MCP с машины X1')).toBeInTheDocument();
    expect(await screen.findByText('В настройках Claude Code и Codex на этой машине MCP-серверов нет.')).toBeInTheDocument();
  });

  it('mcp-gateway-session-limits: the owner saves 8, a value out of bounds is refused, an old agent gets disabled fields', async () => {
    const agent = (machineId: string, capabilities: string[]) => ({ machineId, machineName: machineId, online: true, protocolVersion: '1.13', capabilities, registryEnabled: true });
    const defaults = { maxPerServerSessions: 4, maxProcesses: 8, idleMs: 60_000 };
    const calls = mockFetch({
      'GET /api/runners': () => ({ status: 200, body: { runners: machines(), agentVersion: '0.3.0' } }),
      'GET /api/mcp/registry/status': () => ({
        status: 200,
        body: { revision: 1, agents: [agent('x1', ['mcp.gateway.limits']), agent('mac', [])], gateways: [], oauth: [] },
      }),
      'GET /api/mcp/registry/machines/x1/gateway-limits': () => ({ status: 200, body: { machineId: 'x1', limits: {}, defaults, supported: true } }),
      'GET /api/mcp/registry/machines/mac/gateway-limits': () => ({ status: 200, body: { machineId: 'mac', limits: {}, defaults, supported: false } }),
      'PUT /api/mcp/registry/machines/x1/gateway-limits': () => ({
        status: 200,
        body: { machineId: 'x1', limits: { maxPerServerSessions: 8 }, defaults, supported: true },
      }),
    });
    render(<MachinesPage />);
    await screen.findByRole('listitem', { name: 'X1' });
    const x1 = await within(card('X1')).findByTestId('machine-gateway-limits');
    const perServer = within(x1).getByLabelText('Процессов одного сервера «На сессию»');
    expect(perServer).toHaveAttribute('placeholder', '4');
    expect(within(x1).getByLabelText('Остановить простаивающий процесс через, с')).toHaveAttribute('placeholder', '60');

    await userEvent.type(within(x1).getByLabelText('Процессов MCP на машине'), '500');
    await userEvent.click(within(x1).getByRole('button', { name: 'Сохранить лимиты' }));
    expect(within(x1).getByRole('alert')).toHaveTextContent('Введите целое число от 1 до 64');
    expect(calls.some(c => c.method === 'PUT')).toBe(false);

    await userEvent.clear(within(x1).getByLabelText('Процессов MCP на машине'));
    await userEvent.type(perServer, '8');
    await userEvent.click(within(x1).getByRole('button', { name: 'Сохранить лимиты' }));
    await waitFor(() => expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ maxPerServerSessions: 8, maxProcesses: null, idleMs: null }));
    await waitFor(() => expect(perServer).toHaveValue(8));
    expect(within(x1).queryByRole('alert')).not.toBeInTheDocument();

    const mac = await within(card('MacBook')).findByTestId('machine-gateway-limits');
    expect(within(mac).getByLabelText('Процессов одного сервера «На сессию»')).toBeDisabled();
    expect(within(mac).getByRole('button', { name: 'Сохранить лимиты' })).toBeDisabled();
    expect(within(mac).getByText('Обновите агента, чтобы менять лимиты')).toBeInTheDocument();
  });
});

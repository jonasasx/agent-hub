/** Spec mcp-page: the summary, the table with the state per machine, the filters, the selection and the empty registry. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { McpPage } from './McpPage';
import { mockFetch, runner } from '../../test/factories';
import { useStore } from '../../store';

const X1 = '11111111-1111-4111-8111-111111111111';
const HP = '22222222-2222-4222-8222-222222222222';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const server = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  enabled: true,
  transport: 'stdio',
  mode: 'machine-shared',
  command: 'node',
  machineScope: { allMachines: true, machineIds: [] },
  projectIds: [],
  revision: 1,
  secrets: [],
  ...extra,
});
const gateway = (serverId: string, machineId: string, status: string, error?: string) => ({
  serverId,
  machineId,
  status,
  error,
  observedAt: 1,
  ...(status === 'ready' ? { endpoint: 'http://127.0.0.1:4000/mcp' } : {}),
});
const reply = (body: unknown) => () => ({ status: 200, body });

function routes(servers: unknown[], gateways: unknown[] = []) {
  mockFetch({
    'GET /api/mcp/registry': reply({ revision: 3, servers, drafts: [] }),
    'GET /api/mcp/registry/status': reply({ revision: 3, agents: [], gateways, oauth: [] }),
    'GET /api/catalog/projects': reply([]),
  });
}

describe('the page «MCP»', () => {
  beforeEach(() => {
    useStore.setState({ runners: [runner({ id: X1, name: 'X1' }), runner({ id: HP, name: 'HP' })], settingsMcpServer: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    history.replaceState(null, '', '/');
  });

  it('Сводка: lists the servers that need the user and says «Всё работает» when none does', async () => {
    routes([server(A, 'alpha'), server(B, 'beta'), server(C, 'gamma')], [gateway(A, X1, 'needs-secret'), gateway(B, HP, 'failed', 'spawn ENOENT'), gateway(C, X1, 'ready')]);
    render(<McpPage />);
    const summary = await screen.findByRole('region', { name: 'Требует действия: 2' });
    const [alpha, beta] = within(summary).getAllByRole('listitem');
    expect(alpha).toHaveTextContent('alpha: нужен секрет');
    expect(beta).toHaveTextContent('beta: сервер упал');
    expect(beta).toHaveTextContent('на HP');
    expect(within(summary).queryByText(/gamma/)).not.toBeInTheDocument();
  });

  it('Сводка: nothing is wrong', async () => {
    routes([server(A, 'alpha')], [gateway(A, X1, 'ready')]);
    render(<McpPage />);
    expect(await screen.findByText('Всё работает')).toBeInTheDocument();
  });

  it('Таблица: the row shows the worst state and the state on every machine', async () => {
    routes([server(A, 'alpha')], [gateway(A, X1, 'ready'), gateway(A, HP, 'failed', 'boom')]);
    render(<McpPage />);
    const row = within(await screen.findByRole('list', { name: 'MCP-серверы' })).getByRole('button', { name: /alpha/ });
    expect(row).toHaveTextContent('Ошибка');
    expect(row).toHaveTextContent('X1: Готов');
    expect(row).toHaveTextContent('HP · Ошибка');
  });

  it('Машина не в сети is not a fault of the server', async () => {
    useStore.setState({ runners: [runner({ id: X1, name: 'X1' }), runner({ id: HP, name: 'HP', online: false })] });
    routes([server(A, 'alpha')], [gateway(A, X1, 'ready')]);
    render(<McpPage />);
    const row = within(await screen.findByRole('list', { name: 'MCP-серверы' })).getByRole('button', { name: /alpha/ });
    expect(row).toHaveTextContent('HP · Машина не в сети');
    expect(await screen.findByText('Всё работает')).toBeInTheDocument();
  });

  it('Фильтры: the state, the machine and the search combine; the empty result offers to reset them', async () => {
    routes([server(A, 'alpha'), server(B, 'beta')], [gateway(A, X1, 'failed', 'spawn ENOENT'), gateway(B, X1, 'ready'), gateway(B, HP, 'ready')]);
    render(<McpPage />);
    const list = await screen.findByRole('list', { name: 'MCP-серверы' });
    expect(within(list).getAllByRole('button')).toHaveLength(2);
    await userEvent.selectOptions(screen.getByLabelText('Состояние'), 'attention');
    expect(within(screen.getByRole('list', { name: 'MCP-серверы' })).getAllByRole('button')).toHaveLength(1);
    await userEvent.selectOptions(screen.getByLabelText('Машина'), HP);
    expect(await screen.findByText('Ничего не найдено')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Сбросить фильтры' }));
    expect(within(screen.getByRole('list', { name: 'MCP-серверы' })).getAllByRole('button')).toHaveLength(2);
    await userEvent.type(screen.getByRole('searchbox'), 'enoent');
    const rows = within(screen.getByRole('list', { name: 'MCP-серверы' })).getAllByRole('button');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('alpha');
  });

  it('Выбор строки: opens the card of the server and puts it into the address', async () => {
    routes([server(A, 'alpha'), server(B, 'beta')], [gateway(A, X1, 'ready')]);
    render(<McpPage />);
    await userEvent.click(within(await screen.findByRole('list', { name: 'MCP-серверы' })).getByRole('button', { name: /beta/ }));
    expect(await screen.findByRole('region', { name: 'beta' })).toBeInTheDocument();
    expect(useStore.getState().settingsMcpServer).toBe(B);
    expect(window.location.search).toBe(`?server=${B}`);
    expect(document.querySelectorAll('article.mcp-row')).toHaveLength(1);
  });

  it('Деталь: a failure met by many sessions is told once, with the cause, what to do and the way to the limits', async () => {
    const row = (sessionId: string) => ({
      ...gateway(A, HP, 'failed', 'MCP per-session process limit reached for this server (4 of 4)'),
      sessionId,
      reason: { kind: 'server-limit', limit: 4, inUse: 4 },
    });
    routes(
      [server(A, 'alpha')],
      Array.from({ length: 12 }, (_, i) => row(`s${i}`)),
    );
    useStore.setState({ settingsMcpServer: A });
    render(<McpPage />);
    const states = await screen.findByRole('region', { name: 'Состояние на машинах' });
    expect(within(states).getAllByText(/лимит/i).length).toBeGreaterThan(0);
    expect(within(states).getByText('Затронуто сессий: 12')).toBeInTheDocument();
    expect(within(states).getAllByRole('listitem').length).toBeGreaterThanOrEqual(3);
    expect(within(states).getAllByText(/MCP per-session process limit/)).toHaveLength(1);
    await userEvent.click(within(states).getByRole('button', { name: 'Открыть лимиты машины' }));
    expect(useStore.getState().settings).toBe('machines');
  });

  it('Пустой реестр: explains the registry and offers import and adding', async () => {
    routes([]);
    render(<McpPage />);
    expect(await screen.findByText('MCP-серверов пока нет')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Импортировать с машины' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Добавить сервер' })).toBeInTheDocument();
  });

  it('Обновление: the status is asked again without a reload of the page', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = mockFetch({
      'GET /api/mcp/registry': reply({ revision: 3, servers: [server(A, 'alpha')], drafts: [] }),
      'GET /api/mcp/registry/status': reply({ revision: 3, agents: [], gateways: [gateway(A, X1, 'ready')], oauth: [] }),
      'GET /api/catalog/projects': reply([]),
    });
    render(<McpPage />);
    await screen.findByRole('list', { name: 'MCP-серверы' });
    const before = calls.filter(call => call.url.endsWith('/registry/status')).length;
    await vi.advanceTimersByTimeAsync(10_500);
    await waitFor(() => expect(calls.filter(call => call.url.endsWith('/registry/status')).length).toBeGreaterThan(before));
    vi.useRealTimers();
  });
});

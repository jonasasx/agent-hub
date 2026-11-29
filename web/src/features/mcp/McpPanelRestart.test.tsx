// provider-unification 7.3: the panel of a provider whose actions restart the session (`actionMode: 'restart'`) says so, asks first with the shared
// restart dialog and interrupts a running turn after the confirmation; a `live` provider's actions go straight to the hub as before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type McpSessionView, type SessionView } from '../../api/types';
import { useStore } from '../../store';
import { mockFetch, resetStore, runner, session } from '../../test/factories';
import { RestartConfirm } from '../chat/RestartConfirm';
import { McpButton, McpPanelHost } from './McpViews';
import { mcpServer, mcpView } from './fixtures';

const RUNNERS = [runner({ protocolVersion: '1.23', agentVersion: '0.10.0' })];
const view = (over: Partial<McpSessionView> = {}) => mcpView({ servers: [mcpServer({ name: 'git' })], ...over });
const mcpRoute = (v: McpSessionView) => () => ({ status: 200, body: v });

function mount(s: SessionView) {
  return render(
    <>
      <McpButton s={s} />
      <McpPanelHost s={s} />
      <RestartConfirm />
    </>,
  );
}
const panel = () => screen.getByRole('dialog', { name: 'MCP-серверы' });
const confirmDialog = () => screen.getByRole('alertdialog');
const open = async () => userEvent.click(await screen.findByRole('button', { name: 'MCP-серверы' }));

describe('MCP panel actions that restart the session', () => {
  beforeEach(() => {
    resetStore();
    useStore.setState({ runners: RUNNERS });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('says that the actions restart the session; the buttons carry the hint', async () => {
    const s = session({ mcpProblems: 0 });
    mockFetch({ [`GET /api/sessions/${s.id}/mcp`]: mcpRoute(view({ actionMode: 'restart' })) });
    mount(s);
    await open();
    expect(await within(panel()).findByText(/эти действия перезапускают сессию/)).toBeInTheDocument();
    expect(within(panel()).getByRole('button', { name: 'Переподключить' })).toHaveAttribute('title', 'Перезапустит сессию');
    expect(within(panel()).getByRole('button', { name: 'Выключить' })).toHaveAttribute('title', 'Перезапустит сессию');
  });

  it('an idle session: «Выключить» asks first; «Перезапустить» sends the action without interrupt, «Отмена» sends nothing', async () => {
    const s = session({ mcpProblems: 0, status: 'waiting' });
    let done = false;
    const calls = mockFetch({
      [`GET /api/sessions/${s.id}/mcp`]: () => ({ status: 200, body: view({ actionMode: 'restart', servers: [mcpServer({ name: 'git', status: done ? 'disabled' : 'connected' })] }) }),
      [`POST /api/sessions/${s.id}/mcp/actions`]: () => {
        done = true;
        return { status: 202, body: view({ actionMode: 'restart', restarted: true, servers: [mcpServer({ name: 'git', status: 'disabled' })] }) };
      },
    });
    mount(s);
    await open();
    await userEvent.click(await within(panel()).findByRole('button', { name: 'Выключить' }));
    expect(within(confirmDialog()).getByRole('heading', { name: 'Перезапустить сессию?' })).toBeInTheDocument();
    expect(confirmDialog()).toHaveTextContent('чтобы выключить «git»');
    // the idle dialog: the focus starts on «Отмена» as well
    expect(document.activeElement).toBe(within(confirmDialog()).getByRole('button', { name: 'Отмена' }));
    expect(calls.some(c => c.method === 'POST')).toBe(false);
    await userEvent.click(within(confirmDialog()).getByRole('button', { name: 'Отмена' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.some(c => c.method === 'POST')).toBe(false);

    await userEvent.click(within(panel()).getByRole('button', { name: 'Выключить' }));
    await userEvent.click(within(confirmDialog()).getByRole('button', { name: 'Перезапустить' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls.filter(c => c.method === 'POST').map(c => c.body)).toEqual([{ server: 'git', action: 'disable' }]);
    expect(await within(panel()).findByRole('listitem', { name: 'git: выключен' })).toBeInTheDocument();
    expect(useStore.getState().toasts.map(x => x.title)).toContain('Сессия перезапущена: «git» выключен');
    // the panel asks for a fresh view after the action
    await waitFor(() => expect(calls.filter(c => c.method === 'GET' && c.url.endsWith('/mcp')).length).toBeGreaterThanOrEqual(2));
  });

  it('a running turn: the dialog asks to interrupt and the action goes with interrupt', async () => {
    const s = session({ mcpProblems: 0, status: 'working' });
    const calls = mockFetch({
      [`GET /api/sessions/${s.id}/mcp`]: mcpRoute(view({ actionMode: 'restart' })),
      [`POST /api/sessions/${s.id}/mcp/actions`]: () => ({ status: 202, body: view({ actionMode: 'restart', restarted: true }) }),
    });
    mount(s);
    await open();
    await userEvent.click(await within(panel()).findByRole('button', { name: 'Переподключить' }));
    expect(within(confirmDialog()).getByRole('heading', { name: 'Идёт ход: прервать и перезапустить?' })).toBeInTheDocument();
    expect(confirmDialog()).toHaveTextContent('Причина: переподключить «git». Остальные серверы тоже подключатся заново.');
    expect(document.activeElement).toBe(within(confirmDialog()).getByRole('button', { name: 'Отмена' }));
    await userEvent.click(within(confirmDialog()).getByRole('button', { name: 'Прервать и перезапустить' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls.filter(c => c.method === 'POST').map(c => c.body)).toEqual([{ server: 'git', action: 'reconnect', interrupt: true }]);
    expect(useStore.getState().toasts.map(x => x.title)).toContain('Сессия перезапущена: «git» переподключён');
  });

  it('409 turn_in_progress after the first confirmation: the same dialog asks to interrupt, the repeat carries interrupt', async () => {
    const s = session({ mcpProblems: 0, status: 'waiting' });
    let n = 0;
    const calls = mockFetch({
      [`GET /api/sessions/${s.id}/mcp`]: mcpRoute(view({ actionMode: 'restart' })),
      [`POST /api/sessions/${s.id}/mcp/actions`]: () =>
        ++n === 1 ? { status: 409, body: { error: 'turn_in_progress', message: 'Идёт ход' } } : { status: 202, body: view({ actionMode: 'restart', restarted: true }) },
    });
    mount(s);
    await open();
    await userEvent.click(await within(panel()).findByRole('button', { name: 'Выключить' }));
    await userEvent.click(within(confirmDialog()).getByRole('button', { name: 'Перезапустить' }));
    expect(await screen.findByRole('heading', { name: 'Идёт ход: прервать и перезапустить?' })).toBeInTheDocument();
    await userEvent.click(within(confirmDialog()).getByRole('button', { name: 'Прервать и перезапустить' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls.filter(c => c.method === 'POST').map(c => c.body)).toEqual([
      { server: 'git', action: 'disable' },
      { server: 'git', action: 'disable', interrupt: true },
    ]);
  });

  it('a live provider: no note, no hint, no dialog — the action goes straight to the hub', async () => {
    const s = session({ mcpProblems: 0, status: 'working' });
    const calls = mockFetch({
      [`GET /api/sessions/${s.id}/mcp`]: mcpRoute(view({ actionMode: 'live' })),
      [`POST /api/sessions/${s.id}/mcp/actions`]: () => ({ status: 202, body: view({ actionMode: 'live' }) }),
    });
    mount(s);
    await open();
    expect(within(panel()).queryByText(/эти действия перезапускают сессию/)).toBeNull();
    const reconnect = await within(panel()).findByRole('button', { name: 'Переподключить' });
    expect(reconnect).not.toHaveAttribute('title');
    await userEvent.click(reconnect);
    await waitFor(() => expect(calls.filter(c => c.method === 'POST').map(c => c.body)).toEqual([{ server: 'git', action: 'reconnect' }]));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

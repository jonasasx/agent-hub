// Change `background-foreground-command` (tasks 4.2-4.5): «В фон» at a running call and «Всё в фон» in the composer.
// Requirement: Доступность по провайдеру и версии агента; Элементы интерфейса.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HubEvent, Provider, RunnerView, SessionView } from '../../api/types';
import { PROVIDERS } from '../../api/types';
import { useStore } from '../../store';
import { RUNNERS, mockFetch, resetStore, session } from '../../test/factories';
import { Chat } from './Chat';
import { canMoveToBackground, hasRunningMovableCall, isMovableCall } from './background';

const line = (id: string, l: Record<string, unknown>): HubEvent => ({ kind: 'line', id, ts: '', line: l }) as HubEvent;
const call = (id: string, toolUseId: string, name: string, input: Record<string, unknown>) =>
  line(id, { type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id: toolUseId, name, input }] } });
const result = (id: string, toolUseId: string) => line(id, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'готово' }] } });

const NEW_AGENT = '1.24';
const OLD_AGENT = '1.23';

function show(over: Partial<SessionView>, events: HubEvent[], protocolVersion = NEW_AGENT) {
  const s = session({ status: 'working', processAlive: true, provider: 'claude', ...over });
  useStore.setState({ runners: RUNNERS.map(r => ({ ...r, protocolVersion })), models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
  useStore.getState().upsertSessions([s]);
  useStore.setState({ logs: { [s.id]: { events, before: null, loaded: true, loading: false, error: null } } });
  render(<Chat session={s} paneId="p1" />);
  return s;
}

const RUNNING = [call('a', 'toolu_run', 'Bash', { command: 'npm test', description: 'Run tests' })];

describe('canMoveToBackground', () => {
  const runner = (protocolVersion: string | null): RunnerView => ({ ...RUNNERS[0]!, protocolVersion });
  const live = { provider: 'claude' as Provider, processAlive: true, status: 'working' as const };

  it('needs the ability of the provider, the command of the agent and a running turn', () => {
    expect(canMoveToBackground(live, runner(NEW_AGENT))).toBe(true);
    expect(canMoveToBackground({ ...live, status: 'permission' }, runner(NEW_AGENT))).toBe(true);
    expect(canMoveToBackground({ ...live, status: 'waiting' }, runner(NEW_AGENT))).toBe(false);
    expect(canMoveToBackground({ ...live, processAlive: false }, runner(NEW_AGENT))).toBe(false);
    expect(canMoveToBackground(live, runner(OLD_AGENT))).toBe(false);
    expect(canMoveToBackground(live, runner(null))).toBe(false);
    expect(canMoveToBackground(live, undefined)).toBe(false);
  });

  // one set over every provider: the ability decides, not the name
  it.each(PROVIDERS)('the ability of %s comes from the registry', provider => {
    expect(canMoveToBackground({ ...live, provider }, runner(NEW_AGENT))).toBe(provider === 'claude');
  });
});

describe('isMovableCall', () => {
  it('Bash and PowerShell on the foreground; not subagents (unchecked live), Monitor, run_in_background or other tools', () => {
    expect(isMovableCall('Bash', { command: 'x' })).toBe(true);
    expect(isMovableCall('PowerShell', { command: 'x' })).toBe(true);
    expect(isMovableCall('Bash', { command: 'x', run_in_background: true })).toBe(false);
    expect(isMovableCall('Agent', { prompt: 'x' })).toBe(false);
    expect(isMovableCall('Task', { prompt: 'x' })).toBe(false);
    expect(isMovableCall('Monitor', {})).toBe(false);
    expect(isMovableCall('Edit', {})).toBe(false);
  });
});

describe('hasRunningMovableCall', () => {
  it('is true from a movable call to its result', () => {
    expect(hasRunningMovableCall([])).toBe(false);
    expect(hasRunningMovableCall([call('a', 't1', 'Bash', { command: 'x' })])).toBe(true);
    expect(hasRunningMovableCall([call('a', 't1', 'Bash', { command: 'x' }), result('b', 't1')])).toBe(false);
    expect(hasRunningMovableCall([call('a', 't1', 'Bash', { command: 'x', run_in_background: true })])).toBe(false);
    expect(hasRunningMovableCall([call('a', 't1', 'Agent', { prompt: 'x' })])).toBe(false);
    expect(hasRunningMovableCall([call('a', 't1', 'Bash', { command: 'x' }), call('b', 't2', 'Bash', { command: 'y' }), result('c', 't1')])).toBe(true);
  });
});

describe('«Не ждать» in the chat', () => {
  beforeEach(resetStore);
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const openMenu = async () => {
    await userEvent.click(screen.getAllByLabelText('Меню сессии')[0]!);
  };

  it('a running Bash has the button, a finished one and a run_in_background one have not', () => {
    show({}, [...RUNNING, call('b', 'toolu_done', 'Bash', { command: 'ls' }), result('c', 'toolu_done'), call('d', 'toolu_bg', 'Bash', { command: 'sleep 1', run_in_background: true })]);
    expect(screen.getAllByTestId('tool-background')).toHaveLength(1);
    expect(screen.getByTestId('tool-background')).toHaveTextContent('Не ждать');
  });

  // the button is in the row of the call: it takes no row of its own, so the feed does not jump when the call ends
  it('the button sits inside the summary row of its call, next to the spinner', () => {
    show({}, RUNNING);
    const summary = screen.getByTestId('tool-background').closest('summary');
    expect(summary).not.toBeNull();
    expect(summary!.querySelector('.g-work')).not.toBeNull();
    expect(summary!.closest('details')!.nextElementSibling?.matches('[data-testid="tool-background"]') ?? false).toBe(false);
  });

  it('the button sends the tool_use id of its call and does not open or close the call', async () => {
    const calls = mockFetch({ 'POST /api/sessions/': () => ({ status: 200, body: { backgrounded: true } }) });
    const s = show({}, RUNNING);
    const details = screen.getByTestId('tool-background').closest('details')!;
    expect(details.open).toBe(false);
    await userEvent.click(screen.getByTestId('tool-background'));
    await waitFor(() => expect(calls.some(c => c.url === `/api/sessions/${s.id}/background`)).toBe(true));
    const sent = calls.find(c => c.url === `/api/sessions/${s.id}/background`)!;
    expect(sent.method).toBe('POST');
    expect(sent.body).toEqual({ toolUseId: 'toolu_run' });
    expect(details.open).toBe(false);
  });

  it('the composer has no such button: it would move the other controls', () => {
    show({}, RUNNING);
    expect(document.querySelector('.composer [data-testid="all-to-background"]')).toBeNull();
    expect(document.querySelector('.composer [data-testid="tool-background"]')).toBeNull();
  });

  it('«Не ждать все команды» is in the «⋯» menu, sends no tool_use id and says nothing when the command had ended', async () => {
    const calls = mockFetch({ 'POST /api/sessions/': () => ({ status: 200, body: { backgrounded: false } }) });
    const s = show({}, RUNNING);
    await openMenu();
    const item = screen.getByTestId('all-to-background');
    expect(item).toHaveTextContent('Не ждать все команды');
    expect(item).toBeEnabled();
    await userEvent.click(item);
    await waitFor(() => expect(calls.some(c => c.url === `/api/sessions/${s.id}/background`)).toBe(true));
    expect(calls.find(c => c.url === `/api/sessions/${s.id}/background`)!.body).toEqual({});
    expect(useStore.getState().toasts).toEqual([]);
  });

  it('the menu item is disabled with the reason while the feed has no running command, and the call has no button for a subagent', async () => {
    show({}, [call('b', 'toolu_done', 'Bash', { command: 'ls' }), result('c', 'toolu_done'), call('d', 'toolu_sub', 'Agent', { prompt: 'x' })]);
    await openMenu();
    expect(screen.getByTestId('all-to-background')).toBeDisabled();
    expect(screen.getByText('Нет идущих команд')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-background')).toBeNull();
  });

  it('a double click sends one request: the button of the call waits for the hub', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(r => (release = r));
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        await gate;
        return new Response(JSON.stringify({ backgrounded: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    show({}, RUNNING);
    const one = screen.getByTestId('tool-background');
    await userEvent.dblClick(one);
    expect(one).toBeDisabled();
    release();
    await waitFor(() => expect(one).toBeEnabled());
    expect(calls.filter(u => u.endsWith('/background'))).toHaveLength(1);
  });

  it('false for one call is silent: the command had ended', async () => {
    const calls = mockFetch({ 'POST /api/sessions/': () => ({ status: 200, body: { backgrounded: false } }) });
    show({}, RUNNING);
    await userEvent.click(screen.getByTestId('tool-background'));
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(useStore.getState().toasts).toEqual([]);
  });

  it('409 background_disabled: an error toast with the hub text, the button works again', async () => {
    mockFetch({ 'POST /api/sessions/': () => ({ status: 409, body: { error: 'background_disabled', message: 'Для этой сессии фоновые задачи отключены' } }) });
    show({}, RUNNING);
    await userEvent.click(screen.getByTestId('tool-background'));
    await waitFor(() => expect(useStore.getState().toasts).toHaveLength(1));
    expect(useStore.getState().toasts[0]).toMatchObject({ title: 'Не удалось перевести в фон', color: 'var(--bad)' });
    await waitFor(() => expect(screen.getByTestId('tool-background')).toBeEnabled());
  });

  // the same expectations for every provider without the ability and for an agent without the command
  it.each(PROVIDERS.filter(p => p !== 'claude'))('a %s session has no button and no menu item', async provider => {
    show({ provider }, RUNNING);
    await openMenu();
    expect(screen.queryByTestId('tool-background')).toBeNull();
    expect(screen.queryByTestId('all-to-background')).toBeNull();
  });

  it('an agent older than 1.24: no elements', async () => {
    show({}, RUNNING, OLD_AGENT);
    await openMenu();
    expect(screen.queryByTestId('tool-background')).toBeNull();
    expect(screen.queryByTestId('all-to-background')).toBeNull();
  });

  it('an idle session has no elements', async () => {
    show({ status: 'waiting' }, RUNNING);
    await openMenu();
    expect(screen.queryByTestId('tool-background')).toBeNull();
    expect(screen.queryByTestId('all-to-background')).toBeNull();
  });
});

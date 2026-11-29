// Change agent-providers (task 4.1, 4.4): «Агент» of the new-session form, the Codex diff in the feed and the card.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useStore } from '../../store';
import { mockFetch, providerRecord, resetStore, runner, session, withRegistry } from '../../test/factories';
import { SUB_C, subView, subsResponse } from '../subscriptions/fixtures';
import { openDraft } from '../workspace/actions';
import { DraftView } from './DraftView';
import { patchDiff, toolTarget } from '../chat/transcript';
import { PermissionCard } from '../chat/ChatItems';

/** A draft tab of the focused pane, rendered alone. */
function showDraft() {
  act(() => openDraft());
  const ws = useStore.getState().ws;
  render(<DraftView draftId={ws.panes[ws.focus]!.active!} paneId={ws.focus} />);
}

const CODEX = { id: 'codex' as const, version: '0.166.0', login: 'ok' as const, account: { email: 'ivan@example.com', plan: 'pro' }, models: [{ value: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol' }] };

describe('Draft: agent', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('a machine without other providers: shows «Агент», Codex is unavailable, the body names the provider', async () => {
    const calls = mockFetch({ 'POST /api/sessions': () => ({ status: 201, body: session({ runnerId: 'x1' }) }) });
    useStore.setState({ runners: [runner({ id: 'x1', name: 'X1' })], models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    expect(screen.getByRole('menuitemradio', { name: /Codex/ })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    await userEvent.type(screen.getByLabelText('Первое сообщение'), 'привет{Enter}');
    expect(calls.find(c => c.url.includes('/api/sessions'))?.body).toMatchObject({ provider: 'claude' });
  });

  it('Codex: its models, the account; provider in the body', async () => {
    const calls = mockFetch({ 'POST /api/sessions': () => ({ status: 201, body: session({ runnerId: 'hp', provider: 'codex' }) }) });
    useStore.setState({ runners: [runner({ id: 'hp', name: 'HP', providers: [CODEX] })], models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    const codex = screen.getByRole('menuitemradio', { name: /Codex/ });
    expect(codex).toHaveTextContent('ivan@example.com · pro');
    await userEvent.click(codex);
    expect(screen.getByRole('button', { name: 'Модель: GPT-6.1-Sol' })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Первое сообщение'), 'привет{Enter}');
    const body = calls.find(c => c.url.includes('/api/sessions'))?.body as Record<string, unknown>;
    expect(body).toMatchObject({ provider: 'codex', model: 'gpt-6.1-sol', runnerId: 'hp' });
  });

  // the rule of the hub (providerLaunchBlock): a device-code provider needs the sign-in of the machine unless a subscription of the registry carries the session
  it('Codex without a machine sign-in and without a subscription: disabled with the reason; with an active subscription of the registry — selectable', async () => {
    mockFetch({});
    useStore.setState({
      runners: [runner({ id: 'hp', name: 'HP', protocolVersion: '1.11', providers: [{ id: 'codex', version: '0.166.0', login: 'missing' }] })],
      models: [{ value: 'opus', displayName: 'Opus 5.5' }],
    });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    const codex = screen.getByRole('menuitemradio', { name: /Codex/ });
    expect(codex).toBeDisabled();
    expect(codex).toHaveTextContent('нет входа в Codex на машине');
    await userEvent.keyboard('{Escape}');
    act(() =>
      useStore.setState({
        subs: subsResponse({
          subscriptions: [subView({ id: SUB_C, provider: 'codex', name: 'ChatGPT' })],
          byProvider: { claude: { lastChoiceId: null, defaultId: null }, codex: { lastChoiceId: null, defaultId: SUB_C } },
        }),
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    expect(screen.getByRole('menuitemradio', { name: /Codex/ })).toBeEnabled();
  });

  // review F3 (L3): the web asks the question the hub asks — is the launch really carried by a subscription (the agent can carry one)
  it('Codex without a machine sign-in: an active subscription of an agent that cannot carry it does not help', async () => {
    mockFetch({});
    useStore.setState({
      runners: [runner({ id: 'hp', name: 'HP', protocolVersion: '1.0', providers: [{ id: 'codex', version: '0.166.0', login: 'missing' }] })],
      models: [{ value: 'opus', displayName: 'Opus 5.5' }],
      subs: subsResponse({
        subscriptions: [subView({ id: SUB_C, provider: 'codex', name: 'ChatGPT' })],
        byProvider: { claude: { lastChoiceId: null, defaultId: null }, codex: { lastChoiceId: null, defaultId: SUB_C } },
      }),
    });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    const codex = screen.getByRole('menuitemradio', { name: /Codex/ });
    expect(codex).toBeDisabled();
    expect(codex).toHaveTextContent('нет входа в Codex на машине');
  });

  // review F3 (M4, L7): the mark beside the label is decorative; the provider option alone has the class of its look
  it('the agent menu: no second name from the mark; only the provider option carries the class of the disabled look', async () => {
    mockFetch({});
    useStore.setState({ runners: [runner({ id: 'hp', name: 'HP', providers: [CODEX] })], models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    const options = screen.getAllByRole('menuitemradio');
    expect(options.length).toBeGreaterThan(1);
    for (const o of options) {
      expect(o).toHaveClass('opt-provider');
      expect(within(o).queryAllByRole('img')).toHaveLength(0);
    }
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: /^Модель/ }));
    for (const o of screen.getAllByRole('menuitemradio')) expect(o).not.toHaveClass('opt-provider');
  });

  // Change qwen-provider (web, design D2/D6): no sign-in, no subscription field, the models of the endpoint
  it('Qwen: offered while the endpoint answers, no subscription chip, provider and model in the body', async () => {
    const calls = mockFetch({ 'POST /api/sessions': () => ({ status: 201, body: session({ runnerId: 'gpu', provider: 'qwen' }) }) });
    const QWEN = { id: 'qwen' as const, version: '0.27.4', login: 'ok' as const, models: [{ value: 'qwen3.8-flash-next', displayName: 'qwen3.8-flash-next' }] };
    useStore.setState({ runners: [runner({ id: 'gpu', name: 'GPU', providers: [QWEN] })], models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    const qwen = screen.getByRole('menuitemradio', { name: /Qwen/ });
    expect(qwen).toBeEnabled();
    expect(qwen).toHaveTextContent('свой эндпоинт модели');
    await userEvent.click(qwen);
    expect(screen.getByRole('button', { name: 'Модель: qwen3.8-flash-next' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Подписка/ })).not.toBeInTheDocument();
    // the reason instead of the subscription chip: no subscriptions for a provider whose sign-in is the endpoint
    expect(screen.getByRole('note')).toHaveTextContent('Qwen: вход — эндпоинт машины');
    await userEvent.type(screen.getByLabelText('Первое сообщение'), 'привет{Enter}');
    const body = calls.find(c => c.url.includes('/api/sessions'))?.body as Record<string, unknown>;
    expect(body).toMatchObject({ provider: 'qwen', model: 'qwen3.8-flash-next', runnerId: 'gpu' });
    expect(body).not.toHaveProperty('subscriptionId');
  });

  it('Qwen with a rejected key or an endpoint that does not answer: disabled with the reason', async () => {
    mockFetch({});
    useStore.setState({ runners: [runner({ id: 'gpu', name: 'GPU', providers: [{ id: 'qwen', version: '0.27.4', login: 'rejected' }] })], models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    const qwen = screen.getByRole('menuitemradio', { name: /Qwen/ });
    expect(qwen).toBeDisabled();
    expect(qwen).toHaveTextContent('эндпоинт модели не отвечает');
    // the reason is on its own line, in the title and aria-disabled; every option has the mark of its provider
    expect(qwen).toHaveAttribute('aria-disabled', 'true');
    expect(qwen).toHaveAttribute('title', expect.stringContaining('эндпоинт модели не отвечает'));
    expect(qwen.querySelector('.opt-s.why')).not.toBeNull();
    for (const label of ['Claude', 'Codex', 'Qwen']) expect(screen.getByRole('menuitemradio', { name: new RegExp(label) }).querySelector('svg.provider-icon')).not.toBeNull();
  });
});

// provider-unification 4.3: the form follows the capabilities of the provider's record on the machine, for each provider and for a record without them
describe('Draft: capabilities of the chosen agent', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  const MODELS = [{ value: 'm1', displayName: 'M1', efforts: ['low', 'high'] }];
  const open = async (label: string) => {
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: new RegExp(label) }));
  };

  it.each([
    ['claude', 'Claude'],
    ['codex', 'Codex'],
    ['qwen', 'Qwen'],
  ] as const)('%s: the effort chip is there when the record has the capability and the model names levels', async (provider, label) => {
    mockFetch({});
    useStore.setState({ runners: [withRegistry(runner(), [providerRecord(provider, { capabilities: { effort: true }, models: MODELS as never })])], models: MODELS as never });
    await open(label);
    expect(screen.getByRole('button', { name: /^Effort:/ })).toBeInTheDocument();
  });

  it.each([
    ['claude', 'Claude'],
    ['codex', 'Codex'],
    ['qwen', 'Qwen'],
  ] as const)('%s: a record without the capability has no effort chip even if the model names levels', async (provider, label) => {
    mockFetch({});
    useStore.setState({ runners: [withRegistry(runner(), [providerRecord(provider, { capabilities: {}, models: MODELS as never })])], models: MODELS as never });
    await open(label);
    expect(screen.queryByRole('button', { name: /^Effort:/ })).not.toBeInTheDocument();
  });

  it.each([
    ['claude', 'Claude'],
    ['codex', 'Codex'],
  ] as const)('%s with an active subscription: the subscription chip; Qwen next to it has none and says why', async (provider, label) => {
    mockFetch({});
    const subs = subsResponse({
      subscriptions: [subView({ id: SUB_C, provider, name: 'Моя подписка' })],
      byProvider: { claude: { lastChoiceId: null, defaultId: provider === 'claude' ? SUB_C : null }, codex: { lastChoiceId: null, defaultId: provider === 'codex' ? SUB_C : null } },
    });
    useStore.setState({
      subs,
      runners: [withRegistry(runner({ protocolVersion: '1.23' }), [providerRecord(provider, { capabilities: { subscriptions: true } }), providerRecord('qwen', { capabilities: {} })])],
      models: [{ value: 'opus', displayName: 'Opus 5.5' }],
    });
    await open(label);
    expect(screen.getByRole('button', { name: /^Подписка:/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: new RegExp(`^Агент: ${label}$`) }));
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Qwen/ }));
    expect(screen.queryByRole('button', { name: /^Подписка:/ })).not.toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Qwen: вход — эндпоинт машины');
  });

  it('an endpoint provider whose endpoint does not answer is disabled; a machine-login provider without a record is not blocked', async () => {
    mockFetch({});
    useStore.setState({ runners: [withRegistry(runner(), [providerRecord('qwen', { login: 'unknown' })])], models: [{ value: 'opus', displayName: 'Opus 5.5' }] });
    showDraft();
    await userEvent.click(screen.getByRole('button', { name: 'Агент: Claude' }));
    expect(screen.getByRole('menuitemradio', { name: /Qwen/ })).toBeDisabled();
    expect(screen.getByRole('menuitemradio', { name: /Claude/ })).toBeEnabled();
  });
});

describe('ApplyPatch', () => {
  const input = {
    changes: [
      { path: 'src/a.ts', kind: 'update', diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n' },
      { path: 'b.md', kind: 'add', diff: 'line1\nline2\n' },
    ],
  };
  it('diff: a header per file, hunks, an added file as additions; target names the files', () => {
    expect(patchDiff(input)).toEqual([
      { kind: 'hunk', text: 'изменён: src/a.ts' },
      { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
      { kind: 'ctx', text: 'ctx' },
      { kind: 'del', text: 'old' },
      { kind: 'add', text: 'new' },
      { kind: 'hunk', text: 'новый файл: b.md' },
      { kind: 'add', text: 'line1' },
      { kind: 'add', text: 'line2' },
    ]);
    expect(toolTarget('ApplyPatch', input)).toBe('src/a.ts и ещё 1');
  });
  it('the permission card of Codex shows the diff', () => {
    render(<PermissionCard agent="Codex" request={{ requestId: 'r', toolName: 'ApplyPatch', input, createdAt: new Date().toISOString() } as never} disabled={false} onDecide={vi.fn()} />);
    expect(screen.getByText(/Codex просит разрешение: ApplyPatch/)).toBeInTheDocument();
    expect(screen.getByText(/изменён: src\/a.ts/)).toBeInTheDocument();
  });
});

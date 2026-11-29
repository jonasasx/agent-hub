// Change provider-unification, 6.6: the utility model in the web — the block in «Настройки → Сессии», the question at the first
// utility turn (title, handoff, project line) and the reasons of `utility_unavailable`. The view is the same for every provider.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PROVIDER_LABELS, PROVIDERS, UTILITY_UNAVAILABLE_REASONS, type Provider, type UtilityOption, type UtilityPreferences, type UtilityUnavailableReason } from '../../api/types';
import { useStore } from '../../store';
import { RUNNERS, mockFetch, resetStore, session, signInAs } from '../../test/factories';
import * as L from '../layout/layout';
import { SessionTitle } from '../chat/SessionTitle';
import { useDrafts } from '../fork/drafts';
import { ForkModal } from '../fork/ForkModal';
import { ProjectLine } from '../projects/ProjectButton';
import { SessionsPage } from '../settings/SessionsPage';
import { UtilityChoiceHost } from './UtilityChoiceDialog';
import { askUtilityChoice, chosenAutomatically, finishUtilityAsk, knownModelName, markConfirmed, rememberNames, unavailableText, useUtilityAsk, utilityProblem } from './utility';
import { ApiError } from '../../api/client';
import { Toasts } from '../toasts/Toasts';

const MODELS = (p: Provider) => [
  { value: `${p}-big`, displayName: `${PROVIDER_LABELS[p]} Big` },
  { value: `${p}-small`, displayName: `${PROVIDER_LABELS[p]} Small` },
];
const option = (p: Provider): UtilityOption => ({ provider: p, label: PROVIDER_LABELS[p], models: MODELS(p) });
const ALL_OPTIONS = PROVIDERS.map(option);
const prefs = (over: Partial<UtilityPreferences> = {}): { status: number; body: UtilityPreferences } => ({ status: 200, body: { provider: null, model: null, options: ALL_OPTIONS, ...over } });
const sessionPrefs = { status: 200, body: { idleTimeoutMin: null, hubIdleTimeoutMin: 30 } };

/** What the reason says in Russian (the tests run on ru). */
const REASON_TEXT: Record<UtilityUnavailableReason, RegExp> = {
  offline: /нет машины в сети с Codex/,
  not_ready: /Codex не готов на ваших машинах/,
  login_rejected: /Codex отклонил вход/,
  limit: /лимит Codex исчерпан/,
  timeout: /Codex не ответил вовремя/,
  agent_outdated: /агент на машине слишком старый для служебного запроса к Codex/,
  failed: /Codex не смог ответить на запрос/,
};

beforeEach(() => {
  resetStore();
  signInAs('u1');
  useDrafts.setState({ byId: {} });
  localStorage.clear();
  useUtilityAsk.setState({ req: null });
});
afterEach(() => vi.unstubAllGlobals());

describe('«Служебная модель» in «Настройки → Сессии»', () => {
  const page = () => render(<SessionsPage />);

  it.each(PROVIDERS)('%s chosen: the line names the provider and the model, the same row for every provider', async provider => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ provider, model: `${provider}-small` }) });
    page();
    const status = await screen.findByText(`Сейчас: ${PROVIDER_LABELS[provider]} · ${PROVIDER_LABELS[provider]} Small`);
    expect(status).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: PROVIDER_LABELS[provider] })).toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Модель' })).toHaveValue(`${provider}-small`);
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    expect(screen.getByText(/Хаб отправляет этой модели короткие запросы: придумать название сессии, написать черновик handoff, определить проект\./)).toBeInTheDocument();
    expect(screen.getByText(/могут расходовать лимит подписки выбранного провайдера/)).toBeInTheDocument();
  });

  it.each(PROVIDERS)('not chosen: choosing %s and its model is saved with PUT {provider, model}', async provider => {
    const calls = mockFetch({
      'GET /api/preferences/sessions': () => sessionPrefs,
      'GET /api/preferences/utility': () => prefs(),
      'PUT /api/preferences/utility': init => {
        const b = JSON.parse(String(init!.body)) as { provider: Provider; model: string };
        return prefs({ provider: b.provider, model: b.model });
      },
    });
    page();
    expect(await screen.findByText(/Ещё не выбрана/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: PROVIDER_LABELS[provider] }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Модель' }), `${provider}-small`);
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ provider, model: `${provider}-small` }));
    expect(await screen.findByText(`Сейчас: ${PROVIDER_LABELS[provider]} · ${PROVIDER_LABELS[provider]} Small`)).toBeInTheDocument();
  });

  it('no options: says why nothing can be chosen and offers no picker', async () => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ options: [] }) });
    page();
    expect(await screen.findByText(/Нет доступного провайдера: подключите машину с Claude, Codex или Qwen и войдите в него/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
  });

  it.each(PROVIDERS)('%s chosen by the hub (the only provider, the first model): the block says so and «Оставить» confirms it', async provider => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ provider, model: `${provider}-big`, options: [option(provider)] }) });
    page();
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent(`Выбрано автоматически: ${PROVIDER_LABELS[provider]} — единственный доступный провайдер`);
    expect(note).toHaveTextContent('Проверьте модель');
    await userEvent.click(within(note).getByRole('button', { name: 'Оставить эту модель' }));
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('a choice of the user (not the first model) or of several providers is not called automatic', async () => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ provider: 'claude', model: 'claude-small', options: [option('claude')] }) });
    page();
    await screen.findByText(/Сейчас:/);
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('a provider without a model list: the model is typed', async () => {
    const bare: UtilityOption = { provider: 'qwen', label: PROVIDER_LABELS.qwen, models: [] };
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ options: [bare] }) });
    page();
    await screen.findByText(/Ещё не выбрана/);
    await userEvent.click(screen.getByRole('radio', { name: 'Qwen' }));
    expect(screen.getByRole('textbox', { name: 'Модель' })).toBeInTheDocument();
    expect(screen.getByText(/Машины не сообщили список моделей/)).toBeInTheDocument();
  });
});

describe('the question at the first utility turn: «✦» of the title', () => {
  const notConfigured = { status: 409, body: { error: 'utility_not_configured', message: 'x', options: ALL_OPTIONS } };

  function title(routes: Parameters<typeof mockFetch>[0]) {
    const s = session({ title: 'Старое' });
    useStore.getState().upsertSessions([s]);
    const calls = mockFetch(routes);
    function Host() {
      const t = useStore(st => st.sessions[s.id]?.title ?? '');
      return (
        <>
          <SessionTitle sessionId={s.id} title={t} />
          <UtilityChoiceHost />
        </>
      );
    }
    render(<Host />);
    return { s, calls };
  }
  const posts = (calls: Array<{ url: string; method: string }>) => calls.filter(c => c.method === 'POST' && c.url.endsWith('/title/regenerate'));

  it.each(PROVIDERS)('409 utility_not_configured: choose %s in the dialog, PUT, then the title is regenerated', async provider => {
    let answered = 0;
    const { s, calls } = title({
      'POST /api/sessions/': () => (++answered === 1 ? notConfigured : { status: 200, body: session({ id: s.id, title: 'Новое название' }) }),
      'PUT /api/preferences/utility': init => {
        const b = JSON.parse(String(init!.body)) as { provider: Provider; model: string };
        return prefs({ provider: b.provider, model: b.model });
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Перегенерировать название' }));
    const dialog = await screen.findByRole('dialog', { name: 'Выберите служебную модель' });
    await userEvent.click(within(dialog).getByRole('radio', { name: PROVIDER_LABELS[provider] }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Выбрать и продолжить' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Новое название' })).toBeInTheDocument());
    expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ provider, model: `${provider}-big` });
    expect(posts(calls)).toHaveLength(2);
    expect(useStore.getState().sessions[s.id]?.title).toBe('Новое название');
  });

  it('cancel: the action is not repeated, the title stays, nothing is saved', async () => {
    const { s, calls } = title({ 'POST /api/sessions/': () => notConfigured, 'PUT /api/preferences/utility': () => prefs() });
    await userEvent.click(screen.getByRole('button', { name: 'Перегенерировать название' }));
    await userEvent.click(await within(await screen.findByRole('dialog', { name: 'Выберите служебную модель' })).findByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(calls.some(c => c.method === 'PUT')).toBe(false);
    expect(useStore.getState().sessions[s.id]?.title).toBe('Старое');
    expect(useStore.getState().toasts).toHaveLength(0);
  });

  it.each(UTILITY_UNAVAILABLE_REASONS)('409 utility_unavailable, reason %s: a toast with the reason, the provider and the way to the setting', async reason => {
    title({ 'POST /api/sessions/': () => ({ status: 409, body: { error: 'utility_unavailable', message: 'x', reason, provider: 'codex', options: ALL_OPTIONS } }) });
    await userEvent.click(screen.getByRole('button', { name: 'Перегенерировать название' }));
    await waitFor(() => expect(useStore.getState().toasts).toHaveLength(1));
    const toast = useStore.getState().toasts[0]!;
    expect(toast.text).toMatch(REASON_TEXT[reason]);
    expect(toast.action?.label).toBe('Изменить служебную модель');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('texts of utility_unavailable', () => {
  it.each(UTILITY_UNAVAILABLE_REASONS)('%s names the provider by its label', reason => {
    expect(unavailableText(reason, 'Codex')).toMatch(REASON_TEXT[reason]);
    expect(unavailableText(reason, 'Codex')).toMatch(/^Служебная модель недоступна: /);
  });
  it('an unknown reason reads as «failed»; a non-utility error is not a utility problem', () => {
    expect(unavailableText(null, 'Codex')).toMatch(REASON_TEXT.failed);
    expect(utilityProblem(new ApiError(409, 'copy_unavailable'))).toBeNull();
    expect(utilityProblem(new Error('x'))).toBeNull();
  });
});

describe('the handoff form', () => {
  function open(draftsAnswer: (n: number) => { status: number; body?: unknown }) {
    const s = session({ title: 'Источник' });
    useStore.setState({ runners: RUNNERS, device: 'desktop', ws: L.emptyWorkspace([s.id]), layoutLoaded: true });
    useStore.getState().upsertSessions([s]);
    let n = 0;
    const calls = mockFetch({
      'POST /api/sessions/': (_init, url) => (url!.endsWith('/handoff-drafts') ? draftsAnswer(++n) : { status: 201, body: session() }),
      'GET /api/handoff-drafts/': () => ({ status: 200, body: { id: 'd1', status: 'pending' } }),
      'PUT /api/preferences/utility': init => {
        const b = JSON.parse(String(init!.body)) as { provider: Provider; model: string };
        return prefs({ provider: b.provider, model: b.model });
      },
    });
    render(
      <>
        <ForkModal sessionId={s.id} initialMode="handoff" onClose={() => undefined} />
        <UtilityChoiceHost />
      </>,
    );
    return calls;
  }
  const drafts = (calls: Array<{ url: string; method: string }>) => calls.filter(c => c.method === 'POST' && c.url.endsWith('/handoff-drafts'));

  it.each(PROVIDERS)('utility_not_configured: choose %s, the draft is requested again', async provider => {
    const calls = open(n => (n === 1 ? { status: 409, body: { error: 'utility_not_configured', message: 'x', options: ALL_OPTIONS } } : { status: 202, body: { id: 'd2', status: 'pending' } }));
    const dialog = await screen.findByRole('dialog', { name: 'Выберите служебную модель' });
    await userEvent.click(within(dialog).getByRole('radio', { name: PROVIDER_LABELS[provider] }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Выбрать и продолжить' }));
    await waitFor(() => expect(drafts(calls)).toHaveLength(2));
    expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ provider, model: `${provider}-big` });
  });

  it('cancel at the question: the reason stays in the form with «Повторить», no second draft', async () => {
    const calls = open(() => ({ status: 409, body: { error: 'utility_not_configured', message: 'x', options: ALL_OPTIONS } }));
    await userEvent.click(await within(await screen.findByRole('dialog', { name: 'Выберите служебную модель' })).findByRole('button', { name: 'Отмена' }));
    expect(await screen.findByText(/Служебная модель не выбрана/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
    expect(drafts(calls)).toHaveLength(1);
  });

  it('a failed draft with utility_unavailable: the reason with the link to the setting and «Повторить»', async () => {
    open(() => ({ status: 202, body: { id: 'd1', status: 'pending' } }));
    await screen.findByText(/Хаб готовит промпт/);
    useDrafts.setState({
      byId: {
        d1: { id: 'd1', status: 'error', error: 'x', errorCode: 'utility_unavailable', errorI18n: { key: 'hub.utility.unavailableLimit', params: { provider: 'Codex' } }, utilityOptions: ALL_OPTIONS },
      },
    });
    expect(await screen.findByText(REASON_TEXT.limit)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Изменить служебную модель' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });
});

describe('the project line when the classifier was skipped', () => {
  const view = (utility: { code: 'utility_not_configured' | 'utility_unavailable'; reason?: UtilityUnavailableReason }) =>
    session({ projectSuggestion: { inputHash: 'a'.repeat(64), options: [], newProjectName: null, utility } });

  it.each(UTILITY_UNAVAILABLE_REASONS)('utility_unavailable, reason %s: the text with the chosen provider and the link, no question card', async reason => {
    mockFetch({ 'GET /api/preferences/utility': () => prefs({ provider: 'codex', model: 'codex-big' }) });
    render(<ProjectLine s={view({ code: 'utility_unavailable', reason })} />);
    expect(await screen.findByText(new RegExp(`Проект не определён\\. .*${REASON_TEXT[reason].source}`))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Изменить служебную модель' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Создать/ })).toBeNull();
  });

  it('utility_not_configured: «Выбрать» opens the same question as the title', async () => {
    mockFetch({ 'GET /api/preferences/utility': () => prefs(), 'PUT /api/preferences/utility': () => prefs({ provider: 'qwen', model: 'qwen-big' }) });
    render(
      <>
        <ProjectLine s={view({ code: 'utility_not_configured' })} />
        <UtilityChoiceHost />
      </>,
    );
    expect(screen.getByText(/Проект не определён\. Служебная модель не выбрана\./)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Выбрать' }));
    expect(await screen.findByRole('dialog', { name: 'Выберите служебную модель' })).toBeInTheDocument();
  });
});

describe('nothing is chosen until the user chooses (M1)', () => {
  it('the block marks no provider, the model waits and «Сохранить» is off until a provider is chosen', async () => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs() });
    render(<SessionsPage />);
    await screen.findByText(/Ещё не выбрана/);
    for (const p of PROVIDERS) expect(screen.getByRole('radio', { name: PROVIDER_LABELS[p] })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Модель' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    expect(screen.queryByText(/могут расходовать лимит/)).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    expect(screen.getByRole('combobox', { name: 'Модель' })).toHaveValue('codex-big');
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeEnabled();
    expect(screen.getByText(/могут расходовать лимит подписки выбранного провайдера/)).toBeInTheDocument();
  });

  it('chosen by the hub: «Оставить эту модель» is the main action, another model is under «Выбрать другую»', async () => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ provider: 'qwen', model: 'qwen-big', options: [option('qwen')] }) });
    render(<SessionsPage />);
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('Проверьте модель: первая в списке может быть самой дорогой.');
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    await userEvent.click(within(note).getByRole('button', { name: 'Выбрать другую' }));
    expect(screen.getByRole('button', { name: 'Сохранить' })).toBeInTheDocument();
  });

  it('nothing to choose from, a stale choice: the name of its model, not the id, and the link to «Машины»', async () => {
    localStorage.setItem('agenthub.utility.names.v1:u1', JSON.stringify({ 'qwen:qwen-big': 'Qwen3.8 Big' }));
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ provider: 'qwen', model: 'qwen-big', options: [] }) });
    render(<SessionsPage />);
    expect(await screen.findByText(/Выбрано: Qwen · Qwen3\.8 Big, сейчас недоступно: нет машины в сети/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Настройки → Машины' })).toBeInTheDocument();
  });

  it('nothing to choose from and nothing chosen: no «Сейчас» line', async () => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ options: [] }) });
    render(<SessionsPage />);
    await screen.findByText(/Нет доступного провайдера/);
    expect(screen.queryByText(/Сейчас:|Выбрано:|Ещё не выбрана/)).toBeNull();
  });
});

describe('the question dialog (focus, keys, roles)', () => {
  it('role dialog, modal, named; nothing marked, «Выбрать и продолжить» off; the focus on the first provider; Esc cancels and returns the focus', async () => {
    mockFetch({ 'PUT /api/preferences/utility': () => prefs() });
    render(
      <>
        <button type="button">opener</button>
        <UtilityChoiceHost />
      </>,
    );
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    let answer: Promise<boolean> = Promise.resolve(true);
    act(() => {
      answer = askUtilityChoice(ALL_OPTIONS);
    });
    const dialog = await screen.findByRole('dialog', { name: 'Выберите служебную модель' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(
      within(dialog)
        .getAllByRole('radio')
        .every(r => !(r as HTMLInputElement).checked),
    ).toBe(true);
    expect(within(dialog).getByRole('button', { name: 'Выбрать и продолжить' })).toBeDisabled();
    expect(dialog).toHaveFocus();
    expect(within(dialog).getByRole('combobox', { name: 'Модель' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Настройки → Сессии' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(await answer).toBe(false);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(opener).toHaveFocus();
  });

  it('«✦» regains the focus after the question and the action (keyboard)', async () => {
    const s = session({ title: 'Старое' });
    useStore.getState().upsertSessions([s]);
    let n = 0;
    mockFetch({
      'POST /api/sessions/': () =>
        ++n === 1 ? { status: 409, body: { error: 'utility_not_configured', message: 'x', options: ALL_OPTIONS } } : { status: 200, body: session({ id: s.id, title: 'Новое' }) },
      'PUT /api/preferences/utility': () => prefs({ provider: 'claude', model: 'claude-big' }),
    });
    render(
      <>
        <SessionTitle sessionId={s.id} title="Старое" />
        <UtilityChoiceHost />
      </>,
    );
    const star = screen.getByRole('button', { name: 'Перегенерировать название' });
    star.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Выберите служебную модель' });
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Claude' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Выбрать и продолжить' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Перегенерировать название' })).toHaveFocus());
  });
});

describe('a toast with an action', () => {
  it('has a role, the action and a labelled «×» in one row below the text', () => {
    useStore.getState().pushToast({ title: 'Название не сгенерировано', text: 'Причина', color: 'var(--bad)', action: { label: 'Изменить служебную модель', run: () => undefined } });
    render(<Toasts />);
    const toast = screen.getByRole('alert');
    expect(toast).toHaveClass('has-action');
    const acts = toast.querySelector('.t-acts') as HTMLElement;
    expect(within(acts).getByRole('button', { name: 'Изменить служебную модель' })).toBeInTheDocument();
    expect(within(acts).getByRole('button', { name: 'Закрыть' })).toBeInTheDocument();
  });
});

// review F3 (M3, L1): the question while the choice is being saved, and two askers at once
describe('the question: saving and several askers', () => {
  /** A fetch whose PUT of the choice waits until `release()`. */
  function slowPut() {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(r => (release = r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') await gate;
        return new Response(JSON.stringify({ provider: 'claude', model: 'claude-big', options: ALL_OPTIONS }), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    return release;
  }

  it('while the choice is being saved «Отмена», Esc and a click on the scrim do nothing; the answer is true when the PUT ends', async () => {
    const release = slowPut();
    render(<UtilityChoiceHost />);
    let answer: Promise<boolean> = Promise.resolve(false);
    act(() => {
      answer = askUtilityChoice(ALL_OPTIONS);
    });
    const dialog = await screen.findByRole('dialog', { name: 'Выберите служебную модель' });
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Claude' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Выбрать и продолжить' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(dialog.parentElement!);
    expect(screen.getByRole('dialog', { name: 'Выберите служебную модель' })).toBeInTheDocument();
    expect(useUtilityAsk.getState().req).not.toBeNull();
    release();
    expect(await answer).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a late answer of a closed question does not close the one asked next', async () => {
    const first = askUtilityChoice(ALL_OPTIONS);
    const closed = useUtilityAsk.getState().req!;
    finishUtilityAsk(false, closed);
    expect(await first).toBe(false);
    const second = askUtilityChoice(ALL_OPTIONS);
    const open = useUtilityAsk.getState().req!;
    finishUtilityAsk(true, closed);
    expect(useUtilityAsk.getState().req).toBe(open);
    finishUtilityAsk(true, open);
    expect(await second).toBe(true);
  });

  it('two askers at once share one question and one answer', async () => {
    const a = askUtilityChoice(ALL_OPTIONS);
    const b = askUtilityChoice(ALL_OPTIONS);
    expect(useUtilityAsk.getState().req!.waiters).toHaveLength(2);
    finishUtilityAsk(true);
    expect(await Promise.all([a, b])).toEqual([true, true]);
    expect(useUtilityAsk.getState().req).toBeNull();
  });
});

// review F3 (L8): what the user has seen is stored per user of the browser
describe('what the user has seen is stored per user', () => {
  it('the confirmation and the model names of one user are not seen by another', () => {
    const one = prefs({ provider: 'claude', model: 'claude-big', options: [option('claude')] }).body;
    expect(chosenAutomatically(one)).toBe(true);
    markConfirmed('claude', 'claude-big');
    expect(chosenAutomatically(one)).toBe(false);
    rememberNames([option('qwen')]);
    expect(knownModelName('qwen', 'qwen-big')).toBe('Qwen Big');
    signInAs('u2');
    expect(chosenAutomatically(one)).toBe(true);
    expect(knownModelName('qwen', 'qwen-big')).toBe('qwen-big');
    signInAs('u1');
    expect(chosenAutomatically(one)).toBe(false);
    expect(knownModelName('qwen', 'qwen-big')).toBe('Qwen Big');
  });

  it('nobody signed in: nothing is stored', () => {
    useStore.setState({ auth: { kind: 'signed_out' } });
    markConfirmed('claude', 'claude-big');
    rememberNames([option('qwen')]);
    expect(localStorage.length).toBe(0);
  });
});

// review F3 (M4): the mark next to a visible label has no name of its own
describe('the provider mark and its accessible name', () => {
  it('«Служебная модель»: the current row names the provider once', async () => {
    mockFetch({ 'GET /api/preferences/sessions': () => sessionPrefs, 'GET /api/preferences/utility': () => prefs({ provider: 'claude', model: 'claude-small' }) });
    render(<SessionsPage />);
    const line = await screen.findByText(/Сейчас: Claude/);
    expect(within(line.closest('p')!).queryByRole('img')).toBeNull();
  });
});

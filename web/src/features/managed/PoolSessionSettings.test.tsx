// managed-machines-polish 7.2, design review of the part «Настройки сессий» of the form of a pool (M1–M6, m1–m4, m7).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, resetStore } from '../../test/factories';
import { PoolsAdmin } from './PoolsAdmin';
import { pool, PROVIDER } from './fixtures';

type Calls = ReturnType<typeof mockFetch>;

async function openEdit(over: Parameters<typeof pool>[0] = {}, patched = pool()) {
  const calls = mockFetch({
    'GET /api/managed/providers': () => ({ status: 200, body: { providers: [PROVIDER] } }),
    'GET /api/managed/pools': () => ({ status: 200, body: { pools: [pool(over)] } }),
    'POST /api/managed/pools/check': () => ({ status: 200, body: { ok: true } }),
    'PATCH /api/managed/pools/pool-1': () => ({ status: 200, body: patched }),
  });
  render(<PoolsAdmin />);
  const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
  await userEvent.click(within(card).getByRole('button', { name: 'Изменить' }));
  const dialog = screen.getByRole('dialog', { name: 'Изменить площадку' });
  return { calls, dialog };
}

const patches = (calls: Calls) => calls.filter(c => c.method === 'PATCH');
const field = (dialog: HTMLElement, label: string) => within(dialog).getByLabelText(label) as HTMLTextAreaElement;

async function type(el: HTMLElement, text: string) {
  await userEvent.click(el);
  await userEvent.paste(text);
}

/** The part is folded when the pool has no settings: open it. */
async function unfold(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByText(/^Настройки сессий \(\d+\)/));
}

describe('the session settings of a pool', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('M1: only the session settings changed — the PATCH carries them alone, no check, no connection settings', async () => {
    const { calls, dialog } = await openEdit();
    await unfold(dialog);
    await type(field(dialog, 'Qwen'), '{"general": {"gitCoAuthor": {"commit": false}}}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]!.body).toEqual({ sessionSettings: { qwen: { general: { gitCoAuthor: { commit: false } } } } });
    expect(calls.some(c => c.url === '/api/managed/pools/check')).toBe(false);
  });

  it('M1: other changed non-connection fields go along; a changed connection field sends the settings', async () => {
    const { calls, dialog } = await openEdit();
    await userEvent.clear(within(dialog).getByLabelText(/^Имя в списке машин/));
    await userEvent.type(within(dialog).getByLabelText(/^Имя в списке машин/), 'Новое имя');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]!.body).toEqual({ name: 'Новое имя' });
  });

  it('M1: a changed connection setting is sent in the PATCH', async () => {
    const { calls, dialog } = await openEdit();
    await userEvent.clear(within(dialog).getByLabelText(/^Регион/));
    await userEvent.type(within(dialog).getByLabelText(/^Регион/), 'eu-2');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(Object.keys(patches(calls)[0]!.body as object)).toEqual(['config']);
    expect(patches(calls)[0]!.body).toMatchObject({ config: { region: 'eu-2' } });
  });

  it('M2: three separate errors — the syntax (with the engine reason), not an object, the size', async () => {
    const { dialog } = await openEdit();
    await unfold(dialog);
    const qwen = field(dialog, 'Qwen');
    await type(qwen, '{oops');
    await userEvent.tab();
    expect(await within(dialog).findByText(/^Некорректный JSON/)).toBeInTheDocument();
    await userEvent.clear(qwen);
    await type(qwen, '[1]');
    await userEvent.tab();
    expect(await within(dialog).findByText('Нужен JSON-объект, не массив и не значение')).toBeInTheDocument();
    await userEvent.clear(qwen);
    fireEvent.change(qwen, { target: { value: JSON.stringify({ x: 'y'.repeat(33 * 1024) }) } });
    await userEvent.tab();
    expect(await within(dialog).findByText('33.0 КиБ из 32')).toBeInTheDocument();
  });

  it('M3: checked on leaving the field, then while typing after 300 ms; Save focuses the first invalid field and opens a folded part', async () => {
    const { calls, dialog } = await openEdit();
    await unfold(dialog);
    const qwen = field(dialog, 'Qwen');
    await type(qwen, '[1]');
    // not yet: the field is still the one being typed in
    expect(within(dialog).queryByText('Нужен JSON-объект, не массив и не значение')).not.toBeInTheDocument();
    await userEvent.tab();
    expect(await within(dialog).findByText('Нужен JSON-объект, не массив и не значение')).toBeInTheDocument();
    // after the first error: the answer follows the typing
    await userEvent.clear(qwen);
    await userEvent.click(qwen);
    await userEvent.paste('{"general": {"gitCoAuthor": true}}');
    await vi.waitFor(() => expect(within(dialog).queryByText('Нужен JSON-объект, не массив и не значение')).not.toBeInTheDocument(), { timeout: 1500 });
    expect(qwen).not.toHaveAttribute('aria-invalid');
    // an invalid text, the part folded: Save opens it and puts the focus into the field
    await userEvent.clear(qwen);
    await userEvent.paste('{');
    await userEvent.click(within(dialog).getByText(/^Настройки сессий \(/));
    expect(
      within(dialog)
        .getByText(/^Настройки сессий \(/)
        .closest('details'),
    ).not.toHaveAttribute('open');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(
      within(dialog)
        .getByText(/^Настройки сессий \(/)
        .closest('details'),
    ).toHaveAttribute('open');
    await vi.waitFor(() => expect(qwen).toHaveFocus());
    expect(patches(calls)).toHaveLength(0);
  });

  it('M4: the error and the hint are read together', async () => {
    const { dialog } = await openEdit();
    await unfold(dialog);
    const qwen = field(dialog, 'Qwen');
    await type(qwen, '[1]');
    await userEvent.tab();
    await within(dialog).findByText('Нужен JSON-объект, не массив и не значение');
    const ids = (qwen.getAttribute('aria-describedby') ?? '').split(' ');
    expect(ids).toHaveLength(2);
    expect(ids.map(i => document.getElementById(i)?.textContent ?? '')).toEqual([expect.stringContaining('Нужен JSON-объект'), expect.stringContaining('gitCoAuthor')]);
  });

  it('M5: no autocapitalize, autocorrect, autocomplete or spellcheck; typographic quotes become straight ones', async () => {
    const { calls, dialog } = await openEdit();
    await unfold(dialog);
    const qwen = field(dialog, 'Qwen');
    expect(qwen).toHaveAttribute('autocapitalize', 'off');
    expect(qwen).toHaveAttribute('autocorrect', 'off');
    expect(qwen).toHaveAttribute('autocomplete', 'off');
    expect(qwen).toHaveAttribute('spellcheck', 'false');
    await type(qwen, '{«general»: {«gitCoAuthor»: true}}');
    await userEvent.tab();
    expect(qwen.value).toBe('{"general": {"gitCoAuthor": true}}');
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]!.body).toEqual({ sessionSettings: { qwen: { general: { gitCoAuthor: true } } } });
  });

  it('M6: the copy of the hint', async () => {
    const { dialog } = await openEdit();
    await unfold(dialog);
    expect(
      within(dialog).getByText(
        'Пустое поле — настройки по умолчанию. Значения перекрывают настройки пользователя и проекта по ключам. Разрешены только ключи из списка провайдера; другие хаб не сохранит.',
      ),
    ).toBeInTheDocument();
  });

  it('m2, m3, m7: the example once as code, «Вставить пример» in an empty field, the documentation link on its own line, the mark of the provider in the label', async () => {
    const { dialog } = await openEdit({ sessionSettings: { claude: { attribution: { commit: '', pr: '' } } } });
    const qwen = field(dialog, 'Qwen');
    expect(qwen).not.toHaveAttribute('placeholder');
    expect(within(dialog).getAllByText(/gitCoAuthor/)).toHaveLength(1);
    expect(within(dialog).getByText(/gitCoAuthor/).tagName).toBe('CODE');
    expect(within(dialog).getAllByRole('button', { name: 'Вставить пример' })).toHaveLength(1);
    expect(within(dialog).getByRole('link', { name: 'Документация Qwen (откроется в новой вкладке)' })).toHaveTextContent('Документация ↗');
    expect(qwen.labels?.[0]?.querySelector('svg.provider-icon.qwen')).not.toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Вставить пример' }));
    expect(JSON.parse(qwen.value)).toEqual({ general: { gitCoAuthor: { commit: false, pr: false } } });
    expect(within(dialog).queryByRole('button', { name: 'Вставить пример' })).not.toBeInTheDocument();
    expect(qwen).toHaveFocus();
  });

  it('m4: the summary counts the filled fields and marks an error of a folded part', async () => {
    const { dialog } = await openEdit({ sessionSettings: { claude: { attribution: { commit: '', pr: '' } } } });
    expect(within(dialog).getByText('Настройки сессий (1)')).toBeInTheDocument();
    await type(field(dialog, 'Qwen'), '[1]');
    await userEvent.tab();
    expect(await within(dialog).findByText('Настройки сессий (2)')).toBeInTheDocument();
    expect(within(dialog).queryByText('ошибка')).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByText('Настройки сессий (2)'));
    expect(await within(dialog).findByText('ошибка')).toBeInTheDocument();
  });
  it('allowlist: a key outside it is named on the client, with the allowed keys; no request is sent', async () => {
    const { calls, dialog } = await openEdit();
    await unfold(dialog);
    const claude = field(dialog, 'Claude');
    await type(claude, '{"attribution": {"commit": ""}, "env": {"A": "1"}}');
    await userEvent.tab();
    expect(await within(dialog).findByText('Ключ env не применяется на машинах — разрешены: attribution.commit, attribution.pr, includeCoAuthoredBy')).toBeInTheDocument();
    expect(claude).toHaveAttribute('aria-invalid', 'true');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(patches(calls)).toHaveLength(0);
    // a wrong type of an allowed key is refused the same way
    await userEvent.clear(claude);
    await userEvent.paste('{"includeCoAuthoredBy": "no"}');
    await vi.waitFor(() => expect(within(dialog).getByText(/^Ключ includeCoAuthoredBy не применяется/)).toBeInTheDocument(), { timeout: 1500 });
  });

  it('empty allowlist: Codex has no field, a note instead, and nothing of it is sent', async () => {
    const { calls, dialog } = await openEdit({ sessionSettings: { codex: { model: 'x' } } });
    expect(within(dialog).getByText('Настройки сессий (0)')).toBeInTheDocument();
    await unfold(dialog);
    expect(within(dialog).queryByRole('textbox', { name: 'Codex' })).not.toBeInTheDocument();
    expect(within(dialog).getByText('Для Codex настройки сессий не поддерживаются')).toBeInTheDocument();
    await type(field(dialog, 'Claude'), '{"includeCoAuthoredBy": false}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]!.body).toEqual({ sessionSettings: { claude: { includeCoAuthoredBy: false } } });
  });
});

// «Подключить площадку» and the pools of the administrator (change compute-providers, task 10.5; Requirements «Площадка управляемых машин»,
// «Провайдеры управляемых машин и модули», «Личная машина пользователя в списке машин» — the machines of the pool).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { mockFetch, resetStore, signInAs } from '../../test/factories';
import { useStore } from '../../store';
import { MachinesPage } from '../settings/MachinesPage';
import { useT } from '../../i18n';
import { PoolsAdmin } from './PoolsAdmin';
import { forbiddenEnvName, parseGroups, parseSessionSettings } from './PoolWizard';
import { initialValues, SchemaForm, schemaConfig, schemaErrors, schemaFields, type SchemaValues } from './SchemaForm';
import { pool, PROVIDER } from './fixtures';

describe('SchemaForm', () => {
  const fields = schemaFields(PROVIDER.settingsSchema);

  it('every kind of field of the JSON Schema', () => {
    expect(fields.map(f => [f.key, f.kind, f.required])).toEqual([
      ['region', 'text', true],
      ['size', 'number', false],
      ['flavor', 'enum', false],
      ['public', 'boolean', false],
      ['notes', 'textarea', false],
      ['apiKey', 'secret', true],
    ]);
    expect(initialValues(fields, PROVIDER.settingsSchema)).toEqual({ region: '', size: '2', flavor: 'standard', public: false, notes: '', apiKey: '' });
  });

  it('validation: required, a stored secret counts as filled, numbers and bounds', () => {
    const t = (k: string, p?: Record<string, string | number>) => (p ? `${k}:${p.min}-${p.max}` : k);
    const values: SchemaValues = { region: '', size: '40', flavor: 'gpu', public: true, notes: '', apiKey: '' };
    expect(schemaErrors(fields, values, [], t)).toEqual({ region: 'managed.form.required', size: 'managed.form.range:1-16', apiKey: 'managed.form.required' });
    expect(schemaErrors(fields, { ...values, region: 'eu', size: '2.5' }, ['apiKey'], t)).toEqual({ size: 'managed.form.number' });
    expect(schemaConfig(fields, { ...values, region: ' eu-1 ', size: '4' })).toEqual({ region: 'eu-1', size: 4, flavor: 'gpu', public: true });
    expect(schemaConfig(fields, { ...values, apiKey: 's3cret' })).toMatchObject({ apiKey: 's3cret' });
  });

  it('renders the fields; a stored secret shows «задано» and the hint to keep it', async () => {
    function Host() {
      const t = useT();
      const [values, setValues] = useState(initialValues(fields, PROVIDER.settingsSchema, { region: 'eu-1' }));
      return (
        <>
          <SchemaForm fields={fields} values={values} errors={schemaErrors(fields, values, ['apiKey'], t)} secretsSet={['apiKey']} onChange={(k, v) => setValues({ ...values, [k]: v })} />
          <output data-testid="out">{JSON.stringify(schemaConfig(fields, values))}</output>
        </>
      );
    }
    render(<Host />);
    expect(screen.getByLabelText(/^Регион/)).toHaveValue('eu-1');
    expect(screen.getByLabelText(/^Ядра/)).toHaveAttribute('type', 'number');
    expect(screen.getByLabelText(/^Тип/).tagName).toBe('SELECT');
    expect(screen.getByLabelText('Публичный адрес')).not.toBeChecked();
    expect(screen.getByLabelText(/^Заметки/).tagName).toBe('TEXTAREA');
    const secret = screen.getByLabelText(/^Ключ API/);
    expect(secret).toHaveAttribute('type', 'password');
    expect(secret).toHaveAttribute('placeholder', 'Задан, введите новый для замены');
    expect(screen.getByText('задано')).toHaveClass('tag');
    expect(screen.getByText('Оставьте пустым, чтобы не менять сохранённое значение.')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Публичный адрес'));
    await userEvent.selectOptions(screen.getByLabelText(/^Тип/), 'gpu');
    expect(JSON.parse(screen.getByTestId('out').textContent!)).toEqual({ region: 'eu-1', size: 2, flavor: 'gpu', public: true });
  });

  it('the names of the agent variables the hub sets itself; groups from the text', () => {
    expect(['AGENT_TOKEN', 'hub_url', 'AGENT_HUB_MANAGED', 'QWEN_OPENAI_API_KEY'].map(forbiddenEnvName)).toEqual([true, true, true, false]);
    expect(parseGroups('agents-pilot, staff\nstaff;ops')).toEqual(['agents-pilot', 'staff', 'ops']);
  });
});

describe('PoolsAdmin', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('no providers and no pools: nothing, no «Подключить площадку»', async () => {
    const calls = mockFetch({
      'GET /api/managed/providers': () => ({ status: 200, body: { providers: [] } }),
      'GET /api/managed/pools': () => ({ status: 200, body: { pools: [] } }),
    });
    const { container } = render(<PoolsAdmin />);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('button', { name: 'Подключить площадку' })).not.toBeInTheDocument();
  });

  it('connect a pool: the form of the provider, «Проверить» ok and failed, «Сохранить» sends the settings, the variables and the common fields', { timeout: 120_000 }, async () => {
    let check = 0;
    const calls = mockFetch({
      'GET /api/managed/providers': () => ({ status: 200, body: { providers: [PROVIDER] } }),
      'GET /api/managed/pools': () => ({ status: 200, body: { pools: [] } }),
      'POST /api/managed/pools/check': () => ({ status: 200, body: ++check === 1 ? { ok: false, reason: 'неверный ключ API' } : { ok: true } }),
      'POST /api/managed/pools': () => ({ status: 201, body: pool() }),
    });
    render(<PoolsAdmin />);
    await userEvent.click(await screen.findByRole('button', { name: 'Подключить площадку' }));
    const dialog = screen.getByRole('dialog', { name: 'Подключить площадку' });
    // required fields first
    await userEvent.click(within(dialog).getByRole('button', { name: 'Проверить' }));
    expect(within(dialog).getAllByText('Обязательное поле')).toHaveLength(2);
    await userEvent.type(within(dialog).getByLabelText(/^Регион/), 'eu-1');
    await userEvent.type(within(dialog).getByLabelText(/^Ключ API/), 'k-123');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Проверить' }));
    expect(await within(dialog).findByText('Проверка не прошла: неверный ключ API')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Проверить' }));
    expect(await within(dialog).findByText('Подключение работает')).toBeInTheDocument();
    expect(calls.find(c => c.url === '/api/managed/pools/check')!.body).toEqual({ providerId: 'example', config: { region: 'eu-1', size: 2, flavor: 'standard', public: false, apiKey: 'k-123' } });
    // common settings and variables
    await userEvent.type(within(dialog).getByLabelText(/^Имя в списке машин/), 'Корпоративные машины');
    await userEvent.type(within(dialog).getByLabelText('Группы допуска'), 'agents-pilot, staff');
    // managed-open-access: the users by address (lower case, checked before saving), the text for a user without access and the text about subscriptions
    await userEvent.type(within(dialog).getByLabelText('Допуск по адресу'), 'Anna@Example.org, not-an-address');
    await userEvent.type(within(dialog).getByLabelText('Текст для пользователя без допуска'), 'Запросите доступ у отдела ИТ');
    await userEvent.type(within(dialog).getByLabelText('Текст про подписки'), 'Подписки выдаёт отдел ИТ');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(within(dialog).getByText('Не адрес электронной почты: not-an-address')).toBeInTheDocument();
    await userEvent.clear(within(dialog).getByLabelText('Допуск по адресу'));
    await userEvent.type(within(dialog).getByLabelText('Допуск по адресу'), 'Anna@Example.org');
    await userEvent.click(within(dialog).getByText('Переменные агента (0)'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Добавить переменную' }));
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Имя' }), 'AGENT_HUB_X');
    await userEvent.type(within(dialog).getByLabelText('Значение'), '1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(within(dialog).getByText('AGENT_HUB_X задаёт сам хаб')).toBeInTheDocument();
    await userEvent.clear(within(dialog).getByRole('textbox', { name: 'Имя' }));
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Имя' }), 'QWEN_OPENAI_API_KEY');
    await userEvent.click(within(dialog).getByLabelText('секрет'));
    await userEvent.clear(within(dialog).getByLabelText('Значение'));
    await userEvent.type(within(dialog).getByLabelText('Значение'), 'sk-1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(calls.some(c => c.url === '/api/managed/pools' && c.method === 'POST')).toBe(true));
    expect(calls.find(c => c.url === '/api/managed/pools' && c.method === 'POST')!.body).toEqual({
      name: 'Корпоративные машины',
      providerId: 'example',
      config: { region: 'eu-1', size: 2, flavor: 'standard', public: false, apiKey: 'k-123' },
      agentEnv: [{ name: 'QWEN_OPENAI_API_KEY', secret: true, value: 'sk-1' }],
      accessGroups: ['agents-pilot', 'staff'],
      accessUsers: ['anna@example.org'],
      accessHint: 'Запросите доступ у отдела ИТ',
      subscriptionHint: 'Подписки выдаёт отдел ИТ',
      sleepAfterMin: 120,
      diskRetentionDays: 30,
      hubUrl: null,
      sessionSettings: {},
    });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  // managed-open-access, spec managed-pool-access: a saved pool sends only what changed; the card shows the users
  it('edit a pool: the users and the hints are in the form, only a changed one is sent, the card names the users', async () => {
    const withAccess = pool({ accessUsers: ['anna@example.org'], accessHint: 'Запросите доступ у отдела ИТ', subscriptionHint: null });
    const calls = mockFetch({
      'GET /api/managed/providers': () => ({ status: 200, body: { providers: [PROVIDER] } }),
      'GET /api/managed/pools': () => ({ status: 200, body: { pools: [withAccess] } }),
      'PATCH /api/managed/pools/pool-1': () => ({ status: 200, body: withAccess }),
    });
    render(<PoolsAdmin />);
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    expect(within(card).getByText('anna@example.org')).toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: 'Изменить' }));
    const dialog = screen.getByRole('dialog', { name: 'Изменить площадку' });
    expect(within(dialog).getByLabelText('Допуск по адресу')).toHaveValue('anna@example.org');
    expect(within(dialog).getByLabelText('Текст для пользователя без допуска')).toHaveValue('Запросите доступ у отдела ИТ');
    expect(within(dialog).getByLabelText('Текст про подписки')).toHaveValue('');
    await userEvent.type(within(dialog).getByLabelText('Текст про подписки'), 'Подписки выдаёт отдел ИТ');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(calls.some(c => c.method === 'PATCH')).toBe(true));
    expect(calls.find(c => c.method === 'PATCH')!.body).toEqual({ subscriptionHint: 'Подписки выдаёт отдел ИТ' });
  });

  it('edit a pool: secrets show «задано», an empty secret is not sent; 503 encryption_key_missing is explained', async () => {
    const calls = mockFetch({
      'GET /api/managed/providers': () => ({ status: 200, body: { providers: [PROVIDER] } }),
      'GET /api/managed/pools': () => ({ status: 200, body: { pools: [pool()] } }),
      'PATCH /api/managed/pools/pool-1': () => ({ status: 503, body: { error: 'encryption_key_missing' } }),
    });
    render(<PoolsAdmin />);
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    expect(within(card).getByText('работает')).toBeInTheDocument();
    expect(within(card).getByText('agents-pilot')).toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: 'Изменить' }));
    const dialog = screen.getByRole('dialog', { name: 'Изменить площадку' });
    expect(within(dialog).getByLabelText(/^Ключ API/)).toHaveValue('');
    expect(within(dialog).getByLabelText(/^Ключ API/)).toHaveAttribute('placeholder', 'Задан, введите новый для замены');
    expect(within(dialog).getAllByPlaceholderText('Задан, введите новый для замены')).toHaveLength(2);
    // the rare parts are folded: the multi-line settings and the variables of the agent; the rule of saving is written
    expect(within(dialog).getByText('Дополнительно').closest('details')).not.toHaveAttribute('open');
    expect(within(dialog).getByText('Переменные агента (2)').closest('details')).not.toHaveAttribute('open');
    expect(within(dialog).getByText(/«Сохранить» проверяет подключение, только если изменились настройки подключения/)).toBeInTheDocument();
    expect(within(dialog).getByText('мин')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('У хаба нет ключа шифрования: секреты нельзя сохранить')).toBeInTheDocument();
    const body = calls.find(c => c.method === 'PATCH')!.body as Record<string, unknown>;
    // nothing was changed: nothing is sent (an empty secret and the stored variables stay as they are on the hub)
    expect(body).toEqual({});
  });

  it('disable, «Удалить» off while the pool has machines, the machines of the pool with «Усыпить» and «Удалить машину и диск»', async () => {
    const calls = mockFetch({
      'GET /api/managed/providers': () => ({ status: 200, body: { providers: [PROVIDER] } }),
      'GET /api/managed/pools': () => ({ status: 200, body: { pools: [pool()] } }),
      'PATCH /api/managed/pools/pool-1': () => ({ status: 200, body: pool({ status: 'disabled' }) }),
      'DELETE /api/managed/pools/pool-1': () => ({ status: 409, body: { error: 'pool_has_machines' } }),
      'GET /api/managed/pools/pool-1/machines': () => ({
        status: 200,
        body: {
          machines: [
            {
              runnerId: 'r-a',
              userId: 'u1',
              userEmail: 'alice@example.com',
              poolId: 'pool-1',
              phase: 'asleep',
              reasons: [],
              sleepsAt: null,
              updateTo: null,
              failure: null,
              diskDeleteAfter: null,
              startedAt: null,
              stoppedAt: '2026-12-16T08:00:00Z',
              agentVersion: '0.13.0',
            },
            {
              runnerId: 'r-b',
              userId: 'u2',
              userEmail: 'bob@example.com',
              poolId: 'pool-1',
              phase: 'running',
              reasons: [],
              sleepsAt: null,
              updateTo: null,
              failure: null,
              diskDeleteAfter: '2027-01-15T10:00:00Z',
              startedAt: '2026-12-16T09:00:00Z',
              stoppedAt: null,
              agentVersion: '0.13.0',
            },
          ],
        },
      }),
      'DELETE /api/managed/machines/r-a': () => ({ status: 204 }),
    });
    render(<PoolsAdmin />);
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    await userEvent.click(within(card).getByRole('button', { name: 'Приостановить выдачу машин' }));
    expect(calls.find(c => c.method === 'PATCH')!.body).toEqual({ disabled: true });
    // a pool with machines: «Удалить» is off and says why, the link opens the machines
    expect(within(card).getByRole('button', { name: 'Удалить' })).toBeDisabled();
    expect(within(card).getByRole('button', { name: 'Удалить' })).toHaveAccessibleDescription('Площадку с машинами удалить нельзя — сначала удалите их: Машины (2)');
    await userEvent.click(within(card).getAllByRole('button', { name: 'Машины (2)' })[0]!);
    const alice = await within(card).findByRole('listitem', { name: 'alice@example.com' });
    expect(alice).toHaveTextContent('Спит');
    expect(alice).toHaveTextContent('агент 0.13.0');
    const bob = within(card).getByRole('listitem', { name: 'bob@example.com' });
    expect(bob).toHaveTextContent('В сети');
    expect(bob).toHaveTextContent('Диск будет удалён 15 янв 2027');
    expect(bob).toHaveTextContent('Пользователь отключён или потерял допуск к площадке.');
    expect(within(bob).getByRole('button', { name: 'Усыпить машину' })).toBeInTheDocument();
    expect(within(alice).queryByRole('button', { name: 'Усыпить машину' })).not.toBeInTheDocument();
    // «Удалить машину и диск» is in «⋯», not in the row; the confirmation asks for the e-mail of the owner
    expect(within(alice).queryByRole('button', { name: 'Удалить машину и диск' })).not.toBeInTheDocument();
    await userEvent.click(within(alice).getByRole('button', { name: 'Действия с машиной alice@example.com' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Удалить машину и диск' }));
    const ask = within(alice).getByRole('group', { name: /^Удалить машину alice@example\.com вместе с диском\?/ });
    const del = within(ask).getByRole('button', { name: 'Удалить машину и диск' });
    expect(del).toBeDisabled();
    await userEvent.type(within(ask).getByLabelText('Введите alice@example.com, чтобы подтвердить'), 'bob@example.com');
    expect(del).toBeDisabled();
    await userEvent.clear(within(ask).getByLabelText('Введите alice@example.com, чтобы подтвердить'));
    await userEvent.type(within(ask).getByLabelText('Введите alice@example.com, чтобы подтвердить'), 'alice@example.com');
    await userEvent.click(del);
    await vi.waitFor(() => expect(calls.some(c => c.method === 'DELETE' && c.url === '/api/managed/machines/r-a')).toBe(true));
  });

  // managed-machines-polish 7.1 (D4): «Настройки сессий» — a JSON field per provider with the capability, checked here and by the hub
  it('session settings: the fields of the providers, a check on the client, the error of the hub with the key under the field of Qwen, the object in the body', async () => {
    let patches = 0;
    const calls = mockFetch({
      'GET /api/managed/providers': () => ({ status: 200, body: { providers: [PROVIDER] } }),
      'GET /api/managed/pools': () => ({ status: 200, body: { pools: [pool({ sessionSettings: { claude: { attribution: { commit: '', pr: '' } } } })] } }),
      // as the real hub: 400 naming the provider and the key outside its allowlist
      'PATCH /api/managed/pools/pool-1': () =>
        ++patches === 1
          ? { status: 400, body: { error: 'invalid_request', provider: 'qwen', key: 'general.gitCoAuthor.other', message: 'Настройки сессий qwen: the key general.gitCoAuthor.other is not allowed' } }
          : { status: 200, body: pool() },
    });
    render(<PoolsAdmin />);
    const card = await screen.findByRole('listitem', { name: 'Корпоративные машины' });
    await userEvent.click(within(card).getByRole('button', { name: 'Изменить' }));
    const dialog = screen.getByRole('dialog', { name: 'Изменить площадку' });
    // a pool with settings: the part is open, the stored object is shown
    expect(within(dialog).getByText('Настройки сессий (1)').closest('details')).toHaveAttribute('open');
    const claude = within(dialog).getByLabelText('Claude');
    const qwen = within(dialog).getByLabelText('Qwen');
    expect(JSON.parse((claude as HTMLTextAreaElement).value)).toEqual({ attribution: { commit: '', pr: '' } });
    expect(within(dialog).getByRole('link', { name: 'Документация Qwen (откроется в новой вкладке)' })).toHaveAttribute('href', expect.stringMatching(/^https:\/\//));
    // Codex takes no settings: a note, no field
    expect(within(dialog).queryByLabelText('Codex')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Для Codex настройки сессий не поддерживаются')).toBeInTheDocument();
    // the client: not an object
    await userEvent.click(qwen);
    await userEvent.paste('[1, 2]');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(within(dialog).getByText('Нужен JSON-объект, не массив и не значение')).toBeInTheDocument();
    expect(qwen).toHaveAttribute('aria-invalid', 'true');
    expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(0);
    // the hub refuses a key the client let through: the text under that field names the key
    await userEvent.clear(qwen);
    await userEvent.click(qwen);
    await userEvent.paste('{"general": {"gitCoAuthor": {"commit": false}}}');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText(/^Ключ general\.gitCoAuthor\.other не применяется на машинах — разрешены: general\.gitCoAuthor\.commit/)).toBeInTheDocument();
    expect(qwen).toHaveAttribute('aria-invalid', 'true');
    // the field gets the focus, the footer says what was not saved, the error of a save is an alert
    await vi.waitFor(() => expect(qwen).toHaveFocus());
    expect(within(dialog).getByText('Не сохранено: настройки сессий Qwen')).toBeInTheDocument();
    expect(within(dialog).getByText(/^Ключ general\.gitCoAuthor\.other/)).toHaveAttribute('role', 'alert');
    expect(calls.find(c => c.method === 'PATCH')!.body).toMatchObject({
      sessionSettings: { claude: { attribution: { commit: '', pr: '' } }, qwen: { general: { gitCoAuthor: { commit: false } } } },
    });
    // emptied fields: the providers leave the object
    await userEvent.clear(claude);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(calls.filter(c => c.method === 'PATCH')).toHaveLength(2));
    expect((calls.filter(c => c.method === 'PATCH')[1]!.body as Record<string, unknown>).sessionSettings).toEqual({ qwen: { general: { gitCoAuthor: { commit: false } } } });
  });

  it('parseSessionSettings: empty, an object, a syntax error with the place, not an object, too large, typographic quotes', () => {
    expect(parseSessionSettings('  ')).toEqual({ value: null });
    expect(parseSessionSettings('{"a": 1}')).toEqual({ value: { a: 1 } });
    expect(parseSessionSettings('{«a»: “b”}')).toEqual({ value: { a: 'b' } });
    for (const bad of ['[1]', '"x"', 'null', '1']) expect(parseSessionSettings(bad)).toEqual({ error: { key: 'managed.pool.sessionSettingsNotObject', params: {} } });
    const syntax = parseSessionSettings('{oops');
    expect(syntax).toMatchObject({ error: { key: expect.stringMatching(/^managed\.pool\.sessionSettingsSyntax/) } });
    const place = parseSessionSettings('{\n  "a": 1,\n  b: 2\n}');
    expect(place).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxExpectedKey', params: { line: 3, column: 3 } } });
    expect(parseSessionSettings('{"a": 1')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxUnclosed', params: { line: 1, column: 8, bracket: '{' } } });
    expect(parseSessionSettings('{"a": [1, 2}')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxAt', params: { line: 1, column: 12 } } });
    expect(parseSessionSettings('{"a": [1, 2')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxUnclosed', params: { bracket: '[' } } });
    expect(parseSessionSettings('{"a": 1,}')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxTrailingComma', params: { line: 1, column: 9 } } });
    expect(parseSessionSettings('{"a": [1,]}')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxTrailingComma' } });
    expect(parseSessionSettings('{"a":')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxUnexpectedEnd', params: { line: 1, column: 6 } } });
    expect(parseSessionSettings('{"a": 1} x')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxAt', params: { line: 1, column: 10 } } });
    expect(parseSessionSettings('{"a": tru}')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsSyntaxAt', params: { column: 7 } } });
    expect(parseSessionSettings('{"env": {"A": "1"}}', 'claude')).toMatchObject({ error: { key: 'managed.pool.sessionSettingsKeyNotAllowed', params: { key: 'env' } } });
    expect(parseSessionSettings('{"includeCoAuthoredBy": false}', 'claude')).toEqual({ value: { includeCoAuthoredBy: false } });
    expect(parseSessionSettings(JSON.stringify({ x: 'y'.repeat(33 * 1024) }))).toMatchObject({ error: { key: 'managed.pool.sessionSettingsTooLarge', params: { size: '33.0' } } });
  });

  it('a user who is not an administrator: «Машины» has no pools and no session settings', async () => {
    const calls = mockFetch({ 'GET /api/runners': () => ({ status: 200, body: { runners: [], agentVersion: '0.14.0' } }) });
    signInAs('u-user');
    render(<MachinesPage />);
    await vi.waitFor(() => expect(calls.some(c => c.url === '/api/runners')).toBe(true));
    expect(calls.some(c => c.url.startsWith('/api/managed/'))).toBe(false);
    expect(screen.queryByText('Настройки сессий')).not.toBeInTheDocument();
    expect(useStore.getState().auth.kind).toBe('signed_in');
  });
});

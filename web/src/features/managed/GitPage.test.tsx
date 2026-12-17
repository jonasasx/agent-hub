// «Настройки → Git» and «Настройки → Git-хосты» (change compute-providers, task 10.6; specs git-credentials, workspace-repos).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GitCredentialView, GitHostView } from '../../api/types';
import { mockFetch, resetStore } from '../../test/factories';
import { availablePages } from '../settings/pages';
import { GitHostsPage, GitPage } from './GitPage';

const host = (over: Partial<GitHostView> = {}): GitHostView => ({
  id: 'h1',
  host: 'gitlab.example.com',
  kind: 'gitlab',
  oauthClientId: 'app-1',
  hasSecret: true,
  scopes: 'read_user read_repository write_repository',
  redirectUri: 'https://hub.example.com/git/oauth/callback',
  createdAt: '2026-12-01T10:00:00Z',
  ...over,
});

const cred = (over: Partial<GitCredentialView> = {}): GitCredentialView => ({
  hostId: 'h1',
  host: 'gitlab.example.com',
  hostKind: 'gitlab',
  kind: 'oauth',
  username: 'alice',
  state: 'ok',
  createdAt: '2026-12-10T10:00:00Z',
  lastUsedAt: null,
  rejectedAt: null,
  ...over,
});

function routes(creds: GitCredentialView[], extra: Parameters<typeof mockFetch>[0] = {}) {
  return mockFetch({
    'GET /api/git/hosts': () => ({ status: 200, body: { hosts: [host(), host({ id: 'h2', host: 'git.example.org', kind: 'token', oauthClientId: null, hasSecret: false })] } }),
    'GET /api/git/credentials': () => ({ status: 200, body: { credentials: creds } }),
    'GET /api/preferences/home-repo': () => ({ status: 200, body: { remote: null, folder: null } }),
    ...extra,
  });
}

describe('Settings → Git', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('the pages: «Git» for everybody, «Git-хосты» only for the administrator', () => {
    const ids = (isAdmin: boolean) => availablePages({ isAdmin, hasSubs: false, hasDesktop: false }).map(p => p.id);
    expect(ids(false)).toContain('git');
    expect(ids(false)).not.toContain('git-hosts');
    expect(ids(true)).toContain('git-hosts');
  });

  it('hosts with the credential of the user: OAuth link, «Указать токен», the states', async () => {
    routes([cred({ kind: 'oauth', state: 'relogin' })]);
    render(<GitPage />);
    const gl = await screen.findByRole('listitem', { name: 'gitlab.example.com' });
    // one sign of the error: the dot and the banner, no tag beside them (UI review 1)
    expect(within(gl).getAllByText('Нужно войти заново')).toHaveLength(1);
    expect(within(gl).getByText('alice')).toBeInTheDocument();
    expect(within(gl).getByText('OAuth')).toBeInTheDocument();
    expect(within(gl).getByRole('link', { name: 'Войти заново' })).toHaveAttribute('href', '/git/oauth/start?hostId=h1');
    expect(within(gl).getByRole('link', { name: 'Войти заново' })).toHaveClass('primary');
    const tok = screen.getByRole('listitem', { name: 'git.example.org' });
    expect(within(tok).getByText('вход не выполнен')).toBeInTheDocument();
    expect(within(tok).queryByRole('link')).not.toBeInTheDocument();
    expect(within(tok).getByRole('button', { name: 'Указать токен' })).toBeInTheDocument();
  });

  it('a host without a credential offers «Войти через GitLab»; git got a refusal shows the date', async () => {
    routes([cred({ hostId: 'h2', host: 'git.example.org', kind: 'token', state: 'rejected', rejectedAt: '2026-12-15T09:00:00Z' })]);
    render(<GitPage />);
    const gl = await screen.findByRole('listitem', { name: 'gitlab.example.com' });
    expect(within(gl).getByRole('link', { name: 'Войти через GitLab' })).toHaveAttribute('href', '/git/oauth/start?hostId=h1');
    const tok = screen.getByRole('listitem', { name: 'git.example.org' });
    expect(within(tok).getAllByText('git получил отказ')).toHaveLength(1);
    expect(within(tok).getByText(/Git сообщил 15 дек/)).toBeInTheDocument();
    // the main action of a token host with an error is the token
    expect(within(tok).getByRole('button', { name: 'Указать токен' })).toHaveClass('primary');
    expect(within(tok).getByText('Токен')).toBeInTheDocument();
  });

  it('a personal token: PUT with the user name; «Выйти» deletes the credential; nothing is echoed back', async () => {
    const calls = routes([cred()], {
      'PUT /api/git/credentials/h2': () => ({ status: 200, body: cred({ hostId: 'h2', host: 'git.example.org', kind: 'token' }) }),
      'DELETE /api/git/credentials/h1': () => ({ status: 204 }),
    });
    render(<GitPage />);
    const tok = await screen.findByRole('listitem', { name: 'git.example.org' });
    await userEvent.click(within(tok).getByRole('button', { name: 'Указать токен' }));
    const form = within(tok).getByRole('form', { name: 'Токен для git.example.org' });
    await userEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    expect(within(form).getAllByText('Обязательное поле')).toHaveLength(2);
    await userEvent.type(within(form).getByLabelText('Имя пользователя на хосте'), 'alice');
    await userEvent.type(within(form).getByLabelText('Личный токен доступа'), 'glpat-xyz');
    await userEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ username: 'alice', token: 'glpat-xyz' }));
    const gl = screen.getByRole('listitem', { name: 'gitlab.example.com' });
    // «Выйти» is not red and says what it changes before it signs out
    expect(within(gl).getByRole('button', { name: 'Выйти' })).not.toHaveClass('danger-text');
    await userEvent.click(within(gl).getByRole('button', { name: 'Выйти' }));
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
    const ask = within(gl).getByRole('group', { name: /^Выйти из gitlab\.example\.com\?/ });
    expect(ask).toHaveTextContent('git на вашей машине не получит доступ к этому хосту');
    await userEvent.click(within(ask).getByRole('button', { name: 'Выйти' }));
    await vi.waitFor(() => expect(calls.some(c => c.method === 'DELETE' && c.url === '/api/git/credentials/h1')).toBe(true));
  });

  it('the home repository: git@ is sent as https, the folder from the remote is the hint, a bad folder is refused', async () => {
    const calls = routes([], {
      'PUT /api/preferences/home-repo': init => ({ status: 200, body: { remote: JSON.parse(String(init?.body)).remote, folder: 'notes' } }),
    });
    render(<GitPage />);
    const remote = await screen.findByLabelText('Адрес репозитория');
    expect(screen.getByText('Адрес вида https://host/path.git. Адреса git@host:path.git тоже подойдут — клонируются по https.')).toBeInTheDocument();
    await userEvent.type(remote, 'git@gitlab.example.com:alice/notes.git');
    expect(screen.getByText('Репозиторий будет в ~/notes')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Папка'), '../etc');
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(screen.getByText('Имя одной папки без /, \\, .. и точки в начале')).toBeInTheDocument();
    expect(calls.some(c => c.method === 'PUT')).toBe(false);
    await userEvent.clear(screen.getByLabelText('Папка'));
    await userEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ remote: 'https://gitlab.example.com/alice/notes.git', folder: null }));
    expect(await screen.findByRole('button', { name: 'Очистить' })).toBeInTheDocument();
  });
});

describe('Settings → Git-хосты (admin)', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('lists the hosts with the callback address; adds a GitLab host with the application; the secret is «задано» on edit', async () => {
    const calls = mockFetch({
      'GET /api/git/hosts': () => ({ status: 200, body: { hosts: [host()] } }),
      'POST /api/git/hosts': () => ({ status: 201, body: host({ id: 'h3', host: 'gl.corp.example' }) }),
      'PATCH /api/git/hosts/h1': () => ({ status: 200, body: host() }),
    });
    render(<GitHostsPage />);
    const card = await screen.findByRole('listitem', { name: 'gitlab.example.com' });
    expect(within(card).getByText('https://hub.example.com/git/oauth/callback')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Скопировать' })).toBeInTheDocument();
    expect(within(card).getByText('Права доступа (scopes)')).toBeInTheDocument();
    expect(within(card).getByText('задано')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Добавить хост' }));
    const form = screen.getByRole('form', { name: 'Добавить хост' });
    await userEvent.type(within(form).getByLabelText('Хост'), 'https://gl.corp.example/');
    await userEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    expect(within(form).getAllByText('Обязательное поле')).toHaveLength(2);
    await userEvent.type(within(form).getByLabelText('Идентификатор приложения'), 'app-2');
    await userEvent.type(within(form).getByLabelText(/^Секрет приложения/), 'shh');
    await userEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() =>
      expect(calls.find(c => c.method === 'POST')?.body).toEqual({
        host: 'gl.corp.example',
        kind: 'gitlab',
        oauthClientId: 'app-2',
        scopes: 'read_user read_repository write_repository',
        oauthSecret: 'shh',
      }),
    );
    await userEvent.click(within(screen.getByRole('listitem', { name: 'gitlab.example.com' })).getByRole('button', { name: 'Изменить' }));
    const edit = screen.getByRole('form', { name: 'Хост gitlab.example.com' });
    expect(within(edit).getByLabelText(/^Секрет приложения/)).toHaveAttribute('placeholder', 'Задан, введите новый для замены');
    await userEvent.click(within(edit).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(calls.find(c => c.method === 'PATCH')?.body).toEqual({ oauthClientId: 'app-1', scopes: 'read_user read_repository write_repository' }));
  });

  it('a token-only host needs no application', async () => {
    const calls = mockFetch({
      'GET /api/git/hosts': () => ({ status: 200, body: { hosts: [] } }),
      'POST /api/git/hosts': () => ({ status: 201, body: host({ kind: 'token' }) }),
    });
    render(<GitHostsPage />);
    expect(await screen.findByText('Git-хостов пока нет.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Добавить хост' }));
    const form = screen.getByRole('form', { name: 'Добавить хост' });
    await userEvent.type(within(form).getByLabelText('Хост'), 'git.example.org');
    await userEvent.selectOptions(within(form).getByLabelText('Вид'), 'token');
    expect(within(form).queryByLabelText('Идентификатор приложения')).not.toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    await vi.waitFor(() => expect(calls.find(c => c.method === 'POST')?.body).toEqual({ host: 'git.example.org', kind: 'token', oauthClientId: null }));
  });
});

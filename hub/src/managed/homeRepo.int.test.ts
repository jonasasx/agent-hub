// compute-providers 6.1, 6.3, 6.4 (design D9, session-folder): the home repository of the profile (`git@` → https, a bad folder 400), its clone when a
// managed machine connects (sessions wait for it and start in `~/<folder>`; a failed clone shows on the card, sessions start in the home folder), and the
// clone of a project repository before the first session of the project (502 `workspace_prepare_failed` when it fails).
// Requirements: Домашний репозиторий пользователя; Клон домашнего репозитория; Клон репозитория проекта при первой сессии; Рабочая папка сессии
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HomeRepoView } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { waitFor } from '../test/harness.js';
import { managedProjectDir } from '../sessions/service.js';

describe('managedProjectDir (session-folder on a managed machine)', () => {
  const home = '/home/agent';
  it('no project — the default folder (the home repository)', () => {
    expect(managedProjectDir(home, '/home/agent/notes', false, undefined)).toEqual({ cwd: '/home/agent/notes', cloneFrom: null });
  });
  it('a project with a remote and no folder — ~/<last segment>, cloned from the remote', () => {
    expect(managedProjectDir(home, '/home/agent/notes', false, { folder: null, remote: 'git@gitlab.example.com:team/app.git' })).toEqual({
      cwd: '/home/agent/app',
      cloneFrom: 'https://gitlab.example.com/team/app.git',
    });
  });
  it('a project with a folder — inside the default folder, cloned there from its remote', () => {
    expect(managedProjectDir(home, '/home/agent/notes', false, { folder: 'infra/dns', remote: 'https://gitlab.example.com/team/dns.git' })).toEqual({
      cwd: '/home/agent/notes/infra/dns',
      cloneFrom: 'https://gitlab.example.com/team/dns.git',
    });
  });
  it('a project without a remote, or with one the hub cannot clone — the general rule', () => {
    expect(managedProjectDir(home, home, false, { folder: null, remote: null })).toEqual({ cwd: home, cloneFrom: null });
    expect(managedProjectDir(home, home, false, { folder: null, remote: 'ssh://x/y.git' })).toEqual({ cwd: home, cloneFrom: null });
    expect(managedProjectDir('C:\\Users\\a', 'C:\\Users\\a', true, { folder: null, remote: 'https://h.example/t/app.git' })).toEqual({
      cwd: 'C:\\Users\\a\\app',
      cloneFrom: 'https://h.example/t/app.git',
    });
  });
});

describe('repositories on a managed machine (integration, process provider)', () => {
  let t: ManagedTestHub;
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub();
    poolId = (await t.createPool()).id;
  });
  afterAll(async () => {
    await t.close();
  });

  const launch = (cookie: string, runnerId: string, projectId?: string) =>
    t.api(cookie, 'POST', '/api/sessions', { runnerId, model: 'm1', prompt: 'hi', permissionMode: 'default', provider: 'qwen', ...(projectId ? { projectId } : {}) });

  it('the home repository of the profile: git@ becomes https, the folder from the remote; a bad folder is 400 and nothing changes', async () => {
    const cookie = await t.loginAs('prefs@example.com');
    expect((await t.api(cookie, 'GET', '/api/preferences/home-repo')).json()).toEqual({ remote: null, folder: null });
    const put = await t.api(cookie, 'PUT', '/api/preferences/home-repo', { remote: 'git@gitlab.example.com:alice/notes.git' });
    expect(put.json()).toEqual({ remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' });
    for (const folder of ['../etc', 'a/b', '.hidden']) {
      const bad = await t.api(cookie, 'PUT', '/api/preferences/home-repo', { remote: 'https://gitlab.example.com/alice/notes.git', folder });
      expect({ folder, status: bad.statusCode, error: bad.json().error }).toEqual({ folder, status: 400, error: 'invalid_request' });
    }
    expect((await t.api(cookie, 'PUT', '/api/preferences/home-repo', { remote: 'ftp://x/y' })).statusCode).toBe(400);
    expect((await t.api(cookie, 'GET', '/api/preferences/home-repo')).json() as HomeRepoView).toEqual({ remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' });
    expect((await t.api(cookie, 'PUT', '/api/preferences/home-repo', { remote: null })).json()).toEqual({ remote: null, folder: null });
  });

  it('the first start clones the home repository; the first session waits and starts in ~/notes; the default folder is it', async () => {
    const cookie = await t.loginAs('home@example.com');
    await t.api(cookie, 'PUT', '/api/preferences/home-repo', { remote: 'https://gitlab.example.com/alice/notes.git' });
    const m = await t.machineOf(cookie, poolId);
    expect((await launch(cookie, m.id)).statusCode).toBe(202);
    await t.phase(m.id, 'running');
    await waitFor(async () => t.hub.agents.isOnline(m.id) && !t.hub.managed.homeClone(m.id));
    expect(readFileSync(join(t.home(m.id), 'notes', 'README.md'), 'utf8')).toContain('https://gitlab.example.com/alice/notes.git');
    const res = await launch(cookie, m.id);
    expect(res.statusCode).toBe(201);
    expect(res.json().cwd).toBe(join(t.home(m.id), 'notes'));
    const view = await t.machineOf(cookie, poolId);
    expect(view.defaultDir).toBe(join(t.home(m.id), 'notes'));
    expect(view.managed).toMatchObject({ homeRepoError: null, cloning: null });
  });

  it('a failed clone of the home repository shows on the card; sessions start in the home folder', async () => {
    const cookie = await t.loginAs('nocreds@example.com');
    await t.api(cookie, 'PUT', '/api/preferences/home-repo', { remote: 'https://gitlab.example.com/alice/private.git' });
    const m = await t.machineOf(cookie, poolId);
    t.control(m.id, 'clone-fail', 'fatal: Authentication failed for https://gitlab.example.com/alice/private.git');
    const userId = await t.userId('nocreds@example.com');
    await t.hub.managed.ensureRunning(userId, m.id);
    const view = await t.machineOf(cookie, poolId);
    expect(view.managed?.homeRepoError).toBe('sign in to gitlab.example.com in «Settings → Git»');
    expect(existsSync(join(t.home(m.id), 'private'))).toBe(false);
    const res = await launch(cookie, m.id);
    expect(res.statusCode).toBe(201);
    expect(res.json().cwd).toBe(t.home(m.id));
  });

  it('the first session of a project with a remote clones it into ~/<name>; the second does not; a failed clone is 502', async () => {
    const cookie = await t.loginAs('proj@example.com');
    const userId = await t.userId('proj@example.com');
    const m = await t.machineOf(cookie, poolId);
    await t.hub.managed.ensureRunning(userId, m.id);
    const project = (await t.api(cookie, 'POST', '/api/catalog/projects', { name: 'App', remote: 'https://gitlab.example.com/team/app.git' })).json();
    const first = await launch(cookie, m.id, project.id);
    expect(first.statusCode).toBe(201);
    expect(first.json().cwd).toBe(join(t.home(m.id), 'app'));
    expect(readFileSync(join(t.home(m.id), 'app', 'README.md'), 'utf8')).toContain('team/app.git');
    t.control(m.id, 'clone-fail', 'remote: HTTP Basic: Access denied (403)');
    const second = await launch(cookie, m.id, project.id);
    expect(second.statusCode).toBe(201);
    const broken = (await t.api(cookie, 'POST', '/api/catalog/projects', { name: 'Broken', remote: 'https://gitlab.example.com/team/broken.git' })).json();
    const failed = await launch(cookie, m.id, broken.id);
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ error: 'workspace_prepare_failed', remote: 'https://gitlab.example.com/team/broken.git' });
    expect(failed.json().message).toMatch(/Access denied|sign in to gitlab\.example\.com/);
    t.control(m.id, 'clone-fail', null);
  });
});

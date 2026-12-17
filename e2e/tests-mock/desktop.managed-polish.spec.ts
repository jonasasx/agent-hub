// managed-machines-polish 8.4 (D5, D6) over the mock hub: the draft on a managed machine that sleeps or was never created shows the field «Подписка» and no
// «агент устарел»; the icon «Машины» has no red dot while the managed machine sleeps or was never created, and has one when it failed.
import { expect, test, type Page } from '@playwright/test';
import { MockHub } from '../mock/hub.js';
import { installMultiUser, MACHINES } from '../mock/multiuser.js';
import { ManagedMock, type ManagedOptions } from '../mock/managed.js';
import { openPoolForm, walkSessionSettings } from './managed-polish.helpers.js';

/** The ordinary machines are all online: a dot on «Машины» could come only from the managed one. */
async function setup(page: Page, opts: ManagedOptions) {
  const hub = new MockHub({ tabs: [1], subscriptions: true });
  for (const id of ['x1', 'hp', 'vm']) hub.runnerPatch[id] = { online: true };
  await hub.install(page);
  await installMultiUser(page, hub, { role: 'admin' });
  const machines = MACHINES.filter(m => m.state === 'active').map(m => ({ ...m, online: true }));
  const managed = new ManagedMock(hub, { machines, ...opts });
  await managed.install(page);
  return { hub, managed };
}

const machinesIcon = (page: Page) => page.locator('button.tw-ri[data-id="machines"]');
const chip = (page: Page) => page.getByRole('list', { name: 'Машины' }).getByRole('button', { name: /^Корпоративные машины/ });

for (const phase of ['absent', 'asleep'] as const) {
  test(`a managed machine in phase ${phase}: the draft shows «Подписка» without «устарел»; no red dot on «Машины»`, async ({ page }) => {
    test.setTimeout(120_000);
    await setup(page, { phase });
    await page.goto('/', { timeout: 90_000 });
    await expect(page.getByRole('list', { name: 'Машины' })).toBeVisible({ timeout: 30_000 });
    await expect(machinesIcon(page)).toBeVisible();
    await expect(machinesIcon(page).locator('.tw-bdg.dot')).toHaveCount(0);
    await chip(page).click();
    await page
      .getByRole('menu', { name: /Корпоративные машины/ })
      .getByRole('menuitem', { name: 'Новая сессия' })
      .click();
    await expect(page.getByRole('button', { name: 'Машина: Корпоративные машины' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Подписка/ })).toBeVisible();
    await expect(page.getByText(/устарел/)).toHaveCount(0);
  });
}

test('a managed machine in «Сбой»: a red dot on «Машины» with «Корпоративные машины: сбой»', async ({ page }) => {
  test.setTimeout(120_000);
  await setup(page, { phase: 'failed', failStart: 'машина не подключилась за 180 с' });
  await page.goto('/', { timeout: 90_000 });
  await expect(page.getByRole('list', { name: 'Машины' })).toBeVisible({ timeout: 30_000 });
  await expect(machinesIcon(page).locator('.tw-bdg.dot')).toHaveCount(1);
  await expect(machinesIcon(page)).toHaveAttribute('aria-label', /Корпоративные машины: сбой/);
});

// 7.2: the part «Настройки сессий» of the form of a pool: the states empty, filled, syntax error; the monospace field as the one exception of the
// control look; no sideways scroll (shots go to SHOTS_DIR when it is set; the phone width — phone.managed-polish.spec.ts)
for (const theme of ['dark', 'light'] as const) {
  test(`the session settings of a pool, ${theme}, 1440 px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
    await page.setViewportSize({ width: 1440, height: 900 });
    await setup(page, { phase: 'running' });
    const edit = await openPoolForm(page);
    await walkSessionSettings(page, edit, theme, 1440, false);
  });
}

test('saving the session settings alone sends them alone', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { managed } = await setup(page, { phase: 'running' });
  const edit = await openPoolForm(page);
  const sent = page.waitForRequest(r => r.method() === 'PATCH' && /\/api\/managed\/pools\/[^/]+$/.test(r.url()));
  await edit.getByRole('textbox', { name: 'Qwen', exact: true }).fill('{"general": {"gitCoAuthor": {"commit": false}}}');
  await edit.getByRole('button', { name: 'Сохранить' }).click();
  expect((await sent).postDataJSON()).toEqual({ sessionSettings: { claude: { attribution: { commit: '', pr: '' } }, qwen: { general: { gitCoAuthor: { commit: false } } } } });
  await expect(edit).toHaveCount(0);
  expect(managed.pools[0]).toMatchObject({ status: 'ok' });
});

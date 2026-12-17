// managed-machines-polish 5.3 (design D1) against the mock hub: the terminal of a managed machine keeps one socket and its output while the user
// switches to a session tab and back and moves the terminal tab into a new pane; closing the tab sends `{type:'close'}` and the wake reason goes.
// Requirements: spec machine-terminal «Терминал живёт, пока открыта его вкладка».
import { expect, test, type Page } from '@playwright/test';
import { MockHub } from '../mock/hub.js';
import { installMultiUser, MACHINES } from '../mock/multiuser.js';
import { ManagedMock } from '../mock/managed.js';

const panes = (page: Page) => page.locator('section.leaf');

test('the terminal survives tab switches and a move to another pane; closing its tab closes it', async ({ page }) => {
  test.setTimeout(180_000);
  const hub = new MockHub({ tabs: [1] });
  await hub.install(page);
  await installMultiUser(page, hub, { role: 'admin' });
  const managed = new ManagedMock(hub, { phase: 'running', machines: MACHINES });
  await managed.install(page);
  await page.goto('/', { timeout: 120_000 });
  const machines = page.getByRole('list', { name: 'Машины' });
  // the first load of the dev server is slow on a busy machine
  await expect(machines).toBeVisible({ timeout: 30_000 });
  await machines.getByRole('button', { name: /^Корпоративные машины/ }).click();
  await page
    .getByRole('menu', { name: /Корпоративные машины/ })
    .getByRole('menuitem', { name: 'Терминал' })
    .click();
  const view = page.getByRole('region', { name: 'Терминал машины Корпоративные машины' });
  const rows = view.locator('.xterm-rows');
  await expect(rows).toContainText('managed machine', { timeout: 15_000 });
  await view.locator('.xterm').click();
  await page.keyboard.type('git status');
  await page.keyboard.press('Enter');
  await expect(rows).toContainText('nothing to commit, working tree clean');
  const termTab = page.getByRole('tab', { name: /^Терминал · Корпоративные машины/ });
  const sessionTab = page.getByRole('tab').filter({ hasNotText: 'Терминал' }).first();

  // to the session tab and back: the same shell, the same output, no new socket
  await sessionTab.click();
  await expect(view).toHaveCount(0);
  await termTab.click();
  await expect(rows).toContainText('nothing to commit, working tree clean');
  expect(managed.terminalSockets).toBe(1);

  // into a new pane on the right
  const box = (await panes(page).first().boundingBox())!;
  await termTab.dragTo(panes(page).first(), { targetPosition: { x: box.width - 24, y: box.height / 2 } });
  await expect(panes(page)).toHaveCount(2);
  await expect(
    panes(page)
      .nth(1)
      .getByRole('tab', { name: /^Терминал · Корпоративные машины/ }),
  ).toBeVisible();
  await expect(rows).toContainText('nothing to commit, working tree clean');
  expect(managed.terminalSockets).toBe(1);
  expect(managed.terminalCloses).toBe(0);
  expect(managed.reasons).toEqual([{ kind: 'terminal' }]);

  // closing the tab ends the terminal at once
  await termTab.click({ button: 'middle' });
  await expect(termTab).toHaveCount(0);
  await expect.poll(() => managed.terminalCloses).toBe(1);
  await expect.poll(() => managed.reasons).toEqual([]);
  expect(managed.terminalSockets).toBe(1);
});

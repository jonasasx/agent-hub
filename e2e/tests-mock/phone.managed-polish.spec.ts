// managed-machines-polish 7.2 on a phone (Pixel 7, 390 px, a coarse pointer): the session settings of a pool — no sideways scroll, touch targets of at least 40 px.
import { test } from '@playwright/test';
import { MockHub } from '../mock/hub.js';
import { installMultiUser, MACHINES } from '../mock/multiuser.js';
import { ManagedMock } from '../mock/managed.js';
import { openPoolForm, walkSessionSettings } from './managed-polish.helpers.js';

for (const theme of ['dark', 'light'] as const) {
  test(`the session settings of a pool, ${theme}, 390 px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
    const hub = new MockHub({ tabs: [1], subscriptions: true });
    for (const id of ['x1', 'hp', 'vm']) hub.runnerPatch[id] = { online: true };
    await hub.install(page);
    await installMultiUser(page, hub, { role: 'admin' });
    const machines = MACHINES.filter(m => m.state === 'active').map(m => ({ ...m, online: true }));
    await new ManagedMock(hub, { machines, phase: 'running' }).install(page);
    const edit = await openPoolForm(page);
    await walkSessionSettings(page, edit, theme, 390, true);
  });
}

/**
 * The MCP panel of a session whose provider acts on servers by restarting the session (change provider-unification, 7.3) over MockHub:
 * the note and the hint on the buttons, the shared restart dialog before the action (idle: «Перезапустить сессию?», running turn:
 * «Идёт ход: прервать и перезапустить?»), the request the dialog sends and the row after the restart. Codex idle, Qwen with a turn
 * running; both themes; no horizontal scroll; screenshots when SHOTS_DIR is set.
 */
import { expect, test, type Page } from '@playwright/test';
import { MockHub } from './hub.js';
import { MockMcp } from './mcp.js';
import { installMultiUser } from './multiuser.js';

type Json = Record<string, unknown>;

const srv = (name: string, over: Json = {}): Json => ({
  name,
  status: 'connected',
  transport: 'stdio',
  scope: 'user',
  toolCount: 3,
  persistence: 'project',
  canAuth: false,
  target: `npx ${name}-mcp`,
  ...over,
});
const SERVERS = [srv('git'), srv('fs')];

const dir = process.env.SHOTS_DIR;
async function shot(page: Page, name: string) {
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}
const noHScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

/** [session number, provider, model, status, the button to press, the action it sends] */
const CASES = [
  { n: 2, provider: 'codex', model: 'gpt-6.1-sol', status: 'waiting', button: 'Выключить', action: 'disable', busy: false },
  { n: 3, provider: 'qwen', model: 'qwen3.8-flash-next', status: 'working', button: 'Переподключить', action: 'reconnect', busy: true },
] as const;

export function mcpRestartSpecs(device: 'desktop' | 'phone') {
  const phone = device === 'phone';
  for (const theme of ['dark', 'light'] as const) {
    for (const c of CASES) {
      test(`${device} ${theme}: ${c.provider} — the MCP action «${c.button}» restarts the session${c.busy ? ' (a turn is running)' : ''}`, async ({ page }) => {
        test.setTimeout(60_000);
        await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
        const hub = new MockHub({ tabs: [c.n] });
        Object.assign(hub.session(c.n), { provider: c.provider, model: c.model, runnerId: 'x1', status: c.status, processAlive: true, mcpProblems: 0, permissionMode: 'default' });
        hub.runnerPatch.x1 = { protocolVersion: '1.23', agentVersion: '0.10.0' };
        await hub.install(page);
        await installMultiUser(page, hub);
        const mcp = new MockMcp(hub);
        const s = hub.session(c.n);
        mcp.view(s.id, { actionMode: 'restart', servers: SERVERS });
        await mcp.install(page);
        await page.goto('/');
        if (phone) {
          await expect(page.getByRole('complementary', { name: 'Сессии и проекты' })).toBeAttached();
          await page.locator('.side-scroll .srow', { hasText: s.title }).first().click();
          await expect(page.locator('.mbar')).toContainText(s.title);
        }
        if (phone) {
          // without problems the phone has no «MCP» in the head: the item of the session menu opens the panel
          await page.locator('.mbar').getByRole('button', { name: 'Меню сессии' }).click();
          await page.getByRole('menuitem', { name: /MCP-серверы/ }).click();
        } else {
          await page.getByRole('button', { name: 'MCP-серверы' }).click();
        }
        const panel = page.getByRole('dialog', { name: 'MCP-серверы' });
        await expect(panel.getByText(/эти действия перезапускают сессию/)).toBeVisible();
        const git = panel.getByRole('listitem', { name: /^git: / });
        await expect(git.getByRole('button', { name: 'Переподключить' })).toHaveAttribute('title', 'Перезапустит сессию');
        await noHScroll(page);
        await shot(page, `mcp-restart-${device}-${theme}-${c.provider}-1-panel`);

        await git.getByRole('button', { name: c.button }).click();
        const dialog = page.getByRole('alertdialog');
        await expect(dialog.getByRole('heading', { name: c.busy ? 'Идёт ход: прервать и перезапустить?' : 'Перезапустить сессию?' })).toBeVisible();
        await expect(dialog).toContainText(c.busy ? 'Причина: переподключить «git»' : 'чтобы выключить «git»');
        expect(mcp.requests.filter(r => r.method === 'POST')).toHaveLength(0);
        await noHScroll(page);
        await shot(page, `mcp-restart-${device}-${theme}-${c.provider}-2-dialog`);
        if (phone) for (const el of await dialog.getByRole('button').all()) expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(40);

        await dialog.getByRole('button', { name: c.busy ? 'Прервать и перезапустить' : 'Перезапустить' }).click();
        await expect(dialog).toHaveCount(0);
        const posts = mcp.requests.filter(r => r.method === 'POST' && r.path.endsWith('/mcp/actions'));
        expect(posts.map(r => r.body)).toEqual([{ server: 'git', action: c.action, ...(c.busy ? { interrupt: true } : {}) }]);
        await expect(page.getByText(c.action === 'disable' ? 'Сессия перезапущена: «git» выключен' : 'Сессия перезапущена: «git» переподключён')).toBeVisible();
        // the restart is done: the hub sends the new view with the server switched off
        if (c.action === 'disable') {
          mcp.set(s.id, { actionMode: 'restart', servers: [srv('git', { status: 'disabled' }), srv('fs')] });
          await expect(panel.getByRole('listitem', { name: 'git: выключен' })).toBeVisible();
          await expect(panel.getByRole('listitem', { name: 'git: выключен' }).getByRole('button', { name: 'Включить' })).toHaveAttribute('title', 'Перезапустит сессию');
        }
        await noHScroll(page);
        await shot(page, `mcp-restart-${device}-${theme}-${c.provider}-3-after`);
      });
    }
  }
}

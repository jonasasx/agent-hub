/**
 * The page «MCP» of the settings over MockHub (change mcp-ui-redesign, spec mcp-page): GET /api/mcp/registry and
 * /status with servers in every state the page tells apart — ready, needs a secret, failed on one machine, a sign-in that
 * needs renewing, a server off on one machine — over the mock machines X1, HP and ВМ. Screenshots when SHOTS_DIR is set.
 */
import { expect, test, type Page, type Route } from '@playwright/test';
import { MockHub } from './hub.js';
import { installMultiUser } from './multiuser.js';

type Json = Record<string, unknown>;

const id = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const ids = { context7: id(1), playwright: id(2), vaultwarden: id(3), mattermost: id(4), fleet: id(5), corp: id(6) };

const server = (sid: string, name: string, extra: Json = {}): Json => ({
  id: sid,
  name,
  enabled: true,
  transport: 'stdio',
  command: 'npx',
  args: [],
  mode: 'machine-shared',
  machineScope: { allMachines: true, machineIds: [] },
  projectIds: [],
  revision: 1,
  secrets: [],
  machines: [
    { machineId: 'x1', enabled: true, customConfig: false },
    { machineId: 'hp', enabled: true, customConfig: false },
    { machineId: 'vm', enabled: true, customConfig: false },
  ],
  ...extra,
});

const SERVERS: Json[] = [
  server(ids.context7, 'context7', { transport: 'http', command: undefined, url: 'https://mcp.context7.com/mcp', mode: 'remote' }),
  server(ids.playwright, 'playwright', { command: 'npx @playwright/mcp', mode: 'per-session' }),
  server(ids.vaultwarden, 'vaultwarden', { command: 'bw-mcp', secrets: [{ name: 'BW_SESSION', state: 'missing' }] }),
  server(ids.mattermost, 'mattermost', { transport: 'http', command: undefined, url: 'https://mm.example.com/mcp', mode: 'remote' }),
  server(ids.fleet, 'fleet-mcp', { transport: 'http', command: undefined, url: 'https://fleet.example.com/mcp', mode: 'remote', machineScope: { allMachines: false, machineIds: ['x1', 'hp'] } }),
  server(ids.corp, 'corp-mcp', { transport: 'http', command: undefined, url: 'https://mcp.example.com/mcp', mode: 'remote', machineScope: { allMachines: false, machineIds: ['x1', 'hp'] } }),
];

const gw = (serverId: string, machineId: string, status: string, error?: string): Json => ({
  serverId,
  machineId,
  status,
  error,
  observedAt: Date.now(),
  ...(status === 'ready' ? { endpoint: 'http://127.0.0.1:4100/mcp' } : {}),
});

const STATUS: Json = {
  revision: 7,
  agents: ['x1', 'hp', 'vm'].map(machineId => ({
    machineId,
    machineName: machineId === 'vm' ? 'ВМ .3' : machineId.toUpperCase(),
    online: machineId !== 'vm',
    protocolVersion: '1.23',
    capabilities: ['mcp.oauth.v1', 'mcp.import.v2'],
    registryEnabled: true,
  })),
  gateways: [
    gw(ids.context7, 'x1', 'ready'),
    gw(ids.context7, 'hp', 'ready'),
    gw(ids.playwright, 'x1', 'ready'),
    ...Array.from({ length: 10 }, (_, i) => ({
      ...gw(ids.playwright, 'hp', 'failed', 'MCP per-session process limit reached for this server (4 of 4)'),
      sessionId:
        id(7 + (i % 2))
          .replace(/^(.{8})/, `$1`)
          .slice(0, 35) + String(i),
      reason: { kind: 'server-limit', limit: 4, inUse: 4 },
    })),
    gw(ids.vaultwarden, 'x1', 'needs-secret'),
    gw(ids.vaultwarden, 'hp', 'needs-secret'),
    gw(ids.mattermost, 'x1', 'ready'),
    gw(ids.mattermost, 'hp', 'starting'),
    gw(ids.fleet, 'x1', 'ready'),
    gw(ids.fleet, 'hp', 'ready'),
  ],
  oauth: [
    { serverId: ids.corp, machineId: 'x1', state: 'refresh-error' },
    { serverId: ids.corp, machineId: 'hp', state: 'needs-login' },
  ],
};

async function install(page: Page, servers: Json[]) {
  const ok = (r: Route, b: unknown) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
  await page.route(/\/api\/mcp\/registry\/status$/, r => ok(r, STATUS));
  await page.route(/\/api\/mcp\/registry$/, r => ok(r, { revision: 7, servers, drafts: [] }));
  await page.route(/\/api\/catalog\/projects$/, r => ok(r, []));
}

const dir = process.env.SHOTS_DIR;
async function shot(page: Page, name: string) {
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}
const noHScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

export function mcpPageSpecs(device: 'desktop' | 'phone') {
  for (const theme of ['dark', 'light'] as const) {
    test(`${device} ${theme}: page «MCP» — summary, table, filters, detail, empty registry`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
      const hub = new MockHub({ tabs: [1] });
      hub.runnerPatch.hp = { online: true };
      hub.runnerPatch.vm = { online: false };
      await hub.install(page);
      await installMultiUser(page, hub);
      await install(page, SERVERS);
      const phone = device === 'phone';
      await page.goto('/settings/mcp');

      const summary = page.getByRole('region', { name: 'Требует действия: 3' });
      await expect(summary).toBeVisible();
      await expect(summary.getByRole('listitem')).toHaveCount(3);
      const list = page.getByRole('list', { name: 'MCP-серверы' });
      await expect(list.getByRole('button')).toHaveCount(6);
      await expect(list.getByRole('button', { name: /playwright/ })).toContainText('HP · Ошибка');
      await expect(list.getByRole('button', { name: /context7/ })).toContainText('ВМ .3 · Машина не в сети');
      await noHScroll(page);
      await shot(page, `mcp-page-${device}-${theme}-1-overview`);

      // filters
      await page.getByLabel('Состояние').selectOption('attention');
      await expect(list.getByRole('button')).toHaveCount(3);
      await page.getByLabel('Машина', { exact: true }).selectOption('hp');
      await expect(list.getByRole('button')).toHaveCount(3);
      await page.getByRole('searchbox').fill('per-session');
      await expect(list.getByRole('button')).toHaveCount(1);
      await shot(page, `mcp-page-${device}-${theme}-2-filtered`);
      await list.getByRole('button', { name: /playwright/ }).click();
      await expect(page.getByText('Затронуто сессий: 10')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Открыть лимиты машины' })).toBeVisible();
      await shot(page, `mcp-page-${device}-${theme}-2b-diagnosis`);
      if (phone) await page.getByRole('button', { name: '← К списку', exact: true }).click();
      await page.getByRole('searchbox').fill('нет такого');
      await expect(page.getByText('Ничего не найдено')).toBeVisible();
      await page.getByRole('button', { name: 'Сбросить фильтры' }).click();
      await expect(list.getByRole('button')).toHaveCount(6);

      // detail
      await list.getByRole('button', { name: /corp-mcp/ }).click();
      const detail = page.getByRole('region', { name: 'corp-mcp', exact: true });
      await expect(detail).toBeVisible();
      await expect(detail.getByText('Состояние на машинах')).toBeVisible();
      await expect(page).toHaveURL(/\/settings\/mcp\?server=/);
      await noHScroll(page);
      await shot(page, `mcp-page-${device}-${theme}-3-detail`);
      if (phone) {
        await expect(list).toHaveCount(0);
        await page.getByRole('button', { name: '← К списку', exact: true }).click();
        await expect(list.getByRole('button')).toHaveCount(6);
      }

      // a reload opens the same server
      await page.goto(`/settings/mcp?server=${ids.fleet}`);
      await expect(page.getByRole('region', { name: 'fleet-mcp', exact: true })).toBeVisible();
      await noHScroll(page);

      // a window of 1000 px leaves the page about 390 px: the list and the details take turns, the details are not squeezed
      if (!phone) {
        await page.setViewportSize({ width: 1000, height: 800 });
        await page.goto(`/settings/mcp?server=${ids.fleet}`);
        const narrow = page.getByRole('region', { name: 'fleet-mcp', exact: true });
        await expect(narrow).toBeVisible();
        expect((await narrow.boundingBox())!.width).toBeGreaterThan(300);
        await expect(list).toHaveCount(0);
        await noHScroll(page);
        await shot(page, `mcp-page-${device}-${theme}-3b-detail-narrow`);
        await page.setViewportSize({ width: 1440, height: 900 });
      }

      // the empty registry
      await page.unroute(/\/api\/mcp\/registry$/);
      await page.route(/\/api\/mcp\/registry$/, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ revision: 0, servers: [], drafts: [] }) }));
      await page.goto('/settings/mcp');
      await expect(page.getByText('MCP-серверов пока нет')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Добавить сервер' })).toBeVisible();
      await noHScroll(page);
      await shot(page, `mcp-page-${device}-${theme}-4-empty`);
    });
  }
}

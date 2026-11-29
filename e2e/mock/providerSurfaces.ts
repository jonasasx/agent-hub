/**
 * The surfaces that follow the capabilities of a provider (change provider-unification, stage 4B, tasks 4.3–4.5) over MockHub:
 * the new-session draft (agent chip, effort, subscription), the tabs and the head of sessions of the three providers, and
 * «Настройки → Машины» with one row of one kind per provider. Screenshots when SHOTS_DIR is set.
 */
import { expect, test, type Page } from '@playwright/test';
import { CLAUDE_CAPABILITIES, MockHub } from './hub.js';
import { installMultiUser } from './multiuser.js';

type Json = Record<string, unknown>;

const record = (id: string, over: Json = {}): Json => ({ id, version: '1.0.0', login: 'ok', capabilities: {}, ...over });
const CLAUDE = (login = 'ok'): Json => record('claude', { version: '2.1.296', login, capabilities: CLAUDE_CAPABILITIES });
const CODEX = (login = 'ok'): Json =>
  record('codex', {
    version: '0.166.0',
    login,
    account: { email: 'ivan@example.com', plan: 'pro' },
    models: [{ value: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol' }],
    capabilities: { contextUsage: 'summary', mcpRegistry: true, limits: 'account-read', subscriptions: true, deviceLogin: true },
  });
const QWEN = (login = 'ok'): Json => record('qwen', { version: '0.27.4', login, models: [{ value: 'qwen3.8-flash-next', displayName: 'qwen3.8-flash-next' }], capabilities: { mcpRegistry: true } });

/** The three sessions of the provider specs: the model is one the provider's record lists. */
const PROVIDER_SESSIONS = [
  [1, 'claude', 'opus'],
  [2, 'codex', 'gpt-6.1-sol'],
  [3, 'qwen', 'qwen3.8-flash-next'],
] as const;

const dir = process.env.SHOTS_DIR;
async function shot(page: Page, name: string) {
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}
const noHScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

/** X1 with the three providers, HP with an endpoint that refuses the key, ВМ without the machine login. */
function machines(hub: MockHub) {
  hub.runnerPatch.x1 = { protocolVersion: '1.23', providerRegistry: [CLAUDE(), CODEX(), QWEN()] };
  hub.runnerPatch.hp = { online: true, protocolVersion: '1.23', providerRegistry: [CLAUDE(), QWEN('rejected')] };
  hub.runnerPatch.vm = { online: true, protocolVersion: '1.23', providerRegistry: [CLAUDE('missing'), CODEX('missing')], runsAsRoot: true };
}

export function providerSpecs(device: 'desktop' | 'phone') {
  const phone = device === 'phone';
  for (const theme of ['dark', 'light'] as const) {
    test(`${device} ${theme}: «Машины» — a row of one kind per provider, by the kind of the sign-in`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
      const hub = new MockHub({ tabs: [1] });
      machines(hub);
      await hub.install(page);
      await installMultiUser(page, hub);
      await page.goto('/settings/machines');
      const x1 = page.getByRole('listitem', { name: 'X1', exact: true });
      await expect(x1).toBeVisible();
      await expect(x1.locator('.prov-row')).toHaveCount(3);
      await expect(x1.locator('.prov-row[data-provider="claude"]')).toContainText('вход есть');
      await expect(x1.locator('.prov-row[data-provider="codex"]')).toContainText('ivan@example.com · pro');
      await expect(x1.locator('.prov-row[data-provider="codex"]').getByRole('button', { name: 'Войти в «Подписки»' })).toBeVisible();
      await expect(x1.locator('.prov-row[data-provider="qwen"]')).toContainText('эндпоинт доступен');
      const hp = page.getByRole('listitem', { name: 'HP', exact: true });
      await expect(hp.locator('.prov-row[data-provider="qwen"]')).toContainText('эндпоинт недоступен');
      await expect(hp.locator('.prov-row[data-provider="qwen"]')).toContainText('проверьте agent.env');
      // a provider the machine does not report is a row too, in the slot of the state
      await expect(hp.locator('.prov-row')).toHaveCount(3);
      await expect(hp.locator('.prov-row[data-provider="codex"]')).toContainText('нет на машине — обновите агента');
      const vm = page.getByRole('listitem', { name: 'ВМ .3', exact: true });
      await expect(vm.locator('.prov-row')).toHaveCount(3);
      // «Нет входа» only for the provider with the machine login, with its command
      await expect(vm.getByText('Нет входа в Claude.')).toBeVisible();
      await expect(vm.getByText('Нет входа в Codex.')).toHaveCount(0);
      await noHScroll(page);
      await shot(page, `machines-${device}-${theme}-1-rows`);
      // the cards one by one, whole: X1 with the three kinds, HP with an endpoint that refuses and a provider not reported, ВМ without the login
      if (dir) {
        await x1.screenshot({ path: `${dir}/machines-${device}-${theme}-2-x1.png` });
        await hp.screenshot({ path: `${dir}/machines-${device}-${theme}-3-hp.png` });
        await vm.screenshot({ path: `${dir}/machines-${device}-${theme}-4-vm-root.png` });
      }
    });

    test(`${device} ${theme}: new session — the agent chip by the machine, effort and subscription by the capabilities`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
      const hub = new MockHub({ tabs: [1], subscriptions: true });
      hub.subReg!.add('ChatGPT Pro', { provider: 'codex' });
      machines(hub);
      hub.models = [
        { value: 'opus', displayName: 'Opus 5.5', efforts: ['low', 'high', 'max'] },
        { value: 'sonnet', displayName: 'Sonnet 5.5' },
      ];
      await hub.install(page);
      await installMultiUser(page, hub);
      await page.goto('/');
      await expect(page.getByRole('complementary', { name: 'Сессии и проекты' })).toBeVisible();
      await page.getByRole('button', { name: 'Новая сессия' }).first().click();
      const chips = page.getByRole('group', { name: 'Параметры запуска' });
      await expect(chips.getByRole('button', { name: 'Агент: Claude' })).toBeVisible();
      // Claude: the record has effort and the model names levels
      await expect(chips.getByRole('button', { name: /^Effort:/ })).toBeVisible();
      await expect(chips.getByRole('button', { name: /^Подписка: Max личная/ })).toBeVisible();
      await noHScroll(page);
      await shot(page, `draft-${device}-${theme}-1-claude`);
      await chips.getByRole('button', { name: 'Агент: Claude' }).click();
      await expect(page.getByRole('menuitemradio', { name: /Codex/ })).toContainText('ivan@example.com · pro');
      await expect(page.getByRole('menuitemradio', { name: /Qwen/ })).toContainText('свой эндпоинт модели');
      await shot(page, `draft-${device}-${theme}-2-agents`);
      await page.getByRole('menuitemradio', { name: /Codex/ }).click();
      await expect(chips.getByRole('button', { name: 'Агент: Codex' })).toBeVisible();
      await expect(chips.getByRole('button', { name: 'Модель: GPT-6.1-Sol' })).toBeVisible();
      // Codex has no effort here (the record does not report it): the chip is gone
      await expect(chips.getByRole('button', { name: /^Effort:/ })).toHaveCount(0);
      // Codex has subscriptions: its own chip with its own default
      await expect(chips.getByRole('button', { name: /^Подписка: ChatGPT Pro/ })).toBeVisible();
      await shot(page, `draft-${device}-${theme}-3-codex`);
      await chips.getByRole('button', { name: 'Агент: Codex' }).click();
      await page.getByRole('menuitemradio', { name: /Qwen/ }).click();
      // no subscription for a provider whose sign-in is the endpoint: the reason instead of the chip
      await expect(chips.getByRole('note')).toContainText('Qwen: вход — эндпоинт машины');
      await expect(chips.getByRole('button', { name: /^Подписка:/ })).toHaveCount(0);
      await shot(page, `draft-${device}-${theme}-4-qwen`);
      // HP: the endpoint refuses the key — Qwen is disabled with the reason
      await chips.getByRole('button', { name: /^Машина:/ }).click();
      await page.getByRole('menuitemradio', { name: /HP/ }).click();
      await chips.getByRole('button', { name: /^Агент:/ }).click();
      const qwen = page.getByRole('menuitemradio', { name: /Qwen/ });
      await expect(qwen).toBeDisabled();
      await expect(qwen).toContainText('эндпоинт модели не отвечает');
      await shot(page, `draft-${device}-${theme}-5-qwen-down`);
    });

    test(`${device} ${theme}: new session on a machine under root — bypassPermissions is disabled with the reason in the mode chip`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
      const hub = new MockHub({ tabs: [1] });
      machines(hub);
      await hub.install(page);
      await installMultiUser(page, hub);
      await page.goto('/');
      await expect(page.getByRole('complementary', { name: 'Сессии и проекты' })).toBeVisible();
      await page.getByRole('button', { name: 'Новая сессия' }).first().click();
      const chips = page.getByRole('group', { name: 'Параметры запуска' });
      await chips.getByRole('button', { name: /^Машина:/ }).click();
      await page.getByRole('menuitemradio', { name: /ВМ .3/ }).click();
      // the chip falls back to acceptEdits; the list says why bypassPermissions is not offered
      await expect(chips.getByRole('button', { name: 'Режим прав: acceptEdits' })).toBeVisible();
      await chips.getByRole('button', { name: /^Режим прав:/ }).click();
      const item = page.getByRole('menuitemradio', { name: 'bypassPermissions — недоступен под root' });
      await expect(item).toHaveAttribute('aria-disabled', 'true');
      await expect(page.getByText('Агент на ВМ .3 работает под root — bypassPermissions недоступен')).toBeVisible();
      await noHScroll(page);
      await shot(page, `draft-${device}-${theme}-6-root-mode`);
    });

    test(`${device} ${theme}: sessions of the three providers — the mark everywhere, the head by the capabilities, bypass refused under root`, async ({ page }) => {
      test.setTimeout(60_000);
      await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
      const hub = new MockHub({ tabs: [1, 2, 3] });
      machines(hub);
      hub.models = [{ value: 'opus', displayName: 'Opus 5.5', efforts: ['low', 'high', 'max'] }];
      for (const n of [1, 2, 3]) hub.session(n).runnerId = 'x1';
      for (const [n, provider, model] of PROVIDER_SESSIONS) Object.assign(hub.session(n), { provider, model, permissionMode: 'default' });
      await hub.install(page);
      await installMultiUser(page, hub);
      await page.goto('/');
      await expect(page.getByRole('complementary', { name: 'Сессии и проекты' })).toBeVisible();
      // the list: a mark of the provider on every row, Claude's too
      const marks = page.locator('.srow .provider-mark');
      await expect(marks.first()).toBeVisible();
      for (const label of ['Claude', 'Codex', 'Qwen']) await expect(page.locator(`.srow .provider-mark[title="${label}"]`).first()).toBeVisible();
      await noHScroll(page);
      await shot(page, `sessions-${device}-${theme}-1-list`);
      const open = async (title: string) => {
        if (phone) {
          const bar = page.locator('.mbar');
          if (await bar.isVisible().catch(() => false)) await bar.getByRole('button', { name: 'К списку' }).click();
          await page.locator('.side-scroll > .srow', { hasText: title }).first().click();
        } else await page.getByRole('tab', { name: new RegExp(title) }).click();
      };
      for (const [n, label] of [
        [1, 'Claude'],
        [2, 'Codex'],
        [3, 'Qwen'],
      ] as const) {
        const title = hub.session(n).title;
        await open(title);
        await expect(page.locator(`.provider-badge[title="Сессия ${label}"]:visible`).first()).toBeVisible();
        if (!phone) {
          // the effort select is Claude's alone here: only its record reports the capability
          await expect(page.getByRole('combobox', { name: 'Effort' })).toHaveCount(n === 1 ? 1 : 0);
          await expect(page.getByRole('combobox', { name: 'Режим прав' })).toBeVisible();
          // runner x1 does not run as root: bypassPermissions is selectable for every provider
          await expect(page.locator('select[aria-label="Режим прав"] option[value="bypassPermissions"]')).toBeEnabled();
        }
        await noHScroll(page);
        await shot(page, `sessions-${device}-${theme}-2-${label.toLowerCase()}`);
      }
    });
  }

  if (!phone) {
    for (const theme of ['dark', 'light'] as const) {
      test(`desktop ${theme}: tabs — the mark of every provider, the title ends with an ellipsis before «×», a child session is dashed with «↳»`, async ({ page }) => {
        test.setTimeout(60_000);
        await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
        const hub = new MockHub({ tabs: [1, 2, 3] });
        machines(hub);
        for (const [n, provider, model] of PROVIDER_SESSIONS) Object.assign(hub.session(n), { provider, model, runnerId: 'x1' });
        Object.assign(hub.session(2), { spawnedBy: { id: hub.session(1).id, title: hub.session(1).title } });
        await hub.install(page);
        await installMultiUser(page, hub);
        await page.goto('/');
        const tabs = page.getByRole('tab');
        await expect(tabs).toHaveCount(3);
        await expect(page.locator('.tab.hub-child')).toHaveCount(1);
        await tabs.nth(1).click();
        // the tab keeps its 170 px; the title never runs under «×»
        const box = (await tabs.nth(1).boundingBox())!;
        expect(Math.round(box.width)).toBe(170);
        const title = tabs.nth(1).locator('.t-title');
        const close = tabs.nth(1).locator('.t-close');
        const pad = await title.evaluate(el => parseFloat(getComputedStyle(el).paddingRight));
        const tb = (await title.boundingBox())!;
        expect(tb.x + tb.width - pad).toBeLessThanOrEqual((await close.boundingBox())!.x);
        await page
          .getByRole('tablist')
          .first()
          .screenshot({ path: dir ? `${dir}/tabs-desktop-${theme}-1-strip.png` : undefined });
        await shot(page, `tabs-desktop-${theme}-2-page`);
      });
    }
  }

  test(`${device}: bypassPermissions is refused under root for a session of every provider`, async ({ page }) => {
    test.setTimeout(60_000);
    const hub = new MockHub({ tabs: [1, 2, 3] });
    machines(hub);
    for (const n of [1, 2, 3]) hub.session(n).runnerId = 'vm';
    // the model of each session is one its provider lists, the mode one the mode switch has
    for (const [n, provider, model] of PROVIDER_SESSIONS) Object.assign(hub.session(n), { provider, model, permissionMode: 'acceptEdits' });
    await hub.install(page);
    await installMultiUser(page, hub);
    await page.goto('/');
    await expect(page.getByRole('complementary', { name: 'Сессии и проекты' })).toBeVisible();
    for (const n of [1, 2, 3]) {
      if (phone) {
        const bar = page.locator('.mbar');
        if (await bar.isVisible().catch(() => false)) await bar.getByRole('button', { name: 'К списку' }).click();
        await page
          .locator('.side-scroll > .srow', { hasText: hub.session(n).title })
          .first()
          .click();
        await bar.getByRole('button', { name: 'Меню сессии' }).click();
        await expect(page.getByRole('menu', { name: 'Меню сессии' }).getByRole('option', { name: 'bypassPermissions — недоступен под root' })).toHaveAttribute('disabled', '');
        // the reason is a line under the select, not only inside the native list
        await expect(page.getByRole('menu', { name: 'Меню сессии' }).locator('.mode-note')).toContainText('bypassPermissions недоступен');
        if (n === 1) await shot(page, 'bypass-root-phone-menu');
        await page.keyboard.press('Escape');
      } else {
        await page.getByRole('tab', { name: new RegExp(hub.session(n).title) }).click();
        await expect(page.locator('select[aria-label="Режим прав"] option[value="bypassPermissions"]')).toBeDisabled();
        if (n === 3) await shot(page, `bypass-root-${device}`);
      }
    }
  });
}

/**
 * The utility model over MockHub (change provider-unification, stage 6C, task 6.6): the block in «Настройки → Сессии» in its states
 * (not chosen, chosen, chosen by the hub, nothing to choose from), the question at «✦» of the title, and the reason of
 * `utility_unavailable`. Light and dark theme; screenshots when SHOTS_DIR is set.
 */
import { expect, test, type Page } from '@playwright/test';
import { MockHub } from './hub.js';

const model = (p: string, label: string) => [
  { value: `${p}-big`, displayName: `${label} Big` },
  { value: `${p}-small`, displayName: `${label} Small` },
];
const CLAUDE = {
  provider: 'claude',
  label: 'Claude',
  models: [
    { value: 'opus', displayName: 'Opus 5.5' },
    { value: 'haiku', displayName: 'Haiku 5.5' },
  ],
};
const CODEX = { provider: 'codex', label: 'Codex', models: model('codex', 'GPT-6.1') };
const QWEN = { provider: 'qwen', label: 'Qwen', models: model('qwen', 'Qwen3.8') };

const dir = process.env.SHOTS_DIR;
async function shot(page: Page, name: string) {
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}
const noHScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

async function start(page: Page, theme: 'dark' | 'light', setup: (hub: MockHub) => void, path: string) {
  await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
  const hub = new MockHub({ tabs: [1] });
  setup(hub);
  await hub.install(page);
  await page.goto(path);
  return hub;
}

export function utilitySpecs(device: 'desktop' | 'phone') {
  const phone = device === 'phone';
  for (const theme of ['dark', 'light'] as const) {
    const name = (s: string) => `utility-${device}-${theme}-${s}`;

    test(`${device} ${theme}: «Служебная модель» in «Настройки → Сессии» — not chosen, chosen, chosen by the hub, nothing to choose`, async ({ page }) => {
      test.setTimeout(60_000);
      const hub = await start(
        page,
        theme,
        h => {
          h.utilityOptions = [CLAUDE, CODEX, QWEN];
        },
        '/settings/sessions',
      );
      const block = page.getByRole('region', { name: 'Служебная модель' });
      await expect(block).toBeVisible();
      await expect(block.getByText(/Ещё не выбрана/)).toBeVisible();
      await expect(block.getByRole('radio')).toHaveCount(3);
      // nothing is marked, the model waits for the provider, saving is off until a choice is made
      await expect(block.getByRole('radio', { checked: true })).toHaveCount(0);
      await expect(block.getByRole('combobox', { name: 'Модель' })).toBeDisabled();
      expect(await block.getByRole('combobox', { name: 'Модель' }).evaluate(el => Number(getComputedStyle(el).opacity))).toBeLessThan(0.8);
      await expect(block.getByRole('button', { name: 'Сохранить' })).toBeDisabled();
      // one height for the controls; 44 px on the phone
      const heights = await block.locator('.lang-opt').evaluateAll(els => els.map(e => e.getBoundingClientRect().height));
      for (const h of heights) expect(h).toBeGreaterThanOrEqual(phone ? 44 : 40);
      expect(new Set(heights.map(Math.round)).size).toBe(1);
      await noHScroll(page);
      await block.scrollIntoViewIfNeeded();
      await shot(page, name('1-not-chosen'));
      // the same row and the same model list for each provider
      await block.getByRole('radio', { name: 'Codex' }).check();
      await expect(block.getByRole('button', { name: 'Сохранить' })).toBeEnabled();
      await block.getByRole('combobox', { name: 'Модель' }).selectOption('codex-small');
      await block.getByRole('button', { name: 'Сохранить' }).click();
      await expect(block.getByText('Сейчас: Codex · GPT-6.1 Small')).toBeVisible();
      expect(hub.utility).toEqual({ provider: 'codex', model: 'codex-small' });
      await block.scrollIntoViewIfNeeded();
      await shot(page, name('2-chosen'));

      // the hub chose by itself: the only provider, the first model of its list
      hub.utility = { provider: 'qwen', model: 'qwen-big' };
      hub.utilityOptions = [QWEN];
      await page.reload();
      const auto = page.getByRole('region', { name: 'Служебная модель' }).getByRole('note');
      await expect(auto).toContainText('Выбрано автоматически: Qwen');
      await expect(auto).toContainText('Проверьте модель');
      await expect(auto.getByRole('button', { name: 'Выбрать другую' })).toBeVisible();
      await auto.scrollIntoViewIfNeeded();
      await shot(page, name('3-auto'));
      await auto.getByRole('button', { name: 'Оставить эту модель' }).click();
      await expect(auto).toHaveCount(0);

      // no machine can run a utility turn
      hub.utilityOptions = [];
      await page.reload();
      const none = page.getByRole('region', { name: 'Служебная модель' });
      await expect(none.getByText(/Нет доступного провайдера: подключите машину с Claude, Codex или Qwen/)).toBeVisible();
      await expect(none.getByRole('button', { name: 'Настройки → Машины' })).toBeVisible();
      // the earlier choice is shown as stale, with the name of its model
      await expect(none.getByText(/Выбрано: Qwen · Qwen3\.8 Big, сейчас недоступно/)).toBeVisible();
      await expect(none.getByRole('button', { name: 'Сохранить' })).toHaveCount(0);
      await none.scrollIntoViewIfNeeded();
      await shot(page, name('4-none'));
      // nothing chosen and nothing to choose from: no «Сейчас», no stale line
      hub.utility = { provider: null, model: null };
      await page.reload();
      const clean = page.getByRole('region', { name: 'Служебная модель' });
      await expect(clean.getByText(/Нет доступного провайдера/)).toBeVisible();
      await expect(clean.getByText(/Сейчас:|Выбрано:|Ещё не выбрана/)).toHaveCount(0);
      await noHScroll(page);
    });

    test(`${device} ${theme}: «✦» with no choice asks for the provider and the model, then names the session; cancel changes nothing`, async ({ page }) => {
      test.setTimeout(60_000);
      const hub = await start(
        page,
        theme,
        h => {
          h.utilityOptions = [CLAUDE, CODEX, QWEN];
        },
        phone ? `/s/${MockHub.id(1)}` : '/',
      );
      const head = phone ? page.locator('.mbar') : page.locator('.chat-head').first();
      const oldTitle = hub.session(1).title;
      await expect(head).toContainText(oldTitle);
      await head.getByRole('button', { name: 'Перегенерировать название' }).click();
      const dialog = page.getByRole('dialog', { name: 'Выберите служебную модель' });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('radio')).toHaveCount(3);
      await noHScroll(page);
      // nothing marked, the focus on the first provider, the choice is off until the provider is chosen
      await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
      await expect(dialog).toBeFocused();
      // the disabled model select is visibly muted
      expect(await dialog.getByRole('combobox').evaluate(el => Number(getComputedStyle(el).opacity))).toBeLessThan(0.8);
      await expect(dialog.getByRole('button', { name: 'Выбрать и продолжить' })).toBeDisabled();
      for (const h of await dialog.locator('.lang-opt, .btn, select').evaluateAll(els => els.map(e => e.getBoundingClientRect().height))) expect(h).toBeGreaterThanOrEqual(phone ? 44 : 40);
      await shot(page, name('5-ask'));
      // cancel: nothing is saved, the title stays
      await dialog.getByRole('button', { name: 'Отмена' }).click();
      await expect(dialog).toHaveCount(0);
      expect(hub.utility.provider).toBeNull();
      await expect(head).toContainText(oldTitle);
      // again, and choose
      await head.getByRole('button', { name: 'Перегенерировать название' }).click();
      await dialog.getByRole('radio', { name: 'Codex' }).check();
      await dialog.getByRole('button', { name: 'Выбрать и продолжить' }).click();
      await expect(head).toContainText('Название от служебной модели');
      expect(hub.utility.provider).toBe('codex');
    });

    test(`${device} ${theme}: «✦» when the chosen provider cannot answer — the reason, the provider and the way to the setting`, async ({ page }) => {
      test.setTimeout(60_000);
      const hub = await start(
        page,
        theme,
        h => {
          h.utilityOptions = [CLAUDE, CODEX, QWEN];
          h.utility = { provider: 'codex', model: 'codex-big' };
          h.utilityUnavailable = 'limit';
        },
        phone ? `/s/${MockHub.id(1)}` : '/',
      );
      const head = phone ? page.locator('.mbar') : page.locator('.chat-head').first();
      await expect(head).toContainText(hub.session(1).title);
      await head.getByRole('button', { name: 'Перегенерировать название' }).click();
      const toast = page.getByText('Служебная модель недоступна: лимит Codex исчерпан.');
      await expect(toast).toBeVisible();
      // the toast: the title in at most two lines, the action below the text, nothing overlaps, the close button is labelled
      const box = page.getByRole('alert').filter({ hasText: 'Название не сгенерировано' });
      const lineCount = await box.locator('.tt b').evaluate(el => {
        const cs = getComputedStyle(el);
        const lh = parseFloat(cs.lineHeight);
        return Math.round(el.getBoundingClientRect().height / (Number.isNaN(lh) ? parseFloat(cs.fontSize) * 1.3 : lh));
      });
      expect(lineCount).toBeLessThanOrEqual(2);
      const textBox = (await box.locator('.tt').boundingBox())!;
      const actBox = (await box.getByRole('button', { name: 'Изменить служебную модель' }).boundingBox())!;
      const closeBox = (await box.getByRole('button', { name: 'Закрыть' }).boundingBox())!;
      expect(actBox.y).toBeGreaterThanOrEqual(textBox.y + textBox.height - 1);
      expect(closeBox.x).toBeGreaterThanOrEqual(actBox.x + actBox.width - 1);
      if (phone) {
        expect(actBox.height).toBeGreaterThanOrEqual(44);
        expect(closeBox.height).toBeGreaterThanOrEqual(44);
        expect(closeBox.width).toBeGreaterThanOrEqual(44);
      }
      await expect(page.getByRole('button', { name: 'Изменить служебную модель' })).toBeVisible();
      await expect(head).toContainText(hub.session(1).title);
      await noHScroll(page);
      await shot(page, name('6-unavailable'));
      await page.getByRole('button', { name: 'Изменить служебную модель' }).click();
      await expect(page.getByRole('region', { name: 'Служебная модель' })).toBeVisible();
    });
  }
}

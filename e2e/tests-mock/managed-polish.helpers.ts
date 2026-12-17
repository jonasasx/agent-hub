// managed-machines-polish 7.2: the walk over the part «Настройки сессий» of the form of a pool, shared by the desktop and the phone spec.
// The shots go to SHOTS_DIR when it is set: pool-settings-<state>-<theme>-<width>.png for the states empty, filled, syntax, forbidden (a key outside the allowlist), unsupported (Codex).
import { expect, type Locator, type Page } from '@playwright/test';

export async function openPoolForm(page: Page): Promise<Locator> {
  await page.goto('/settings/machines', { timeout: 90_000 });
  const pools = page.getByRole('region', { name: 'Площадки управляемых машин' });
  await pools.scrollIntoViewIfNeeded({ timeout: 30_000 });
  await pools.getByRole('listitem', { name: 'Корпоративные машины' }).getByRole('button', { name: 'Изменить', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Изменить площадку' });
  await expect(edit.locator('details.pool-settings-set')).toHaveAttribute('open', '');
  return edit;
}

async function noOverflow(page: Page, edit: Locator, state: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `the page does not scroll sideways (${state})`).toBeLessThanOrEqual(0);
  const inner = await edit.locator('.modal-body').evaluate(el => el.scrollWidth - el.clientWidth);
  expect(inner, `the body of the form does not scroll sideways (${state})`).toBeLessThanOrEqual(0);
}

/**
 * The mono field is the one exception to the look of the controls of a form (control consistency): its font is the monospace one, its radius, border and
 * padding are those of the text inputs of the same form.
 */
export async function gateMonoTextarea(edit: Locator) {
  const style = (el: Element) => {
    const s = getComputedStyle(el);
    return { font: s.fontFamily, radius: s.borderTopLeftRadius, border: s.borderTopWidth, padL: s.paddingLeft, bg: s.backgroundColor };
  };
  const area = await edit.locator('details.pool-settings-set textarea').first().evaluate(style);
  const input = await edit.getByLabel(/^Имя в списке машин/).evaluate(style);
  expect(area.font, 'the field of the settings is monospace').toMatch(/monospace|Consolas|JetBrains/);
  expect(input.font, 'the text input is not').not.toBe(area.font);
  expect({ radius: area.radius, border: area.border, padL: area.padL, bg: area.bg }).toEqual({
    radius: input.radius,
    border: input.border,
    padL: input.padL,
    bg: input.bg,
  });
}

/** On a coarse pointer the folds, the link to the documentation and the button of the example are at least 40 px high. */
export async function gateSettingsTargets(edit: Locator) {
  const small = await edit.evaluate(root => {
    const sel = 'summary, .ss-docs, .ss-insert';
    return [...root.querySelectorAll<HTMLElement>(sel)]
      .filter(el => el.getClientRects().length > 0)
      .map(el => ({ name: `${el.tagName.toLowerCase()}.${el.className} «${(el.textContent ?? '').trim().slice(0, 24)}»`, h: el.getBoundingClientRect().height }))
      .filter(x => x.h < 39.5)
      .map(x => `${x.name} ${Math.round(x.h)}`);
  });
  expect(small, 'touch targets of the session settings ≥ 40 px').toEqual([]);
}

export async function walkSessionSettings(page: Page, edit: Locator, theme: string, width: number, coarse: boolean) {
  const part = edit.locator('details.pool-settings-set');
  const shot = async (state: string) => {
    await edit.locator('.modal-body').evaluate(el => (el.scrollTop = el.scrollHeight));
    await noOverflow(page, edit, state);
    if (coarse) await gateSettingsTargets(edit);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/pool-settings-${state}-${theme}-${width}.png` });
  };
  const claude = edit.getByRole('textbox', { name: 'Claude', exact: true });
  const qwen = edit.getByRole('textbox', { name: 'Qwen', exact: true });
  await expect(part.locator('summary')).toHaveText('Настройки сессий (1)');
  await expect(claude).toHaveValue(/attribution/);
  await gateMonoTextarea(edit);
  // Codex takes no settings: a note instead of the field, no example
  await expect(edit.getByRole('textbox', { name: 'Codex', exact: true })).toHaveCount(0);
  await expect(part.getByText('Для Codex настройки сессий не поддерживаются')).toBeVisible();
  // the example is printed once per provider with a field, in code
  await expect(part.locator('code.mono.ss-example')).toHaveCount(2);
  // empty: the vendor's defaults, the example and its button
  await claude.fill('');
  await claude.blur();
  await expect(part.locator('summary')).toHaveText('Настройки сессий (0)');
  await expect(edit.getByRole('button', { name: 'Вставить пример' })).toHaveCount(2);
  await shot('empty');
  await part.getByText('Для Codex настройки сессий не поддерживаются').scrollIntoViewIfNeeded();
  await shot('unsupported');
  // filled: the example inserted into Claude
  await edit.getByRole('button', { name: 'Вставить пример' }).first().click();
  await expect(claude).toHaveValue(/attribution/);
  await expect(claude).toBeFocused();
  await expect(part.locator('summary')).toHaveText('Настройки сессий (1)');
  await shot('filled');
  // a key outside the allowlist: named with the allowed ones, under the field of its provider
  await claude.fill('{"attribution": {"commit": ""}, "env": {"HTTPS_PROXY": "http://x"}}');
  await claude.blur();
  await expect(edit.getByText('Ключ env не применяется на машинах — разрешены: attribution.commit, attribution.pr, includeCoAuthoredBy')).toBeVisible();
  await expect(claude).toHaveAttribute('aria-invalid', 'true');
  await shot('forbidden');
  await claude.fill('');
  await claude.blur();
  // a syntax error: the error and the hint together
  await qwen.fill('{oops');
  await qwen.blur();
  await expect(edit.getByText(/^Некорректный JSON/)).toBeVisible();
  await expect(qwen).toHaveAttribute('aria-invalid', 'true');
  expect(((await qwen.getAttribute('aria-describedby')) ?? '').split(' ')).toHaveLength(2);
  await shot('syntax');
  // a long text: the field grows and stops at 280 px
  await qwen.fill(JSON.stringify(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`key${i}`, i])), null, 2));
  const tall = await qwen.evaluate(el => el.getBoundingClientRect().height);
  expect(tall).toBeLessThanOrEqual(281);
  await noOverflow(page, edit, 'long');
}

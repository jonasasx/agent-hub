/**
 * Scenarios of managed machines over the mock hub (change compute-providers, task 10.8): the first session on the row of the pool, the sleep with
 * the reasons and «Всё равно усыпить», a message that wakes the machine and a wake that fails, the terminal (connecting, waking, open, ended),
 * the screens of the administrator (pools paused and in error, the confirmation of «Удалить машину и диск»), «Настройки → Git» with a refused
 * token and the screens of a regular user. Desktop and phone, dark and light. Screenshots go to SHOTS_DIR when it is set (the design review).
 *
 * Gates of UI review 1 on every screen that is shot: no `undefined`/`null`/`NaN`/`[object`/raw keys of the dictionary in the visible text; one
 * height, font size and radius of the controls inside each group of controls (exceptions — `CONTROL_EXCEPTIONS`); no horizontal scroll; text
 * contrast ≥ 4.5:1 (axe-core color-contrast) inside the managed parts of the screen. A separate test checks the scroll at 360, 768 and 1440 px.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { MockHub } from './hub.js';
import { installMultiUser, MACHINES } from './multiuser.js';
import { MANAGED_ID, ManagedMock, managedAnswer, type ManagedOptions } from './managed.js';

const dir = process.env.SHOTS_DIR;

/** Raw values and keys of the dictionary that must never reach the screen. */
const RAW = [
  /\bundefined\b/,
  /\bnull\b/,
  /\bNaN\b/,
  /\[object /,
  /\bmanaged\.[a-z]/,
  /\bhub\.(?:managed|sessions|errors?)\./,
  /\bnewSession\./,
  /\bchat\.(?:composer|banner|head|phone)\./,
  /\bgit\.(?:home|hosts|state|kind|via|title|hint|login|reLogin|setToken|signOut|token|user|never|lastUsed|signedInAt|notSignedIn|noHosts|loadError|tab)\b/,
];

/** The groups whose controls share one height, font size and radius. */
const CONTROL_GROUPS = '.mc-actions, .modal-foot, .pool-check, .pool-env, .git-redirect-row, .pm-actions, .mg-confirm, .term-bar, .input-unit, .mg-wake-line, .set-head';
/** Not controls of a group: text links, the keys of the phone terminal, checkboxes, multi-line fields, the reasons and the chips of machines. */
const CONTROL_EXCEPTIONS = '.linkish, .term-key, .mg-reason, .tw-mch, textarea, input[type="checkbox"], input[type="radio"]';

/** The parts of the screen the change draws (the feed of a mock session may quote code with «null» in it). */
const TEXT_SCOPES = '.set-body, .set-root, .tw-menu, .tw-mline, .modal, .term-bar, .term-keys, .banner, .draft-stage, .chat-head, .phone-info, .tabs, .mbar, .toasts';

async function gateText(page: Page, label: string) {
  const text = await page.evaluate(sel => [...document.querySelectorAll<HTMLElement>(sel)].map(el => el.innerText).join(' \n '), TEXT_SCOPES);
  const found = RAW.flatMap(re => {
    const m = re.exec(text);
    return m ? [`${re.source}: …${text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, ' ')}…`] : [];
  });
  expect(found, `raw values or keys on the screen (${label})`).toEqual([]);
}

async function gateControls(page: Page, label: string) {
  const bad = await page.evaluate(
    ([groups, except]) => {
      const out: string[] = [];
      for (const g of document.querySelectorAll<HTMLElement>(groups!)) {
        const controls = [...g.querySelectorAll<HTMLElement>('button.btn, a.btn, input.input, select.input')].filter(
          el => el.closest(groups!) === g && !el.matches(except!) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden',
        );
        if (controls.length < 2) continue;
        const looks = controls.map(el => {
          const cs = getComputedStyle(el);
          return `${Math.round(el.getBoundingClientRect().height)}px ${cs.fontSize} r${cs.borderTopLeftRadius}`;
        });
        if (new Set(looks).size > 1) out.push(`${g.className}: ${controls.map((el, i) => `${(el.textContent ?? el.getAttribute('aria-label') ?? '').trim().slice(0, 16)}=${looks[i]}`).join(', ')}`);
      }
      return out;
    },
    [CONTROL_GROUPS, CONTROL_EXCEPTIONS],
  );
  expect(bad, `one height, font and radius of the controls in a group (${label})`).toEqual([]);
}

async function noHScroll(page: Page, label = '') {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `horizontal scroll ${label}`).toBeLessThanOrEqual(0);
}

/** The managed parts of the screen that are on it now: their text reaches 4.5:1. */
const CONTRAST_SCOPES = ['.set-body', '.tw-menu', '.modal', '.term-bar', '.term-keys', '.banner', '.draft-stage', '.tw-mch.mg', '.chat-head', '.toasts'];

async function gateContrast(page: Page, label: string) {
  const present: string[] = [];
  for (const sel of CONTRAST_SCOPES) if (await page.locator(sel).count()) present.push(sel);
  if (!present.length) return;
  let axe = new AxeBuilder({ page }).withRules(['color-contrast']).exclude('.xterm');
  for (const sel of present) axe = axe.include(sel);
  const r = await axe.analyze();
  const bad = r.violations.flatMap(v => v.nodes.map(n => `${n.target.join(' ')} — ${n.any[0]?.message ?? ''}`));
  expect(bad, `contrast (${label})`).toEqual([]);
}

/** A screen of the matrix: the gates, then the screenshot. */
/**
 * Re-review 2: on a narrow screen (≤ 400 px) no status, alert or banner is cut — no ellipsis, nothing wider than the box; on every screen no
 * element sticks out of its card, no button text is wider than its button and every name cut with an ellipsis has a `title` to read it whole.
 */
async function gateLayout(page: Page, label: string) {
  const bad = await page.evaluate(() => {
    const out: string[] = [];
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('.sr-only, .xterm, [inert]');
    };
    const name = (el: Element) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ').slice(0, 2).join('.')} «${(el.textContent ?? '').trim().slice(0, 30)}»`;
    const cut = (el: HTMLElement) => getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1;
    if (window.innerWidth <= 400)
      for (const box of document.querySelectorAll<HTMLElement>('[role="status"], [role="alert"], .banner')) {
        if (!visible(box)) continue;
        if (box.scrollWidth > box.clientWidth + 1) out.push(`wider than its box: ${name(box)}`);
        for (const el of [box, ...box.querySelectorAll<HTMLElement>('*')]) if (visible(el) && cut(el)) out.push(`ellipsis in a status: ${name(el)}`);
      }
    for (const card of document.querySelectorAll<HTMLElement>('.mcard, .modal, .banner, .tw-menu, .pm-confirm, .term-bar')) {
      if (!visible(card)) continue;
      const c = card.getBoundingClientRect();
      for (const el of card.querySelectorAll<HTMLElement>('*')) {
        if (!visible(el) || el instanceof SVGElement) continue;
        // a child of a box that clips or scrolls is the box's business (an ellipsis, a scrolling body)
        let clipped = false;
        for (let p = el.parentElement; p && p !== card; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') clipped = true;
        if (clipped) continue;
        const r = el.getBoundingClientRect();
        if (r.left < c.left - 1 || r.right > c.right + 1) out.push(`out of its card: ${name(el)} in ${name(card)}`);
      }
    }
    for (const b of document.querySelectorAll<HTMLElement>('button.btn, a.btn')) if (visible(b) && b.scrollWidth > b.clientWidth + 1) out.push(`text wider than the button: ${name(b)}`);
    for (const el of document.querySelectorAll<HTMLElement>('body *')) if (visible(el) && cut(el) && !el.closest('[title]')) out.push(`cut without a title: ${name(el)}`);
    return [...new Set(out)];
  });
  expect(bad, `layout (${label})`).toEqual([]);
}

/**
 * Design re-review 3: the return address of OAuth breaks only after «/» (never inside a word), and every disabled main action has one
 * background (a neutral «off», not a faded accent here and a raised grey there).
 */
async function gateBreaks(page: Page, label: string) {
  const bad = await page.evaluate(() => {
    const out: string[] = [];
    for (const code of document.querySelectorAll<HTMLElement>('.git-redirect')) {
      const chars: { ch: string; top: number }[] = [];
      const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        for (let i = 0; i < text.length; i++) {
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const r = range.getBoundingClientRect();
          if (r.width || r.height) chars.push({ ch: text[i]!, top: Math.round(r.top) });
        }
      }
      for (let i = 1; i < chars.length; i++) if (chars[i]!.top > chars[i - 1]!.top + 2 && chars[i - 1]!.ch !== '/') out.push(`${code.textContent} breaks after «${chars[i - 1]!.ch}»`);
    }
    const looks = new Set(
      [...document.querySelectorAll<HTMLElement>('.btn.primary:disabled')]
        .filter(el => el.getClientRects().length > 0)
        .map(el => `${getComputedStyle(el).backgroundColor} ${getComputedStyle(el).opacity}`),
    );
    if (looks.size > 1) out.push(`disabled main actions look different: ${[...looks].join(' | ')}`);
    return out;
  });
  expect(bad, `breaks and disabled actions (${label})`).toEqual([]);
}

async function shot(page: Page, name: string) {
  await gateBreaks(page, name);
  await gateText(page, name);
  await gateControls(page, name);
  await noHScroll(page, name);
  await gateLayout(page, name);
  await gateContrast(page, name);
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

async function setup(page: Page, theme: 'dark' | 'light', opts: ManagedOptions = {}) {
  await page.addInitScript(t => localStorage.setItem('ah-theme', t), theme);
  const hub = new MockHub({ tabs: [1] });
  await hub.install(page);
  await installMultiUser(page, hub, { role: opts.role ?? 'admin' });
  const managed = new ManagedMock(hub, { phase: 'absent', machines: MACHINES, ...opts });
  await managed.install(page);
  return { hub, managed };
}

/** Animations off: the contrast check and the shots see the final colours. */
async function still(page: Page) {
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
}

/** The «Машины» window: the left column on the desktop, ☰ «Окна» on the phone. */
async function machinesWindow(page: Page, phone: boolean) {
  const list = page.getByRole('list', { name: 'Машины' });
  if (phone && !(await list.isVisible())) {
    await page.getByRole('button', { name: 'Окна' }).click();
    await page.getByRole('menuitem', { name: /^Машины/ }).click();
  }
  // the first load of the dev server is slow on a busy machine
  await expect(list).toBeVisible({ timeout: 30_000 });
  return list;
}

const chip = (page: Page) => page.getByRole('list', { name: 'Машины' }).getByRole('button', { name: /^Корпоративные машины/ });

export function managedSpecs(device: 'desktop' | 'phone') {
  const phone = device === 'phone';
  for (const theme of ['dark', 'light'] as const) {
    const n = (step: string) => `managed-${device}-${theme}-${step}`;

    test(`${device} ${theme}: first session on the managed machine — «Машина запускается», the machine connects, the session answers`, async ({ page }) => {
      test.setTimeout(180_000);
      const { managed } = await setup(page, theme);
      await page.goto('/', { timeout: 120_000 });
      await still(page);
      await machinesWindow(page, phone);
      await expect(chip(page)).toContainText('Будет создана при первой сессии');
      await shot(page, n('01-window-absent'));
      await chip(page).click();
      const menu = page.getByRole('menu', { name: /Корпоративные машины/ });
      await expect(menu.getByRole('menuitem', { name: 'Терминал' })).toBeVisible();
      await expect(menu.getByRole('menuitem', { name: /Папка по умолчанию/ })).toHaveCount(0);
      await shot(page, n('02-menu-absent'));
      await menu.getByRole('menuitem', { name: 'Новая сессия' }).click();
      await expect(page.getByRole('button', { name: 'Машина: Корпоративные машины' })).toBeVisible();
      await page.getByLabel('Первое сообщение').fill('Привет, где мы?');
      await page.getByRole('button', { name: 'Запустить' }).click();
      await expect(page.getByText('Машина «Корпоративные машины» запускается… Обычно 1–2 минуты.')).toBeVisible();
      await shot(page, n('03-draft-starting'));
      await expect(page.getByText(managedAnswer('Привет, где мы?'))).toBeVisible({ timeout: 15_000 });
      expect(managed.requests.filter(r => r.method === 'POST' && r.path === '/api/sessions')).toHaveLength(2);
      expect(managed.phase).toBe('running');
      // UI review 1, B1: the new session has no folder yet — the head says «домашняя папка», never «undefined»
      if (!phone) await expect(page.locator('.chat-head .sub')).toContainText('Корпоративные машины · домашняя папка');
      await shot(page, n('04-session-answered'));
    });

    test(`${device} ${theme}: reasons, «Усыпить машину» with «Всё равно усыпить», a message wakes the machine`, async ({ page }) => {
      test.setTimeout(180_000);
      const { hub, managed } = await setup(page, theme, { phase: 'running' });
      await page.goto('/', { timeout: 120_000 });
      await still(page);
      // a session on the managed machine (as after the first launch)
      const s = { ...hub.session(1), runnerId: MANAGED_ID, title: 'CI на управляемой', status: 'waiting' as const, processAlive: true, cwd: '/home/agent/notes' };
      hub.upsert(s);
      managed.setReasons([
        { kind: 'scheduled', sessionId: s.id, title: 'CI на управляемой', detail: '/loop 30m проверь CI' },
        { kind: 'background', sessionId: s.id, title: 'CI на управляемой', detail: 'npm run watch' },
      ]);
      await machinesWindow(page, phone);
      await chip(page).click();
      const menu = page.getByRole('menu', { name: /Корпоративные машины/ });
      await expect(menu.getByText('Не спит: запланированная работа в сессии «CI на управляемой», ещё 1')).toBeVisible();
      await menu.getByRole('button', { name: 'Почему не спит' }).click();
      // M1–M2: one row per reason — the words and the detail under them; on the phone the row is a 44 px target without gaps
      const row = menu.getByRole('button', { name: /^запланированная работа в сессии «CI на управляемой»/ });
      await expect(row).toContainText('/loop 30m проверь CI');
      if (phone) {
        const box = (await row.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(43.5);
        expect(box.height).toBeLessThan(80);
      }
      await shot(page, n('05-reasons'));
      await menu.getByRole('menuitem', { name: 'Усыпить машину' }).click();
      const dialog = page.getByRole('alertdialog', { name: 'Усыпить «Корпоративные машины»?' });
      await expect(dialog).toContainText('Машина занята. Сейчас на машине: 1 запланированная работа, 1 фоновая задача.');
      await expect(dialog.getByRole('button', { name: /^фоновая задача в сессии «CI на управляемой»/ })).toBeVisible();
      await shot(page, n('06-sleep-busy'));
      await dialog.getByRole('button', { name: 'Всё равно усыпить' }).click();
      await expect(dialog).toBeHidden();
      if (phone) await machinesWindow(page, phone);
      await expect(chip(page)).toContainText('Спит');
      expect(managed.requests.filter(r => r.path.endsWith('/sleep')).map(r => r.body)).toEqual([{}, { force: true }]);
      // the message to the sleeping machine: one banner «Машина просыпается», then the answer
      await page.goto(`/s/${s.id}`, { timeout: 120_000 });
      await still(page);
      const box = page.getByRole('textbox', { name: 'Сообщение' });
      await expect(box).toBeEnabled();
      await box.fill('продолжай');
      await box.press('Enter');
      await expect(page.getByText('Машина «Корпоративные машины» просыпается…')).toBeVisible();
      await expect(page.locator('.banner .g-sleep')).toHaveCount(0);
      await shot(page, n('07-waking'));
      await expect(page.getByText(managedAnswer('продолжай'))).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('Машина «Корпоративные машины» просыпается…')).toHaveCount(0);
    });

    test(`${device} ${theme}: the machine fails to wake — the reason and «Повторить»`, async ({ page }) => {
      test.setTimeout(180_000);
      const { hub } = await setup(page, theme, { phase: 'asleep', failStart: 'квота площадки исчерпана: 0 из 20 машин свободно', startMs: 600, role: 'user' });
      const s = { ...hub.session(1), runnerId: MANAGED_ID, title: 'Заметки по релизу', status: 'sleeping' as const, processAlive: false, cwd: '/home/agent/notes' };
      hub.upsert(s);
      await page.goto(`/s/${s.id}`, { timeout: 120_000 });
      await still(page);
      const box = page.getByRole('textbox', { name: 'Сообщение' });
      await expect(box).toBeEnabled({ timeout: 30_000 });
      await box.fill('собери заметки за неделю');
      await box.press('Enter');
      const alert = page.getByRole('alert').filter({ hasText: 'Машина «Корпоративные машины» не запустилась.' });
      await expect(alert).toContainText('квота площадки исчерпана: 0 из 20 машин свободно', { timeout: 15_000 });
      await expect(alert.getByRole('button', { name: 'Повторить' })).toBeVisible();
      // re-review N1, N7, N12: the user learns who can help, «Продолжить» gives way, the head says the machine did not start
      await expect(alert).toContainText('Если сбой повторяется, обратитесь к администратору.');
      await expect(page.getByRole('button', { name: 'Продолжить' })).toHaveCount(0);
      if (!phone) await expect(page.locator('.head-controls .pill').first()).toContainText('машина не запустилась');
      await shot(page, n('15-waking-failed'));
    });

    test(`${device} ${theme}: the terminal — connecting, «Машина просыпается», git status, exit, «Открыть заново»; «Терминал в папке сессии»`, async ({ page }) => {
      test.setTimeout(180_000);
      const { hub, managed } = await setup(page, theme, { phase: 'asleep' });
      await page.goto('/', { timeout: 120_000 });
      await still(page);
      await machinesWindow(page, phone);
      await expect(chip(page)).toContainText('Спит');
      await expect(chip(page).locator('.tw-st')).toHaveClass(/sleep/);
      await shot(page, n('28-sidebar-asleep'));
      await chip(page).click();
      await page
        .getByRole('menu', { name: /Корпоративные машины/ })
        .getByRole('menuitem', { name: 'Терминал' })
        .click();
      const view = page.getByRole('region', { name: 'Терминал машины Корпоративные машины' });
      await expect(view.getByText(phone ? 'Просыпается…' : 'Машина «Корпоративные машины» просыпается…')).toBeVisible();
      // re-review N16: no control keeps a focus ring after the menu closed (the focus went back to the chip, then to the terminal)
      await expect(page.locator('.tw-vs:focus-visible')).toHaveCount(0);
      await shot(page, n('17-terminal-waking'));
      await expect(view.locator('.xterm-rows')).toContainText('managed machine', { timeout: 15_000 });
      await view.locator('.xterm').click();
      await page.keyboard.type('git status');
      await page.keyboard.press('Enter');
      await expect(view.locator('.xterm-rows')).toContainText('nothing to commit, working tree clean');
      expect(managed.reasons).toEqual([{ kind: 'terminal' }]);
      // the state is on the tab (the desktop strip) or in the header (the phone)
      // the state is on the tab on the desktop; the phone header is the title only (re-review N8)
      if (!phone) await expect(page.getByRole('tab', { name: /^Терминал · Корпоративные машины, подключён$/ })).toBeVisible();
      if (phone) await expect(page.locator('.mbar')).not.toContainText('подключён');
      if (phone) await expect(view.getByRole('toolbar', { name: 'Клавиши терминала' })).toBeVisible();
      await shot(page, n('08-terminal'));
      await page.keyboard.type('exit');
      await page.keyboard.press('Enter');
      await expect(view.getByText('Сеанс завершён')).toBeVisible();
      const reopen = view.getByRole('button', { name: 'Открыть заново' });
      await expect(reopen).toBeVisible();
      // re-review N9: the tab says the words of the strip
      if (!phone) await expect(page.getByRole('tab', { name: /^Терминал · Корпоративные машины, Сеанс завершён$/ })).toBeVisible();
      // «Открыть заново» is the main action, first in the bar, on one line with the state
      await expect(reopen).toHaveClass(/primary/);
      const bar = (await view.locator('.term-bar').boundingBox())!;
      expect(bar.height).toBeLessThan(60);
      await shot(page, n('09-terminal-ended'));
      await reopen.click();
      await expect(view.locator('.xterm-rows')).toContainText('managed machine');
      // the folder of a session
      const s = { ...hub.session(1), runnerId: MANAGED_ID, title: 'App', status: 'waiting' as const, processAlive: true, cwd: '/home/agent/app' };
      hub.upsert(s);
      await page.goto(`/s/${s.id}`, { timeout: 120_000 });
      await page.getByRole('button', { name: 'Меню сессии' }).first().click();
      await page.getByRole('menuitem', { name: 'Терминал в папке сессии' }).click();
      const inApp = page.getByRole('region', { name: 'Терминал машины Корпоративные машины' });
      await expect(inApp.locator('.term-where')).toContainText('/home/agent/app');
      await expect(inApp.locator('.xterm-rows')).toContainText('~/app');
    });

    test(`${device} ${theme}: the terminal while the hub has not answered — «Подключение…»`, async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page, theme, { phase: 'running', terminalHoldMs: 8000 });
      await page.goto('/', { timeout: 120_000 });
      await still(page);
      await machinesWindow(page, phone);
      await chip(page).click();
      await page
        .getByRole('menu', { name: /Корпоративные машины/ })
        .getByRole('menuitem', { name: 'Терминал' })
        .click();
      const view = page.getByRole('region', { name: 'Терминал машины Корпоративные машины' });
      await expect(view.getByText('Подключение…')).toBeVisible();
      await shot(page, n('16-terminal-connecting'));
      await expect(view.locator('.xterm-rows')).toContainText('managed machine', { timeout: 15_000 });
    });

    test(`${device} ${theme}: «Настройки → Машины» — the card, the pools of the administrator, «Удалить машину и диск», «Подключить площадку»`, async ({ page }) => {
      test.setTimeout(180_000);
      const { managed } = await setup(page, theme, { phase: 'running', slowMs: 1500 });
      managed.setReasons([{ kind: 'turn', sessionId: '00000000-0000-4000-8000-000000000001', title: 'Сессия 1' }]);
      await page.goto('/settings/machines', { timeout: 120_000 });
      await still(page);
      const card = page.getByRole('listitem', { name: 'Корпоративные машины' }).first();
      await expect(card.getByText('Не спит: идёт ход в сессии «Сессия 1»')).toBeVisible({ timeout: 30_000 });
      await expect(card.locator('.mg-wake-line').getByRole('button', { name: 'Усыпить машину' })).toBeVisible();
      await expect(card.getByRole('button', { name: 'Переименовать' })).toHaveCount(0);
      await shot(page, n('10-settings-card'));
      const pools = page.getByRole('region', { name: 'Площадки управляемых машин' });
      await pools.scrollIntoViewIfNeeded();
      const poolCard = pools.getByRole('listitem', { name: 'Корпоративные машины' });
      // a pool with machines cannot be deleted: «Удалить» is off with the reason and the link to its machines
      await expect(poolCard.getByRole('button', { name: 'Удалить', exact: true })).toBeDisabled();
      await expect(poolCard).toContainText('Площадку с машинами удалить нельзя — сначала удалите их:');
      await poolCard.locator('.mc-actions').getByRole('button', { name: 'Машины (2)' }).click();
      const colleague = poolCard.getByRole('listitem', { name: 'colleague@example.com' });
      await expect(colleague).toContainText('Диск будет удалён');
      await expect(colleague).toContainText('Пользователь отключён или потерял допуск к площадке.');
      await poolCard.scrollIntoViewIfNeeded();
      await shot(page, n('11-pools'));
      // «Удалить машину и диск» from «⋯», confirmed by the e-mail of the owner
      await colleague.getByRole('button', { name: 'Действия с машиной colleague@example.com' }).click();
      await page.getByRole('menuitem', { name: 'Удалить машину и диск' }).click();
      const ask = colleague.getByRole('group', { name: /^Удалить машину colleague@example\.com вместе с диском\?/ });
      await expect(ask.getByRole('button', { name: 'Удалить машину и диск' })).toBeDisabled();
      await ask.getByLabel('Введите colleague@example.com, чтобы подтвердить').fill('colleague@example.com');
      await expect(ask.getByRole('button', { name: 'Удалить машину и диск' })).toBeEnabled();
      await ask.scrollIntoViewIfNeeded();
      await shot(page, n('18-delete-machine-confirm'));
      await ask.getByRole('button', { name: 'Отмена' }).click();
      // the pool in edit mode: «Изменить площадку», the stored secret is empty with «Задан, введите новый для замены»
      await poolCard.getByRole('button', { name: 'Изменить', exact: true }).click();
      const edit = page.getByRole('dialog', { name: 'Изменить площадку' });
      await expect(edit.getByLabel(/^Ключ API/)).toHaveAttribute('placeholder', 'Задан, введите новый для замены');
      await expect(edit.getByLabel(/^Ключ API/)).toHaveValue('');
      await shot(page, n('24-pool-edit'));
      await edit.getByRole('button', { name: 'Отмена' }).click();
      await expect(edit).toBeHidden();
      await pools.getByRole('button', { name: 'Подключить площадку' }).click();
      const wizard = page.getByRole('dialog', { name: 'Подключить площадку' });
      await wizard.getByLabel(/^Регион/).fill('eu-1');
      await wizard.getByLabel(/^Ключ API/).fill('bad');
      await wizard.getByRole('button', { name: 'Проверить' }).click();
      await expect(wizard.getByText('Проверка не прошла: ключ API отклонён провайдером')).toBeVisible();
      await wizard.getByLabel(/^Ключ API/).fill('k-123');
      await wizard.getByRole('button', { name: 'Проверить' }).click();
      await expect(wizard.getByRole('button', { name: 'Проверяю…' })).toBeDisabled();
      await shot(page, n('26-pool-checking'));
      await expect(wizard.getByText('Подключение работает')).toBeVisible();
      await wizard.getByLabel(/^Имя в списке машин/).fill('Площадка разработки');
      await wizard.getByLabel('Группы допуска').fill('agents-pilot');
      // M8: the head and the foot stay, the body scrolls
      await expect(wizard.locator('.modal-foot')).toBeInViewport();
      await shot(page, n('12-pool-wizard'));
      await wizard.getByRole('button', { name: 'Сохранить' }).click();
      await expect(wizard.getByRole('button', { name: 'Сохраняю…' })).toBeDisabled();
      await shot(page, n('27-pool-saving'));
      await expect(wizard).toBeHidden();
      const fresh = pools.getByRole('listitem', { name: 'Площадка разработки' });
      await expect(fresh).toBeVisible();
      // the deletion of a pool without machines asks first
      await fresh.getByRole('button', { name: 'Удалить', exact: true }).click();
      const delPool = fresh.getByRole('group', { name: /^Удалить площадку «Площадка разработки»\?/ });
      await expect(delPool.getByRole('button', { name: 'Удалить' })).toBeVisible();
      await delPool.scrollIntoViewIfNeeded();
      await shot(page, n('25-pool-delete-confirm'));
      await delPool.getByRole('button', { name: 'Отмена' }).click();
    });

    test(`${device} ${theme}: «Настройки → Git», a refused token and «Git-хосты»`, async ({ page }) => {
      test.setTimeout(180_000);
      const { managed } = await setup(page, theme, { phase: 'running' });
      await page.goto('/settings/git', { timeout: 120_000 });
      await still(page);
      const gl = page.getByRole('listitem', { name: 'gitlab.example.com' });
      await expect(gl.getByRole('link', { name: 'Войти заново' })).toHaveAttribute('href', '/git/oauth/start?hostId=h1', { timeout: 30_000 });
      const tok = page.getByRole('listitem', { name: 'git.example.org' });
      await expect(tok.getByText('Нужно войти заново')).toHaveCount(1);
      await expect(page.getByLabel('Адрес репозитория')).toHaveValue('https://gitlab.example.com/alice/notes.git');
      await shot(page, n('13-git'));
      await tok.getByRole('button', { name: 'Указать токен' }).click();
      await tok.getByLabel('Личный токен доступа').fill('glpat-expired');
      await tok.getByRole('button', { name: 'Сохранить' }).click();
      await expect(tok.getByRole('alert')).toContainText('git.example.org отклонил токен: срок действия истёк');
      await shot(page, n('19-git-token-error'));
      await tok.getByLabel('Личный токен доступа').fill('glpat-123');
      await tok.getByRole('button', { name: 'Сохранить' }).click();
      await expect(tok.getByText('вход есть')).toBeVisible();
      expect(managed.requests.filter(r => r.method === 'PUT' && r.path === '/api/git/credentials/h2').map(r => r.body)).toEqual([
        { username: 'alice', token: 'glpat-expired' },
        { username: 'alice', token: 'glpat-123' },
      ]);
      await page.goto('/settings/git-hosts', { timeout: 120_000 });
      await still(page);
      await expect(page.getByText('https://hub.example.com/git/oauth/callback').first()).toBeVisible();
      await expect(page.getByRole('button', { name: 'Скопировать' }).first()).toBeVisible();
      await shot(page, n('14-git-hosts'));
    });

    test(`${device} ${theme}: a regular user — the machine paused by the administrator, no sections of the administrator`, async ({ page }) => {
      test.setTimeout(180_000);
      await setup(page, theme, { phase: 'asleep', poolStatus: 'disabled', role: 'user' });
      await page.goto('/', { timeout: 120_000 });
      await still(page);
      await machinesWindow(page, phone);
      await expect(chip(page)).toContainText('Площадка отключена');
      // re-review N11: paused by the administrator is not an error — a grey dot, the reason in the menu and the tooltip of disabled items
      await expect(chip(page).locator('.tw-st')).toHaveClass(/off/);
      await chip(page).click();
      const menu = page.getByRole('menu', { name: /Корпоративные машины/ });
      await expect(menu.getByRole('menuitem', { name: 'Новая сессия' })).toHaveAttribute('aria-disabled', 'true');
      await expect(menu.getByRole('menuitem', { name: 'Новая сессия' })).toHaveAttribute('title', 'Выдача машин приостановлена администратором');
      await expect(menu).toContainText('Выдача машин приостановлена администратором');
      await shot(page, n('20-pool-disabled-user'));
      await page.keyboard.press('Escape');
      await page.goto('/settings/machines', { timeout: 120_000 });
      await still(page);
      const card = page.getByRole('listitem', { name: 'Корпоративные машины' }).first();
      await expect(card.getByText('Площадка отключена')).toBeVisible({ timeout: 30_000 });
      await expect(card.getByRole('button', { name: 'Новая сессия' })).toHaveAccessibleDescription('Выдача машин приостановлена администратором');
      await expect(page.getByRole('region', { name: 'Площадки управляемых машин' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Git-хосты' })).toHaveCount(0);
      await shot(page, n('21-user-settings'));
    });

    test(`${device} ${theme}: the administrator — a paused pool and a pool in error`, async ({ page }) => {
      test.setTimeout(180_000);
      const { managed } = await setup(page, theme, { phase: 'asleep', poolStatus: 'disabled' });
      await page.goto('/settings/machines', { timeout: 120_000 });
      await still(page);
      const pools = page.getByRole('region', { name: 'Площадки управляемых машин' });
      const poolCard = pools.getByRole('listitem', { name: 'Корпоративные машины' });
      await expect(poolCard.getByText('выдача приостановлена')).toBeVisible({ timeout: 30_000 });
      await expect(poolCard.getByRole('button', { name: 'Возобновить выдачу машин' })).toBeVisible();
      await poolCard.scrollIntoViewIfNeeded();
      await shot(page, n('22-pool-disabled-admin'));
      managed.pools[0] = { ...managed.pools[0], status: 'error', statusReason: 'провайдер не отвечает: таймаут 30 с при запросе списка машин' };
      await page.reload({ timeout: 120_000 });
      await still(page);
      const errCard = page.getByRole('region', { name: 'Площадки управляемых машин' }).getByRole('listitem', { name: 'Корпоративные машины' });
      await expect(errCard).toContainText('Площадка не выдаёт машины: провайдер не отвечает: таймаут 30 с при запросе списка машин', { timeout: 30_000 });
      await errCard.scrollIntoViewIfNeeded();
      await shot(page, n('23-pool-error'));
    });
  }

  for (const theme of ['dark', 'light'] as const)
    test(`${device} ${theme}: an idle machine — «Уснёт через N мин» on the card; the session row keeps its title`, async ({ page }) => {
      test.setTimeout(180_000);
      const { hub } = await setup(page, theme, { phase: 'running' });
      const s = { ...hub.session(1), runnerId: MANAGED_ID, title: 'Сводка изменений релиза 0.13', status: 'waiting' as const, processAlive: true, cwd: '/home/agent/notes' };
      hub.upsert(s);
      await page.goto('/settings/machines', { timeout: 120_000 });
      await still(page);
      const card = page.getByRole('listitem', { name: 'Корпоративные машины' }).first();
      await expect(card.getByText(/^Уснёт через \d+ мин$/)).toBeVisible({ timeout: 30_000 });
      await shot(page, `managed-${device}-${theme}-29-idle-card`);
      // re-review N4, N5: the row of a session keeps ≥ 60% for its title; the phone header says where the session runs
      await page.goto(`/s/${s.id}`, { timeout: 120_000 });
      await still(page);
      if (phone) await expect(page.locator('.mbar .mt-where')).toHaveText('Корпоративные машины · /home/agent/notes');
      else {
        const row = page.locator(`.srow[data-sid="${s.id}"]`).first();
        await expect(row).toBeVisible({ timeout: 30_000 });
        // the title and the machine share the flexible part of the row: the title keeps at least 60% of it
        const share = await row.evaluate(el => {
          const title = el.querySelector('.title')!.getBoundingClientRect().width;
          return title / (title + el.querySelector('.rn')!.getBoundingClientRect().width);
        });
        expect(share).toBeGreaterThanOrEqual(0.6);
        await expect(row.locator('.rn')).toHaveAttribute('title', 'Корпоративные машины');
      }
      await shot(page, `managed-${device}-${theme}-30-session-where`);
    });

  if (!phone)
    test('no horizontal scroll on the managed screens at 360, 768 and 1440 px', async ({ page }) => {
      test.setTimeout(240_000);
      const { hub, managed } = await setup(page, 'dark', { phase: 'running' });
      managed.setReasons([{ kind: 'scheduled', sessionId: '00000000-0000-4000-8000-000000000001', title: 'Сессия с очень длинным названием про релиз', detail: '/loop 30m проверь CI' }]);
      const s = { ...hub.session(1), runnerId: MANAGED_ID, title: 'App', status: 'waiting' as const, processAlive: true, cwd: '/home/agent/app' };
      hub.upsert(s);
      for (const width of [360, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const path of ['/settings/machines', '/settings/git', '/settings/git-hosts', `/s/${s.id}`]) {
          await page.goto(path, { timeout: 120_000 });
          await expect(page.locator('.set-body, .chat').first()).toBeVisible({ timeout: 30_000 });
          if (path === '/settings/machines') await page.locator('.mc-actions').getByRole('button', { name: 'Машины (2)' }).click();
          await noHScroll(page, `${path} at ${width} px`);
          await gateText(page, `${path} at ${width} px`);
        }
      }
    });
}

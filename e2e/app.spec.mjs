import { test, expect } from '@playwright/test';
import { apiToken, resetDemo, signIn, skipOnboarding, openStation } from './helpers.mjs';

test.beforeEach(async ({ request }) => {
  await resetDemo(request);
});

test('landing page renders and switches language', async ({ page }) => {
  await page.goto('/');
  const h1 = page.getByRole('heading', { level: 1 });
  await expect(h1).toContainText('В одном приложении.');
  await page.getByRole('radio', { name: 'EN' }).first().click();
  await expect(h1).toContainText('One app.');
  await page.getByRole('radio', { name: 'UZ' }).first().click();
  await expect(h1).toContainText('Bitta ilovada.');

  // The landing does not lead into the app: its main button opens the sign-up page.
  await expect(page.getByRole('button', { name: /Demoni/ })).toHaveCount(0);
  await page.getByRole('link', { name: /Ishga tushganda xabar bering/ }).first().click();
  await expect(page).toHaveURL(/\/join$/);
  await expect(page.locator('#join')).toBeInViewport();

  // Each page is a real address: a direct link opens it, and Back returns home.
  await page.goBack();
  await expect(h1).toContainText('Bitta ilovada.');
  await page.goto('/networks');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Agregator, raqobatchi emas.');
});

test('the site shows no demo stations until real networks connect', async ({ page }) => {
  await page.goto('/drivers');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.locator('#network')).toHaveCount(0);
  await expect(page.locator('.lp-st')).toHaveCount(0);

  await page.goto('/tashkent');
  await expect(page.locator('.lp-city-card')).toHaveCount(0);
  await expect(page.locator('.lp-city-empty')).toBeVisible();
});

test('a driver charges end to end and the session is billed', async ({ page, request }) => {
  await signIn(page, 'driver');
  await skipOnboarding(page);
  await openStation(page, 'Samarqand Gateway');

  await page.getByRole('button', { name: 'Начать зарядку' }).first().click();
  await page.getByRole('button', { name: 'Из приложения' }).click();
  await page.getByRole('button', { name: /Подтвердить и начать зарядку/ }).click();
  await expect(page.getByText(/ИДЁТ ЗАРЯДКА/i)).toBeVisible();

  const token = await apiToken(request, 'driver');
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  let state = await (await request.get('/api/state', auth)).json();
  const active = state.sessions.find(s => s.status === 'active');
  expect(active?.stationName).toBe('Samarqand Gateway');

  await page.getByRole('button', { name: 'Завершить зарядку' }).click();
  await page.getByRole('button', { name: 'Да, завершить' }).click();
  await expect(page.getByRole('heading', { name: 'Зарядка завершена' })).toBeVisible();
  // The receipt is the real session, and the rating reaches the station.
  await expect(page.getByText(active.id).first()).toBeVisible();
  await page.getByRole('radio', { name: '5 из 5' }).click();
  await expect(page.getByText('Спасибо! Ваша оценка 5/5 учтена в рейтинге станции')).toBeVisible();

  state = await (await request.get('/api/state', auth)).json();
  expect(state.sessions.find(s => s.id === active.id).status).toBe('completed');
  expect(state.transactions.some(t => t.sessionId === active.id)).toBeTruthy();
  expect(state.sessions.find(s => s.id === active.id).rating).toBe(5);
});

test('a wallet top-up goes through the Payme sandbox and credits the balance', async ({ page, request }) => {
  const token = await apiToken(request, 'driver');
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const before = (await (await request.get('/api/state', auth)).json()).wallets['acc-driver'].balance;

  await signIn(page, 'driver');
  await skipOnboarding(page);
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  await page.getByText('Кошелёк', { exact: true }).first().click();
  await page.getByRole('button', { name: 'Пополнить', exact: true }).click();
  await page.getByRole('button', { name: '50K' }).click();
  // The provider button's name includes its letter badge ("P Payme").
  await page.getByRole('button', { name: /Payme$/ }).click();
  await page.getByRole('button', { name: /Оплатить через Payme/ }).click();
  await expect(page.getByText('Пополнено успешно!')).toBeVisible();

  const after = (await (await request.get('/api/state', auth)).json()).wallets['acc-driver'].balance;
  expect(after).toBe(before + 50_000);
});

test("a driver's problem report reaches the operator's alerts", async ({ page, request }) => {
  const driver = await apiToken(request, 'driver');
  const report = await request.post('/api/stations/st-001/issues', {
    headers: { Authorization: `Bearer ${driver}` },
    data: { category: 'Коннектор не работает', details: 'e2e: разъём не блокируется' },
  });
  expect(report.ok()).toBeTruthy();

  await signIn(page, 'operator');
  await page.getByRole('button', { name: /^(Оповещения|Alerts|Ogohlantirishlar)/ }).click();
  await expect(page.getByText(/e2e: разъём не блокируется/)).toBeVisible();
});

test('an operator never sees a competitor network in the browser', async ({ page }) => {
  await signIn(page, 'operator'); // GreenCharge UZ, op-001
  // Signed in by the HttpOnly cookie: the page names its portal, the browser adds the cookie.
  const state = await page.evaluate(async () => (await fetch('/api/state', { headers: { 'X-Voli-Portal': 'operator' } })).json());
  expect(state.sessions.every(s => s.operatorId === 'op-001')).toBeTruthy();
  expect(Object.keys(state.wallets)).toHaveLength(0);
});

test('a new driver opens on the welcome, signs up with a code, accepts the agreement there and is asked for permissions after', async ({ page }) => {
  await page.goto('/?portal=driver');
  // No screens before the welcome: it opens with the device's language already on.
  await expect(page.getByRole('heading', { name: /Заряжайся/ })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Русский' })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Начать' }).click();
  await page.locator('#driver-signin-to').fill('+998 93 555 44 33');
  await page.getByRole('button', { name: 'Зарегистрироваться', exact: true }).click();

  // Demo mode shows the code instead of sending an SMS.
  const notice = page.getByText(/Ваш код —/);
  await expect(notice).toBeVisible();
  const code = (await notice.textContent()).match(/(\d{6})/)[1];

  await page.getByLabel('Код из 6 цифр').fill(code);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  // Someone new: a name and the agreement, and the account is made.
  await page.locator('#driver-signup-name').fill('Madina Karimova');
  const create = page.getByRole('button', { name: 'Создать аккаунт' });
  await expect(create).toBeDisabled();
  await page.getByRole('button', { name: 'Читать соглашение полностью' }).click();
  await expect(page.getByRole('heading', { name: 'Пользовательское соглашение и согласие на обработку данных' })).toBeVisible();
  await page.getByRole('button', { name: 'Понятно' }).click();
  await page.getByRole('checkbox', { name: /Я принимаю Пользовательское соглашение/ }).click();
  await page.getByRole('checkbox', { name: /обработку персональных данных/ }).click();
  await create.click();
  // Only now, signed in: location and notifications. One neutral "Continue" each and no
  // way round it (App Store 5.1.1(iv)); the choice is the system's dialog, and a refusal goes on.
  const location = page.getByRole('heading', { name: 'Станции рядом с вами' });
  await expect(location).toBeVisible();
  await expect(page.getByRole('button', { name: 'Не сейчас' })).toHaveCount(0);
  for (let i = 0; i < 3 && (await location.isVisible().catch(() => false)); i++) {
    await page.getByRole('button', { name: 'Продолжить' }).click({ timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(1000);
  }
  await expect(location).toHaveCount(0, { timeout: 20_000 });
  // Notifications are asked only where the browser can still ask.
  if (await page.getByRole('heading', { name: 'Не пропустите главное' }).isVisible({ timeout: 3000 }).catch(() => false)) {
    await expect(page.getByRole('button', { name: 'Не сейчас' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Продолжить' }).click();
  }
  await expect(page.getByRole('dialog', { name: /Добро пожаловать/ })).toHaveCount(0);
  await expect(page.locator('#driver-signup-name')).toHaveCount(0);
  await expect(page.locator('#driver-signin-to')).toHaveCount(0);

  // The token is not kept where page scripts could read it; the cookie signs the request in.
  expect(await page.evaluate(() => localStorage.getItem('oc-token-driver'))).toBeNull();
  const user = await page.evaluate(async () => (await (await fetch('/api/auth/me', { headers: { 'X-Voli-Portal': 'driver' } })).json()).user);
  expect(user.name).toBe('Madina Karimova');
  expect(user.consent).toMatchObject({ version: 1, marketing: false });

  // The car question, then the tour over the map, once.
  await skipOnboarding(page);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Ваш автомобиль' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Пропустить обучение' })).toHaveCount(0);
});

test("a network prints a QR sticker and the driver's scanner reads it", async ({ page, browser }) => {
  // Two portals and a QR decode in one test: it needs more than the default minute on a slow machine.
  test.slow();
  // The network draws the sticker for its first station.
  await signIn(page, 'operator');
  await page.getByRole('button', { name: /^Станции/ }).first().click();
  await page.locator('tbody tr').first().click();
  await page.getByRole('button', { name: 'Наклейка QR' }).click();
  const sticker = page.getByRole('img', { name: 'Наклейка точки A' });
  await expect(sticker).toBeVisible();
  const png = Buffer.from((await sticker.getAttribute('src')).split(',')[1], 'base64');
  const stationName = (await page.getByRole('heading', { level: 1 }).textContent()).trim();

  // A driver picks a photo of it in the scanner: the station and its point A come up.
  const driver = await browser.newPage();
  await signIn(driver, 'driver');
  await skipOnboarding(driver);
  await driver.getByRole('button', { name: 'Сканировать QR на станции' }).click();
  await driver.locator('input[type="file"]').setInputFiles({ name: 'sticker.png', mimeType: 'image/png', buffer: png });
  await expect(driver.getByText('QR распознан')).toBeVisible();
  await expect(driver.getByText(/· точка A$/)).toBeVisible();
  await expect(driver.getByText(stationName).first()).toBeVisible();

  // The same link opened by the phone's own camera lands on the station card.
  await driver.goto('/?portal=driver&station=st-001&point=c1');
  await expect(driver.getByRole('heading', { name: 'Доступные разъёмы' })).toBeVisible();
  expect(new URL(driver.url()).searchParams.get('station')).toBeNull();
  await driver.close();
});

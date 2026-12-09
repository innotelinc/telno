#!/usr/bin/env node
/**
 * The console, looked at.
 *
 * Every other check in this repository reads code or an API. This one signs in
 * to a running deployment and looks at the page an operator looks at: the
 * Switch card must show the AMI link and the three power controls, because
 * "the endpoint returns JSON" and "the card renders" are different claims.
 *
 *   npm run ui:install                 # once, downloads Chromium
 *   PW_FILE=/root/telno-admin-password.txt \
 *     BASE=https://console.telno.services npm run ui:check
 *
 * Screenshots land in tools/.out/ (gitignored) so a failure can be looked at.
 * Exits non-zero on the first missing fact, with the sentence that failed.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '.out');
const base = (process.env.BASE || 'https://console.telno.services').replace(/\/+$/, '');
const email = process.env.EMAIL || 'admin@innotel.us';
const password = process.env.PW || (process.env.PW_FILE ? readFileSync(process.env.PW_FILE, 'utf8').trim() : '');

const problems = [];
const check = (ok, sentence) => {
  if (!ok) problems.push(sentence);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sentence}`);
};

if (!password) {
  console.error('ui-check: set PW or PW_FILE to the platform administrator password');
  process.exit(2);
}

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });

try {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 45000 }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);
  await page.waitForTimeout(1500);
  check(!new URL(page.url()).pathname.startsWith('/login'), `signed in as ${email}`);

  await page.goto(`${base}/health`, { waitUntil: 'domcontentloaded' });
  const card = page.locator('section.card', { hasText: 'Switch' }).first();
  await card.waitFor({ timeout: 20000 });
  await page.waitForTimeout(2500);

  const text = await card.innerText();
  check(/\bconnected\b/.test(text), 'the switch state reads connected');
  check(/\bAMI\b/.test(text), 'the transport reads AMI');
  check(/127\.0\.0\.1/.test(text), 'the AMI host reads 127.0.0.1');
  check(/Asterisk \d+\.\d+/.test(text), 'the version names the Asterisk release');

  const buttons = (await card.locator('button').allInnerTexts()).map((label) => label.trim());
  for (const label of ['Start', 'Restart', 'Stop']) {
    check(buttons.includes(label), `the ${label} control is on the card`);
  }
  const running = /\bconnected\b/.test(text);
  const start = card.getByRole('button', { name: 'Start', exact: true });
  check(running === (await start.isDisabled()), 'Start is disabled exactly when the switch is connected');

  await page.screenshot({ path: `${OUT}/health.png`, fullPage: true });
  await card.screenshot({ path: `${OUT}/switch-card.png` });

  // The console's other half: a real command against the live switch, not a
  // mocked output. "Asterisk 22.12.0 …" can only come from the switch itself.
  await page.goto(`${base}/system`, { waitUntil: 'domcontentloaded' });
  const field = page.getByLabel('Asterisk command');
  await field.waitFor({ timeout: 20000 });
  await field.fill('core show version');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await page
    .waitForFunction(() => /Asterisk \d+\.\d+/.test(document.body.innerText), null, { timeout: 25000 })
    .catch(() => {});
  const log = await page.getByTestId('console-log').innerText();
  check(/Asterisk \d+\.\d+/.test(log), 'the System console answers `core show version`');
  check(/Run|Command/i.test(await page.locator('body').innerText()), 'the System console page renders');
  await page.screenshot({ path: `${OUT}/system-console.png`, fullPage: true });
} finally {
  await browser.close();
}

if (problems.length) {
  console.error(`\nui-check: ${problems.length} fact(s) missing — see ${OUT}/health.png`);
  process.exit(1);
}
console.log(`\nui-check: the console renders the switch and its controls (${OUT}/switch-card.png)`);

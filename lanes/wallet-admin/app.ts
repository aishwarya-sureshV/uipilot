import { join } from 'node:path';
import type { Page } from 'playwright';
import { connectHeld, heldPage } from '@omniqa/driver-utils';
import { InteractionService, Logger, Vision, loadConfig, login, resolvePersona, type AuthSpec } from '@omniqa/sdk';

// Everything product-specific about this app's login, as data. The SDK drives it.
export const auth = (authOrigin: string): AuthSpec => ({
  start: '/',
  authOrigin,
  username: { label: 'Username' },
  password: { label: 'Password' },
  submit: 'Sign in',
  captcha: { image: { role: 'img', name: /^Captcha image/ }, input: { label: 'Captcha' }, wrong: /Invalid captcha/, hint: 'Read the 5 characters in this captcha image. Characters are only from ABCDEFGHJKLMNPQRSTUVWXYZ23456789 (never 0, O, 1 or I). Ignore the crossing lines and dots.' },
  badCredentials: /Invalid username or password/,
  invalidDialog: { text: /Session Invalid/, dismiss: 'Ok' },
});

/**
 * One held browser, one logged-in tab. The browser is its own process (driver-utils hold), so a
 * later run — or a run after a crash — reattaches to the same tab and skips login entirely.
 */
export async function openApp(account?: string) {
  process.loadEnvFile(import.meta.dirname + '/.env');
  const cfg = loadConfig(import.meta.dirname);
  if (account) cfg.persona = resolvePersona(account); // a second account = a second worker with its own session
  const log = new Logger(`bench-${Date.now()}`, import.meta.dirname + '/artifacts');
  const vision = new Vision({ cli: cfg.visionCli, model: cfg.visionModel, effort: cfg.visionEffort, timeoutMs: cfg.visionTimeoutMs });
  const { browser, context } = await connectHeld(join(import.meta.dirname, '.omniqa', account ? `held-${account}` : ''), { headless: cfg.headless });
  const origin = new URL(cfg.baseUrl).origin;
  const { page, reused } = await heldPage(context, origin);
  const ui = new InteractionService(page, cfg, log); // no Vision instance: semantics only, no silent vision fallback
  const doLogin = () => (process.env.WALLET_TEST_CAPTCHA === '1' ? testLogin(page, cfg.baseUrl, cfg.authUrl!, cfg.persona) : login(ui, auth(cfg.authUrl!), cfg.persona, cfg, vision, log));
  // Idle timeout or server restart while the tab was held: the app shows this; log back in, in place.
  ui.onInterrupt('session-invalid', /Session Invalid/, async (u) => {
    await u.page.keyboard.press('Enter'); // the dialog's only action; Enter avoids tapping through a stale tree
    await doLogin();
  });
  if (!reused) await doLogin();
  const relogin = async () => {
    await page.goto(cfg.baseUrl);
    await doLogin();
  };
  return { browser, page, ui, cfg, log, reused, relogin, vision };
}

/** The app's own test hook (server started with TEST_CAPTCHA=1), same as wallet-admin/e2e/run.mjs. */
async function testLogin(page: Page, base: string, authUrl: string, who: { username: string; password: string }) {
  if (!page.url().startsWith(authUrl)) await page.goto(base);
  await page.waitForURL((u) => u.origin === authUrl, { timeout: 30_000 });
  await page.waitForLoadState('load'); // the <img> fetch is what rolls the captcha text
  const cid = await page.locator('input[name=captcha_id]').inputValue();
  const { text } = await (await fetch(`${authUrl}/__test/captcha?id=${cid}`)).json();
  await page.getByLabel('Username').fill(who.username);
  await page.getByLabel('Password').fill(who.password);
  await page.getByLabel('Captcha', { exact: true }).fill(text);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((u) => u.origin === new URL(base).origin, { timeout: 30_000 });
}

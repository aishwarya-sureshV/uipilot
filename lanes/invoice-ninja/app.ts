import { join } from 'node:path';
import { connectHeld, Driver, heldPage, rearm } from '@omniqa/driver-utils';
import { InteractionService, Logger, loadConfig, resolvePersona } from '@omniqa/sdk';

/**
 * One held browser, one logged-in tab (same pattern as wallet-admin). Invoice Ninja's login is a
 * Flutter screen on the app's own origin, so it is driven through the Flutter driver.
 */
export async function openApp(account?: string) {
  process.loadEnvFile(import.meta.dirname + '/.env');
  const cfg = loadConfig(import.meta.dirname);
  if (account) cfg.persona = resolvePersona(account);
  const log = new Logger(`app-${Date.now()}`, import.meta.dirname + '/artifacts');
  const { browser, context } = await connectHeld(join(import.meta.dirname, '.omniqa', account ? `held-${account}` : ''), { headless: cfg.headless });
  const origin = new URL(cfg.baseUrl).origin;
  const { page, reused } = await heldPage(context, origin);
  const ui = new InteractionService(page, cfg, log);
  const d = new Driver(page, { ui, baseUrl: cfg.baseUrl });
  const shot = (n: string) => process.env.NINJA_LOGIN_DEBUG && page.screenshot({ path: join(import.meta.dirname, 'artifacts', `login-${n}.png`) });
  // Two-step login (email → Continue → password). The inputs carry no accessible name, so this goes by
  // focus + keyboard, like a person; the Flutter app routes to /#/login while signed out.
  const doLogin = async () => {
    await d.open('/');
    await page.waitForFunction(() => /#\/login/.test(location.hash), null, { timeout: 60_000 });
    const typeInto = async (sel: string, text: string) => {
      await rearm(page); // semantics on: Flutter then renders real <input>s for its text fields
      const el = page.locator(sel).first();
      await el.waitFor({ timeout: 30_000 });
      await el.click();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    };
    await typeInto('input:not([type=password]):not([type=submit]):not([type=hidden])', cfg.persona.username);
    await typeInto('input[type=password]', cfg.persona.password);
    await shot('1-submitted');
    await page.waitForFunction(() => !/#\/login/.test(location.hash), null, { timeout: 60_000 });
    await shot('3-in');
  };
  const loggedIn = async () => reused && !/#\/login/.test(page.url()) && new URL(page.url()).origin === origin;
  // First login on a fresh account opens a welcome overlay (Normal/Compact, "Let's go") that hides the whole
  // app from the semantics tree and is not a role=dialog. Onboarding, not a feature: close it like a person would once.
  const pastWelcome = async () => {
    const go = page.getByRole('button', { name: "Let's go", exact: true });
    if (!(await go.waitFor({ timeout: 8_000 }).then(() => true, () => false))) return;
    // Setup must never be fatal: the overlay animates in and can be gone again before the tap lands.
    await d.tap("Let's go").catch(() => go.click({ timeout: 3_000 }).catch(() => {}));
    await page.waitForTimeout(1_000);
  };
  if (!(await loggedIn())) await doLogin();
  await pastWelcome();
  const relogin = async () => {
    await doLogin();
    await pastWelcome();
  };
  return { browser, page, ui, cfg, log, reused, relogin };
}

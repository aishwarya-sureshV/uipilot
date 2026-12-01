import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config, Persona } from '../config.ts';
import type { Logger } from '../log.ts';
import type { InteractionService } from '../ui/interact.ts';
import type { Target } from '../ui/target.ts';
import type { Vision } from '../ui/vision.ts';

/** Everything product-specific about logging in. Supplied by the lane; the SDK only drives it. */
export type AuthSpec = {
  /** Portal path that triggers the bounce when logged out. */
  start: string;
  /** Origin of the auth app, e.g. http://localhost:4200 — how we recognise each leg of the bounce. */
  authOrigin: string;
  username: Target;
  password: Target;
  submit: Target;
  captcha?: {
    image: Target;
    input: Target;
    /** Text shown after a wrong captcha. */
    wrong: RegExp;
    hint?: string;
    /** CSS zoom applied while capturing; default 3 (small images read badly). */
    zoom?: number;
    normalize?: (read: string) => string;
  };
  /** Text shown for bad credentials: fail fast instead of waiting out the nav timeout. */
  badCredentials?: RegExp;
  /** Mid-journey "your session is gone" dialog, and the control that dismisses it. */
  invalidDialog?: { text: RegExp; dismiss: Target };
};

export class LoginError extends Error {}

const onAuth = (url: string, spec: AuthSpec) => {
  try {
    return new URL(url).origin === spec.authOrigin;
  } catch {
    return false;
  }
};

/**
 * Drive the real bounce: portal → auth app → (creds + captcha) → redirect back with ?code → the
 * app's own token exchange. We never call /token ourselves — that would be testing a fake path.
 */
export async function login(ui: InteractionService, spec: AuthSpec, persona: Persona, cfg: Config, vision: Vision | undefined, log: Logger) {
  const page = ui.page;
  // The app may already be bouncing us (e.g. right after "Session Invalid" → OK). Give it a moment.
  if (!onAuth(page.url(), spec)) await page.waitForURL((u) => onAuth(u.href, spec), { timeout: 3_000 }).catch(() => {});
  if (!onAuth(page.url(), spec)) {
    await ui.open(spec.start);
    await page.waitForURL((u) => onAuth(u.href, spec), { timeout: cfg.navTimeoutMs }).catch(() => {
      throw new LoginError(`login: ${spec.start} never redirected to ${spec.authOrigin} (now at ${page.url()})`);
    });
  }

  const attempts = spec.captcha ? Math.max(1, cfg.captchaRetries) : 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await ui.fill(spec.username, persona.username);
    await ui.fill(spec.password, persona.password);
    let png: Buffer | undefined;
    if (spec.captcha) {
      if (!vision) throw new LoginError('login needs a captcha read but OMNIQA_VISION is off');
      png = await ui.capture(spec.captcha.image, { zoom: spec.captcha.zoom ?? 3 });
      const norm = spec.captcha.normalize ?? ((s: string) => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase());
      const text = norm(await log.timed('vision.readText', 'captcha', () => vision.readText(png!, spec.captcha!.hint)));
      log.info(`captcha attempt ${attempt}/${attempts}: read "${text}"`);
      await ui.fill(spec.captcha.input, text);
    }
    await ui.tap(spec.submit);

    // Wait for one of: we left the auth app (success), wrong captcha, bad credentials.
    const deadline = Date.now() + cfg.navTimeoutMs;
    let outcome: 'left' | 'wrong' | 'bad' | undefined;
    while (!outcome && Date.now() < deadline) {
      if (!onAuth(page.url(), spec)) outcome = 'left';
      else if (spec.captcha && (await page.getByText(spec.captcha.wrong).isVisible().catch(() => false))) outcome = 'wrong';
      else if (spec.badCredentials && (await page.getByText(spec.badCredentials).isVisible().catch(() => false))) outcome = 'bad';
      else await page.waitForTimeout(150);
    }
    if (outcome === 'left') return;
    if (outcome === 'bad') throw new LoginError(`login rejected credentials for persona "${persona.key}"`);
    if (outcome === undefined) throw new LoginError(`login: still on ${spec.authOrigin} after ${cfg.navTimeoutMs}ms`);
    if (png) {
      mkdirSync(log.dir, { recursive: true });
      writeFileSync(join(log.dir, `captcha-miss-${Date.now()}.png`), png);
    }
    log.info(`captcha rejected (attempt ${attempt}/${attempts})`);
  }
  throw new LoginError(`captcha unreadable after ${attempts} attempts (OMNIQA_CAPTCHA_RETRIES); last images saved in ${log.dir}`);
}

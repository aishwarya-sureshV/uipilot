import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { resolvePersona, type Config, type Persona } from '../config.ts';
import type { Logger } from '../log.ts';
import { InteractionService } from '../ui/interact.ts';
import type { Vision } from '../ui/vision.ts';
import { login, type AuthSpec } from './auth.ts';
import { Bank } from './bank.ts';

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};

export type SessionEvent = 'login' | 'relogin' | 'expired' | 'bank.hit' | 'bank.discard' | 'reuse';

export type SessionHandle = {
  persona: Persona;
  context: BrowserContext;
  contextId: string;
  /** Set by keepalive when the probe proves the session dead; consumed before the next action. */
  invalid: boolean;
  logins: number;
};

/**
 * Owns the browser, one isolated context per persona, the bank, and keepalive.
 * Cucumber runs all scenarios of a worker in one process, so the manager is created once in
 * BeforeAll and contexts are reused across scenarios; the bank carries them across processes.
 */
export class MultiSessionManager extends EventEmitter {
  browser?: Browser;
  readonly events: { name: SessionEvent; persona: string; at: string; [k: string]: unknown }[] = [];
  private live = new Map<string, SessionHandle>();
  private bank: Bank;
  private timer?: NodeJS.Timeout;
  private cfg: Config;
  private log: Logger;
  private auth: AuthSpec;
  private vision?: Vision;

  constructor(cfg: Config, log: Logger, auth: AuthSpec, vision?: Vision) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.auth = auth;
    this.vision = vision;
    this.bank = new Bank(cfg.stateDir, (persona, reason) => this.event('bank.discard', persona, { reason }));
  }

  private event(name: SessionEvent, persona: string, data: object = {}) {
    const e = { name, persona, at: new Date().toISOString(), ...data };
    this.events.push(e);
    this.log.record({ call: `session.${name}`, target: persona, ms: 0, ok: true, ...data });
    this.emit(name, e);
  }

  async launch() {
    this.browser ??= await chromium.launch({ headless: this.cfg.headless });
    return this.browser;
  }

  /** Live context → banked storageState (verified + probed) → full login. In that order. */
  async acquire(personaKey = this.cfg.persona.key): Promise<SessionHandle> {
    return this.log.timed('session.acquire', personaKey, async () => {
      const live = this.live.get(personaKey);
      if (live) { // even if flagged invalid: the per-action gate reloggs it in place
        this.event('reuse', personaKey, { contextId: live.contextId });
        return live;
      }
      const persona = personaKey === this.cfg.persona.key ? this.cfg.persona : resolvePersona(personaKey);
      const browser = await this.launch();

      const entry = this.bank.get(personaKey, { baseUrl: this.cfg.baseUrl, maxAgeMs: this.cfg.sessionMaxAgeMs });
      if (entry) {
        const context = await browser.newContext({ storageState: entry.storageStatePath });
        if (await this.probe(context)) {
          const h = this.adopt(persona, context);
          this.bank.put(personaKey, await context.storageState(), { contextId: h.contextId, baseUrl: this.cfg.baseUrl, loggedInAt: entry.loggedInAt });
          this.event('bank.hit', personaKey, { loggedInAt: entry.loggedInAt });
          return h;
        }
        await context.close();
        this.bank.discard(personaKey, 'probe says session is no longer valid');
      }

      const h = this.adopt(persona, await browser.newContext());
      const page = await h.context.newPage();
      try {
        await this.loginOn(h, new InteractionService(page, this.cfg, this.log, this.vision), 'login');
      } finally {
        await page.close();
      }
      return h;
    });
  }

  private adopt(persona: Persona, context: BrowserContext): SessionHandle {
    context.setDefaultTimeout(this.cfg.actionTimeoutMs);
    context.setDefaultNavigationTimeout(this.cfg.navTimeoutMs);
    const h: SessionHandle = { persona, context, contextId: randomUUID(), invalid: false, logins: 0 };
    this.live.set(persona.key, h);
    return h;
  }

  private async loginOn(h: SessionHandle, ui: InteractionService, kind: 'login' | 'relogin') {
    await login(ui, this.auth, h.persona, this.cfg, this.vision, this.log);
    await this.save(h);
    h.invalid = false;
    h.logins++;
    this.event(kind, h.persona.key, { contextId: h.contextId });
  }

  async save(h: SessionHandle) {
    this.bank.put(h.persona.key, await h.context.storageState(), { contextId: h.contextId, baseUrl: this.cfg.baseUrl });
  }

  /**
   * "Provably valid": with OMNIQA_SESSION_PROBE_URL, an authenticated request (2xx valid, 401/403
   * invalid). Without it, load the app in a throwaway page and check it did NOT bounce to the auth app.
   */
  async probe(context: BrowserContext): Promise<boolean> {
    return this.log.timed('session.probe', this.cfg.sessionProbeUrl ?? this.auth.start, async () => {
      if (this.cfg.sessionProbeUrl) {
        for (let i = 0; i < 2; i++) {
          const s = (await context.request.get(this.cfg.sessionProbeUrl, { failOnStatusCode: false })).status();
          if (s >= 200 && s < 300) return true;
          if (s === 401 || s === 403) return false;
        } // two "suspect" answers in a row: treat as invalid rather than trust it
        return false;
      }
      const page = await context.newPage();
      try {
        await page.goto(new URL(this.auth.start, this.cfg.baseUrl).href);
        await page.waitForLoadState('networkidle').catch(() => {});
        // Give a client-side redirect (SPA bootstrap) time to fire before concluding.
        const bounced = await page
          .waitForURL((u) => u.origin === this.auth.authOrigin, { timeout: 2_000 })
          .then(() => true, () => false);
        return !bounced;
      } finally {
        await page.close();
      }
    });
  }

  /**
   * Per-scenario wiring. Both are interrupts, so they are checked on EVERY resolver tick, not just
   * between actions: the app can bounce us to the login page while we're waiting for a button.
   *  - "Session Invalid" dialog → dismiss → full bounce.
   *  - session flagged by keepalive, or the page landed on the auth origin → full bounce.
   */
  wire(h: SessionHandle, ui: InteractionService) {
    const inv = this.auth.invalidDialog;
    if (inv) {
      ui.onInterrupt('session-invalid', inv.text, async (u) => {
        this.event('expired', h.persona.key, { via: 'dialog' });
        await u.tap(inv.dismiss);
        await this.relogin(h, u);
      });
    }
    ui.onInterrupt('session-expired', (page) => h.invalid || originOf(page.url()) === this.auth.authOrigin, async (u) => {
      if (!h.invalid) this.event('expired', h.persona.key, { via: 'bounced-to-auth' });
      await this.relogin(h, u);
    });
  }

  /** Full bounce in the scenario's own page, then back to where the journey was. */
  async relogin(h: SessionHandle, ui: InteractionService) {
    const page = ui.page;
    const back = originOf(page.url()) === originOf(this.cfg.baseUrl) ? page.url() : undefined;
    await this.loginOn(h, ui, 'relogin');
    if (back && page.url() !== back) await page.goto(back);
  }

  private checking = false;

  /** One keepalive pass. Only FLAGS dead sessions: relogin happens at the next action, never under a running step. */
  async checkNow() {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const h of this.live.values()) {
        if (h.invalid) continue;
        const ok = await this.probe(h.context).catch(() => true); // a probe crash is not proof of expiry
        if (!ok) {
          h.invalid = true;
          this.bank.mark(h.persona.key, 'invalid');
          this.event('expired', h.persona.key, { via: 'keepalive' });
        }
      }
    } finally {
      this.checking = false;
    }
  }

  startKeepalive() {
    if (!this.cfg.keepaliveMs || this.timer) return;
    this.timer = setInterval(() => void this.checkNow(), this.cfg.keepaliveMs);
    this.timer.unref(); // never the reason the process stays alive
  }

  /** Forget the live context (tests of the bank path use this). */
  async drop(personaKey: string) {
    const h = this.live.get(personaKey);
    this.live.delete(personaKey);
    await h?.context.close();
  }

  /** Drop the live context AND the banked entry: next acquire is a full login. */
  async forget(personaKey: string, reason = 'forgotten on request') {
    await this.drop(personaKey);
    this.bank.discard(personaKey, reason);
  }

  bankPath(personaKey: string) {
    return this.bank.pathFor(personaKey);
  }

  async close() {
    clearInterval(this.timer);
    for (const h of this.live.values()) await this.save(h).catch(() => {});
    this.live.clear();
    await this.browser?.close();
    this.browser = undefined;
  }
}

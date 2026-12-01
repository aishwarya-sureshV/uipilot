import type { Locator, Page } from 'playwright';
import type { Config } from '../config.ts';
import type { Logger } from '../log.ts';
import { ensureSemantics, settle } from './flutter.ts';
import { describe, nthOf, strategies, visionPrompt, type Strategy, type Target } from './target.ts';
import type { Vision } from './vision.ts';

export type Direction = 'up' | 'down' | 'left' | 'right';

/** A dialog the UI may throw at any moment, matched by the text it contains (Flutter dialogs have no name). */
export type Interrupt = { name: string; text: RegExp; handle: (ui: InteractionService) => Promise<void> };

type Resolved = { kind: 'dom'; loc: Locator; strategy: string; flutter: boolean } | { kind: 'point'; x: number; y: number; strategy: 'vision' };

class TransientError extends Error {}

/**
 * Errors worth re-resolving and retrying: the element moved under us, an overlay was in the way,
 * or the app re-rendered mid-action. Anything else (not found, ambiguous, disabled for real)
 * fails immediately — retrying those only hides bugs and burns timeout.
 */
export function isTransient(e: unknown): boolean {
  if (e instanceof TransientError) return true;
  const m = String((e as Error)?.message ?? e);
  return /not attached to the DOM|element was detached|intercepts pointer events|element is not stable|Execution context was destroyed/i.test(m);
}

const dialogs = (page: Page) => page.getByRole('alertdialog').or(page.getByRole('dialog'));
const logTarget = (t: Target) => (typeof t === 'string' ? t : JSON.parse(describe(t)));
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

export class InteractionService {
  readonly page: Page;
  private cfg: Config;
  private log: Logger;
  private vision?: Vision;
  private interrupts: Interrupt[] = [];
  private handling = false;
  private lastStrategy = '';
  /** Called before every action — the session layer hooks relogin-at-a-safe-point in here. */
  beforeAction?: () => Promise<void>;

  constructor(page: Page, cfg: Config, log: Logger, vision?: Vision) {
    this.page = page;
    this.cfg = cfg;
    this.log = log;
    this.vision = cfg.vision ? vision : undefined;
  }

  onInterrupt(name: string, text: RegExp, handle: Interrupt['handle']) {
    this.interrupts.push({ name, text, handle });
  }

  // ---------------------------------------------------------------- public verbs' building blocks

  open(path = '/') {
    return this.act('open', path, () => this.page.goto(new URL(path, this.cfg.baseUrl).href, { timeout: this.cfg.navTimeoutMs }));
  }

  tap(target: Target) {
    return this.act('tap', target, async () => {
      const r = await this.resolve(target);
      if (r.kind === 'point') return this.page.mouse.click(r.x, r.y);
      await r.loc.click({ timeout: 3_000 });
    });
  }

  fill(target: Target, value: string) {
    return this.act('fill', target, async () => {
      const r = await this.resolve(target);
      if (r.kind === 'dom' && !r.flutter) {
        await r.loc.fill(value, { timeout: 3_000 });
        if ((await r.loc.inputValue()) !== value) throw new TransientError('value did not stick');
        return;
      }
      // Flutter (and vision points): its <input> only exists once focused, so focus then type like a user.
      if (r.kind === 'point') await this.page.mouse.click(r.x, r.y);
      else await r.loc.click({ timeout: 3_000 });
      await this.page.keyboard.press('ControlOrMeta+a');
      await this.page.keyboard.type(value);
      const got = await this.page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value);
      if (got !== undefined && got !== value) throw new TransientError(`value did not stick (got "${got}")`);
    });
  }

  /**
   * Overlay-aware select: open the popup, find the option ANYWHERE on the page (Flutter and most
   * component libraries render menus in a top-level overlay, not under the field), pick it, verify.
   */
  select(target: Target, option: string) {
    return this.act('select', { target, option }, async () => {
      const r = await this.resolve(target);
      if (r.kind === 'dom' && (await r.loc.evaluate((e) => e.tagName)) === 'SELECT') {
        await r.loc.selectOption({ label: option });
        return;
      }
      if (r.kind === 'point') await this.page.mouse.click(r.x, r.y);
      else await r.loc.click({ timeout: 3_000 });
      const opt = await this.resolve(option, [
        { name: 'role:option', exact: true, locate: (p) => p.getByRole('option', { name: option, exact: true }) },
        { name: 'role:menuitem', exact: true, locate: (p) => p.getByRole('menuitem', { name: option, exact: true }) },
        ...strategies(option),
      ]);
      if (opt.kind === 'point') await this.page.mouse.click(opt.x, opt.y);
      else await opt.loc.click({ timeout: 3_000 });
      await settle(this.page);
      if (r.kind === 'dom' && !norm(await r.loc.innerText()).includes(option)) throw new TransientError(`selection "${option}" did not stick`);
    });
  }

  query(target: Target): Promise<string> {
    return this.act('query', target, async () => {
      if (typeof target === 'object' && 'vision' in target) {
        if (!this.vision) throw new Error('vision query requested but OMNIQA_VISION is off');
        return this.vision.query(this.page, target.vision);
      }
      const r = await this.resolve(target);
      if (r.kind === 'point') throw new Error(`query ${describe(target)}: only found by vision; give a DOM target or {vision: "..."}`);
      return readText(r.loc);
    });
  }

  /** All visible matches (rows, list items). Waits for at least one; returns [] if none appear. */
  queryAll(target: Target): Promise<string[]> {
    return this.act('queryAll', target, async () => {
      const deadline = Date.now() + this.cfg.actionTimeoutMs;
      while (Date.now() < deadline) {
        await ensureSemantics(this.page);
        for (const s of strategies(target)) {
          const loc = s.locate(this.page).filter({ visible: true });
          const n = await loc.count().catch(() => 0);
          if (n) {
            this.lastStrategy = s.name;
            return Promise.all((await loc.all()).map(readText));
          }
        }
        await this.page.waitForTimeout(100);
      }
      return [];
    });
  }

  /** PNG of one element (e.g. a captcha) — what the vision layer reads. */
  capture(target: Target): Promise<Buffer> {
    return this.act('capture', target, async () => {
      const r = await this.resolve(target);
      if (r.kind === 'point') throw new Error(`capture ${describe(target)}: needs a DOM target`);
      return r.loc.screenshot();
    });
  }

  press(key: string) {
    return this.act('press', key, () => this.page.keyboard.press(key));
  }

  scroll(direction: Direction, within?: Target) {
    return this.act('scroll', { direction, within }, async () => {
      let x: number, y: number;
      if (within) {
        const r = await this.resolve(within);
        const box = r.kind === 'dom' ? await r.loc.boundingBox() : null;
        ({ x, y } = r.kind === 'point' ? r : { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
      } else {
        const v = this.page.viewportSize() ?? { width: 1280, height: 720 };
        [x, y] = [v.width / 2, v.height / 2];
      }
      await this.page.mouse.move(x, y);
      const d = 400;
      await this.page.mouse.wheel(direction === 'left' ? -d : direction === 'right' ? d : 0, direction === 'up' ? -d : direction === 'down' ? d : 0);
    });
  }

  expectVisible(target: Target, timeoutMs = this.cfg.actionTimeoutMs) {
    return this.act('expectVisible', target, async () => void (await this.resolve(target, strategies(target), timeoutMs)));
  }

  /**
   * Find a row across a paginated, virtualised table: scan visible rows, scroll within the page
   * until no new rows appear, then press Next until a row matches or Next is disabled/absent.
   */
  paginate(opts: { row: Target; next: Target; match: (rowText: string) => boolean; maxPages?: number }): Promise<string | undefined> {
    return this.log.timed('paginate', logTarget(opts.row), async () => {
      for (let p = 0; p < (opts.maxPages ?? 20); p++) {
        const seen = new Set<string>();
        let first: string | undefined;
        for (let s = 0; s < 30; s++) {
          const rows = await this.queryAll(opts.row);
          first ??= rows[0];
          const hit = rows.find(opts.match);
          if (hit) return hit;
          const fresh = rows.filter((r) => !seen.has(r));
          if (!fresh.length) break;
          fresh.forEach((r) => seen.add(r));
          await this.scroll('down');
        }
        const next = await this.resolve(opts.next, strategies(opts.next), this.cfg.probeMs).catch(() => undefined);
        if (!next || next.kind !== 'dom' || (await next.loc.getAttribute('aria-disabled')) === 'true' || (await next.loc.isDisabled())) return undefined;
        await this.tap(opts.next);
        // Race guard: the old page's rows linger until the response lands. Wait for the page to really change.
        const deadline = Date.now() + this.cfg.actionTimeoutMs;
        while (Date.now() < deadline && ((await this.queryAll(opts.row))[0] ?? first) === first) await this.page.waitForTimeout(100);
      }
      return undefined;
    });
  }

  // ---------------------------------------------------------------- internals

  private async act<T>(call: string, target: unknown, fn: () => Promise<T>): Promise<T> {
    this.lastStrategy = '';
    return this.log.timed(
      call,
      logTarget(target as Target),
      async () => {
        for (let attempt = 0; ; attempt++) {
          if (this.beforeAction && !this.handling) await this.beforeAction();
          await this.sweep();
          try {
            const out = await fn();
            await settle(this.page);
            return out;
          } catch (e) {
            if (attempt >= this.cfg.actionRetries || !isTransient(e)) throw e;
            this.log.info(`retry ${call} (${attempt + 1}/${this.cfg.actionRetries}): ${String((e as Error).message).split('\n')[0]}`);
          }
        }
      },
      () => (this.lastStrategy ? { strategy: this.lastStrategy } : {}),
    );
  }

  /** Run the handler of any registered interrupt whose dialog is on screen. Not re-entrant. */
  async sweep() {
    if (this.handling) return;
    for (const i of this.interrupts) {
      if (!(await dialogs(this.page).filter({ hasText: i.text }).count().catch(() => 0))) continue;
      this.handling = true;
      try {
        await this.log.timed('interrupt', i.name, () => i.handle(this));
      } finally {
        this.handling = false;
      }
    }
  }

  /**
   * One polling loop for everything that makes UIs flaky: each tick enables Flutter semantics if
   * needed, sweeps interrupts, then tries every strategy in priority order. Exact strategies may win
   * immediately; fuzzy ones only after `probeMs`, so a slow screen can't be "won" by a loose match.
   * Ambiguity is never resolved by picking the first match — `nth` is the explicit opt-in.
   */
  private async resolve(target: Target, strats: Strategy[] = strategies(target), timeoutMs = this.cfg.actionTimeoutMs): Promise<Resolved> {
    const nth = nthOf(target);
    const t0 = Date.now();
    let ambiguous: { strategy: string; n: number } | undefined;
    while (strats.length && Date.now() - t0 < timeoutMs) {
      const mode = await ensureSemantics(this.page);
      await this.sweep();
      ambiguous = undefined;
      for (const s of strats) {
        if (!s.exact && Date.now() - t0 < this.cfg.probeMs) continue;
        const loc = s.locate(this.page).filter({ visible: true });
        const n = await loc.count().catch(() => 0);
        if (!n) continue;
        if (nth !== undefined ? n > nth : n === 1) {
          this.lastStrategy = s.name;
          return { kind: 'dom', loc: nth !== undefined ? loc.nth(nth) : loc, strategy: s.name, flutter: mode !== 'dom' };
        }
        if (nth === undefined) {
          ambiguous = { strategy: s.name, n };
          break;
        }
      }
      await this.page.waitForTimeout(100); // polling interval, not a sync sleep
    }
    if (ambiguous) throw new Error(`ambiguous target ${describe(target)}: ${ambiguous.n} visible matches via ${ambiguous.strategy}; add nth or a narrower name`);
    if (this.vision) {
      const pt = await this.vision.locate(this.page, visionPrompt(target));
      this.lastStrategy = 'vision';
      return { kind: 'point', ...pt, strategy: 'vision' };
    }
    const dialog = await dialogs(this.page).first().innerText({ timeout: 300 }).catch(() => '');
    throw new Error(`target not found ${describe(target)} after ${timeoutMs}ms${dialog ? ` — an unhandled dialog is open: "${norm(dialog)}"` : ''}`);
  }
}

async function readText(loc: Locator): Promise<string> {
  const v = await loc.evaluate((e) => (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement ? e.value : null));
  return norm(v ?? (await loc.innerText()));
}

import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Locator, Page, Request } from 'playwright';
import type { InteractionService, Target } from '@omniqa/sdk';
import { describeTarget, enableSemantics, fingerprint, indexInData, locate, nodes, rearm, semState, tapAt, typeAt, unlabeledRows, wheel, type Node, type SemState } from './flutter.ts';
import { classify, emptied, SIGNATURES, verdictOf, type Signature, type Symptoms, type Verb, type Verdict } from './signatures.ts';

export type DriverOpts = {
  /** SDK service: its interrupt sweep (session gate, lane popups) runs before every attempt. */
  ui?: InteractionService;
  baseUrl?: string;
  timeoutMs?: number; // whole budget for the first attempt (slow screens)
  stuckMs?: number; // tree empty / only ghosts for this long → stop polling, triage now
  ghostLingerMs?: number; // how long an inert copy of the previous screen can outlive navigation
  deadRequestMs?: number; // an API call pending this long is a dead channel: fail now, don't wait it out
  findingsDir?: string;
  /** Learned fixes (*.mjs written by the agent): loaded at runtime, applied after the built-ins. Default: driver-utils/learned. */
  learnedDir?: string;
  log?: (line: string) => void;
};

/** What a learned fix module exports. Written by the agent's learner, kept only if it turned a real failure green. */
export type LearnedFix = {
  signature: string;
  means: string;
  match: (s: Symptoms) => boolean;
  fix: (kit: FixKit) => Promise<'retry' | 'done' | { retarget: Target } | void>;
};

/**
 * The ONLY surface a learned fix gets. No raw page/evaluate: a fix composes driver operations,
 * which keeps generated fixes small, reviewable and engine-level.
 */
export type FixKit = {
  verb: Verb;
  target: Target;
  option?: string; // for picker steps: the option being chosen
  value?: string; // for fill steps: the text to type
  symptoms: Symptoms;
  state(): Promise<SemState>;
  nodes(t: Target): Promise<Node[]>;
  /** Tappable rows inside the open dialog that carry no name (canvas-only text), in visual order. */
  unnamedDialogRows(): Promise<[number, number, number, number][]>;
  /** JSON bodies of API responses since the step started, newest last. */
  responses(): Promise<{ url: string; status: number; json: unknown }[]>;
  tapRect(rect: [number, number, number, number]): Promise<void>;
  tapNode(n: Node): Promise<void>;
  /** Press and hold the node for ms (a hold-to-confirm or long-press control), then release. */
  holdNode(n: Node, ms: number): Promise<void>;
  /** Fire the engine's tap action on the i-th matching element directly (bypasses whatever covers it). */
  activate(t: Target, i?: number): Promise<void>;
  press(key: string): Promise<void>;
  type(text: string): Promise<void>;
  wheel(dy: number): Promise<void>;
  wait(ms: number): Promise<void>;
  waitNetwork(maxMs?: number): Promise<void>;
  rearm(): Promise<void>;
  /** Picker steps: close and open the picker again (search re-typed). */
  reopen(): Promise<void>;
  /** Picker steps: the opener's current label (shows the chosen value once a pick lands). */
  openerText(): Promise<string>;
  /** How many page actions this fix performed (taps, activations, keys, typing, scrolls). */
  actions(): number;
};

/** A failure triage could not fix. Carries the evidence so the heal step (or a human) needs no re-probe. */
export class DriverGap extends Error {
  readonly symptoms: Symptoms;
  readonly signatures: Signature[];
  readonly verdict: Verdict;
  readonly tried: Signature[];
  constructor(message: string, symptoms: Symptoms, signatures: Signature[], verdict: Verdict, tried: Signature[]) {
    super(message);
    this.symptoms = symptoms;
    this.signatures = signatures;
    this.verdict = verdict;
    this.tried = tried;
  }
}

/** A tap that provably changed nothing. Never retried by the poll loop: retrying an action that might have worked double-fires it. */
class NoEffect extends Error {}

export type Finding = { sig: Signature; verb: Verb; target: string; url: string; fixedBy: 'fix' | 'absorbed' };

/**
 * Is this candidate the real, actable node — or a ghost/decoy/occluded copy?
 * Called for every candidate on every poll tick, so it must be pure and cheap.
 */
function isLive(verb: Verb, n: Node): boolean {
  if (!n.inView) return false; // off-screen, or a 1×1 decoy
  // Text is visible whether or not a pointer would reach it: a lingering copy can sit on top of the real one.
  if (verb === 'see' || verb === 'text') return true;
  if (n.hitOk === false) return false; // covered (barrier, overlay)
  if (n.disabled) return false; // let triage call it DISABLED (an app finding) instead of tapping it silently
  if (verb === 'fill') return n.input || n.role === 'textbox' || n.tappable;
  return n.tappable; // tap/option: a lingering previous screen keeps its nodes but loses the tap action
}

type Attempt = { timeoutMs: number; pick?: 'in-dialog' | 'last' | 'done' };
type FixOutcome = Attempt['pick'] | { retarget: Target } | void;

const DISABLED = new Set((process.env.OMNIQA_DISABLE_FIXES ?? '').split(',').filter(Boolean)); // test harness: make the learner rediscover a fix

export class Driver {
  readonly page: Page;
  readonly learned: LearnedFix[] = [];
  private learnedLoaded?: Promise<void>;
  readonly findings: Finding[] = [];
  /** Interrupts (session reset, lane popups) handled so far. A step during which this changes ran on a page it didn't expect. */
  interrupts = 0;
  private o: Required<Omit<DriverOpts, 'ui' | 'baseUrl' | 'findingsDir' | 'learnedDir'>> & DriverOpts;
  private baseline?: SemState;
  private inflight = new Map<Request, number>();
  private responses: { method: string; url: string; status: number; t: number; body?: Promise<string> }[] = [];
  private consoleErrors: { t: number; text: string }[] = [];
  private opener?: Target;
  private option?: { name: string; since: number };
  private fillValue?: string;
  private requests = 0;
  private search?: string;

  constructor(page: Page, opts: DriverOpts = {}) {
    this.page = page;
    this.o = { timeoutMs: 8_000, stuckMs: 2_000, ghostLingerMs: 1_600, deadRequestMs: Number(process.env.OMNIQA_DEAD_REQUEST_MS) || 15_000, log: () => {}, ...opts };
    const api = (r: Request) => r.resourceType() === 'fetch' || r.resourceType() === 'xhr';
    page.on('request', (r) => {
      this.requests++;
      if (api(r)) this.inflight.set(r, Date.now());
    });
    page.on('requestfinished', (r) => this.inflight.delete(r));
    page.on('requestfailed', (r) => this.inflight.delete(r));
    page.on('response', (r) => {
      if (!api(r.request())) return;
      // Bodies: failures for evidence; small successes because unlabeled option rows are matched against the data the app fetched.
      const failed = r.status() >= 400;
      const len = Number(r.headers()['content-length'] ?? 0);
      this.responses.push({ method: r.request().method(), url: r.url(), status: r.status(), t: Date.now(), body: failed || len < 200_000 ? r.text().then((b) => (failed ? b.slice(0, 500) : b)).catch(() => '') : undefined });
      if (this.responses.length > 50) this.responses.shift();
    });
    const err = (text: string) => {
      this.consoleErrors.push({ t: Date.now(), text: text.slice(0, 500) });
      if (this.consoleErrors.length > 30) this.consoleErrors.shift();
    };
    page.on('console', (m) => m.type() === 'error' && err(m.text()));
    page.on('pageerror', (e) => err(String(e.message)));
  }

  // ------------------------------------------------------------------ verbs

  async open(path = '/') {
    const base = this.o.baseUrl ?? new URL(this.page.url()).origin;
    await this.page.goto(new URL(path, base).href);
    this.baseline = undefined;
  }

  /**
   * Pointer tap when the node is on top; direct activation of the element when something covers it.
   * Then prove an effect (tree, URL, or a request). No effect → activate the element itself once;
   * still nothing → SILENT_NO_OP. ponytail: a tap whose only effect lands after 1.2s reads as a no-op; raise noEffectMs if an app is that slow to react.
   */
  tap(t: Target, o: { holdMs?: number } = {}) {
    return this.run('tap', t, async (n, el) => {
      const before = await fingerprint(this.page);
      const req0 = this.requests;
      if (n.hitOk === false && !o.holdMs) await el.evaluate((e) => (e as HTMLElement).click());
      else await tapAt(this.page, n, o.holdMs); // a hold needs the pointer: direct activation is a click
      if (await this.changed(before, req0)) return;
      if (o.holdMs) throw new NoEffect(`SILENT_NO_OP: holding ${describeTarget(t)} for ${o.holdMs}ms changed nothing`);
      await el.evaluate((e) => (e as HTMLElement).click()).catch(() => {});
      if (await this.changed(before, req0)) {
        this.record({ sig: 'SILENT_NO_OP', verb: 'tap', target: describeTarget(t), url: this.page.url(), fixedBy: 'absorbed' });
        return;
      }
      if (n.selected) return; // already the selected segment/tab/option: the tap's goal state holds, a no-op is correct
      throw new NoEffect(`SILENT_NO_OP: tapping ${describeTarget(t)} changed nothing (pointer tap and direct activation)`);
    });
  }

  private async changed(before: string, req0: number, ms = 1_200) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.requests > req0 || (await fingerprint(this.page)) !== before) return true;
      await this.page.waitForTimeout(50);
    }
    return false;
  }

  async fill(t: Target, value: string) {
    this.fillValue = value;
    // Flutter web can give a field's NAME only to a zero-size proxy <input> while the visible editor is
    // anonymous. Focusing the proxy is the platform's own accessibility path (what a screen reader does):
    // the field activates and takes the keys. Only when nothing named is on screen, after a short settle.
    const proxy = async () => {
      const ns = await nodes(locate(this.page, t));
      return ns.some((n) => n.inView) ? undefined : ns.find((n) => n.input && !n.disabled);
    };
    if ((await proxy()) && (await this.page.waitForTimeout(500), await proxy())) {
      const n = (await proxy())!;
      await typeAt(this.page, n, value, () => locate(this.page, t).nth(n.i).focus());
      return this.pass(undefined);
    }
    return this.run('fill', t, (n) => typeAt(this.page, n, value));
  }

  /** Open a dropdown/picker and choose an option from the overlay, wherever the engine rendered it. */
  async select(t: Target, option: string | string[], opts: { search?: string } = {}) {
    // Multi-select pickers: tick each option with the full popup handling, leave the picker open for its own confirm button.
    if (Array.isArray(option)) {
      for (const [k, o] of option.entries()) await this.selectOne(t, o, opts, k > 0);
      return;
    }
    return this.selectOne(t, option, opts, false);
  }

  private async selectOne(t: Target, option: string, opts: { search?: string }, alreadyOpen: boolean) {
    if (!alreadyOpen) await this.tap(t);
    this.opener = t;
    this.search = opts.search;
    this.option = { name: option, since: Date.now() - 3_000 }; // the options request may have fired as the picker opened
    if (opts.search && !alreadyOpen) await this.typeSearch(opts.search);
    try {
    const loc = (p: Page) => p.getByRole('option', { name: option, exact: true }).or(p.getByRole('menuitem', { name: option, exact: true })).or(locate(p, option));
    await this.run('option', option, async (n, el) => {
      if (n.hitOk === false) await el.evaluate((e) => (e as HTMLElement).click()); // covered: activate the row itself
      else await tapAt(this.page, n);
      // Silent no-op guard: a tap that lands before the overlay is interactive changes nothing.
      // A real pick closes the overlay (or toggles a checkbox), so "still identical" means retry once.
      await this.page.waitForTimeout(300);
      const again = (await nodes(loc(this.page))).filter((x) => x.inView && x.tappable);
      if (again.length && again[0].rect.join() === n.rect.join() && n.role !== 'checkbox') await tapAt(this.page, n);
    }, loc);
    } finally {
      this.opener = this.search = this.option = undefined; // an opener is only valid while its own popup is up
    }
  }

  /** Assert visible. Text that was already on screen before the last action must survive the ghost window. */
  see(t: Target) {
    return this.run('see', t, async (n) => {
      if (!this.baseline?.names.includes(n.name)) return;
      await this.page.waitForTimeout(this.o.ghostLingerMs);
      const still = (await nodes(locate(this.page, t))).filter((x) => isLive('see', x));
      if (!still.length) throw new Error(`"${n.name}" was a lingering copy of the previous screen, gone after ${this.o.ghostLingerMs}ms`);
    });
  }

  text(t: Target) {
    // A text field's text is what is typed in it, never its label: a semantics textbox may wrap the real
    // <input>, or Flutter keeps the value on the editing element it laid over the field.
    const value = (e: Element) => {
      const own = (e as HTMLInputElement).value;
      if (own) return own;
      const inner = e.querySelector('input,textarea') as HTMLInputElement | null;
      if (inner?.value) return inner.value;
      const r = e.getBoundingClientRect();
      const over = [...document.querySelectorAll('input,textarea')].find((x) => {
        const q = x.getBoundingClientRect();
        return q.width > 2 && Math.abs(q.x - r.x) < r.width && Math.abs(q.y - r.y) < r.height;
      }) as HTMLInputElement | undefined;
      return over?.value ?? (e.getAttribute('aria-valuetext') || '');
    };
    return this.run('text', t, async (n, el) => (n.input || n.role === 'textbox' ? await el.evaluate(value).catch(() => '') : n.name));
  }

  press(key: string) {
    return this.page.keyboard.press(key);
  }

  // ------------------------------------------------------------------ core

  private async run<T>(verb: Verb, t: Target, perform: (n: Node, el: Locator) => Promise<T>, loc = (p: Page) => locate(p, t)): Promise<T> {
    const started = Date.now();
    const target = describeTarget(t);
    try {
      return await this.pass(await this.attempt(verb, t, perform, loc, { timeoutMs: this.o.timeoutMs }));
    } catch (first) {
      await this.loadLearned();
      let s = await this.symptoms(verb, target, first, loc, started);
      let sigs = this.withLearned(classify(s), s);
      const tried: Signature[] = [];
      // A queue, not a list: a fix changes the page, and the new state can reveal the next layer
      // (e.g. an empty popup, once reopened, turns out to have unnamed rows). Ends when no untried signature is left.
      const queue = sigs.includes('DEAD_REQUEST') ? [] : [...sigs];
      while (queue.length) {
        const sig = queue.shift()!;
        const learned = this.learned.find((l) => l.signature === sig);
        const fix: Fix | undefined = learned ? async (_d, sym, _loc) => {
          const kit = this.kit(verb, t, sym, started);
          const r = await learned.fix(kit);
          // "done" must be EARNED: a fix that only inspected the page and declared success turns a
          // journey error (a control that doesn't exist) into a silent pass.
          if (r === 'done' && kit.actions() === 0) throw new Error(`learned fix ${sig} returned "done" without acting on the page`);
          return r === 'done' ? 'done' : r && typeof r === 'object' && 'retarget' in r ? r : undefined;
        } : DISABLED.has(sig) ? undefined : FIXES[sig];
        if (!fix || tried.includes(sig)) continue;
        tried.push(sig);
        this.o.log(`triage ${verb} ${target}: ${sig}${learned ? ' (learned)' : ''} → fix`);
        const pick = await fix(this, s, loc).catch((e) => (this.o.log(`   fix ${sig} threw: ${(e as Error).message}`), undefined));
        if (pick === 'done') {
          this.record({ sig, verb, target, url: s.url, fixedBy: 'fix' }, s);
          return await this.pass(undefined as T);
        }
        try {
          // A learned fix may redirect the step to the node that really takes the action (e.g. a field's textbox, not its wrapper).
          const re = pick && typeof pick === 'object' ? pick.retarget : undefined;
          const out = re
            ? await this.attempt(verb, re, perform, (p) => locate(p, re), { timeoutMs: 4_000 })
            : await this.attempt(verb, t, perform, loc, { timeoutMs: 4_000, pick: (pick as Attempt['pick']) ?? undefined });
          this.record({ sig, verb, target, url: s.url, fixedBy: 'fix' }, s);
          return await this.pass(out);
        } catch (again) {
          s = await this.symptoms(verb, target, again, loc, started);
          sigs = this.withLearned(classify(s), s);
          for (const x of sigs) if (!tried.includes(x) && !queue.includes(x)) queue.push(x);
        }
      }
      // Every "maybe it's just not visible yet" hypothesis was tried and the target never appeared:
      // the journey names something this screen doesn't have. That's the journey's to fix, not the driver's.
      const MAYBE = new Set<Signature>(['VIRTUALISED', 'SLOW', 'STALE_LABEL', 'GHOST', 'NOT_FOUND']);
      if (s.candidates.length === 0 && sigs.every((x) => MAYBE.has(x)) && !sigs.includes('NOT_FOUND')) sigs = [...sigs, 'NOT_FOUND'];
      const verdict = s.candidates.length === 0 && sigs.every((x) => MAYBE.has(x)) ? 'test' : verdictOf(sigs, s);
      const meaning = (x: string) => (SIGNATURES as Record<string, { means: string }>)[x]?.means ?? this.learned.find((l) => l.signature === x)?.means ?? 'learned fix';
      const why = sigs.map((x) => `${x}: ${meaning(x)}`).join('; ') + (s.state.dialogText ? ` — dialog on screen: "${s.state.dialogText}"` : '');
      throw new DriverGap(`${verb} ${target} failed [${verdict}] — ${why}${tried.length ? ` (tried fixes: ${tried.join(', ')})` : ''}\n  first error: ${String((first as Error).message).split('\n')[0]}`, s, sigs, verdict, tried);
    }
  }

  /** Learned fixes whose match() accepts these symptoms, appended after the built-in diagnosis. */
  private withLearned(sigs: Signature[], s: Symptoms): Signature[] {
    const extra = this.learned.filter((l) => {
      try {
        return l.match(s);
      } catch {
        return false;
      }
    }).map((l) => l.signature as Signature);
    return [...sigs, ...extra.filter((x) => !sigs.includes(x))];
  }

  private loadLearned() {
    return (this.learnedLoaded ??= (async () => {
      const dir = this.o.learnedDir ?? fileURLToPath(new URL('../learned/', import.meta.url));
      if (!existsSync(dir)) return;
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.mjs') && !x.startsWith('.'))) {
        try {
          this.addLearned(await import(pathToFileURL(join(dir, f)).href));
        } catch (e) {
          this.o.log(`learned fix ${f} failed to load: ${(e as Error).message}`);
        }
      }
    })());
  }

  /** Register a learned fix module (the learner hot-loads candidates through this). */
  addLearned(m: LearnedFix) {
    if (typeof m.match !== 'function' || typeof m.fix !== 'function' || !/^[A-Z][A-Z0-9_]+$/.test(m.signature)) throw new Error('learned fix must export signature (UPPER_SNAKE), means, match(s), fix(kit)');
    const i = this.learned.findIndex((l) => l.signature === m.signature);
    if (i >= 0) this.learned.splice(i, 1);
    this.learned.push({ signature: m.signature, means: m.means, match: m.match, fix: m.fix });
  }

  removeLearned(signature: string) {
    const i = this.learned.findIndex((l) => l.signature === signature);
    if (i >= 0) this.learned.splice(i, 1);
  }

  kit(verb: Verb, t: Target, s: Symptoms, since: number): FixKit {
    const page = this.page;
    let acted = 0;
    const act = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A) => {
      acted++;
      return f(...a);
    };
    return {
      actions: () => acted,
      verb, target: t, option: this.option?.name, value: verb === 'fill' ? this.fillValue : undefined, symptoms: s,
      state: () => semState(page),
      nodes: (x) => nodes(locate(page, x)),
      unnamedDialogRows: () => unlabeledRows(page),
      responses: async () => {
        const out: { url: string; status: number; json: unknown }[] = [];
        for (const r of this.responses.filter((x) => x.t >= since - 3_000 && x.body)) {
          try {
            out.push({ url: r.url, status: r.status, json: JSON.parse(await r.body!) });
          } catch {
            /* not JSON */
          }
        }
        return out;
      },
      tapRect: act(async ([x, y, w, h]: [number, number, number, number]) => page.mouse.click(x + w / 2, y + h / 2)),
      tapNode: act((n: Node) => tapAt(page, n)),
      holdNode: act((n: Node, ms: number) => tapAt(page, n, ms)),
      activate: act(async (x: Target, i = 0) => {
        await locate(page, x).nth(i).evaluate((e) => (e as HTMLElement).click());
      }),
      press: act((k: string) => page.keyboard.press(k)),
      type: act((text: string) => page.keyboard.type(text, { delay: 25 })),
      wheel: act((dy: number) => wheel(page, dy)),
      wait: (ms) => page.waitForTimeout(Math.min(ms, 5_000)),
      waitNetwork: (ms) => this.waitNetwork(ms),
      rearm: () => rearm(page),
      reopen: () => this.reopen(),
      openerText: async () => (this.opener ? (await nodes(locate(page, this.opener))).map((n) => n.name).join(' | ') : ''),
    };
  }

  private async pass<T>(out: T) {
    this.baseline = await semState(this.page);
    return out;
  }

  /** One polling loop: boot semantics, sweep interrupts, resolve exactly one live node, act. */
  private async attempt<T>(verb: Verb, t: Target, perform: (n: Node, el: Locator) => Promise<T>, loc: (p: Page) => Locator, a: Attempt): Promise<T> {
    const deadline = Date.now() + a.timeoutMs;
    let stuckSince = 0;
    let lastErr = 'nothing matched';
    let lastRect = '';
    const nth = typeof t === 'object' && 'nth' in t ? t.nth : undefined;
    for (;;) {
      const dead = this.deadRequest();
      if (dead) throw new Error(`dead request: ${dead.url} pending ${dead.ageMs}ms`);
      if (this.o.ui && (await this.o.ui.sweep()) > 0) this.interrupts++;
      const st = await semState(this.page);
      if (st.flutter && st.placeholder && st.nodes === 0) await enableSemantics(this.page);
      const cands = await nodes(loc(this.page));
      let live = cands.filter((n) => isLive(verb, n));
      // A modal dialog owns the screen: only its own nodes are actionable, even if a lingering copy of
      // an earlier dialog sits on top and wins the hit-test (a "reverse ghost").
      if (st.dialogs > 0 && verb !== 'see' && verb !== 'text') {
        const inDialog = cands.filter((n) => n.inDialog && n.inView && !n.disabled && (verb === 'fill' ? n.input || n.role === 'textbox' || n.tappable : n.tappable));
        if (inDialog.length) live = inDialog;
      }
      if (a.pick === 'in-dialog' && live.some((n) => n.inDialog)) live = live.filter((n) => n.inDialog);
      if (a.pick === 'last') live = live.slice(-1);
      const reading = verb === 'see' || verb === 'text';
      // Reading tolerates duplicates (same text twice, or stacked copies): prefer the open dialog's copy, else the topmost (last in the tree).
      const chosen = nth !== undefined ? live[nth] : reading ? (live.find((n) => n.inDialog) ?? live.at(-1)) : live.length === 1 ? live[0] : undefined;
      // Act only on a node that has stopped moving: a tap mid-entrance-animation lands where the
      // button WAS and Flutter ignores it (a silent no-op). Costs one 100ms tick per action.
      const rect = chosen?.rect.join() ?? '';
      const settled = !!chosen && (rect === lastRect || verb === 'see' || verb === 'text');
      lastRect = rect;
      if (chosen && settled) {
        if (cands.length > live.length) this.record({ sig: 'GHOST', verb, target: describeTarget(t), url: this.page.url(), fixedBy: 'absorbed' });
        try {
          return await perform(chosen, loc(this.page).nth(chosen.i));
        } catch (e) {
          if (e instanceof NoEffect) throw e;
          lastErr = String((e as Error).message);
        }
      } else if (!chosen && live.length > 1) {
        throw new Error(`${live.length} live matches`);
      }
      // Broken states don't heal by waiting: hand over to triage instead of burning the whole timeout.
      const broken = emptied(st) || (cands.length > 0 && live.length === 0) || (st.dialogs > 0 && cands.length === 0 && verb !== 'option');
      stuckSince = broken ? stuckSince || Date.now() : 0;
      if (stuckSince && Date.now() - stuckSince > this.o.stuckMs) throw new Error(`stuck: ${lastErr}`);
      if (Date.now() > deadline) throw new Error(`timeout after ${a.timeoutMs}ms: ${lastErr}`);
      await this.page.waitForTimeout(100);
    }
  }

  private async symptoms(verb: Verb, target: string, e: unknown, loc: (p: Page) => Locator, since: number): Promise<Symptoms> {
    const [state, candidates] = await Promise.all([semState(this.page), nodes(loc(this.page))]);
    const now = Date.now();
    return {
      verb, target, url: this.page.url(), state, baseline: this.baseline, candidates,
      error: String((e as Error)?.message ?? e).split('\n')[0],
      live: candidates.filter((n) => isLive(verb, n)).length,
      inflight: [...this.inflight].map(([r, t0]) => ({ url: r.url(), ageMs: now - t0 })),
      deadMs: this.o.deadRequestMs,
      errors: this.responses.filter((r) => r.t >= since && r.status >= 400).map(({ url, status }) => ({ url, status })),
    };
  }

  private record(f: Finding, s?: Symptoms) {
    this.findings.push(f);
    if (!this.o.findingsDir || f.fixedBy === 'absorbed') return;
    mkdirSync(this.o.findingsDir, { recursive: true });
    const vec = s && { nodes: s.state.nodes, dialogs: s.state.dialogs, dialogText: s.state.dialogText, dialogTappables: s.state.dialogTappables, barrier: s.state.barrier, candidates: s.candidates.length, live: s.live, inflight: s.inflight.length };
    appendFileSync(join(this.o.findingsDir, `${f.sig}.md`), `- ${new Date().toISOString()} \`${f.verb} ${f.target}\` at ${new URL(f.url).hash || new URL(f.url).pathname}: fixed by ${f.sig} fix; vector ${JSON.stringify(vec)}\n`);
  }

  // ------------------------------------------------------------------ helpers the fixes use

  /** Recent API responses with JSON bodies (evidence for the learner; the app's data often holds what the tree lacks). */
  async recentResponses(sinceMs: number) {
    const out: { method: string; url: string; status: number; body: string }[] = [];
    for (const r of this.responses.filter((x) => x.t >= sinceMs && x.body)) out.push({ method: r.method, url: r.url, status: r.status, body: (await r.body!).slice(0, 1_500) });
    return out;
  }

  async waitNetwork(maxMs = 10_000) {
    const end = Date.now() + Math.min(maxMs, this.o.deadRequestMs);
    while (this.inflight.size && Date.now() < end && !this.deadRequest()) await this.page.waitForTimeout(100);
  }

  private deadRequest() {
    const now = Date.now();
    for (const [r, t0] of this.inflight) if (now - t0 > this.o.deadRequestMs) return { url: r.url(), ageMs: now - t0 };
  }

  /**
   * Everything needed to diagnose a red step, captured ONCE while the page is still held:
   * screenshot, semantics snapshot, this step's API calls (bodies of failures), console errors,
   * and the triage result. Nobody re-probes the page afterwards; they read this.
   */
  async bundle(dir: string, label: string, err: unknown, since: number) {
    mkdirSync(dir, { recursive: true });
    const base = join(dir, label.replace(/[^\w.-]+/g, '_').slice(0, 80));
    await this.page.screenshot({ path: `${base}.png` }).catch(() => {});
    const aria = await this.page.locator('flt-semantics-host').ariaSnapshot({ timeout: 2_000 }).catch(() => this.page.locator('body').ariaSnapshot({ timeout: 2_000 }).catch(() => ''));
    const api = await Promise.all(this.responses.filter((r) => r.t >= since).map(async ({ body, t: _t, ...r }) => ({ ...r, ...(body ? { body: await body } : {}) })));
    const gap = err instanceof DriverGap ? { verdict: err.verdict, signatures: err.signatures, tried: err.tried, symptoms: err.symptoms } : undefined;
    writeFileSync(`${base}.json`, JSON.stringify({
      label, url: this.page.url(), error: String((err as Error)?.message ?? err), ...gap,
      inflight: [...this.inflight].map(([r, t0]) => ({ url: r.url(), ageMs: Date.now() - t0 })),
      api, console: this.consoleErrors.filter((c) => c.t >= since).map((c) => c.text), aria,
    }, null, 2));
    return { json: `${base}.json`, png: `${base}.png` };
  }

  /** Pickers with server search: the popup's own text field, whatever the app labels it. */
  private typeSearch(q: string) {
    return this.run('fill', 'search field in the open popup', (n) => typeAt(this.page, n, q), (p) => p.locator('[role=dialog],[role=alertdialog]').getByRole('textbox'));
  }

  /** Close the popup and open it again (same search), for pickers that never retry an empty first page. */
  /**
   * Canvas-only option rows: find the option in the list the app fetched for this popup, tap the row
   * at that position, and prove it by the opener's label now showing the option.
   */
  async pickUnlabeled(): Promise<boolean> {
    if (!this.option || !this.opener) return false;
    const { name, since } = this.option;
    for (const r of [...this.responses].reverse()) {
      if (r.t < since || !r.body || r.status >= 400) continue;
      const text = await r.body;
      if (!text.includes(JSON.stringify(name))) continue;
      const at = indexInData(JSON.parse(text), name);
      const rows = await unlabeledRows(this.page);
      if (!at || rows.length < at.index + 1) continue;
      const [x, y, w, h] = rows[at.index];
      await this.page.mouse.click(x + w / 2, y + h / 2);
      const end = Date.now() + 3_000; // a picker label may lag the selection (stale label)
      while (Date.now() < end) {
        if ((await nodes(locate(this.page, this.opener))).some((n) => n.name.includes(name))) return true;
        await this.page.waitForTimeout(150);
      }
      return false;
    }
    return false;
  }

  async reopen() {
    await this.page.keyboard.press('Escape');
    await this.page.waitForTimeout(300);
    if (!this.opener) return;
    await this.tap(this.opener);
    if (this.search) await this.typeSearch(this.search);
  }
}

/**
 * Signature → experiment. Each one changes the page (or the pick policy) and the step is retried once;
 * the first fix that turns the step green is the confirmed root cause. Unlisted signatures have no
 * driver fix: they are test or app verdicts and go up with their evidence.
 */
type Fix = (d: Driver, s: Symptoms, loc: (p: Page) => Locator) => Promise<FixOutcome>;
const FIXES: Partial<Record<Signature, Fix>> = {
  TREE_EMPTIED: async (d) => {
    for (let i = 0; i < 10 && emptied(await semState(d.page)); i++) {
      await rearm(d.page);
      await d.page.waitForTimeout(350); // re-arm listeners commonly ignore events right after the drop
    }
  },
  LEFTOVER_SCRIM: async (d) => {
    const barrier = (await nodes(d.page.getByRole('button', { name: 'Dismiss', exact: true }))).filter((n) => n.tappable).sort((a, b) => b.rect[2] * b.rect[3] - a.rect[2] * a.rect[3])[0];
    if (barrier) await tapAt(d.page, barrier);
    await d.page.waitForTimeout(300);
  },
  GHOST: async (d) => {
    await d.page.waitForTimeout(1_600);
  },
  EMPTY_OPTION_LABELS: async (d) => ((await d.pickUnlabeled()) ? 'done' : undefined),
  POPUP_RACE: async (d) => {
    await d.waitNetwork();
  },
  POPUP_EMPTY: async (d, _s, loc) => {
    // Pickers that drop a first page do so per request, so one reopen is not enough: up to 3, stop at first rows.
    for (let i = 0; i < 3; i++) {
      await d.reopen();
      await d.waitNetwork();
      if ((await nodes(loc(d.page))).some((n) => n.inView) || (await semState(d.page)).dialogUnlabeled > 0) return;
    }
  },
  VIRTUALISED: async (d, _s, loc) => {
    // Down until the content stops moving, then up until it stops again: the row may sit above the
    // scroll position. A page that doesn't scroll costs two wheels, not dozens.
    let dy = 400;
    for (let i = 0; i < 60 && (await nodes(loc(d.page))).filter((n) => n.inView).length === 0; i++) {
      const before = await fingerprint(d.page);
      await wheel(d.page, dy);
      await d.page.waitForTimeout(250);
      if ((await fingerprint(d.page)) !== before) continue;
      if (dy < 0) break;
      dy = -400;
    }
  },
  STALE_LABEL: async (d) => {
    await d.page.waitForTimeout(2_000);
  },
  SLOW: async (d) => {
    await d.waitNetwork(20_000);
  },
  AMBIGUOUS: async (_d, s) => (s.state.dialogs > 0 ? 'in-dialog' : undefined), // a dialog's button beats the same-named one behind it
};

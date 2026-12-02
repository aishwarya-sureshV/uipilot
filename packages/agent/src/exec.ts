import type { Page } from 'playwright';
import { DriverGap, locate, nodes, type Driver, type Verdict } from '@omniqa/driver-utils';
import { asRegex, describeStep, samePath, toTarget, type Journey, type JTarget, type Step } from './dsl.ts';
import { arriveByRoute, goHome } from './probe.ts';
import type { Slice } from './slice.ts';

// ⑥ execute — no LLM. Runs a journey on ONE held page. Setup that isn't under test goes through the
// API with the token the app itself is using (sniffed from its own requests): no second login, no
// second account, no clicking through forms just to create test data.

export type StepResult = { i: number; step: string; ms: number; ok: boolean; error?: string; verdict?: Verdict; bundle?: string };
export type RunResult = { results: StepResult[]; failedAt?: number; vars: Record<string, unknown>; ms: number };
/**
 * Evidence for the review gate's empty-assertion check, gathered while running (a few ms per action):
 * was a `see` target already on screen BEFORE the action meant to produce it? was a `gone` target
 * ever on screen at all? An assertion that would pass whatever the app did proves nothing.
 */
export type Evidence = { visibleBefore: Map<number, boolean>; everSeen: Map<number, boolean> };
export type ExecCtx = { d: Driver; page: Page; slice: Slice; artifacts: string; reset?: () => Promise<void>; log?: (l: string) => void; evidence?: Evidence };
const ASSERT = new Set(['see', 'gone', 'text', 'page']);

/** The bearer token and API origin the app is using right now, taken from its own traffic. */
/** The credentials the app's own API calls carry: Authorization (any scheme), token / api-key / auth /
 *  CSRF headers, X-Requested-With, and the cookie. api steps reuse exactly that set. */
export const authHeaders = (h: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(h).filter(([k]) => /^(authorization|cookie|x-requested-with)$|token|api[-_]?key|auth|csrf|xsrf/i.test(k) && !/^(sec-|access-control-)/i.test(k)));

export class TokenSniffer {
  /** Credential headers of the last authenticated API call (undefined until one is seen). */
  headers?: Record<string, string>;
  origin?: string;
  get auth() {
    return this.headers ? Object.values(this.headers).join(' ') : undefined;
  }
  private timer?: NodeJS.Timeout;
  /** Keep the one session alive while the tab is held (LLM calls can idle it past the app's timeout). */
  keepAlive(call: string | undefined, everyMs = 60_000) {
    if (!call || this.timer) return;
    const [method, path] = call.split(/\s+/);
    this.timer = setInterval(() => {
      if (this.headers && this.origin) fetch(new URL(path, this.origin), { method, headers: this.headers }).catch(() => {});
    }, everyMs);
    this.timer.unref();
  }
  constructor(page: Page) {
    page.on('request', (r) => {
      if (r.resourceType() !== 'fetch' && r.resourceType() !== 'xhr') return;
      r.allHeaders()
        .then((all) => {
          const h = authHeaders(all);
          // Only a call that carries a credential (not just a cookie-less X-Requested-With) counts.
          if (!Object.keys(h).some((k) => !/^x-requested-with$/i.test(k))) return;
          this.headers = h;
          this.origin = new URL(r.url()).origin;
        })
        .catch(() => {});
    });
  }
}

/** "/clients" → "/api/v1/clients" when a known endpoint (slice or live traffic) is the same one under a
 *  prefix: the checker accepts either spelling, so the call must use the one the app serves. */
export function withKnownPrefix(method: string, path: string, eps: { method: string; path: string }[]): string {
  const segs = (p: string) => (p.trim().split(/\s+/)[0] ?? '').split('?')[0].split('/').filter(Boolean);
  const mine = segs(path);
  const match = (e: { path: string }) => samePath(e.path, path) && segs(e.path).length > mine.length;
  const same = eps.filter((e) => e.method.toUpperCase() === method.toUpperCase() && match(e));
  const best = (same.length ? same : eps.filter(match)).sort((a, b) => segs(b.path).length - segs(a.path).length)[0];
  if (!best) return path;
  const prefix = segs(best.path).slice(0, segs(best.path).length - mine.length);
  return '/' + [...prefix, ...mine].join('/') + (path.includes('?') ? path.slice(path.indexOf('?')) : '');
}

/** ${ns}, ${i}, ${it.id}, ${seeded.0.item.id}: a lone ${x} keeps x's type; inside text it's stringified. */
export function render(v: unknown, scope: Record<string, unknown>): unknown {
  const get = (path: string) => path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), scope);
  // An undefined variable fails loudly and says what IS there: typing "undefined" into a field made
  // the healer guess field names for six heals in a row.
  const missing = (p: string) => {
    const parts = p.split('.');
    let at: unknown = scope;
    let i = 0;
    for (; i < parts.length; i++) {
      const next = at == null ? undefined : (at as Record<string, unknown>)[parts[i]];
      if (next === undefined) break;
      at = next;
    }
    const has = at && typeof at === 'object' ? Object.keys(at as object).slice(0, 20).join(', ') : typeof at;
    return new Error(`unknown variable \${${p}}: ${parts.slice(0, i).join('.') || 'scope'} has [${has}], no "${parts[i]}"`);
  };
  if (typeof v === 'string') {
    // a.items[0].id and a.items.0.id are the same path (planners write both)
    const norm = (p: string) => p.replace(/\[(\d+)\]/g, '.$1');
    const whole = /^\$\{([\w.[\]]+)\}$/.exec(v);
    if (whole) {
      const x = get(norm(whole[1]));
      if (x === undefined) throw missing(norm(whole[1]));
      return x;
    }
    const out = v.replace(/\$\{([\w.[\]]+)\}/g, (_m, p) => {
      const x = get(norm(p));
      if (x === undefined) throw missing(norm(p));
      return String(x);
    });
    // Anything left looking like a placeholder would be typed literally into the app: fail loudly instead.
    const odd = /\$\{[^}]*\}/.exec(out);
    if (odd) throw new Error(`unsupported variable syntax ${odd[0]}: use \${name.path.0.field}`);
    return out;
  }
  if (Array.isArray(v)) return v.map((x) => render(x, scope));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, render(x, scope)]));
  return v;
}

const tgt = (t: JTarget, scope: Record<string, unknown>) => toTarget(render(t, scope) as JTarget);
const visible = async (page: Page, t: JTarget, scope: Record<string, unknown>) => (await nodes(locate(page, tgt(t, scope)))).some((n) => n.inView);

export async function execute(j: Journey, ctx: ExecCtx, sniff: TokenSniffer, opts: { from?: number; vars?: Record<string, unknown>; steps?: Step[] } = {}): Promise<RunResult> {
  const t0 = Date.now();
  const { d, page } = ctx;
  const vars: Record<string, unknown> = { ns: j.ns ?? `qa${Date.now().toString(36).slice(-5)}`, ...opts.vars };
  const steps = opts.steps ?? j.steps;
  const results: StepResult[] = [];

  let replays = 0;
  for (let i = opts.from ?? 0; i < steps.length; i++) {
    const s = steps[i];
    const label = describeStep(s);
    const start = Date.now();
    const interruptsBefore = d.interrupts;
    if (ctx.evidence && !ASSERT.has(s.do)) await observe(steps, i, ctx, vars).catch(() => {});
    try {
      try {
        await runStep(s, ctx, sniff, vars);
      } catch (e) {
        // An interrupt during this step (session reset → relogin, a popup) moved the page: replay from
        // the last "open" instead of judging the step on a screen it never meant to be on.
        const back = steps.slice(0, i + 1).map((x) => x.do).lastIndexOf('open');
        if (d.interrupts === interruptsBefore || back < 0 || replays >= 2) throw e;
        replays++;
        ctx.log?.(`↺ interrupt during step ${i}: replaying from step ${back}`);
        i = back - 1;
        continue;
      }
      results.push({ i, step: label, ms: Date.now() - start, ok: true });
      ctx.log?.(`✔ ${i} ${label} ${Date.now() - start}ms`);
    } catch (e) {
      const verdict: Verdict = e instanceof DriverGap ? e.verdict : e instanceof ApiError ? (e.status >= 500 ? 'app' : 'test') : 'test';
      // Evidence window starts at the PREVIOUS step: "what did the last action trigger?" is usually the question.
      const b = await d.bundle(ctx.artifacts, `step-${i}`, e, results.at(-1) ? start - results.at(-1)!.ms - 50 : start);
      results.push({ i, step: label, ms: Date.now() - start, ok: false, error: String((e as Error).message).split('\n').slice(0, 2).join(' '), verdict, bundle: b.json });
      ctx.log?.(`✘ ${i} ${label} [${verdict}] ${String((e as Error).message).split('\n')[0]}`);
      return { results, failedAt: i, vars, ms: Date.now() - t0 };
    }
  }
  return { results, vars, ms: Date.now() - t0 };
}

class ApiError extends Error {
  status: number;
  constructor(m: string, status: number) {
    super(m);
    this.status = status;
  }
}

export async function runStep(s: Step, ctx: ExecCtx, sniff: TokenSniffer, vars: Record<string, unknown>): Promise<void> {
  const { d, page, slice } = ctx;
  switch (s.do) {
    case 'open': {
      const screen = slice.screens.find((x) => x.id === s.screen);
      if (!screen) throw new Error(`unknown screen ${s.screen}`);
      await goHome(d, page, slice.home, ctx.reset);
      for (const l of screen.reach) await d.tap(l);
      await arriveByRoute(page, screen.reach, screen.route);
      return;
    }
    case 'tap':
      return void (await d.tap(tgt(s.target, vars), { holdMs: s.holdMs }));
    case 'see':
      return void (await d.see(tgt(s.target, vars)));
    case 'fill':
      return void (await d.fill(tgt(s.target, vars), String(render(s.value, vars))));
    case 'select':
      return d.select(tgt(s.target, vars), s.options ? s.options.map((o) => String(render(o, vars))) : String(render(s.option, vars)), { search: s.search && String(render(s.search, vars)) });
    case 'press':
      return d.press(s.key);
    case 'text': {
      const got = await d.text(tgt(s.target, vars));
      const want = String(render(s.expect, vars));
      const re = asRegex(want);
      if (re ? !re.test(got) : got !== want) throw new Error(`text: wanted ${want}, got "${got}"`);
      return;
    }
    case 'gone': {
      // Absent for real: survive the ghost window (an inert copy of the previous screen lingers ~1.5s).
      const end = Date.now() + 8_000;
      let since = 0;
      while (Date.now() < end) {
        if (await visible(page, s.target, vars)) since = 0;
        else if (!since) since = Date.now();
        else if (Date.now() - since > 1_600) return;
        await page.waitForTimeout(100);
      }
      throw new Error(`gone: ${JSON.stringify(s.target)} is still on screen`);
    }
    case 'page': {
      const max = s.max ?? 10;
      for (let p = 0; p < max; p++) {
        const end = Date.now() + 2_500;
        while (Date.now() < end) {
          if (await visible(page, s.find, vars)) return;
          await page.waitForTimeout(150);
        }
        // "Next" goes through the driver like any tap (its lookup, triage and learned fixes): a raw
        // exact-name check missed Flutter's "Next page Next page" (tooltip + label) and cost 7 re-plans.
        const raw = (await nodes(locate(page, tgt(s.next, vars)))).find((n) => n.inView && n.tappable);
        if (raw?.disabled) throw new Error(`page: ${JSON.stringify(s.find)} not found on ${p + 1} page(s); the next control is disabled (last page)`);
        try {
          await d.tap(tgt(s.next, vars));
        } catch (e) {
          if (e instanceof DriverGap && e.signatures.includes('DISABLED')) throw new Error(`page: ${JSON.stringify(s.find)} not found on ${p + 1} page(s); the next control is disabled (last page)`);
          throw e;
        }
      }
      throw new Error(`page: ${JSON.stringify(s.find)} not found within ${max} pages`);
    }
    case 'api': {
      if (!sniff.auth || !sniff.origin) throw new Error('api: no API token seen yet. Put a UI step that loads data (e.g. open a screen and fetch its list) before the first api step');
      const [method, shortPath] = s.call.trim().split(/\s+/);
      const rawPath = withKnownPrefix(method, shortPath, slice.endpoints);
      const items = s.each ? (render(`\${${s.each}}`, vars) as unknown[]) : undefined;
      if (s.each && !Array.isArray(items)) throw new Error(`api: each "${s.each}" is not a list`);
      const runs = items ?? Array.from({ length: s.repeat ?? 1 }, (_x, k) => k + 1);
      const out: unknown[] = [];
      for (const x of runs) {
        const scope = { ...vars, i: items ? undefined : x, it: items ? x : undefined };
        const body = s.body === undefined ? undefined : render(s.body, scope);
        const url = new URL(String(render(rawPath, scope)), sniff.origin);
        for (const [k, v] of Object.entries((render(s.query ?? {}, scope) as Record<string, unknown>) ?? {})) url.searchParams.set(k, String(v));
        // No silent redirects: a followed 302 to the login/SPA page reads as "200 + HTML" and hides lost auth.
        const res = await fetch(url, { method, redirect: 'manual', headers: { Accept: 'application/json', ...sniff.headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        if (res.status >= 300 && res.status < 400) throw new ApiError(`api ${method} ${url.pathname}: ${res.status} redirect to ${res.headers.get('location') ?? '?'} (the API call was not accepted as authenticated, or the path is not an API route)`, res.status);
        const want = s.status;
        if (want ? res.status !== want : !res.ok) throw new ApiError(`api ${method} ${url.pathname}: ${res.status} ${text.slice(0, 300)}`, res.status);
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          throw new ApiError(`api ${method} ${url.pathname}: ${res.status} but the body is not JSON (${res.headers.get('content-type') ?? 'no content-type'}): ${text.replace(/\s+/g, ' ').slice(0, 200)} (not an API route, or the request lacked the app's API headers)`, res.status);
        }
        out.push(json);
      }
      if (s.as) vars[s.as] = s.repeat || s.each ? out : out[0];
      return;
    }
  }
}

/** Before an action: are the assertions that follow it already satisfied? And is any `gone` target on screen? */
async function observe(steps: Step[], i: number, ctx: ExecCtx, vars: Record<string, unknown>) {
  const ev = ctx.evidence!;
  const has = async (t: JTarget) => {
    try {
      return await visible(ctx.page, t, vars);
    } catch {
      return false; // e.g. a variable not stored yet
    }
  };
  for (let j = i + 1; j < steps.length && ASSERT.has(steps[j].do); j++) {
    const s = steps[j];
    if ((s.do === 'see' || s.do === 'text') && !ev.visibleBefore.has(j)) ev.visibleBefore.set(j, await has(s.target));
  }
  for (let j = 0; j < steps.length; j++) {
    const s = steps[j];
    if (s.do === 'gone' && !ev.everSeen.get(j) && (await has(s.target))) ev.everSeen.set(j, true);
  }
}

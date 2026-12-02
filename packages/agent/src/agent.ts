import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join, resolve } from 'node:path';
import { Driver, locate, nodes, semState } from '@omniqa/driver-utils';
import { learnDriverFix } from './learn.ts';
import { findByPaths, guidedSearch, missing, observed } from './discover.ts';
import { excerpts } from './find.ts';
import { groundedLesson, review, sourceCorpus } from './review.ts';
import type { LaneConfig } from './cli.ts';
import { describeStep, lint, toTarget, type Journey } from './dsl.ts';
import { emitFeature } from './emit.ts';
import { execute, render, TokenSniffer, type RunResult } from './exec.ts';
import { Llm } from './llm.ts';
import { applyPatch, assertions, heal, loadLessons, plan, replan, type Heal } from './plan.ts';
import { buildId, probe } from './probe.ts';
import { augment, buildSlice } from './slice.ts';

// Feature name in, green journey out:
// slice (cached) → probe (cached) → plan (1 call, +repair) → execute → [heal → resume]* → cleanup → emit → cucumber confirmation.

export type AgentReport = {
  feature: string;
  status: 'green' | 'red' | 'app-bug';
  stoppedBecause?: string;
  verdict?: string;
  bundle?: string;
  journey?: string;
  featureFile?: string;
  heals: { at: number; reason: string; lesson?: string }[];
  learned: { at: number; ok: boolean; signature?: string; attempts: number; ms: number; vision?: boolean }[];
  timings: Record<string, number>;
  llm: import('./llm.ts').LlmCall[];
  confirmation?: { passed: number; total: number; expected: number };
  review?: { pass: boolean; issues: number };
  interpretation?: import('./slice.ts').Slice['interpretation'];
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export type Session = Awaited<ReturnType<NonNullable<LaneConfig['openApp']>>>;
/** Pieces a multi-feature run prepares in parallel and hands to each feature's run. */
export type Prepared = { session?: Session; slice?: Awaited<ReturnType<typeof buildSlice>>; plan?: Promise<Journey> };

export async function runAgent(feature: string, laneDir: string, log: (l: string) => void = console.log, pre: Prepared = {}): Promise<AgentReport> {
  const T: Record<string, number> = {};
  const tick = async <X>(k: string, f: () => Promise<X>) => {
    const t0 = Date.now();
    try {
      return await f();
    } finally {
      T[k] = (T[k] ?? 0) + Date.now() - t0;
    }
  };
  const cfg: LaneConfig = (await import(join(laneDir, 'agent.config.ts'))).default;
  const state = join(laneDir, '.omniqa', 'agent');
  mkdirSync(state, { recursive: true });
  const llm = new Llm(cfg.llm, join(state, 'llm.ndjson'));
  const roots = cfg.sources.map((s) => (isAbsolute(s) ? s : resolve(laneDir, s)));
  const report: AgentReport = { feature, status: 'red', heals: [], learned: [], timings: T, llm: llm.calls };
  const learnedDir = fileURLToPath(new URL('../../driver-utils/learned/', import.meta.url));
  const name = slug(feature);

  let { slice, path: slicePath } = pre.slice ?? (await tick('slice', () => buildSlice(feature, roots, llm, state, { discovery: cfg.discovery, log })));
  const sliceKey = slicePath.split('/').pop()!;
  log(`slice: ${slice.screens.length} screens, ${slice.endpoints.length} endpoints (${T.slice}ms)`);
  if (slice.interpretation) {
    const i = slice.interpretation;
    log(`interpreted "${feature}" as ${JSON.stringify(i.terms)} (${i.interpretation}; confidence ${i.confidence})${i.alternatives?.length ? ` — alternatives: ${i.alternatives.join(', ')}` : ''}`);
    report.interpretation = i;
  }

  const { page, ui, relogin, vision } = pre.session ?? (await tick('session', () => cfg.openApp!()));
  const d = new Driver(page, { ui, findingsDir: join(laneDir, 'findings') });
  let probes = await tick('probe', async () => probe(slice, d, page, state, await buildId(cfg.baseUrl), ui, relogin));
  // SLICE CHECK: the live app is ground truth. Endpoints its screens call but the slice lacks mean the
  // code search missed something: find it by path (free), else by one guided search, and read it in.
  const calls = observed(probes);
  let gaps = missing(slice, calls);
  if (gaps.length || !slice.endpoints.length) {
    log(`slice check: the screens call ${gaps.length} endpoint(s) the slice lacks${slice.endpoints.length ? '' : ' (it has none)'}: ${gaps.join(', ')}`);
    let hits = findByPaths(roots, gaps.length ? gaps : calls).filter((h) => !slice.sources.includes(h.rel));
    if (!hits.length) hits = await tick('discover', () => guidedSearch(llm, roots, feature, gaps.length ? gaps : ['the feature has no endpoints in the slice'], slice.sources));
    if (hits.length) {
      slice = await tick('slice', () => augment(llm, slice, excerpts(hits, 40_000, 30).text, `the live screens call ${gaps.join(', ') || 'endpoints'} that were not in it`));
      slice.sources = [...new Set([...slice.sources, ...hits.map((h) => h.rel)])];
      writeFileSync(slicePath, JSON.stringify(slice, null, 2)); // the corrected slice IS the cache from now on
      probes = await tick('probe', async () => probe(slice, d, page, state, await buildId(cfg.baseUrl), ui, relogin));
      gaps = missing(slice, observed(probes));
    }
    log(`slice check after search: ${slice.endpoints.length} endpoints, ${gaps.length} observed call(s) still unexplained${gaps.length ? `: ${gaps.join(', ')}` : ''}`);
    // Live traffic is ground truth: a call the app really makes is a usable endpoint (setup, lookup, cleanup)
    // even when no source was read for it. Marked as observed, so nothing claims to know its validation.
    if (gaps.length) {
      slice.endpoints.push(...gaps.map((g) => {
        const [method, ...path] = g.split(' ');
        return { method, path: path.join(' '), purpose: 'observed in live traffic while reaching the feature screens (source not read: body and validation unknown)', body: [], validations: [], success: '', file: '(live traffic)' };
      }));
      writeFileSync(slicePath, JSON.stringify(slice, null, 2));
    }
  }
  const snapshots = Object.fromEntries(probes.filter((p) => p.ok).map((p) => [p.id, p.aria!]));
  log(`probe: ${Object.keys(snapshots).length}/${probes.length} screens (${T.probe}ms)`);
  for (const p of probes.filter((x) => !x.ok)) log(`  probe ✘ ${p.id}: ${p.error}`);

  const lessons = loadLessons(join(laneDir, 'lessons.json'));
  const journeyFile = join(laneDir, 'journeys', `${name}.agent.json`);
  // Plan reuse: the last (healed) journey stays valid while the slice it was planned from is unchanged.
  const prior = existsSync(journeyFile) ? (JSON.parse(readFileSync(journeyFile, 'utf8')) as Journey & { basedOn?: string }) : undefined;
  let journey: Journey & { basedOn?: string };
  let errors: { message: string }[] = [];
  if (prior?.basedOn === sliceKey) {
    journey = prior;
    errors = lint(journey, slice, Object.values(snapshots)).filter((x) => x.level === 'error');
    log(`plan: reusing ${journeyFile} (same slice), ${journey.steps.length} steps`);
  } else {
    if (pre.plan) {
      journey = { ...(await tick('plan', () => pre.plan!)), basedOn: sliceKey }; // planned in parallel while earlier features ran
      errors = lint(journey, slice, Object.values(snapshots)).filter((x) => x.level === 'error');
      log(`plan: ${journey.steps.length} steps (planned ahead, waited ${T.plan}ms)`);
    } else {
      const planned = await tick('plan', () => plan(llm, slice, snapshots, lessons.list));
      journey = { ...planned.journey, basedOn: sliceKey };
      errors = planned.issues.filter((x) => x.level === 'error');
      log(`plan: ${journey.steps.length} steps + ${journey.cleanup?.length ?? 0} cleanup, ${planned.repairs} repair(s), ${planned.issues.length - errors.length} warning(s) (${T.plan}ms)`);
    }
  }
  mkdirSync(join(laneDir, 'journeys'), { recursive: true });
  const save = () => writeFileSync(journeyFile, JSON.stringify(journey, null, 2));
  save();
  report.journey = journeyFile;
  while (errors.length) {
    // The checker rejected the plan even after repair: plan again with the errors as history (no give-up).
    log(`  checker rejected the plan: ${errors.map((e) => e.message).join('; ').slice(0, 300)}`);
    const fixed = await tick('replan', () => replan(llm, slice, snapshots, lessons.list, journey, 0, [`the checker rejected the plan: ${errors.map((e) => e.message).join('; ')}`]));
    journey = { ...fixed, basedOn: sliceKey };
    errors = lint(journey, slice, Object.values(snapshots)).filter((x) => x.level === 'error');
  }

  // PRE-FLIGHT REVIEW: the gate's coverage half judged on the plan itself, before any browser time. A gap
  // found here costs one re-plan (~1 min); found after a run it costs the whole run (runs 23/25: 19 findings
  // at the first gate). One pass: the full gate still runs after GREEN.
  const corpus = sourceCorpus(roots); // for the review gate's grounding checks
  {
    const pre = await tick('review', () => review({ llm, journey, firstPlan: journey, slice, corpus, observed: Object.values(snapshots).join('\n') }));
    const gaps = pre.issues.filter((x) => x.kind === 'coverage');
    log(`pre-flight review: ${gaps.length ? `${gaps.length} coverage gap(s): ${gaps.map((g) => g.detail).join('; ').slice(0, 200)}` : 'no coverage gaps'}`);
    if (gaps.length) {
      const fixed = { ...(await tick('replan', () => replan(llm, slice, snapshots, lessons.list, journey, 0, [`a review of the PLAN (before running it) found coverage gaps: ${gaps.map((g) => g.detail).join('; ')}. Reviewer asks: ${pre.fix ?? '-'}. Add steps for them and keep every other step.`]))), basedOn: sliceKey };
      if (!lint(fixed, slice, Object.values(snapshots)).some((x) => x.level === 'error') && assertions(fixed) >= assertions(journey)) {
        journey = fixed;
        save();
      } else log('  pre-flight re-plan rejected by the checker or the coverage floor; keeping the plan');
    }
  }

  // Coverage floor: the first plan's assertions. Nothing later (heal or re-plan) may go below it.
  const coverage = assertions(journey);
  const firstPlan = structuredClone(journey);
  log(`coverage floor: ${coverage} assertions`);
  const sniff = new TokenSniffer(page);
  sniff.keepAlive(cfg.keepAlive);
  const artifacts = join(laneDir, 'artifacts', `agent-${name}-${Date.now()}`);
  const evidence = { visibleBefore: new Map<number, boolean>(), everSeen: new Map<number, boolean>() };
  const ctx = { d, page, slice, artifacts, reset: relogin, log: (l: string) => log('  ' + l), evidence };
  let r: RunResult = await tick('execute', () => execute(journey, ctx, sniff));
  /**
   * A driver gap: the agent writes the fix itself (search over distinct, verified hypotheses). If none
   * verifies, the step goes through vision ONCE (flagged) so the run keeps going and surfaces every gap.
   */
  const driverGap = async (at: number, claim?: string): Promise<boolean | 'not-driver'> => {
    const bundle = JSON.parse(readFileSync(r.results.at(-1)!.bundle!, 'utf8'));
    const step = journey.steps[at];
    const retry = async () => {
      // Re-run the step from a clean slate: a failed attempt can leave its popup open, and re-running
      // a select would then open a picker on top of a picker.
      for (let i = 0; i < 3 && (await semState(page)).dialogs > 0; i++) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
      }
      const rr = await execute(journey, { ...ctx, artifacts: join(artifacts, `learn-${at}`) }, sniff, { steps: [step], vars: r.vars });
      const failed = rr.failedAt !== undefined ? JSON.parse(readFileSync(rr.results.at(-1)!.bundle!, 'utf8')) : undefined;
      return { ok: rr.failedAt === undefined, error: rr.results.at(-1)?.error, symptoms: failed?.symptoms };
    };
    // 20 minutes of searching per driver gap (no attempt cap), shared across every time this step comes back.
    const stepKey = JSON.stringify(step);
    const prior = learnedAttempts.get(stepKey) ?? [];
    const spent = learnSpent.get(stepKey) ?? 0;
    const left = 20 * 60_000 - spent;
    log(`driver gap @${at}: ${left > 0 ? `searching for a fix (${Math.round(left / 60_000)} min of search left; ${prior.length} hypotheses tried before)` : 'search time for this step is spent: straight to vision, then another route'}`);
    const res = left > 0 ? await tick('learn', () => learnDriverFix({ llm, d, page, dir: learnedDir, findings: join(laneDir, 'findings'), step, bundle, since: Date.now() - 60_000, retry, log, claim, prior, budgetMs: left })) : { ok: false, attempts: [], ms: 0 };
    learnSpent.set(stepKey, spent + res.ms);
    learnedAttempts.set(stepKey, [...prior, ...res.attempts.map((a) => `[${a.signature}] ${a.hypothesis} → ${a.outcome}`)]);
    if (res.notDriver) {
      notDriverReason = res.notDriver;
      return 'not-driver';
    }
    const entry = { at, ok: res.ok, signature: res.signature, attempts: res.attempts.length, ms: res.ms, vision: false };
    report.learned.push(entry);
    if (!res.ok) {
      entry.vision = !!vision && (await visionStep(step, r.vars).catch(() => false));
      if (!entry.vision) return false;
      log(`  step ${at} passed via vision fallback (flagged; the gap stays open in findings)`);
    } else log(`  learned ${res.signature}: step ${at} ${res.partial ? 'got past the driver problem; the rest of the step goes back to the healer' : 'verified green'}`);
    // Partial: re-run the step itself, so its remaining (journey) failure reaches the healer with fresh evidence.
    r = await tick('execute', () => execute(journey, ctx, sniff, { from: res.partial ? at : at + 1, vars: r.vars }));
    return true;
  };
  /** One-off vision fallback for a step semantics could not do. Proven through semantics where possible. */
  const visionStep = async (s: Journey['steps'][number], vars: Record<string, unknown>): Promise<boolean> => {
    const label = (t: unknown) => (typeof t === 'string' ? t : JSON.stringify(render(t, vars)));
    if (s.do === 'tap') {
      const pt = await vision!.locate(page, `the control labelled ${label(s.target)}`);
      await page.mouse.click(pt.x, pt.y);
      return true;
    }
    if (s.do === 'select' && s.option) {
      const option = String(render(s.option, vars));
      await page.keyboard.press('Escape');
      await d.tap(toTarget(render(s.target, vars) as never));
      const pt = await vision!.locate(page, `the option "${option}" in the open list`);
      await page.mouse.click(pt.x, pt.y);
      await page.waitForTimeout(1_500);
      return (await nodes(locate(page, toTarget(render(s.target, vars) as never)))).some((n) => n.name.includes(option));
    }
    if (s.do === 'fill') {
      const pt = await vision!.locate(page, `the text input field labelled ${label(s.target)}`);
      await page.mouse.click(pt.x, pt.y);
      await page.waitForTimeout(300);
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type(String(render(s.value, vars)), { delay: 25 });
      return true;
    }
    if (s.do === 'see') return /^\s*yes/i.test(await vision!.query(page, `Is ${label(s.target)} visible on the screen? Answer only yes or no.`));
    return false;
  };
  // ---------------------------------------------------------------- the loop: GREEN or a CONFIRMED app bug, nothing else.
  // No caps. Being stuck escalates: heal → re-plan from the last checkpoint → re-plan the whole journey
  // (fresh namespace) → again, each time with the full history of this run. The user stops it, not a counter.
  const history: string[] = [];
  const learnedAttempts = new Map<string, string[]>(); // per step: every hypothesis already tried, carried across rounds
  const learnSpent = new Map<string, number>(); // per step: search time used so far (20 min per gap)
  let notDriverReason: string | undefined;
  let furthest = -1;
  let stall = 0;
  let level = 0;
  const appClaims = new Set<number>(); // plan generations in which the healer claimed a product bug
  let patches = new Set<string>();
  let spare: { fromScratch: boolean; version: string; journey: Journey } | undefined;

  // Lessons: only the healer's general rules, from heals whose step then passed.
  const keepLessons = () => {
    const observedNow = Object.values(snapshots).join('\n');
    const good = report.heals.filter((h) => h.lesson && (r.failedAt === undefined || r.failedAt > h.at) && groundedLesson(h.lesson, corpus, observedNow)).map((h) => h.lesson!);
    if (good.length) {
      lessons.list = [...new Set([...lessons.list, ...good])];
      writeFileSync(lessons.file, JSON.stringify(lessons.list, null, 2));
    }
  };
  const lastOpen = (at: number) => Math.max(0, journey.steps.slice(0, at + 1).map((s) => s.do).lastIndexOf('open'));
  /** Escalate: re-plan (alternating from the checkpoint and from scratch) and run again. Never gives up. */
  const escalate = async (why: string) => {
    history.push(why);
    level++;
    const fromScratch = level % 2 === 0;
    const from = fromScratch ? 0 : lastOpen(r.failedAt ?? 0);
    // Steps between the checkpoint and the failure have ALREADY run in this attempt; what they created exists.
    if (!fromScratch && r.failedAt !== undefined && r.failedAt > from) history.push(`NOTE for the re-plan from step ${from}: steps ${from}..${r.failedAt - 1} already ran in this attempt with \${ns}=${String(r.vars.ns)}, so whatever they created already exists (re-creating it gives "already exists"): ${journey.steps.slice(from, r.failedAt).map((s, k) => `${from + k}:${describeStep(s)}`).join(' | ').slice(0, 1_200)}. Reuse those records or use new names.`);
    log(`escalate #${level}: ${why}\n  → re-plan ${fromScratch ? 'the whole journey (fresh namespace)' : `from checkpoint step ${from}`}`);
    // Both kinds of re-plan are produced IN PARALLEL: this level uses one, the other is kept ready so
    // the next escalation (which alternates) starts without waiting for the LLM, if nothing changed since.
    const version = `${report.heals.length}:${history.length - 1}`;
    const mine = spare && spare.fromScratch === fromScratch && spare.version === version ? spare.journey : undefined;
    const other = spare?.fromScratch === !fromScratch && spare.version === version;
    const [a, b] = await tick('replan', () => Promise.all([
      mine ?? replan(llm, slice, snapshots, lessons.list, journey, from, history),
      other ? undefined : replan(llm, slice, snapshots, lessons.list, journey, fromScratch ? lastOpen(r.failedAt ?? 0) : 0, history).catch(() => undefined),
    ]));
    spare = b ? { fromScratch: !fromScratch, version: `${report.heals.length}:${history.length}`, journey: b } : undefined;
    let next = { ...a, basedOn: sliceKey };
    for (;;) {
      const bad = lint(next, slice, Object.values(snapshots)).filter((x) => x.level === 'error');
      if (!bad.length && assertions(next) >= coverage) break;
      history.push(bad.length ? `re-plan rejected by the checker: ${bad.map((x) => `step ${x.step}: ${x.message}`).join('; ')}` : `re-plan rejected: it has ${assertions(next)} assertions, the journey must keep at least ${coverage} (full coverage)`);
      next = { ...(await tick('replan', () => replan(llm, slice, snapshots, lessons.list, journey, from, history))), basedOn: sliceKey };
    }
    journey = next;
    save();
    evidence.visibleBefore.clear();
    evidence.everSeen.clear();
    stall = 0;
    furthest = -1;
    patches = new Set();
    const vars = fromScratch ? undefined : r.vars; // from scratch: new ${ns}, so earlier attempts' records can't interfere
    r = await tick('execute', () => execute(journey, ctx, sniff, { from, vars }));
  };

  /** Read-only source check of a product-bug claim (Grep/Read over the app's roots). Without an agentic
   *  provider the claim stands as before ('app'). */
  const verifyClaim = async (claim: string, evidence?: string): Promise<{ verdict: 'app' | 'test'; evidence: string }> => {
    try {
      const v = await llm.agentJson<{ verdict: 'app' | 'test'; evidence: string }>('verify', VERIFY_SYSTEM, `Feature under test: "${feature}"\nCLAIM (from a test run): ${claim}\nRUN EVIDENCE: ${evidence ?? '-'}\nWHAT THE TEST EXPECTED CAME FROM THIS SLICE (may be wrong): ${JSON.stringify({ notes: slice.notes, screens: slice.screens.map((x) => ({ id: x.id, purpose: x.purpose })) }).slice(0, 6_000)}\n\nSource roots:\n${roots.map((x) => `- ${x}`).join('\n')}`, roots, 15 * 60_000);
      return v.verdict === 'test' ? v : { verdict: 'app', evidence: v.evidence ?? '' };
    } catch (e) {
      return { verdict: 'app', evidence: `source check unavailable (${(e as Error).message.slice(0, 120)})` };
    }
  };

  /** Heal, then check the patch (coverage floor + checker). A rejected patch goes back to the healer once
   *  with the reason, instead of a full re-plan: in 22 logged escalations, re-plans for a dropped assertion
   *  never helped (they broke earlier steps). Returns the new journey, or why the healer could not. */
  const healChecked = async (at: number, bundle: Record<string, unknown>, note?: string): Promise<{ h: Heal; next?: Journey; why?: string }> => {
    let fb = note;
    for (let round = 0; ; round++) {
      const h = await tick('heal', () => heal(llm, slice, journey, at, bundle, fb, r.vars));
      if (h.verdict !== 'test') return { h };
      const key = h.patch ? JSON.stringify(h.patch) : '';
      let why: string | undefined;
      let next: Journey | undefined;
      if (!h.patch || patches.has(key)) why = `healer ${h.patch ? 'repeated an earlier patch' : 'gave no patch'} at step ${at}`;
      else {
        next = applyPatch(journey, h.patch);
        const bad = lint(next, slice, Object.values(snapshots)).filter((x) => x.level === 'error');
        if (assertions(next) < coverage) why = `the patch drops coverage to ${assertions(next)} assertions; the journey must keep at least ${coverage}. If a check is impossible by design, REPLACE it with a real check of the same behaviour (e.g. the default value shown, or another required field's message), do not just delete it`;
        else if (bad.length) why = `the patch was rejected by the checker: ${bad.map((b) => b.message).join('; ')}`;
      }
      if (!why) {
        patches.add(key);
        return { h, next };
      }
      if (round >= 1) return { h, why };
      log(`  heal @${at} rejected (${why.slice(0, 120)}); back to the healer`);
      fb = `${note ? note + '\n' : ''}Your previous answer for this step was rejected: ${why}.`;
    }
  };

  for (;;) {
    while (r.failedAt !== undefined) {
      keepLessons();
      const last = r.results.at(-1)!;
      const at = r.failedAt;
      report.bundle = last.bundle;
      report.verdict = last.verdict;
      const bundle = JSON.parse(readFileSync(last.bundle!, 'utf8'));
      const serverBroke = (bundle.api ?? []).some((a: { status: number }) => a.status >= 500) || (bundle.signatures ?? []).includes('DEAD_REQUEST');
      if (serverBroke) return { ...report, status: 'app-bug', stoppedBecause: `confirmed product failure at step ${at} (5xx / hung API call): ${last.error}` };

      if (at > furthest) {
        furthest = at;
        stall = 0;
      } else stall++;
      if (stall >= 3) {
        await escalate(`no progress past step ${furthest} after 3 heals; last failure: ${last.error}`);
        continue;
      }

      if (last.verdict === 'driver') {
        const g = await driverGap(at);
        if (g === true) continue;
        if (g !== 'not-driver') {
          await escalate(`driver gap at step ${at} not solved (search + vision failed): find ANOTHER ROUTE to the same result (a different UI path; the API only for setup sub-steps), never a weaker assertion. ${last.error}`);
          continue;
        }
      }
      const note = notDriverReason ? `A driver specialist examined this and says it is NOT an engine problem: ${notDriverReason}. Decide "test" or "app"; "driver" is not allowed for this failure.` : undefined;
      const { h, next, why } = await healChecked(at, bundle, note);
      const hadNote = !!notDriverReason;
      notDriverReason = undefined;
      log(`heal @${at} [${h.verdict}]: ${h.reason}`);
      history.push(`step ${at} failed (${String(last.error).slice(0, 160)}); healer [${h.verdict}]: ${h.reason}`);

      if (h.verdict === 'driver' && !hadNote) {
        const g = await driverGap(at, `${h.reason} (evidence: ${h.evidence ?? '-'})`);
        if (g === true || g === 'not-driver') continue;
        await escalate(`healer says the engine misperformed step ${at}, no verified fix yet: ${h.reason}`);
        continue;
      }
      if (h.verdict === 'driver') {
        await escalate(`healer (engine) and driver specialist (not engine) disagree at step ${at}: ${h.reason}`);
        continue;
      }
      if (h.verdict === 'app') {
        // A claim is checked against the SOURCE first: re-planned journeys share the slice, so a wrong slice
        // "confirms" itself. Refuted with a citation → it is the journey's error; heal with that evidence.
        const v = await tick('verify', () => verifyClaim(h.reason, h.evidence));
        log(`  source check of the product-bug claim: ${v.verdict} — ${v.evidence.slice(0, 200)}`);
        history.push(`source check of the product-bug claim at step ${at}: ${v.verdict}: ${v.evidence}`);
        if (v.verdict === 'test') {
          notDriverReason = undefined;
          const again = await healChecked(at, bundle, `The product-bug claim "${h.reason}" was CHECKED AGAINST THE SOURCE and is wrong: ${v.evidence}. The app does what its code says; the journey (or the slice it trusted) expected the wrong thing. Patch the journey to the behaviour the source shows, keeping the same coverage.`);
          if (again.next && again.h.patch) {
            journey = { ...again.next, basedOn: sliceKey };
            save();
            report.heals.push({ at, reason: `source check: ${again.h.reason}`, lesson: again.h.lesson?.trim() || undefined });
            r = await tick('execute', () => execute(journey, ctx, sniff, { from: at, vars: r.vars }));
            continue;
          }
          await escalate(`stalled at step ${at} after a refuted product-bug claim: ${again.why ?? again.h.reason}`);
          continue;
        }
        // One model's opinion is not a bug report: confirmed only when a separately planned journey hits it too.
        appClaims.add(level);
        if (appClaims.size >= 2) return { ...report, status: 'app-bug', stoppedBecause: `product bug confirmed by ${appClaims.size} independently planned journeys, last at step ${at}: ${h.reason} (evidence: ${h.evidence ?? '-'})` };
        await escalate(`healer claims a product bug at step ${at} (${h.reason}); re-planning to confirm it independently`);
        continue;
      }
      // The healer got its rejection back once and still could not: that is a true stall.
      if (why || !next || !h.patch) {
        await escalate(`stalled at step ${at}: ${why ?? 'no usable patch'}`);
        continue;
      }
      journey = { ...next, basedOn: sliceKey };
      save(); // corrections only: recovery steps are never written to the journey
      report.heals.push({ at, reason: h.reason, lesson: h.lesson?.trim() || undefined });
      if (h.recover?.length) {
        log(`  recover (one-off, not saved): ${h.recover.map((s) => s.do).join(', ')}`);
        const rec = await tick('execute', () => execute(journey, ctx, sniff, { steps: h.recover, vars: r.vars }));
        if (rec.failedAt !== undefined) log(`  recovery step failed (${rec.results.at(-1)!.error}); resuming anyway`);
      }
      r = await tick('execute', () => execute(journey, ctx, sniff, { from: at, vars: r.vars }));
    }
    log(`journey GREEN (${report.heals.length} heal(s), ${level} escalation(s))`);

    if (journey.cleanup?.length) {
      const c = await tick('cleanup', () => execute(journey, ctx, sniff, { steps: journey.cleanup, vars: r.vars }));
      if (c.failedAt !== undefined) log(`cleanup failed at ${c.failedAt}: ${c.results.at(-1)!.error}`);
    }
    keepLessons();

    // REVIEW GATE: green is not done until an independent review finds no hallucination that a pass can hide.
    const observed = [...Object.values(snapshots), JSON.stringify(r.vars)].join('\n');
    mkdirSync(join(laneDir, 'features'), { recursive: true });
    const rv = await tick('review', () => review({ llm, journey, firstPlan, slice, corpus, observed, evidence, file: join(laneDir, 'features', `${name}.review.md`) }));
    report.review = { pass: rv.pass, issues: rv.issues.length };
    log(`review gate: ${rv.pass ? 'PASS' : 'FAIL'} (${rv.issues.length} finding(s)) → features/${name}.review.md`);
    // Flagged steps are healed one by one (the gate names step and problem); only findings with no step
    // (missing coverage, wrong intent) need the whole journey rethought.
    const flagged = rv.issues.filter((x) => x.step !== undefined && (x.kind === 'ungrounded' || x.kind === 'masked' || x.kind === 'vacuous'));
    // Step-tied findings first, always: a re-plan for them throws away the fixed steps and brings new weak ones
    // (run 19: 16 findings → 25). Missing coverage / intent alone go to a re-plan once no step is flagged.
    if (!rv.pass && flagged.length) {
      const steps = [...new Set(flagged.map((x) => x.step!))].sort((a, b) => b - a); // last first: earlier indexes stay valid
      let stuck: string | undefined;
      for (const at of steps) {
        const detail = flagged.filter((x) => x.step === at).map((x) => `${x.kind}: ${x.detail}`).join(' | ');
        log(`  review heal @${at}: ${detail.slice(0, 140)}`);
        const bundle = { error: `REVIEW GATE: ${detail}`, aria: Object.values(snapshots).join('\n---\n').slice(0, 12_000), api: [], verdict: 'test' };
        const { h, next, why } = await healChecked(at, bundle, `This step PASSED, but the independent review flagged it. Fix the step so the finding no longer applies (ground literals in the source; make the assertion prove the action). Reviewer: ${rv.fix ?? '-'}`);
        if (!next) {
          stuck = why ?? `healer [${h.verdict}] at review step ${at}: ${h.reason}`;
          break;
        }
        journey = { ...next, basedOn: sliceKey };
        report.heals.push({ at, reason: `review: ${h.reason}`, lesson: h.lesson?.trim() || undefined });
      }
      if (!stuck) {
        save();
        // Evidence (visible-before, ever-seen) must come from a clean run of the patched journey.
        evidence.visibleBefore.clear();
        evidence.everSeen.clear();
        r = await tick('execute', () => execute(journey, ctx, sniff, { from: 0 }));
        continue;
      }
      history.push(`review heals stalled: ${stuck}`);
    } else if (!rv.pass && rv.issues.some((x) => x.kind === 'coverage')) history.push(`review: missing coverage, no step flagged; the re-plan must ADD steps for: ${rv.issues.filter((x) => x.kind === 'coverage').map((x) => x.detail).join('; ')}, keeping every existing step that passed`);
    if (!rv.pass) {
      await escalate(`review gate failed: ${rv.issues.map((x) => `${x.kind}${x.step !== undefined ? '@' + x.step : ''}: ${x.detail}`).join(' | ').slice(0, 1_500)}. Reviewer asks: ${rv.fix ?? '-'}`);
      continue;
    }

    // A fix the agent wrote this run must not break what already works: unit tests + the lane's driver bench.
    const fresh = report.learned.filter((l) => l.ok && l.signature && existsSync(join(learnedDir, `${l.signature}.mjs`)));
    if (fresh.length) {
      const unit = spawnSync('node', ['--test', 'test/'], { cwd: fileURLToPath(new URL('../../driver-utils/', import.meta.url)), encoding: 'utf8' });
      const bench = cfg.bench ? spawnSync('node', [cfg.bench], { cwd: laneDir, encoding: 'utf8', env: process.env }) : { status: 0 };
      log(`regression after learning ${fresh.map((f) => f.signature).join(', ')}: unit ${unit.status === 0 ? 'pass' : 'FAIL'}, bench ${cfg.bench ? (bench.status === 0 ? 'pass' : 'FAIL') : 'n/a'}`);
      if (unit.status !== 0 || bench.status !== 0) {
        mkdirSync(join(learnedDir, 'quarantine'), { recursive: true });
        for (const f of fresh) {
          renameSync(join(learnedDir, `${f.signature}.mjs`), join(learnedDir, 'quarantine', `${f.signature}.mjs`));
          d.removeLearned(f.signature!);
        }
        await escalate(`learned fix(es) ${fresh.map((f) => f.signature).join(', ')} broke the driver regression check and were quarantined; the journey must go green without them`);
        continue;
      }
    }

    report.featureFile = emitFeature(journey, laneDir, name, slice);
    const expected = journey.steps.length + (journey.cleanup?.length ?? 0);
    report.confirmation = await tick('confirm', async () => confirm(laneDir, report.featureFile!, feature, artifacts));
    report.confirmation.expected = expected;
    const c = report.confirmation;
    const green = c.passed === c.total && c.total === expected;
    log(`cucumber confirmation: ${c.passed}/${c.total} steps passed, ${expected} expected → ${green ? 'GREEN' : 'RED'} (${T.confirm}ms)`);
    if (green) return { ...report, status: 'green' };
    history.push(`the emitted feature passed only ${c.passed}/${expected} steps under cucumber`);
    r = await tick('execute', () => execute(journey, ctx, sniff, {})); // run it again in-process from the top; the loop heals what fails
  }
}

/** Real cucumber run of the emitted feature, in its own process (it reattaches to the held tab). */
export function confirm(laneDir: string, featureFile: string, feature: string, artifacts: string) {
  mkdirSync(artifacts, { recursive: true });
  const json = join(artifacts, 'cucumber.json');
  spawnSync('npx', ['cucumber-js', '--exit', '--import', 'support/journey.ts', '--format', `json:${json}`, '--format', 'progress', featureFile], { cwd: laneDir, stdio: 'inherit', env: { ...process.env, OMNIQA_FEATURE: feature } });
  // Count pickle steps only (hooks excluded): green means every journey step ran and passed.
  const res = JSON.parse(readFileSync(json, 'utf8')) as { elements: { steps: { keyword: string; result: { status: string } }[] }[] }[];
  const steps = res.flatMap((f) => f.elements.flatMap((e) => e.steps.filter((s) => s.keyword.trim() !== 'Before' && s.keyword.trim() !== 'After')));
  return { passed: steps.filter((s) => s.result.status === 'passed').length, total: steps.length, expected: 0 };
}

/**
 * Several features, as parallel as one-account-one-tab allows (more accounts = more workers):
 *  1. every feature's slice at once (no browser);
 *  2. each worker probes its features' screens (its own tab), then fires ALL their plans at once;
 *  3. each worker executes its features one after another while the remaining plans finish.
 */
const VERIFY_SYSTEM = `You check a claimed product bug against the app's SOURCE CODE (read-only: Grep/Glob/Read). Find the code that decides the behaviour in the claim (handlers, navigation after save, validation rules, messages).
- "test": the source deliberately does what the app did (cite it): the test's expectation was wrong.
- "app": the source intends something else than what the app did (cite it), or the code is clearly broken.
Reply with ONLY {"verdict":"app"|"test","evidence":"file:line and a one-line quote/paraphrase of what the code does"}`;

export async function runMany(features: string[], laneDir: string, log: (l: string) => void = console.log): Promise<AgentReport[]> {
  const cfg: LaneConfig = (await import(join(laneDir, 'agent.config.ts'))).default;
  const state = join(laneDir, '.omniqa', 'agent');
  mkdirSync(state, { recursive: true });
  const llm = new Llm(cfg.llm, join(state, 'llm.ndjson'));
  const roots = cfg.sources.map((s) => (isAbsolute(s) ? s : resolve(laneDir, s)));
  const t0 = Date.now();
  const slices = await Promise.all(features.map((f) => buildSlice(f, roots, llm, state, { discovery: cfg.discovery, log })));
  log(`slices: ${features.length} in parallel, ${Math.round((Date.now() - t0) / 1000)}s`);

  const accounts = cfg.accounts?.length ? cfg.accounts : [undefined];
  const queues = accounts.map((): number[] => []);
  features.forEach((_f, i) => queues[i % accounts.length].push(i)); // round-robin over workers
  const reports: AgentReport[] = [];
  await Promise.all(accounts.map(async (account, w) => {
    const tag = (l: string) => log(accounts.length > 1 ? `[${account ?? 'w' + w}] ${l}` : l);
    const session = await cfg.openApp!(account);
    const d = new Driver(session.page, { ui: session.ui, findingsDir: join(laneDir, 'findings') });
    const build = await buildId(cfg.baseUrl);
    const lessons = loadLessons(join(laneDir, 'lessons.json')).list;
    const plans = new Map<number, Promise<Journey>>();
    for (const i of queues[w]) {
      const probes = await probe(slices[i].slice, d, session.page, state, build, session.ui, session.relogin);
      const snaps = Object.fromEntries(probes.filter((p) => p.ok).map((p) => [p.id, p.aria!]));
      plans.set(i, plan(llm, slices[i].slice, snaps, lessons).then((x) => x.journey));
      plans.get(i)!.catch(() => {}); // awaited by its run; avoid an unhandled rejection meanwhile
      tag(`probed "${features[i]}" (${Object.keys(snaps).length}/${probes.length} screens); planning in parallel`);
      for (const p of probes.filter((x) => !x.ok)) tag(`  probe ✘ ${p.id}: ${p.error}`);
    }
    for (const i of queues[w]) {
      tag(`── ${features[i]}`);
      reports[i] = await runAgent(features[i], laneDir, (l) => tag(`  ${l}`), { session, slice: slices[i], plan: plans.get(i) });
    }
  }));
  return reports;
}

import { existsSync, readFileSync } from 'node:fs';
import { lint, type Journey, type LintIssue, type Step } from './dsl.ts';
import type { Llm } from './llm.ts';
import type { Slice } from './slice.ts';

// ④ plan (1 call) + ⑤ repair (only if lint errors) and ⑦ heal (only on a red step the driver could
// not fix). The model never drives the browser and never sees tools: each call is one question with
// everything it needs, answered as JSON.

const LANGUAGE = `JOURNEY LANGUAGE (JSON). A journey is {"feature":"","title":"","steps":[...],"cleanup":[...]}. Each step is one of:
{"do":"open","screen":"<screen id from the slice>"}            walk there in-app from the home screen (only list/form screens, never dialogs)
{"do":"tap","target":T}                                       tap a button/row/checkbox/tile
{"do":"tap","target":T,"holdMs":2000}                         press and HOLD (a hold-to-confirm or long-press control; hold a little longer than the app asks)
{"do":"fill","target":T,"value":"..."}                         type into a text field
{"do":"select","target":T,"option":"...","search":"..."}       open a dropdown/picker and choose one; "search" only for searchable pickers
{"do":"select","target":T,"options":["A","B"],"search":"..."}  multi-select picker: ticks each, leaves it OPEN; next step taps its confirm button (e.g. "Done")
{"do":"see","target":T}                                       assert visible (waits for it)
{"do":"gone","target":T}                                      assert NOT visible
{"do":"text","target":T,"expect":"exact or /regex/"}           assert a node's text
{"do":"press","key":"Enter"}
{"do":"page","next":T,"find":T,"max":5}                        tap next until find is visible
{"do":"api","call":"METHOD /path","body":{...},"query":{...},"repeat":N,"as":"var","each":"var.items","status":200}
Every step may carry "why":"..." (one short line).
TARGETS T: "Exact Label" (a button, field label or text) | {"label":"Field Label"} for text fields |
{"role":"button","name":"/^Sub Product:/"} for pickers whose name shows the current value | {"role":"checkbox","name":"X"} |
{"text":"Verbatim message"} for messages and cells | add "nth":0 only when the same label repeats (e.g. a per-row action). Regexes are strings "/.../".
VARIABLES: \${ns} is a unique prefix for this run; \${i} is 1..N inside "repeat"; \${it.field} inside "each"; \${var.path} reads a stored "as" result.`;

const PLAN_SYSTEM = `You write ONE end-to-end UI journey for a feature, as JSON, for an automation engine that runs it exactly as written.
${LANGUAGE}
COVERAGE (cover what applies, in this order, as ONE journey):
1. empty state: filter the list by \${ns} (nothing exists in this run's namespace yet) and see the empty-state text;
2. create through the UI (this is what is under test): first submit with one required value missing and see that exact server validation message, dismiss it, then fill every required field and submit; see the success message;
3. the created record appears in the list (filter by \${ns}), and on every OTHER screen the slice lists as related;
4. pagination: seed enough records via "api" (setup, not under test) to exceed one page, re-fetch, check page indicators and move to the next page;
5. filtering narrows to exactly the expected rows, and the other rows are "gone";
6. update and state changes (enable/disable) if the feature has them;
7. "cleanup": api steps that find this run's records (list filtered by \${ns}) and remove/revoke each one.
RULES:
- Copy every label VERBATIM from the screen snapshots (role "name" in quotes) or, for things that only appear after an action, from the slice (validation/success/empty texts, notes). Never invent a label.
- Every record you create is named with \${ns} so this run never collides with seed data or other runs.
- "api" steps only for setup and cleanup, with ALL required body fields, using real values from the slice notes/seed data (existing sub products, links, types...). An api step needs the app to have made at least one API call first (any list fetch).
- Server messages often appear in a dialog: after "see" the message, tap the dialog's dismiss button.
- Use "open" to start, and again only to jump to a different screen. Dialogs, row actions and form submits are reached by tapping.
- The journey must be runnable top to bottom in one browser session, by one user.
ASSERTIONS MUST PROVE SOMETHING (an independent review rejects the journey otherwise):
- An assertion proves the action right before it: it must NOT already be true before that action (after a rename, look for the NEW name; after filtering, first see a row, then assert it is "gone").
- "gone" only for something that WAS on screen earlier in the run.
- Assert text that identifies ONE thing: "\${ns} Client" also matches "\${ns} Client 2"; use a regex anchored to the whole label or a unique name.
- Literals come from the source/slice or the live screens, never from guesses; keep the expected messages of the slice.
- Cleanup ends with an assertion that this run's records are gone (e.g. a filtered GET that returns none).
Reply with ONLY the journey JSON.`;

const REPAIR = `The engine's checker rejected your journey. Fix exactly these problems and reply with the COMPLETE corrected journey JSON only.`;

const HEAL_SYSTEM = `A step of an automated UI journey failed. The browser is still on the page where it failed. Decide who is wrong and, if it is the journey, patch it.
${LANGUAGE}
You get: the steps around the failure (with indices), the failed step and its error, the driver's diagnosis, the LIVE screen snapshot at the moment of failure, the API calls of this and the previous step, and the feature slice.
Verdicts:
- "driver": the automation engine performed the step wrongly: a field holds different text than the journey typed, a tap landed on the wrong element. Evidence: compare the snapshot/API request values with what the journey intended. Do NOT patch.
- "test": the journey is wrong (wrong label, missing step such as dismissing a dialog, wrong expectation about what the screen shows, wrong value). Patch it.
- "app": the product contradicts its own code/spec (e.g. the code says a message should appear and the API returned something else, a 5xx, a broken flow). Do NOT patch: report.
  Before saying "app": confirm in the FULL JOURNEY that an earlier step really performed the action whose effect is missing (e.g. a rename before filtering by the new name), and that the API request carried the values the journey intended. If either is not true, it is "test" (or "driver").
TIMING IS NEVER A JOURNEY FIX: if the cause is that something had not loaded/rendered/settled yet (a spinner, "Loading…", options arriving late, an animation), the verdict is "driver" — do not add waits, extra opens, "gone Loading" steps or retries to the journey.
COVERAGE IS FIXED: your patch must not remove assertions (see/gone/text/page) or cut the journey short; a patch that lowers the journey's assertion count is rejected. Replace a wrong assertion with a correct one.
A replacement assertion must still prove its action: not already true before it, identifying one thing (anchored or unique text), grounded in the source or the live screen.
NEVER weaken the journey to make it pass: do not delete or loosen an assertion of verbatim product behaviour; fix how the journey gets there, or say "app".
Two separate things, never mixed:
- "recover": ONE-OFF steps that fix the CURRENT page state left by the failure (e.g. close a picker that is still open, tap a dialog's button visible in the snapshot). They run once now and are NOT saved.
- "patch": the journey as it SHOULD be from now on, for every future run from the top: {"from": <failed index>, "deleteCount": n, "insert": [steps]}. It must make sense on a fresh run where the failure never happened.
Execution: recover steps run first, then the patched journey resumes at "from".
"lesson": ONE reusable rule for planning FUTURE journeys on this app (no step numbers, no run details), e.g. "Changing Sub Product clears Link Name: set Sub Product first" or "Wizard steps validate on Continue: dismiss the error dialog before editing". Empty string if the fix teaches nothing general. Never a timing rule.
Reply with ONLY: {"verdict":"test"|"app"|"driver","reason":"one line","lesson":"","evidence":"the observation that decides it","recover":[],"patch":{"from":0,"deleteCount":1,"insert":[]}}`;

/** Planner input: the slice without source-file noise, plus what the probe saw on each screen. */
function context(slice: Slice, snapshots: Record<string, string>, lessons: string[]) {
  const s = { ...slice, sources: undefined, screens: slice.screens.map(({ file: _f, ...x }) => x), endpoints: slice.endpoints.map(({ file: _f, ...x }) => x) };
  const snaps = Object.entries(snapshots).map(([id, a]) => `--- screen "${id}" (live semantics snapshot) ---\n${a}`).join('\n');
  return `FEATURE SLICE:\n${JSON.stringify(s)}\n\nSCREEN SNAPSHOTS:\n${snaps}${lessons.length ? `\n\nLESSONS FROM EARLIER RUNS ON THIS APP (apply them):\n- ${lessons.join('\n- ')}` : ''}`;
}

export type Lessons = { file: string; list: string[] };
export const loadLessons = (file: string): Lessons => ({ file, list: existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as string[]) : [] });

export async function plan(llm: Llm, slice: Slice, snapshots: Record<string, string>, lessons: string[]): Promise<{ journey: Journey; issues: LintIssue[]; repairs: number }> {
  const ctx = context(slice, snapshots, lessons);
  let journey = await llm.json<Journey>('plan', PLAN_SYSTEM, `${ctx}\n\nWrite the journey for feature "${slice.feature}".`);
  let issues = lint(journey, slice, Object.values(snapshots));
  let repairs = 0;
  while (issues.some((x) => x.level === 'error') && repairs < 2) {
    repairs++;
    const errs = issues.filter((x) => x.level === 'error').map((x) => `step ${x.step}: ${x.message}`).join('\n');
    journey = await llm.json<Journey>('plan:repair', PLAN_SYSTEM, `${ctx}\n\nYour journey:\n${JSON.stringify(journey)}\n\n${REPAIR}\n${errs}`);
    issues = lint(journey, slice, Object.values(snapshots));
  }
  journey.feature = slice.feature;
  return { journey, issues, repairs };
}

export type Heal = { verdict: 'test' | 'app' | 'driver'; reason: string; lesson?: string; evidence?: string; recover?: Step[]; patch?: { from: number; deleteCount: number; insert: Step[] } };

/** What the run has stored so far (api results), trimmed: the healer must see real field names, not guess them. */
export function varsDigest(vars: Record<string, unknown>): string {
  const trim = (v: unknown, depth = 0): unknown => {
    if (Array.isArray(v)) return depth > 2 ? `[${v.length} items]` : v.slice(0, 2).map((x) => trim(x, depth + 1)).concat(v.length > 2 ? [`…+${v.length - 2} more`] : []);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).slice(0, 25).map(([k, x]) => [k, trim(x, depth + 1)]));
    return typeof v === 'string' && v.length > 80 ? v.slice(0, 80) + '…' : v;
  };
  return JSON.stringify(trim(vars)).slice(0, 4_000);
}

export async function heal(llm: Llm, slice: Slice, journey: Journey, failedAt: number, bundle: Record<string, unknown>, note?: string, vars?: Record<string, unknown>): Promise<Heal> {
  const around = journey.steps.map((s, i) => ({ i, ...s })); // the whole journey: the cause is often far before the failure
  const { aria, api, error, signatures, verdict } = bundle as { aria: string; api: unknown; error: string; signatures?: string[]; verdict?: string };
  const user = `FAILED STEP: index ${failedAt}: ${JSON.stringify(journey.steps[failedAt])}
ERROR: ${error}
DRIVER DIAGNOSIS: ${JSON.stringify({ signatures, verdict })}
FULL JOURNEY (indexed): ${JSON.stringify(around)}
LIVE SNAPSHOT AT FAILURE:
${aria}
API CALLS (this + previous step): ${JSON.stringify(api).slice(0, 4_000)}
RUN VARIABLES (values stored by "as" in api steps; use THESE field names, never guess): ${vars ? varsDigest(vars) : '{}'}
FEATURE SLICE (notes and messages): ${JSON.stringify({ notes: slice.notes, endpoints: slice.endpoints.map((e) => ({ call: `${e.method} ${e.path}`, validations: e.validations, success: e.success })) })}`;
  const h = await llm.json<Heal>('heal', HEAL_SYSTEM, note ? `${user}\n\nNOTE: ${note}` : user);
  if (h.patch) h.patch.from = failedAt; // resume point is fixed: the page is where step failedAt failed
  return h;
}

/** Apply a heal patch to a copy of the journey. */
export function applyPatch(j: Journey, p: NonNullable<Heal['patch']>): Journey {
  const steps = [...j.steps];
  steps.splice(p.from, Math.max(0, p.deleteCount), ...p.insert);
  return { ...j, steps };
}

const REPLAN = `Patching one step at a time is not converging: the journey's model of this feature is wrong somewhere.
Rewrite the journey from index FROM to the end, using EVERYTHING below: the slice, the live screen snapshots, the lessons, and what actually happened in this run (every failure, every heal and why). Fix the underlying misunderstanding (e.g. the order of a wizard's steps, what a field accepts, which messages appear where), not just the last failure.
Steps before FROM stay as they are and have already run; the app is at the state they leave it in. FROM is always an "open" step (or 0), so your first step should be that "open".
Keep the full coverage the journey was aiming for. Do not drop assertions to make it pass.
Reply with ONLY: {"steps":[ ...steps from FROM to the end ],"cleanup":[ ... ]}`;

/** ⑦b re-plan: when healing stalls, rewrite the journey from a checkpoint with everything learned in this run. */
export async function replan(llm: Llm, slice: Slice, snapshots: Record<string, string>, lessons: string[], journey: Journey, from: number, history: string[]): Promise<Journey> {
  const ctx = context(slice, snapshots, lessons);
  const indexed = journey.steps.map((s, i) => ({ i, ...s }));
  const r = await llm.json<{ steps: Step[]; cleanup?: Step[] }>('replan', PLAN_SYSTEM, `${ctx}\n\nCURRENT JOURNEY (indexed): ${JSON.stringify(indexed)}\n\nWHAT HAPPENED THIS RUN:\n- ${history.join('\n- ')}\n\n${REPLAN.replace(/FROM/g, String(from))}`);
  return { ...journey, steps: [...journey.steps.slice(0, from), ...(r.steps ?? [])], cleanup: r.cleanup ?? journey.cleanup };
}

/** Coverage proxy: how many things the journey asserts. Heals and re-plans may never go below the first plan's count. */
export const assertions = (j: Journey) => j.steps.filter((s) => s.do === 'see' || s.do === 'gone' || s.do === 'text' || s.do === 'page').length;

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asRegex, describeStep, type Journey, type JTarget, type Step } from './dsl.ts';
import type { Evidence } from './exec.ts';
import { walk } from './find.ts';
import type { Llm } from './llm.ts';
import type { Slice } from './slice.ts';

// The review gate: a journey that went green is NOT done until this passes. It looks for the
// hallucinations that do NOT fail a run: assertions that pass whatever the app does, expectations a
// heal rewrote to match the app (a hidden bug), invented values, and coverage cases that vanished.

export type ReviewIssue = { kind: 'ungrounded' | 'masked' | 'vacuous' | 'coverage' | 'intent'; step?: number; detail: string };
export type Review = { pass: boolean; issues: ReviewIssue[]; cases: { case: string; covered: string; steps?: number[] }[]; fix?: string; ms: number };

const templated = (s: string) => s.includes('${');
const literalOf = (t: JTarget): string | undefined => (typeof t === 'string' ? t : 'label' in t ? t.label : 'text' in t ? t.text : t.name);

/** The whole source corpus, once per review: grounding checks are substring/regex tests against it. */
export function sourceCorpus(roots: string[]): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    parts.push(readFileSync(f, 'utf8'));
  };
  for (const r of roots) for (const f of walk(r)) add(f);
  // UI text usually lives in translation files outside the code roots (assets/i18n/*.json, l10n/*.arb,
  // lang/en/*.php, res/values/strings.xml): take those from each root's project too.
  for (const p of new Set(roots.map(projectOf))) for (const f of walk(p)) if (LOCALE.test(f) && !/[\\/](vendor|third_party|bower_components)[\\/]/.test(f) && englishOrNeutral(f)) add(f);
  return parts.join('\n');
}

const LOCALE = /[\\/](i18n|l10n|locales?|lang|langs|translations?|strings|messages)[\\/]|\.arb$|strings\.xml$|\.po$/i;
// ponytail: English only (the lanes run en). A lane in another language would need its locale here.
/** A translation file in English, or with no locale in its name (base / pending strings): not de/, ru_RU.json, values-fr/. */
export function englishOrNeutral(f: string): boolean {
  // the locale is a whole segment (de/, ru_RU.json) or a suffix (app_en.arb, values-fr/), region in capitals
  const code = f.split(/[\\/]/).slice(-2).map((x) => /(?:^|[_.-])([a-z]{2})(?:[_-](?:[A-Z]{2}|[A-Z][a-z]{3}))?$/.exec(x.replace(/\.[a-z]+$/i, ''))?.[1]).find(Boolean);
  return !code || code === 'en';
}

/** The nearest ancestor that looks like a project root (manifest file), else the root itself. */
function projectOf(root: string): string {
  for (let d = root, i = 0; i < 6; i++, d = dirname(d)) {
    if (['package.json', 'pubspec.yaml', 'composer.json', 'pom.xml', 'build.gradle', 'go.mod', 'Cargo.toml', 'pyproject.toml', 'Gemfile'].some((m) => existsSync(join(d, m)))) return d;
    if (dirname(d) === d) break;
  }
  return root;
}

/** Literals the journey ASSERTS or CHOOSES (typed field values are inputs and may be invented). */
function claims(s: Step): string[] {
  switch (s.do) {
    case 'see':
    case 'gone':
    case 'tap':
      return [literalOf(s.target)].filter((x): x is string => !!x);
    case 'text':
      return [literalOf(s.target), s.expect].filter((x): x is string => !!x);
    case 'select':
      return s.options ?? (s.option ? [s.option] : []);
    case 'page':
      return [literalOf(s.find)].filter((x): x is string => !!x);
    default:
      return [];
  }
}

const found = (lit: string, corpus: string) => {
  const re = asRegex(lit);
  // ^/$ anchor the rendered text, not a source line: `message: \`Unfrozen: ${x}\`` grounds /^Unfrozen: .+$/.
  const loose = re && new RegExp(re.source.replace(/^\^/, '').replace(/(?<!\\)\$$/, ''), re.flags);
  if (re && loose) {
    if (re.test(corpus) || corpus.split('\n').some((l) => re.test(l.trim())) || loose.test(corpus)) return true;
    const skel = skeleton(re.source); // /^Page 1 of \d+ · \d+ total$/ → "Page 1 of 0 · 0 total", then template-matched like plain text
    return !!skel && templateHit(skel, corpus);
  }
  // Source strings are often built ("Page ${p} of ${n}"): also accept a match of the literal's longest non-numeric run.
  if (corpus.includes(lit)) return true;
  const core = lit.split(/\d+/).sort((a, b) => b.length - a.length)[0]?.trim();
  if (!!core && core.length >= 6 && corpus.includes(core)) return true;
  return templateHit(lit, corpus);
};

/** A regex claim as plain text with number holes ("0"), or undefined if it uses syntax beyond wildcards and anchors. */
function skeleton(src: string): string | undefined {
  const t = src.replace(/^\^/, '').replace(/(?<!\\)\$$/, '').replace(/\\d[+*]?|\\w\+|\.[+*]|(?:\[\^?[^\]]*\][+*?]?)+/g, '0').replace(/\\([^\w])/g, '$1');
  return /[\\[\](){}*+?|^$]/.test(t) ? undefined : t;
}

/**
 * Source strings are templates: "Page 1 of 2 · 40 total" vs 'Page ${page + 1} of $pages · $total total', and
 * "Freeze Credit Wallet" vs 'Freeze ${side == 'CREDIT' ? 'Credit' : 'Debit'} Wallet'. Every number, or one run of words, may be a hole.
 */
function templateHit(lit: string, corpus: string) {
  const plain = lit.replace(/^\/\^?|\$?\/[a-z]*$/g, ''); // an anchored regex literal with no other syntax is plain text
  if (/[\\[\](){}*+?|]/.test(plain)) return false;
  const hole = String.raw`(?:\d+|\$\{[^}\n]*\}|\$\w+|%[sd]|\{\w*\})`;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokens = plain.split(/(\s+)/);
  const words = tokens.map((t, i) => [t, i] as const).filter(([t]) => /\S/.test(t));
  // One hole may cover a run of words ("${label} is mandatory" vs "Field Value is mandatory"), keeping 2+ static words.
  const runs: [number, number][] = [[-1, -1]];
  const alpha = (k: number) => /^[A-Za-z][\w'-]*$/.test(words[k][0]); // words and ids (TXN001) may be holes; bare numbers and punctuation never
  for (let a = 0; a < words.length; a++) for (let b = a; b < words.length && alpha(b); b++) if (alpha(a) && words.length - (b - a + 1) >= 2) runs.push([words[a][1], words[b][1]]);
  return runs.some(([from, to]) => {
    const src = tokens.map((t, i) => (i === from ? hole : i > from && i <= to ? '' : t.split(/\d+/).map(esc).join(hole))).join('');
    return src.includes(hole) && new RegExp(src).test(corpus);
  });
}

const COVERAGE = ['empty state', 'validation error from the server', 'create via UI + success', 'listed after create', 'related screens show it', 'pagination', 'filtering narrows the list', 'update', 'state change (enable/disable/toggle)', 'cleanup'];

const SYSTEM = `You are the REVIEWER of an automated UI journey that already passed. You did not write it. Your job is to catch what a passing run cannot show: missing coverage, assertions that prove nothing, and expectations that were bent to match the app.
For each coverage case, decide from the journey's steps: "yes" (a real action + a real assertion of its effect), "vacuous" (only an assertion that would pass anyway), "missing", or "n/a" (the feature has no such thing, per the slice).
HOW THE ENGINE RUNS (do not flag what it already guarantees): an "api" step FAILS the run on any non-2xx response (or on any status other than its "status"), so a passed api step proves the call succeeded; "repeat"/"each" fail on the first bad call. "see"/"text" wait up to 8s for the target; "gone" passes only after the target stays absent for 1.6s. Cleanup failures are logged, not fatal. Literals were already checked against the source (translation files included) by a deterministic grounding pass: flag a literal only with a concrete reason.
Fail the review if any case the slice supports is "missing" or "vacuous", or if a flagged issue below is real. Give fix instructions a planner can follow.
Reply with ONLY: {"cases":[{"case":"","covered":"yes|vacuous|missing|n/a","steps":[0]}],"problems":[""],"pass":true,"fix":"what the journey must add or change"}`;

export async function review(o: {
  llm: Llm;
  journey: Journey;
  firstPlan: Journey;
  slice: Slice;
  corpus: string; // source
  observed: string; // live snapshots + API data seen this run
  evidence?: Evidence;
  file?: string; // review.md
}): Promise<Review> {
  const t0 = Date.now();
  const issues: ReviewIssue[] = [];
  const planned = new Set(o.firstPlan.steps.flatMap(claims));
  o.journey.steps.forEach((s, i) => {
    for (const lit of claims(s)) {
      if (templated(lit)) continue;
      const inSource = found(lit, o.corpus);
      // The gate runs on a GREEN journey: an assertion or a named tap that passed matched the live app, so its literal was seen live.
      // (A chosen option stays checked against the evidence: the driver's select may settle for a near match.)
      const seen = ['see', 'text', 'page', 'tap'].includes(s.do) || found(lit, o.observed);
      // Changed by a heal/re-plan and only matching what the app shows now: maybe a bug made "expected".
      if (!planned.has(lit) && !inSource && seen && (s.do === 'see' || s.do === 'text')) issues.push({ kind: 'masked', step: i, detail: `"${lit}" was not in the first plan and is not in the source; it only matches what the app shows. If the source says something else, this hides a product bug.` });
      else if (!inSource && !seen) issues.push({ kind: 'ungrounded', step: i, detail: `"${lit}" appears nowhere in the source, the live screens or the API data: invented` });
    }
  });
  o.journey.steps.forEach((s, i) => {
    if ((s.do === 'see' || s.do === 'text') && o.evidence?.visibleBefore.get(i)) issues.push({ kind: 'vacuous', step: i, detail: `${describeStep(s)} was already true BEFORE the action that should cause it` });
    if (s.do === 'gone' && o.evidence && !o.evidence.everSeen.get(i)) issues.push({ kind: 'vacuous', step: i, detail: `${describeStep(s)}: the target was never on screen during the run, so "gone" proves nothing` });
  });

  const user = `COVERAGE CASES: ${JSON.stringify(COVERAGE)}
FEATURE SLICE (screens, endpoints): ${JSON.stringify({ screens: o.slice.screens.map((s) => ({ id: s.id, title: s.title, controls: s.controls.map((c) => c.label), related: s.related })), endpoints: o.slice.endpoints.map((e) => `${e.method} ${e.path}: ${e.purpose}`), notes: o.slice.notes })}
FINAL JOURNEY (indexed): ${JSON.stringify(o.journey.steps.map((s, i) => ({ i, ...s })))}
CLEANUP: ${JSON.stringify(o.journey.cleanup ?? [])}
FIRST PLAN (before any heal), for comparison: ${JSON.stringify(o.firstPlan.steps.map((s, i) => ({ i, ...s })))}
DETERMINISTIC FINDINGS: ${JSON.stringify(issues)}`;
  const r = await o.llm.json<{ cases: Review['cases']; problems: string[]; pass: boolean; fix?: string }>('review', SYSTEM, user);
  for (const c of r.cases ?? []) if (c.covered === 'missing' || c.covered === 'vacuous') issues.push({ kind: 'coverage', detail: `${c.case}: ${c.covered}` });
  for (const p of r.problems ?? []) issues.push({ kind: 'intent', detail: p });
  // Deterministic "invented" and "masked" findings fail the gate on their own; the LLM can't wave them through.
  const pass = !!r.pass && !issues.some((x) => x.kind === 'ungrounded' || x.kind === 'masked' || x.kind === 'coverage');
  const out: Review = { pass, issues, cases: r.cases ?? [], fix: r.fix, ms: Date.now() - t0 };
  if (o.file) writeFileSync(o.file, render(o.journey, out));
  return out;
}

function render(j: Journey, r: Review): string {
  const lines = [`# Review: ${j.feature}`, ``, `**${r.pass ? 'PASS' : 'FAIL'}** (${Math.round(r.ms / 1000)}s)`, ``, `## Coverage`, ``, `| Case | Covered | Steps |`, `|---|---|---|`];
  for (const c of r.cases) lines.push(`| ${c.case} | ${c.covered} | ${(c.steps ?? []).join(', ')} |`);
  lines.push(``, `## Findings`, ``);
  if (!r.issues.length) lines.push(`None.`);
  for (const x of r.issues) lines.push(`- **${x.kind}**${x.step !== undefined ? ` (step ${x.step})` : ''}: ${x.detail}`);
  if (r.fix) lines.push(``, `## Fix asked for`, ``, r.fix);
  return lines.join('\n') + '\n';
}

/** Lessons are kept only if every label they quote exists in the source or was seen live. */
export function groundedLesson(lesson: string, corpus: string, observed: string): boolean {
  const quoted = [...lesson.matchAll(/["'‘“]([^"'’”]{2,60})["'’”]/g)].map((m) => m[1]);
  return quoted.every((q) => found(q, corpus) || found(q, observed));
}

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { outline, type Driver, type LearnedFix, type Symptoms } from '@omniqa/driver-utils';
import type { Page } from 'playwright';
import type { Llm } from './llm.ts';

// The agent writes its own driver fix. A search over DISTINCT hypotheses, each verified on the held
// page by re-running the failed step: a fix is kept only if that step turns green. Evidence grows
// with the attempt number (bundle → + DOM outline → + "what your previous fixes changed").
// Kept fixes land in driver-utils/learned/<SIGNATURE>.mjs and every later run loads them.

const SYSTEM = `You write ONE small driver fix for a Flutter-web UI automation engine, as an ES module, from evidence of a real failure.
The engine drives the app through Flutter's semantics (accessibility) DOM: flt-semantics nodes with role, aria-label (the name), the flt-tappable attribute (has a tap action), and a rect. Taps are real pointer clicks at a node's centre. Your fix runs when a step failed and the built-in fixes did not help.
MODULE CONTRACT (plain JavaScript, no imports, no TypeScript):
  export const signature = 'UPPER_SNAKE_NAME';   // names the ROOT CAUSE, not the app (e.g. CANVAS_ONLY_ROWS)
  export const means = 'one line: the engine-level cause';
  export function match(s) { ... }   // pure, sync: true only for failures with THIS cause. s = the symptom vector shown below.
  export async function fix(kit) { ... }   // three ways to finish:
       // return 'retry'                 page changed; the engine re-attempts the step as written
       // return { retarget: <target> }  the step's action belongs to a DIFFERENT node (e.g. a field's textbox, not its wrapper group);
       //                                the engine re-attempts the step on that target (for fill it types kit.value there)
       // return 'done'                  you performed the step's intent yourself and VERIFIED it (a fix that
       //                                did not act on the page may NOT return 'done': that would hide a journey error)
KIT (the only API you have; no page, no evaluate, no DOM access):
  kit.verb, kit.target, kit.option (picker steps: the option to choose), kit.value (fill steps: the text to type), kit.symptoms
  await kit.state() → {nodes, dialogs, barrier, dialogText, dialogTappables, dialogUnlabeled, scrollable, names[]}
  await kit.nodes(target) → [{role, name, rect:[x,y,w,h], tappable, input, disabled, inView, hitOk, inDialog}]   target: "Label" | {role,name} | {label} | {text}
  await kit.unnamedDialogRows() → [[x,y,w,h], ...] tappable rows in the open dialog with NO name, in visual order
  await kit.responses() → [{url, status, json}] API responses since the step began (the app's own data)
  await kit.tapRect([x,y,w,h]) · await kit.tapNode(node) · await kit.holdNode(node, ms)  (press and hold, then release) · await kit.activate(target, i)  (direct activation of the i-th match, bypasses covers)
  await kit.press('Escape') · await kit.type('text') · await kit.wheel(400) · await kit.wait(ms ≤ 5000) · await kit.waitNetwork()
  await kit.rearm() (re-enable a dropped semantics tree) · await kit.reopen() (picker: close + open again) · await kit.openerText() (picker's current label)
RULES:
- Engine-level only: never hard-code this app's labels, ids, routes or texts; read everything from kit.symptoms / kit.nodes / kit.responses.
- match() must return true for the failure shown, and false for unrelated failures (be specific: verb, counts, dialog state).
- If you return 'done', verify the outcome first (e.g. kit.openerText() now contains kit.option) and throw if it did not land.
- Small: under 60 lines.
EXAMPLES of existing engine fixes, in this contract:
export const signature = 'LEFTOVER_SCRIM';
export const means = 'a modal barrier stays up with no dialog on it and swallows taps';
export function match(s) { return s.state.barrier && s.state.dialogs === 0; }
export async function fix(kit) {
  const b = (await kit.nodes({ role: 'button', name: 'Dismiss' })).filter((n) => n.tappable).sort((a, c) => c.rect[2] * c.rect[3] - a.rect[2] * a.rect[3])[0];
  if (b) await kit.tapNode(b);
  await kit.wait(300);
  return 'retry';
}
---
export const signature = 'POPUP_EMPTY';
export const means = 'a picker rendered its empty state and never retries';
export function match(s) { return s.verb === 'option' && s.state.dialogs > 0 && s.candidates.length === 0 && s.inflight.length === 0 && s.state.dialogTappables <= 2; }
export async function fix(kit) {
  for (let i = 0; i < 3; i++) { await kit.reopen(); await kit.waitNetwork(); if ((await kit.nodes(kit.option)).some((n) => n.inView)) break; }
  return 'retry';
}
If the evidence shows this is NOT an engine problem (the journey typed a wrong value, an input mask reformats what was typed as designed, the step depends on an earlier step the journey got wrong, the product rejected valid input), do not write a fix: reply {"notDriver": true, "reason": "what the evidence shows instead"}.
Otherwise reply with ONLY JSON: {"hypothesis":"what you think the cause is and why, from the evidence","signature":"...","code":"<the complete module source>"}`;

export type LearnResult = { ok: boolean; partial?: boolean; notDriver?: string; signature?: string; file?: string; attempts: { hypothesis: string; signature: string; outcome: string }[]; ms: number };

export async function learnDriverFix(o: {
  llm: Llm;
  d: Driver;
  page: Page;
  dir: string; // driver-utils/learned
  findings: string; // lane findings dir
  step: unknown;
  bundle: { error: string; signatures?: string[]; tried?: string[]; symptoms?: Symptoms; aria?: string };
  since: number;
  retry: () => Promise<{ ok: boolean; error?: string; symptoms?: Symptoms }>;
  /** Why the step was called a driver gap (the healer's reason + evidence), if it was the healer. */
  claim?: string;
  /** Hypotheses already tried for this step in earlier rounds (each failed). */
  prior?: string[];
  maxAttempts?: number;
  budgetMs?: number;
  log?: (l: string) => void;
}): Promise<LearnResult> {
  const t0 = Date.now();
  const max = o.maxAttempts ?? Number.POSITIVE_INFINITY; // no attempt cap by default: time is the only bound
  const budget = o.budgetMs ?? 20 * 60_000;
  const attempts: LearnResult['attempts'] = [];
  const history: string[] = (o.prior ?? []).map((p, i) => `earlier round, attempt ${i + 1}: ${p}`);
  const seen = new Set<string>();
  let symptoms = o.bundle.symptoms;
  if (!symptoms) return { ok: false, attempts, ms: 0 }; // nothing to learn from
  mkdirSync(o.dir, { recursive: true });

  // Rounds of 3 hypotheses generated IN PARALLEL (LLM calls don't touch the one app session), each
  // from a different angle; then verified one by one on the held page (seconds each). No attempt cap:
  // the search runs until a fix verifies or the time budget for this gap is spent.
  const ANGLES = [
    'TARGETING: the action reaches the wrong node or none (wrappers, duplicates, covers, names, which element really takes the input)',
    'STATE AND TIMING: the page is not in the state the step assumes yet (loading, animation, stale or dropped tree, popup not ready, focus)',
    'INTERACTION METHOD: the right node is found but the way of acting on it does not register (pointer vs direct activation, keyboard, scroll into view, open first)',
  ];
  let k = 0;
  for (let round = 1; Date.now() - t0 < budget && k < max; round++) {
    const api = await o.d.recentResponses(o.since - 5_000);
    const deep = round >= 2 ? `\nSEMANTICS DOM OUTLINE (role "name" [rect] tappable pe=pointer-events):\n${await outline(o.page)}` : '';
    const base = `${o.claim ? `WHY THIS WAS SENT TO YOU: ${o.claim}\n` : ''}FAILED STEP: ${JSON.stringify(o.step)}
ERROR: ${o.bundle.error}
BUILT-IN DIAGNOSIS: ${JSON.stringify(o.bundle.signatures)} (built-in fixes tried: ${JSON.stringify(o.bundle.tried)})
SYMPTOM VECTOR (what match(s) receives): ${JSON.stringify(symptoms)}
SEMANTICS SNAPSHOT AT FAILURE:
${o.bundle.aria ?? ''}
APP API RESPONSES AROUND THE STEP: ${JSON.stringify(api).slice(0, 6_000)}${deep}
${history.length ? `\nPREVIOUS ATTEMPTS (each FAILED; write a DIFFERENT fix based on what they showed):\n${history.join('\n')}` : ''}`;
    const replies = await Promise.all(
      ANGLES.map((angle) =>
        o.llm
          .json<{ hypothesis: string; signature: string; code: string; notDriver?: boolean; reason?: string }>('learn', SYSTEM, `${base}\n\nLOOK AT IT FROM THIS ANGLE FIRST: ${angle}`)
          .catch((e): { hypothesis: string; signature: string; code: string; notDriver?: boolean; reason?: string } => ({ hypothesis: `reply was not usable JSON (${(e as Error).message})`, signature: 'NONE', code: '' })),
      ),
    );
    // Not an engine problem only if most angles independently say so.
    const notDriver = replies.filter((x) => x.notDriver);
    if (notDriver.length >= 2) {
      o.log?.(`  learn round ${round}: not an engine problem (${notDriver.length}/3 angles): ${notDriver[0].reason}`);
      return { ok: false, notDriver: String(notDriver[0].reason ?? 'no reason given'), attempts, ms: Date.now() - t0 };
    }

    for (const reply of replies.filter((x) => !x.notDriver && x.code)) {
      k++;
      const sig = String(reply.signature ?? '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      const code = String(reply.code ?? '').replace(/export const signature\s*=\s*['"][^'"]*['"]/, `export const signature = '${sig}'`);
      const key = createHash('sha256').update(code.replace(/\s+/g, '')).digest('hex');
      const note = (outcome: string) => {
        attempts.push({ hypothesis: reply.hypothesis, signature: sig, outcome });
        history.push(`attempt ${k} [${sig}] hypothesis: ${reply.hypothesis}\ncode:\n${code}\noutcome: ${outcome}`);
        o.log?.(`  learn r${round}#${k} ${sig}: ${outcome}`);
      };
      if (seen.has(key)) {
        note('REFUSED: identical to an earlier attempt');
        continue;
      }
      seen.add(key);

      const cand = join(o.dir, `.cand-${Date.now()}-${k}.mjs`);
      writeFileSync(cand, code);
      let mod: LearnedFix;
      try {
        mod = (await import(pathToFileURL(cand).href)) as LearnedFix;
        o.d.addLearned(mod);
      } catch (e) {
        rmSync(cand, { force: true });
        note(`module rejected: ${(e as Error).message}`);
        continue;
      }
      let matched = false;
      try {
        matched = mod.match(symptoms) === true;
      } catch (e) {
        note(`match() threw: ${(e as Error).message}`);
      }
      if (!matched) {
        o.d.removeLearned(mod.signature);
        rmSync(cand, { force: true });
        note('match() returned false on the very failure it was written for');
        continue;
      }
      const r = await o.retry();
      // Compound steps (open a picker, then pick): the fix is proven when ITS action now succeeds and
      // the step fails further on, at a different target. The rest goes back to the healer.
      const movedOn = !r.ok && !!r.symptoms && r.symptoms.target !== symptoms.target;
      if (r.ok || movedOn) {
        const file = join(o.dir, `${mod.signature}.mjs`);
        renameSync(cand, file);
        mkdirSync(o.findings, { recursive: true });
        appendFileSync(join(o.findings, `${mod.signature}.md`), `- ${new Date().toISOString()} LEARNED by the agent (round ${round}, attempt ${k}) for \`${JSON.stringify(o.step)}\`: ${reply.hypothesis}\n  verified: the failed step passed on the live page with this fix. Code: driver-utils/learned/${mod.signature}.mjs\n`);
        note(r.ok ? 'VERIFIED: the failed step passed with this fix' : `VERIFIED for its target; the step now fails further on (${r.symptoms!.target}): handing back`);
        return { ok: true, partial: !r.ok, signature: mod.signature, file, attempts, ms: Date.now() - t0 };
      }
      o.d.removeLearned(mod.signature);
      rmSync(cand, { force: true });
      if (r.symptoms) symptoms = r.symptoms; // the page may have moved: the next hypotheses see the new state
      note(`step still failed: ${String(r.error).slice(0, 300)}`);
    }
  }
  return { ok: false, attempts, ms: Date.now() - t0 };
}

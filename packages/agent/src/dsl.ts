import type { Target } from '@omniqa/sdk';
import type { Endpoint, Slice } from './slice.ts';

// The journey language: what the planner writes, what lint checks, what the interpreter runs and
// what emit compiles. JSON, so a weak model can write it and code can check it before any browser.

/** JSON can't hold a RegExp: "/^Page 1 of/i" is one. */
export type JTarget = string | { role: string; name?: string; nth?: number } | { label: string; nth?: number } | { text: string; nth?: number };

export type Step = { why?: string } & (
  | { do: 'open'; screen: string } // a slice screen id: walk there in-app from home
  | { do: 'tap'; target: JTarget; holdMs?: number } // holdMs: press and hold (hold-to-confirm, long-press)
  | { do: 'see' | 'gone'; target: JTarget }
  | { do: 'fill'; target: JTarget; value: string }
  | { do: 'select'; target: JTarget; option?: string; options?: string[]; search?: string } // options = multi-select (picker stays open)
  | { do: 'text'; target: JTarget; expect: string } // expect may be "/regex/"
  | { do: 'press'; key: string }
  | { do: 'page'; next: JTarget; find: JTarget; max?: number } // tap next until find is on screen
  | { do: 'api'; call: string; body?: unknown; query?: Record<string, unknown>; as?: string; repeat?: number; each?: string; status?: number }
);

export type Journey = { feature: string; title: string; ns?: string; steps: Step[]; cleanup?: Step[] };

const RE = /^\/(.+)\/([a-z]*)$/s;
export const asRegex = (s: string) => {
  const m = RE.exec(s);
  return m ? new RegExp(m[1], m[2]) : undefined;
};

/** JSON target → SDK Target (regex strings become RegExps). */
export function toTarget(t: JTarget): Target {
  if (typeof t === 'string') return t;
  const conv = (v?: string) => (v === undefined ? undefined : (asRegex(v) ?? v));
  if ('role' in t) return { role: t.role as never, name: conv(t.name), nth: t.nth };
  if ('label' in t) return { label: t.label, nth: t.nth };
  return { text: conv(t.text)!, nth: t.nth };
}

export const describeStep = (s: Step) => {
  const { why: _w, do: verb, ...rest } = s;
  return `${verb} ${JSON.stringify(rest)}`;
};

// ------------------------------------------------------------------ lint

export type LintIssue = { step: number; level: 'error' | 'warn'; message: string };

const templated = (s: string) => s.includes('${');

function endpointFor(call: string, eps: Endpoint[]): Endpoint | undefined {
  const [method, path] = call.trim().split(/\s+/);
  return eps.find((e) => e.method.toUpperCase() === method?.toUpperCase() && new RegExp(`^${e.path.replace(/:[^/]+/g, '[^/]+')}$`).test(path?.split('?')[0] ?? ''));
}

/**
 * Check a journey against what the slice and the probe saw, before any browser time is spent.
 * Errors block (unknown screen/endpoint, missing required field, bad regex). Warnings flag targets
 * nobody has seen yet — legitimate for UI that only appears after an action, and the first place
 * to look if that step later fails NOT_FOUND. Messages say what to do, not just what's wrong.
 */
export function lint(j: Journey, slice: Slice, snapshots: string[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const known = [
    ...snapshots,
    ...slice.screens.flatMap((s) => [s.title, s.emptyText ?? '', ...s.controls.map((c) => `${c.label} ${c.notes ?? ''}`)]),
    ...slice.endpoints.flatMap((e) => [...e.validations, e.success ?? '']),
    ...slice.notes,
  ].join('\n');
  // Snapshot lines are YAML ('- button "Settlement Type: Select"'): test names, not raw lines.
  const lines = [...known.split('\n'), ...[...known.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1])];
  const seen = (label: string) => templated(label) || known.includes(label);
  const seenRe = (re: RegExp) => lines.some((l) => re.test(l)) || re.test(known);

  const checkTarget = (i: number, t: JTarget) => {
    const label = typeof t === 'string' ? t : 'role' in t ? t.name : 'label' in t ? t.label : t.text;
    if (label === undefined) return;
    if (RE.test(label)) {
      let re: RegExp;
      try {
        re = asRegex(label)!;
      } catch (e) {
        return issues.push({ step: i, level: 'error', message: `invalid regex ${label}: ${(e as Error).message}` });
      }
      if (!templated(label) && !seenRe(re)) issues.push({ step: i, level: 'warn', message: `nothing seen so far matches ${label}` });
    } else if (!seen(label)) issues.push({ step: i, level: 'warn', message: `"${label}" is not on any probed screen or in the slice; fine if it only appears after an action, otherwise use a label from the snapshot` });
  };

  const all = [...j.steps, ...(j.cleanup ?? [])];
  all.forEach((s, i) => {
    switch (s.do) {
      case 'open':
        if (!slice.screens.some((x) => x.id === s.screen)) issues.push({ step: i, level: 'error', message: `unknown screen "${s.screen}"; screens are: ${slice.screens.map((x) => x.id).join(', ')}` });
        break;
      case 'api': {
        const ep = endpointFor(s.call, slice.endpoints);
        if (!ep) {
          issues.push({ step: i, level: 'error', message: `"${s.call}" is not an endpoint in the slice; use one of: ${slice.endpoints.map((e) => `${e.method} ${e.path}`).join(', ')}` });
          break;
        }
        const body = s.body && typeof s.body === 'object' && !Array.isArray(s.body) ? (s.body as Record<string, unknown>) : undefined;
        const query = s.query ?? {};
        const missing = ep.body.filter((b) => b.required && !(body && b.name in body) && !(b.name in query) && !(s.each && templated(JSON.stringify(s.body ?? ''))) && !ep.path.includes(`:${b.name}`));
        if (missing.length && ep.method.toUpperCase() !== 'GET') issues.push({ step: i, level: 'error', message: `${s.call} requires ${missing.map((m) => m.name).join(', ')}; the service rejects the request without them` });
        if (s.each && !/^[\w.]+$/.test(s.each)) issues.push({ step: i, level: 'error', message: `each must be a variable path like "mine.items", got "${s.each}"` });
        break;
      }
      case 'tap':
      case 'see':
      case 'gone':
      case 'fill':
      case 'select':
      case 'text':
        checkTarget(i, s.target);
        if (s.do === 'select') {
          const opts = s.options ?? (s.option !== undefined ? [s.option] : []);
          if (!opts.length) issues.push({ step: i, level: 'error', message: 'select needs "option" (single) or "options" (multi-select)' });
          for (const o of opts) if (!seen(o)) issues.push({ step: i, level: 'warn', message: `option "${o}" not seen yet (options load when the picker opens)` });
        }
        break;
      case 'page':
        checkTarget(i, s.next);
        checkTarget(i, s.find);
        break;
      case 'press':
        break;
      default:
        issues.push({ step: i, level: 'error', message: `unknown step kind ${JSON.stringify((s as { do: string }).do)}; kinds: open tap see gone fill select text press page api` });
    }
  });
  return issues;
}

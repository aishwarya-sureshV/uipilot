import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { batches, excerpts, find, findFeature, type Hit } from './find.ts';
import { resolveFeature, vocabulary, type Interpretation } from './discover.ts';
import { asHits, buildIndex, searchIndex } from './index.ts';
import type { Llm } from './llm.ts';

// ② slice — what the planner needs to know about ONE feature, read from source by the LLM once
// and cached by the content of the files it read. At most 2 calls: read, then one follow-up with
// (a) identifiers the model asked to see and (b) other screens that call the same API paths.

export type Control = { kind: 'button' | 'field' | 'dropdown' | 'picker' | 'toggle' | 'table' | 'text' | 'tab' | 'other'; label: string; notes?: string };
export type Screen = {
  id: string;
  route?: string;
  file: string;
  title: string;
  /** Labels to tap, in order, from the app's start screen to arrive here (in-app navigation). */
  reach: string[];
  purpose: string;
  controls: Control[];
  emptyText?: string;
  apis: string[]; // "METHOD /path"
  related?: string; // for screens outside the feature: why they matter to it
};
export type Endpoint = {
  method: string;
  path: string;
  file: string;
  purpose: string;
  body: { name: string; required: boolean; type?: string; notes?: string }[];
  validations: string[]; // verbatim messages the service returns
  success?: string;
  permission?: string;
};
export type Slice = {
  feature: string;
  home: string; // label of the control that returns to the start screen
  entity: { name: string; idField?: string; uniqueField?: string; listedBy?: string };
  screens: Screen[];
  endpoints: Endpoint[];
  notes: string[]; // facts that matter for a journey and fit nowhere else (async toasts, cascades, races)
  sources: string[];
  /** Set when the user's words were not the app's: how they were read (shown in the report). */
  interpretation?: { terms: string[]; interpretation: string; confidence: number; alternatives?: string[] };
};

const VERSION = 'slice-v3';

const SYSTEM = `You read excerpts of a web app's frontend source and its backend services source, and describe ONE feature precisely, as JSON, for a test planner who will never see the code.
Rules:
- Copy UI labels, empty-state texts and validation/success messages VERBATIM from the code (resolve string interpolation where the values are visible, e.g. 'Add New \${sp.entity}' with entity 'Settlement Config' → "Add New Settlement Config").
- Only state what the code shows. If you cannot see something, leave it out or put a short note in "notes"; never invent labels, paths or fields.
- "reach" is the list of visible labels a user taps, in order, starting from the app's start/home screen.
- "home" is ONLY the exact visible label of the control that returns to the start screen (e.g. "Home"), nothing else.
- Be terse: "purpose" one short sentence; "notes" at most 12 items, one line each, only facts a tester needs (async toasts, cascades, races, seed data, permission gates).
- Endpoint paths are relative to the API origin, with the HTTP method, e.g. "POST /config/create".
- Include every screen of the feature and every endpoint it calls. Each distinct screen, each form MODE (create vs update), each sub-screen and each confirm/type-to-confirm dialog is its OWN entry in "screens", with its own "reach" (row actions: reach ends with the row action's label).
- "needMore": exact identifiers or string literals (function names, spec/constant names, helper names) whose DEFINITION you need to see to answer accurately, e.g. a shared CRUD/router helper or a spec object. At most 8. Empty if you have enough.
Reply with ONLY a JSON object of this shape:
{"feature":"","home":"","entity":{"name":"","idField":"","uniqueField":"","listedBy":""},
 "screens":[{"id":"","route":"","file":"","title":"","reach":[""],"purpose":"","controls":[{"kind":"button|field|dropdown|picker|toggle|table|text|tab|other","label":"","notes":""}],"emptyText":"","apis":["GET /x"]}],
 "endpoints":[{"method":"","path":"","file":"","purpose":"","body":[{"name":"","required":true,"type":"","notes":""}],"validations":[""],"success":"","permission":""}],
 "notes":[""],"needMore":[""]}`;

const FOLLOW_UP = `Below are (1) your previous JSON, (2) the definitions you asked for, and (3) OTHER screens that call the same API paths.
Reply with ONLY a DELTA, not the whole slice: {"screens":[...],"endpoints":[...],"notes":[...]} where
- "screens": screens you are adding, or replacing in full (same "id"). Add each OTHER screen that shows or changes this feature's data, with a "related" field saying why (e.g. "lists the records created here"). Skip screens that do not touch this feature's data.
- "endpoints": endpoints you are adding, or replacing in full (same method+path), when the definitions change paths, fields or messages.
- "notes": only NEW notes.
Empty arrays when nothing changes.`;

export async function buildSlice(feature: string, roots: string[], llm: Llm, cacheDir: string, opts: { fresh?: boolean; budget?: number; discovery?: 'agent' | 'llm' | 'grep'; log?: (l: string) => void } = {}): Promise<{ slice: Slice; cached: boolean; path: string; batches: number }> {
  // Discovery: the LLM searches the code through its index (default), or plain grep + link following.
  if ((opts.discovery ?? 'agent') === 'agent') return agentSlice(feature, roots, llm, cacheDir, opts);
  let llmPick: { files: { file: string; why: string }[]; interpretation?: string } | undefined;
  let hits: Hit[];
  if (opts.discovery === 'llm') {
    const cards = await buildIndex(llm, roots, cacheDir, { log: opts.log });
    llmPick = await searchIndex(llm, cards, feature);
    hits = asHits(roots, llmPick.files.map((f) => f.file));
    opts.log?.(`search: the LLM picked ${hits.length} file(s) for "${feature}"${llmPick.interpretation ? ` (${llmPick.interpretation})` : ''}`);
  } else hits = findFeature(roots, feature);
  // The user's words may not be the app's words ("Settlement Rules" vs "Settlement Config", or a
  // description). Resolve them against the app's own vocabulary, then search with THOSE terms.
  let interpretation: Interpretation | undefined;
  if (!hits.length) {
    interpretation = await resolveFeature(llm, feature, vocabulary(roots));
    const seen = new Map<string, Hit>();
    for (const t of interpretation.terms ?? []) for (const h of findFeature(roots, t)) if (!seen.has(h.file)) seen.set(h.file, h);
    hits = [...seen.values()].sort((a, b) => b.score - a.score);
  }
  if (!hits.length) throw new Error(`slice: nothing in ${roots.join(', ')} matches "${feature}", nor the app terms it was resolved to (${interpretation?.terms?.join(', ') || 'none'})`);
  const parts = batches(hits, opts.budget ?? 60_000);
  const first = { text: parts.map((p) => p.text).join(''), files: parts.flatMap((p) => p.files) };
  const key = createHash('sha256').update([VERSION, feature, JSON.stringify(llm.id), first.text].join('\0')).digest('hex').slice(0, 12);
  const path = join(cacheDir, 'slices', `${slug(feature)}-${key}.json`);
  if (!opts.fresh && existsSync(path)) return { slice: JSON.parse(readFileSync(path, 'utf8')), cached: true, path, batches: parts.length };

  type Draft = Slice & { needMore?: string[] };
  // Every batch is read in parallel; drafts merge in code (screens by id, endpoints by method+path).
  const drafts = await Promise.all(parts.map((p, i) => llm.json<Draft>(parts.length > 1 ? `slice:batch${i + 1}` : 'slice', SYSTEM, `Feature: "${feature}"${parts.length > 1 ? `\n(Part ${i + 1} of ${parts.length} of the relevant source: describe what THIS part shows; other parts are read separately and merged.)` : ''}\n\nSource excerpts:\n${p.text}`)));
  let draft = drafts.slice(1).reduce((acc, d) => ({ ...unionMerge(acc, d), needMore: [...(acc.needMore ?? []), ...(d.needMore ?? [])] }), drafts[0]);
  draft = { ...draft, home: draft.home || drafts.find((d) => d.home)?.home || 'Home', entity: draft.entity?.name ? draft.entity : (drafts.find((d) => d.entity?.name)?.entity ?? draft.entity) };

  const apiPaths = [...new Set(draft.endpoints.map((e) => e.path.split('?')[0]).filter((p) => p.length > 3))];
  const asked = (draft.needMore ?? []).filter((x) => x.length > 2).slice(0, 8);
  const defs = asked.length ? find(roots, null, asked).filter((h) => !first.files.includes(h.rel)) : [];
  // Definitions often live in a file we already sent, outside its windows: re-send those windows too.
  const defsInSent = asked.length ? find(roots, null, asked).filter((h) => first.files.includes(h.rel)) : [];
  const others = apiPaths.length ? find(roots, null, apiPaths).filter((h) => !first.files.includes(h.rel)) : [];
  if (defs.length || defsInSent.length || others.length) {
    const more = excerpts([...defsInSent, ...defs], 30_000, 25);
    const rel = excerpts(others, 25_000, 30);
    const delta = await llm.json<Partial<Pick<Slice, 'screens' | 'endpoints' | 'notes'>>>('slice:follow-up', SYSTEM,
      `Feature: "${feature}"\n\n${FOLLOW_UP}\n\n(1) Previous JSON:\n${JSON.stringify(draft)}\n\n(2) Definitions for ${JSON.stringify(asked)}:\n${more.text || '(none found)'}\n\n(3) Other screens using ${JSON.stringify(apiPaths)}:\n${rel.text || '(none found)'}`);
    draft = merge(draft, delta);
    first.files.push(...more.files, ...rel.files);
  }
  const { needMore: _n, ...rest } = draft;
  // A weak model sometimes explains instead of naming: keep only the label part.
  const home = String(rest.home ?? 'Home').split(/\s*[(.;,]/)[0].replace(/^["']|["']$/g, '').trim() || 'Home';
  const interp = interpretation ?? (llmPick?.interpretation ? { terms: [], interpretation: llmPick.interpretation, confidence: 1 } : undefined);
  const slice: Slice = { ...rest, home, feature, sources: [...new Set(first.files)], ...(interp ? { interpretation: interp } : {}) };
  mkdirSync(join(cacheDir, 'slices'), { recursive: true });
  writeFileSync(path, JSON.stringify(slice, null, 2));
  return { slice, cached: false, path, batches: parts.length };
}

const AGENT = `You are mapping ONE feature of an app for a tester, the way a developer would: search the source with Grep/Glob, Read the files that matter, follow imports, routes and API calls to the backend handlers and their validation. Do NOT read the whole tree; stop once you can fill the JSON accurately (typically 10-40 files).
Cover: the screen the user starts from (usually the entity's LIST, e.g. the Clients list with its New button and search; ALWAYS its own entry in "screens"), the feature's screens and form modes, how a user reaches them from the start screen, every endpoint they call with body fields and validation messages, and OTHER screens that show or change the same data (add those with a "related" field).
Also return "sources": the ABSOLUTE path of every file this answer relies on (never empty).
"reach" is tapped literally by a robot: each entry is ONLY the exact visible label of one control, as rendered (resolve i18n keys to their English text). No notes, no parentheses, no "or", no placeholders like <client row>; for "open any row" write the literal "*row*". Every reach starts AT THE START SCREEN: its first entry is the navigation item that leads to the feature (e.g. ["Clients","New Client"], never just ["New Client"]); do not repeat the home label itself. "home" is the exact visible label of the start screen's own navigation item (e.g. "Dashboard"), not a generic word.

`;

export const cleanLabel = (l: string) => (/^<.*>$|\brow\b.*>|^\*row\*$/i.test(l.trim()) ? '*row*' : l.replace(/\s*\(.*?\)\s*/g, ' ').split(/\s+or\s+|;/)[0].replace(/^["'«]|["'»]$/g, '').trim());

/** A path the agent named (absolute, root-relative, or relative to a root's parent dirs) → root-relative, if it exists. */
export function sourceRel(roots: string[], f: string): string | undefined {
  for (const r of roots) {
    for (const base of [r, resolve(r, '..'), resolve(r, '../..'), resolve(r, '../../..')]) {
      const abs = resolve(base, f.replace(/^\.\//, ''));
      if (abs.startsWith(r + '/') && existsSync(abs)) return relative(r, abs);
    }
  }
  return undefined;
}

/** Discovery as an agent: one read-only Claude session greps and reads what it needs, then answers with the slice. */
async function agentSlice(feature: string, roots: string[], llm: Llm, cacheDir: string, opts: { fresh?: boolean; log?: (l: string) => void }): Promise<{ slice: Slice; cached: boolean; path: string; batches: number }> {
  const key = createHash('sha256').update([VERSION, 'agent', feature, JSON.stringify(llm.id), ...roots].join('\0')).digest('hex').slice(0, 12);
  const path = join(cacheDir, 'slices', `${slug(feature)}-${key}.json`);
  if (!opts.fresh && existsSync(path)) return { slice: JSON.parse(readFileSync(path, 'utf8')), cached: true, path, batches: 1 };
  const t0 = Date.now();
  type Draft = Slice & { needMore?: string[]; sources?: string[] };
  const d = await llm.agentJson<Draft>('slice:agent', AGENT + SYSTEM, `Feature: "${feature}"\n\nSource roots (search only inside these):\n${roots.map((r) => `- ${r}`).join('\n')}`, roots);
  // Paths the agent names → root-relative, kept only if the file exists (no invented sources).
  const sources = [...new Set((d.sources ?? []).flatMap((f) => sourceRel(roots, f) ?? []))];
  if (d.sources?.length && !sources.length) opts.log?.(`slice: none of the agent's ${d.sources.length} source path(s) resolved under the roots, e.g. ${d.sources[0]}`);
  if (!d.screens?.length && !d.endpoints?.length) throw new Error(`slice: the discovery agent found nothing for "${feature}" in ${roots.join(', ')}`);
  const { needMore: _n, sources: _s, ...rest } = d;
  // A label is tapped literally: drop prose a model may still add ("Invoices (nav)", "Save or Cancel").
  // A path is a path: "/api/v1/clients (routes/api.php → store)" → "/api/v1/clients", and the method alone in "method".
  for (const e of rest.endpoints ?? []) {
    const m = /^\s*(GET|POST|PUT|PATCH|DELETE)\s+/i.exec(e.path ?? '');
    if (m && !e.method) e.method = m[1].toUpperCase();
    e.path = (e.path ?? '').replace(/^\s*(GET|POST|PUT|PATCH|DELETE)\s+/i, '').trim().split(/\s+/)[0];
    e.method = String(e.method ?? '').trim().split(/\s+/)[0].toUpperCase();
  }
  for (const sc of rest.screens ?? []) sc.reach = (sc.reach ?? []).map(cleanLabel).filter((l, i) => l && !(i === 0 && l === (rest.home ?? 'Home')));
  const home = String(rest.home ?? 'Home').split(/\s*[(.;,]/)[0].replace(/^["']|["']$/g, '').trim() || 'Home';
  const slice: Slice = { ...rest, screens: rest.screens ?? [], endpoints: rest.endpoints ?? [], notes: rest.notes ?? [], home, feature, sources };
  mkdirSync(join(cacheDir, 'slices'), { recursive: true });
  writeFileSync(path, JSON.stringify(slice, null, 2));
  opts.log?.(`slice: discovery agent read ${sources.length} file(s) for "${feature}" in ${Math.round((Date.now() - t0) / 1000)}s`);
  return { slice, cached: false, path, batches: 1 };
}

/**
 * Add code the first read missed (found through live API traffic or a guided search): ask only for a
 * DELTA from the new excerpts and union it in, so nothing already known is lost.
 */
export async function augment(llm: Llm, slice: Slice, excerptText: string, why: string): Promise<Slice> {
  const delta = await llm.json<Partial<Pick<Slice, 'screens' | 'endpoints' | 'notes'>>>('slice:augment', SYSTEM,
    `Feature: "${slice.feature}"\n\nThe slice below MISSED part of this feature: ${why}.\nRead the new source excerpts and reply with ONLY a DELTA {"screens":[...],"endpoints":[...],"notes":[...]} of what they add or correct (same shapes as the slice). Empty arrays if nothing.\n\nCURRENT SLICE:\n${JSON.stringify(slice)}\n\nNEW SOURCE EXCERPTS:\n${excerptText}`);
  return { ...unionMerge(slice, delta), sources: [...slice.sources] };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Apply a follow-up delta: replace by id (screens) or method+path (endpoints), append the rest. */
export function merge<T extends Pick<Slice, 'screens' | 'endpoints' | 'notes'>>(base: T, d: Partial<Pick<Slice, 'screens' | 'endpoints' | 'notes'>>): T {
  const ep = (e: Endpoint) => `${e.method.toUpperCase()} ${e.path}`;
  const screens = new Map(base.screens.map((s) => [s.id, s]));
  for (const s of d.screens ?? []) screens.set(s.id, s);
  const endpoints = new Map(base.endpoints.map((e) => [ep(e), e]));
  for (const e of d.endpoints ?? []) endpoints.set(ep(e), e);
  return { ...base, screens: [...screens.values()], endpoints: [...endpoints.values()], notes: [...base.notes, ...(d.notes ?? [])] };
}

/**
 * Batch drafts are PARTS of one picture, not corrections: union them. Endpoints by method+path
 * (body fields by name, required wins; validations unioned); screens by route, else title
 * (controls by label, apis unioned). Replacing would let a batch that saw an endpoint without its
 * validation code erase the batch that saw all of it.
 */
export function unionMerge<T extends Pick<Slice, 'screens' | 'endpoints' | 'notes'>>(a: T, b: Partial<Pick<Slice, 'screens' | 'endpoints' | 'notes'>>): T {
  const uniq = <X>(xs: X[]) => [...new Set(xs)];
  const ep = (e: Endpoint) => `${e.method.toUpperCase()} ${e.path}`;
  const endpoints = new Map(a.endpoints.map((e) => [ep(e), { ...e }]));
  for (const e of b.endpoints ?? []) {
    const cur = endpoints.get(ep(e));
    if (!cur) {
      endpoints.set(ep(e), { ...e });
      continue;
    }
    const body = new Map(cur.body.map((f) => [f.name, { ...f }]));
    for (const f of e.body ?? []) {
      const g = body.get(f.name);
      body.set(f.name, g ? { ...g, required: g.required || f.required, notes: g.notes || f.notes, type: g.type || f.type } : { ...f });
    }
    endpoints.set(ep(e), { ...cur, body: [...body.values()], validations: uniq([...cur.validations, ...(e.validations ?? [])]), success: cur.success || e.success, permission: cur.permission || e.permission, purpose: cur.purpose || e.purpose, file: cur.file || e.file });
  }
  // Same route AND same title = the same screen named twice (batch drafts); one route can host several
  // screens (list + full form + checklist on /clients/new, dialogs with no route), so route alone is not enough.
  const sk = (s: Screen) => (s.route && s.title ? `${s.route}|${s.title}` : s.id).toLowerCase().replace(/[^a-z0-9/|]+/g, '');
  const screens = new Map(a.screens.map((s) => [sk(s), { ...s }]));
  for (const s of b.screens ?? []) {
    const cur = screens.get(sk(s));
    if (!cur) {
      screens.set(sk(s), { ...s });
      continue;
    }
    const controls = new Map(cur.controls.map((c) => [c.label, c]));
    for (const c of s.controls ?? []) if (!controls.has(c.label)) controls.set(c.label, c);
    screens.set(sk(s), { ...cur, controls: [...controls.values()], apis: uniq([...cur.apis, ...(s.apis ?? [])]), reach: cur.reach?.length ? cur.reach : s.reach, emptyText: cur.emptyText || s.emptyText, route: cur.route || s.route, file: cur.file || s.file });
  }
  return { ...a, endpoints: [...endpoints.values()], screens: [...screens.values()], notes: uniq([...a.notes, ...(b.notes ?? [])]) };
}

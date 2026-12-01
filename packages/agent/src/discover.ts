import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { find, walk as walkFiles, type Hit } from './find.ts';
import type { Llm } from './llm.ts';
import type { Probe } from './probe.ts';
import type { Slice } from './slice.ts';

// Discovery that doesn't depend on names. Tiered by cost:
//   free: the API calls the live app made while the probe walked each screen (ground truth), searched
//         in the source by exact path and by tail (gateway prefixes: /wallet-svc/v1/config/list → /config/list);
//   cheap, only when that finds nothing: one LLM call over a names-only folder tree picks where to look.

export const observed = (probes: Probe[]) => [...new Set(probes.flatMap((p) => p.apis ?? []))];

const norm = (p: string) => p.replace(/\/+$/, '').toLowerCase();
/** Does this observed call belong to an endpoint the slice knows? (path params, gateway prefixes) */
function known(slice: Slice, call: string) {
  const [method, path] = call.split(' ');
  return slice.endpoints.some((e) => {
    if (e.method.toUpperCase() !== method) return false;
    // segment by segment: ":param" matches any one segment; literal segments are escaped
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${norm(e.path).split('/').map((seg) => (seg.startsWith(':') ? '[^/]+' : esc(seg))).join('/')}$`);
    return re.test(norm(path));
  });
}
export const missing = (slice: Slice, calls: string[]) => calls.filter((c) => !known(slice, c) && !/\/(session|permissions|isvalid)\b/i.test(c));

/** Source files containing the path, or its tails down to two segments (servers rarely spell the gateway prefix). */
export function findByPaths(roots: string[], calls: string[]): Hit[] {
  const lits = new Set<string>();
  for (const c of calls) {
    const segs = c.split(' ')[1].split('/').filter(Boolean);
    for (let i = 0; i <= segs.length - 2; i++) lits.add('/' + segs.slice(i).join('/'));
  }
  return find(roots, null, [...lits]);
}

/** Names-only map of the repos (no contents): what a guided search looks at. */
export function tree(roots: string[], budget = 40_000): string {
  const SKIP = new Set(['node_modules', '.git', 'build', 'dist', '.dart_tool', 'target', '.idea', '.gradle', 'coverage', '.omniqa', 'artifacts']);
  let out = '';
  const walk = (dir: string, root: string) => {
    if (out.length > budget) return;
    let names: string[];
    try {
      names = readdirSync(dir).filter((n) => !SKIP.has(n) && !n.startsWith('.'));
    } catch {
      return;
    }
    const files = names.filter((n) => statSync(join(dir, n)).isFile());
    out += `${relative(root, dir) || '.'}/  ${files.slice(0, 25).join(' ')}${files.length > 25 ? ` …+${files.length - 25}` : ''}\n`;
    for (const n of names) if (statSync(join(dir, n)).isDirectory()) walk(join(dir, n), root);
  };
  for (const r of roots) {
    out += `== ${r}\n`;
    walk(r, r);
  }
  return out.slice(0, budget);
}

export async function guidedSearch(llm: Llm, roots: string[], feature: string, gaps: string[], sofar: string[]): Promise<Hit[]> {
  const r = await llm.json<{ terms: string[] }>('discover', 'You locate source code for a feature from a folder tree (file names only). Reply with ONLY {"terms":["exact identifiers, path fragments or file names to search for"]}, at most 12, most specific first.',
    `Feature: "${feature}"\nWhat is still missing: ${gaps.join('; ')}\nFiles found so far: ${sofar.join(', ') || 'none'}\n\nFOLDER TREE:\n${tree(roots)}`);
  const terms = (r.terms ?? []).filter((t) => t.length >= 3);
  return terms.length ? find(roots, null, terms) : [];
}

/**
 * The app's own words, for free: UI label strings ("Manage Settlement Config") and screen-ish class
 * names (TransactionsScreen) from the source. What a user's phrase is resolved against.
 */
export function vocabulary(roots: string[], budget = 20_000): string[] {
  const seen = new Map<string, number>();
  const bump = (t: string) => seen.set(t, (seen.get(t) ?? 0) + 1);
  for (const r of roots)
    for (const f of walkFiles(r)) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/['"]([A-Z][A-Za-z0-9&+/\- ]{2,58})['"]/g)) if (/[a-z]/.test(m[1]) && m[1].includes(' ')) bump(m[1].trim());
      for (const m of src.matchAll(/\b([A-Z][A-Za-z0-9]*(?:Screen|Page|View|Form|Tab|Dialog|Panel|Wizard))\b/g)) bump(m[1]);
    }
  const terms = [...seen.keys()];
  let size = 0;
  return terms.filter((t) => (size += t.length + 3) < budget);
}

export type Interpretation = { terms: string[]; interpretation: string; confidence: number; alternatives?: string[] };

/** One small call: which of the app's terms does the user's phrase (a name OR a description) mean? */
export async function resolveFeature(llm: Llm, phrase: string, vocab: string[]): Promise<Interpretation> {
  return llm.json<Interpretation>('discover',
    'Map what a user asked to test onto the words a web app actually uses. Pick ONLY terms from the vocabulary given. Reply with ONLY {"terms":["1-4 app terms that name this feature, most specific first"],"interpretation":"one line: what you think they mean","confidence":0.0-1.0,"alternatives":["other plausible app terms, if any"]}',
    `The user asked to test: "${phrase}"\n\nAPP VOCABULARY (UI labels and screen names from its source):\n${vocab.join(' | ')}`);
}

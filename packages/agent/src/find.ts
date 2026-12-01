import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// ① find — no LLM, no per-language patterns. Plain text search for the feature's words in any
// spelling (Settlement Config, settlement-config, settlement_config, settlementConfig, SettlementConfigs),
// ranked by hit count, then cut into excerpts the slice prompt can afford.

export type Hit = { root: string; file: string; rel: string; score: number; lines: number[] };

const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'dist', '.dart_tool', 'target', '.idea', '.gradle', 'coverage', '.omniqa', 'artifacts', 'Pods', '.next', 'out']);
const BINARY = /\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|jar|class|so|dylib|wasm|ttf|otf|woff2?|mp4|lock)$/i;

/** One case-insensitive regex for every spelling of the feature name, plural included. */
export function featurePattern(feature: string): RegExp {
  const words = feature.trim().split(/[\s_\-]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean).map((w) => w.toLowerCase().replace(/s$/, ''));
  return new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s_\\-]?') + 's?', 'i');
}

export function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (st.size < 400_000 && !BINARY.test(name)) yield p;
  }
}

/** Files that mention `pattern` (or contain any of `literals`), best first. A path match weighs like 20 line hits. */
export function find(roots: string[], pattern: RegExp | null, literals: string[] = []): Hit[] {
  const hits: Hit[] = [];
  for (const root of roots)
    for (const file of walk(root)) {
      const rel = relative(root, file);
      const lines: number[] = [];
      readFileSync(file, 'utf8').split('\n').forEach((l, i) => {
        if ((pattern && pattern.test(l)) || literals.some((x) => l.includes(x))) lines.push(i + 1);
      });
      const pathHit = !!pattern && pattern.test(rel);
      if (lines.length || pathHit) hits.push({ root, file, rel, lines, score: lines.length + (pathHit ? 20 : 0) });
    }
  return hits.sort((a, b) => b.score - a.score);
}

/**
 * Excerpts under a character budget: small files whole, large files as ±`radius`-line windows
 * around the hits (merged), each line numbered so the model can cite where it read something.
 */
export function excerpts(hits: Hit[], budget = 60_000, radius = 40): { text: string; files: string[] } {
  let text = '';
  const files: string[] = [];
  for (const h of hits) {
    const src = readFileSync(h.file, 'utf8').split('\n');
    const keep = new Set<number>();
    if (src.length <= 250 || !h.lines.length) src.forEach((_l, i) => keep.add(i));
    else for (const n of h.lines) for (let i = Math.max(0, n - 1 - radius); i < Math.min(src.length, n + radius); i++) keep.add(i);
    let chunk = `\n===== ${h.rel} (${src.length} lines) =====\n`;
    let prev = -2;
    for (const i of [...keep].sort((a, b) => a - b)) {
      if (i !== prev + 1) chunk += '   …\n';
      chunk += `${String(i + 1).padStart(4)}| ${src[i]}\n`;
      prev = i;
    }
    if (text.length + chunk.length > budget) {
      if (!files.length) text += chunk.slice(0, budget); // always give the model at least the best file
      break;
    }
    text += chunk;
    files.push(h.rel);
  }
  return { text, files };
}

/**
 * Every relevant file, cut into prompt-sized batches (each ≤ budget) so a big monorepo is read by
 * several LLM calls IN PARALLEL instead of one truncated prompt. Relevance: ≥2 hits or a path match;
 * single passing mentions (an import, a constant) are noise at monorepo scale.
 */
export function batches(hits: Hit[], budget = 60_000, radius = 40): { text: string; files: string[] }[] {
  const relevant = hits.filter((h) => h.score >= 2 || hits.length <= 12);
  const out: { text: string; files: string[] }[] = [];
  let rest = relevant;
  while (rest.length) {
    const b = excerpts(rest, budget, radius);
    if (!b.files.length) {
      out.push({ text: b.text, files: [rest[0].rel] }); // a single file larger than the budget: its first budget's worth
      rest = rest.slice(1);
      continue;
    }
    out.push(b);
    rest = rest.filter((h) => !b.files.includes(h.rel));
  }
  return out;
}

/**
 * Feature names and code names drift ("View Transaction" tile → '/transactions' → TransactionsScreen →
 * '/transaction/history' → its handler). Follow the code's own links: from every line that matches, take
 * the quoted path-like strings and the PascalCase identifiers on it, search for those, and repeat once
 * from what that finds. Literals found in many files (FFButton, Text…) are generic glue and are dropped.
 */
export function findFeature(roots: string[], feature: string): Hit[] {
  const seen = new Map<string, Hit>();
  const add = (hs: Hit[], weight: number) => {
    for (const h of hs) {
      const cur = seen.get(h.file);
      const score = Math.max(1, Math.round(h.score * weight));
      if (!cur) seen.set(h.file, { ...h, score });
      else seen.set(h.file, { ...cur, score: cur.score + score, lines: [...new Set([...cur.lines, ...h.lines])].sort((a, b) => a - b) });
    }
  };
  let frontier = find(roots, featurePattern(feature));
  add(frontier, 1);
  const tried = new Set<string>();
  for (let hop = 1; hop <= 3 && frontier.length; hop++) {
    const literals = new Set<string>();
    const paths = (line: string) => [...line.matchAll(/['"`](\/[\w\-/:.{}$]{3,})['"`]/g)].map((m) => m[1].replace(/\$\{[^}]*\}.*$/, '').replace(/\/$/, ''));
    for (const h of frontier) {
      const src = readFileSync(h.file, 'utf8').split('\n');
      // A file reached by a link (hop ≥ 2): every API path in it is what that screen calls, so follow them all.
      const lines = hop >= 2 ? src.map((_l, i) => i + 1) : h.lines;
      for (const n of lines) {
        const line = src[n - 1] ?? '';
        for (const pth of paths(line)) literals.add(pth);
        if (hop === 1 || h.lines.includes(n)) for (const m of line.matchAll(/\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)\b/g)) literals.add(m[1]);
      }
    }
    const fresh = [...literals].filter((l) => l.length >= 4 && !tried.has(l));
    fresh.forEach((l) => tried.add(l));
    if (!fresh.length) break;
    const hits = find(roots, null, fresh);
    // Drop generic glue: a literal that shows up in many files says nothing about this feature.
    const perLiteral = new Map<string, number>();
    for (const h of hits) {
      const text = readFileSync(h.file, 'utf8');
      for (const l of fresh) if (text.includes(l)) perLiteral.set(l, (perLiteral.get(l) ?? 0) + 1);
    }
    const specific = fresh.filter((l) => (perLiteral.get(l) ?? 0) <= 8);
    if (!specific.length) break;
    frontier = find(roots, null, specific).filter((h) => !seen.has(h.file) || hop === 1);
    add(frontier, hop === 1 ? 0.6 : 0.4);
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

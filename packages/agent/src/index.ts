import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { walk, type Hit } from './find.ts';
import type { Llm } from './llm.ts';

// LLM code search. Two LLM stages, no grep:
//   ① index: every source file gets a short card written by the LLM (what it is, which features it
//      serves, routes, endpoints called/served, UI labels). Parallel; cached by file content, so a code
//      change re-indexes only the files that changed.
//   ② search: the LLM reads the CARDS (not the code) and picks the files that make up a feature. Cards
//      are sharded so no call exceeds the model's input cap; shard picks are merged by one final call.
// The picked files are then read verbatim (slice), so facts still come from real code.

export type Card = { file: string; kind: string; summary: string; features: string[]; routes: string[]; calls: string[]; serves: string[]; labels: string[] };

const CODE = /\.(dart|ts|tsx|js|jsx|mjs|cjs|java|kt|go|py|rb|php|cs|swift|scala|rs|graphql|proto|ya?ml|json|sql)$/i;
const CARD_SYSTEM = `You index source files so a test planner can later find every file of a feature. For EACH file below write one card.
Reply with ONLY {"cards":[{"file":"<path exactly as given>","kind":"screen|widget|api-client|route-table|handler|service|model|seed|test|config|other","summary":"one line","features":["business features this file serves, in the app's words AND plain words"],"routes":["UI routes it defines or navigates to"],"calls":["METHOD /path it calls"],"serves":["METHOD /path it serves"],"labels":["up to 15 key UI labels/messages it contains, verbatim"]}]}`;

const pLimit = (n: number) => {
  let active = 0;
  const q: (() => void)[] = [];
  return async <T>(f: () => Promise<T>): Promise<T> => {
    while (active >= n) await new Promise<void>((r) => q.push(r));
    active++;
    try {
      return await f();
    } finally {
      active--;
      q.shift()?.();
    }
  };
};

const building = new Map<string, Promise<Card[]>>();
/** Cards for every source file, from cache where the file is unchanged. One build per cacheDir+roots
 *  in this process: parallel features (runMany) share it instead of each indexing the whole tree. */
export function buildIndex(llm: Llm, roots: string[], cacheDir: string, o: { charsPerCall?: number; concurrency?: number; log?: (l: string) => void } = {}): Promise<Card[]> {
  const key = JSON.stringify([cacheDir, roots]);
  let p = building.get(key);
  if (!p) {
    p = buildIndexNow(llm, roots, cacheDir, o);
    building.set(key, p);
    p.catch(() => building.delete(key)); // a failed build may be retried
  }
  return p;
}

async function buildIndexNow(llm: Llm, roots: string[], cacheDir: string, o: { charsPerCall?: number; concurrency?: number; log?: (l: string) => void }): Promise<Card[]> {
  const dir = join(cacheDir, 'index');
  mkdirSync(dir, { recursive: true });
  const files = roots.flatMap((root) => [...walk(root)].filter((f) => CODE.test(f) && !/package-lock|\.lock$|\.g\.dart$|\.freezed\.dart$/.test(f)).map((f) => ({ f, rel: relative(root, f), root })));
  const cards: Card[] = [];
  const todo: { rel: string; key: string; text: string }[] = [];
  for (const { f, rel } of files) {
    const text = readFileSync(f, 'utf8');
    const key = createHash('sha256').update(rel + '\0' + text).digest('hex').slice(0, 16);
    const cached = join(dir, `${key}.json`);
    if (existsSync(cached)) cards.push(JSON.parse(readFileSync(cached, 'utf8')));
    else todo.push({ rel, key, text });
  }
  // Pack files into prompt-sized calls (a big file gets its head; its card says so).
  const per = o.charsPerCall ?? 60_000;
  const groups: (typeof todo)[] = [];
  let cur: typeof todo = [];
  let size = 0;
  for (const t of todo) {
    const body = t.text.length > per ? t.text.slice(0, per) : t.text;
    if (cur.length && size + body.length > per) {
      groups.push(cur);
      cur = [];
      size = 0;
    }
    cur.push({ ...t, text: body });
    size += body.length;
  }
  if (cur.length) groups.push(cur);
  const limit = pLimit(o.concurrency ?? 8);
  const t0 = Date.now();
  await Promise.all(groups.map((g, i) => limit(async () => {
    const user = g.map((t) => `===== FILE: ${t.rel} =====\n${t.text}`).join('\n\n');
    const r = await llm.json<{ cards: Card[] }>('index', CARD_SYSTEM, user).catch(() => ({ cards: [] as Card[] }));
    for (const t of g) {
      const card = r.cards?.find((c) => c.file === t.rel) ?? { file: t.rel, kind: 'other', summary: '(not indexed)', features: [], routes: [], calls: [], serves: [], labels: [] };
      writeFileSync(join(dir, `${t.key}.json`), JSON.stringify(card));
      cards.push(card);
    }
    o.log?.(`  index ${i + 1}/${groups.length} (${g.length} files)`);
  })));
  if (groups.length) o.log?.(`index: ${todo.length} file(s) newly indexed in ${groups.length} call(s), ${Math.round((Date.now() - t0) / 1000)}s; ${files.length - todo.length} from cache`);
  return cards;
}

const SEARCH_SYSTEM = `You find the source files of ONE feature of an app, from index cards (one per file). The user may use different words than the code; match on meaning.
Pick every file needed to test the feature end to end: its screens and forms, the widgets they use for this feature, the route table entries, the API client calls, the backend handlers/services for those endpoints, their validation, seed/test data, and OTHER screens that show or change the same data.
Reply with ONLY {"files":[{"file":"<path as given>","why":"short"}],"interpretation":"one line: what you understood the feature to be"}`;

const line = (c: Card) => `${c.file} | ${c.kind} | ${c.summary} | features: ${c.features.join(', ')} | routes: ${c.routes.join(', ')} | calls: ${c.calls.join(', ')} | serves: ${c.serves.join(', ')} | labels: ${c.labels.slice(0, 8).join(', ')}`;

// One pool for every feature's search shards: runMany's parallel features would otherwise start
// ~100 CLI processes at once, and every one of them times out.
const searchSlots = pLimit(8);

/** LLM picks the feature's files from the cards (sharded under the input cap, merged by a final call). */
export async function searchIndex(llm: Llm, cards: Card[], feature: string, o: { charsPerCall?: number } = {}): Promise<{ files: { file: string; why: string }[]; interpretation?: string }> {
  const per = o.charsPerCall ?? 80_000;
  const shards: string[][] = [[]];
  let size = 0;
  for (const c of cards) {
    const l = line(c);
    if (size + l.length > per && shards.at(-1)!.length) {
      shards.push([]);
      size = 0;
    }
    shards.at(-1)!.push(l);
    size += l.length;
  }
  const ask = (lines: string[], note = '') => searchSlots(() => llm.json<{ files: { file: string; why: string }[]; interpretation?: string }>('search', SEARCH_SYSTEM, `Feature the user asked to test: "${feature}"${note}\n\nINDEX CARDS:\n${lines.join('\n')}`));
  if (shards.length === 1) return ask(shards[0]);
  const picks = await Promise.all(shards.map((s, i) => ask(s, `\n(Shard ${i + 1} of ${shards.length}: pick from THESE cards only; other shards are searched separately.)`)));
  const chosen = new Set(picks.flatMap((p) => p.files.map((f) => f.file)));
  return ask(cards.filter((c) => chosen.has(c.file)).map(line), '\n(These are the candidates picked from all shards: keep the ones that really belong, drop the rest.)');
}

/** Picked files as search hits, so the slice reads them exactly like grep results. */
export function asHits(roots: string[], files: string[]): Hit[] {
  return files.flatMap((rel) => {
    const root = roots.find((r) => existsSync(join(r, rel)));
    return root ? [{ root, file: join(root, rel), rel, score: 100, lines: [] }] : [];
  });
}

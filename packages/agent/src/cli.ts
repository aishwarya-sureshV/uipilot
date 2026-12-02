#!/usr/bin/env node
// omniqa-agent slice "<feature>" --lane lanes/<app> [--probe] [--fresh]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Driver } from '@omniqa/driver-utils';
import { Llm, tokenReport, type LlmConfig } from './llm.ts';
import { buildId, probe } from './probe.ts';
import { lint, type Journey } from './dsl.ts';
import { execute, TokenSniffer } from './exec.ts';
import { runAgent, runMany } from './agent.ts';
import { buildSlice, type Slice } from './slice.ts';

export type LaneConfig = {
  sources: string[]; // frontend + services roots, relative to the lane
  llm: LlmConfig;
  baseUrl: string;
  /** How the agent finds a feature's code: 'llm' (default: LLM-built index + LLM search) or 'grep'. */
  discovery?: 'agent' | 'llm' | 'grep';
  /** Cheap authenticated call that refreshes the session, e.g. "GET /session/isvalid". Called every 60s while a tab is held. */
  keepAlive?: string;
  /** A logged-in page (the lane owns auth). Needed for probing only. */
  openApp?: (account?: string) => Promise<{ page: import('playwright').Page; ui: import('@omniqa/sdk').InteractionService; relogin?: () => Promise<void>; vision?: import('@omniqa/sdk').Vision }>;
  /** Persona keys of the accounts available (each gets its own held browser = one parallel worker). Default: the one in .env. */
  accounts?: string[];
  /** Driver regression check run after the agent learns a fix, e.g. "bench.ts" (node, cwd = lane). */
  bench?: string;
};

const { values, positionals } = parseArgs({ allowPositionals: true, options: { lane: { type: 'string' }, probe: { type: 'boolean' }, fresh: { type: 'boolean' }, from: { type: 'string' }, resume: { type: 'string' } } });
const [cmd, arg] = positionals;
if (!values.lane || !cmd || (['slice', 'run'].includes(cmd) && !arg)) {
  console.error('usage: omniqa-agent "<feature>" --lane <lane>                 feature name → green journey\n       omniqa-agent slice "<feature>" --lane <lane> [--probe] [--fresh]\n       omniqa-agent run <journey.json> --lane <lane> [--resume <dir>]');
  process.exit(2);
}
if (!['slice', 'run'].includes(cmd) && positionals.length > 1) {
  const t0 = Date.now();
  const reps = await runMany(positionals, resolve(values.lane));
  console.log(`\n${positionals.length} features in ${Math.round((Date.now() - t0) / 1000)}s:`);
  for (const r of reps) console.log(`  ${r.status === 'green' ? 'GREEN' : r.status === 'app-bug' ? 'APP BUG' : 'RED'}  ${r.feature}: ${r.heals.length} heal(s), ${r.learned.filter((l) => l.ok).length} learned fix(es), ${r.llm.length} LLM call(s)${r.stoppedBecause ? ` — ${r.stoppedBecause}` : ''}`);
  process.exit(reps.every((r) => r.status === 'green') ? 0 : 1);
}
if (!['slice', 'run'].includes(cmd)) {
  const t0 = Date.now();
  const rep = await runAgent(cmd, resolve(values.lane));
  const llmMs = rep.llm.reduce((a, c) => a + c.ms, 0);
  console.log(`\n${rep.status === 'green' ? 'GREEN' : rep.status === 'app-bug' ? 'APP BUG (confirmed)' : 'RED'}: "${rep.feature}" in ${Math.round((Date.now() - t0) / 1000)}s — ${rep.llm.length} LLM call(s) (${Math.round(llmMs / 1000)}s), ${rep.heals.length} heal(s)`);
  console.log(`timings ${JSON.stringify(rep.timings)}`);
  console.log(`tokens per call type:\n${tokenReport(rep.llm)}`);
  for (const h of rep.heals) console.log(`  healed step ${h.at}: ${h.reason}`);
  for (const l of rep.learned) console.log(`  learned driver fix @${l.at}: ${l.ok ? `${l.signature} (${l.attempts} attempt(s), ${Math.round(l.ms / 1000)}s)` : `none after ${l.attempts} attempt(s)`}${l.vision ? ' → step passed via vision fallback' : ''}`);
  if (rep.stoppedBecause) console.log(`stopped: ${rep.stoppedBecause}${rep.bundle ? `\nevidence: ${rep.bundle}` : ''}`);
  console.log(`journey: ${rep.journey}${rep.featureFile ? `\nfeature: ${rep.featureFile}` : ''}`);
  process.exit(rep.status === 'green' ? 0 : 1);
}
const journey: Journey | undefined = cmd === 'run' ? JSON.parse(readFileSync(resolve(arg), 'utf8')) : undefined;
const feature = journey?.feature ?? arg;
const lane = resolve(values.lane);
const cfg: LaneConfig = (await import(join(lane, 'agent.config.ts'))).default;
const state = join(lane, '.omniqa', 'agent');
mkdirSync(state, { recursive: true });
const llm = new Llm(cfg.llm, join(state, 'llm.ndjson'));
const roots = cfg.sources.map((s) => (isAbsolute(s) ? s : resolve(lane, s)));

const t0 = Date.now();
// A journey is replayed against the slice it was planned on (LLM discovery is not deterministic, so a fresh build may name screens differently).
const based = (journey as { basedOn?: string } | undefined)?.basedOn;
const basedPath = based ? join(state, 'slices', based) : '';
const { slice, cached, path } = basedPath && existsSync(basedPath) ? { slice: JSON.parse(readFileSync(basedPath, 'utf8')) as Slice, cached: true, path: basedPath } : await buildSlice(feature, roots, llm, state, { fresh: values.fresh });
console.log(`slice ${cached ? '(cached)' : ''} ${Date.now() - t0}ms → ${path}`);
if (journey) console.log(`journey "${journey.title}": ${journey.steps.length} steps + ${journey.cleanup?.length ?? 0} cleanup`);
for (const c of llm.calls) console.log(`  llm ${c.purpose}: ${c.ms}ms, in ${c.inTokens ?? '?'} / out ${c.outTokens ?? '?'} tokens`);
console.log(`entity: ${JSON.stringify(slice.entity)}   home: "${slice.home}"`);
for (const s of slice.screens) console.log(`  screen ${s.id}${s.related ? ' (related: ' + s.related + ')' : ''}: "${s.title}" reach ${JSON.stringify(s.reach)}, ${s.controls.length} controls, apis ${JSON.stringify(s.apis)}${s.emptyText ? `, empty "${s.emptyText}"` : ''}`);
for (const e of slice.endpoints) console.log(`  ${e.method} ${e.path}: ${e.purpose}; required [${e.body.filter((b) => b.required).map((b) => b.name)}]; validations ${JSON.stringify(e.validations)}`);
for (const n of slice.notes) console.log(`  note: ${n}`);
console.log(`  sources: ${slice.sources.join(', ')}`);

if (journey) {
  const snaps = await probe(slice, undefined as never, undefined as never, state, await buildId(cfg.baseUrl), undefined, undefined, { cachedOnly: true });
  const issues = lint(journey, slice, snaps.filter((p) => p.ok).map((p) => p.aria!));
  for (const x of issues) console.log(`  lint ${x.level} step ${x.step}: ${x.message}`);
  if (issues.some((x) => x.level === 'error')) process.exit(1);
  if (!cfg.openApp) throw new Error('lane has no openApp()');
  const { page, ui, relogin } = await cfg.openApp();
  const d = new Driver(page, { ui, findingsDir: join(lane, 'findings') });
  const sniff = new TokenSniffer(page);
  const artifacts = join(lane, 'artifacts', `journey-${Date.now()}`);
  const ctx = { d, page, slice, artifacts, reset: relogin, log: (l: string) => console.log('  ' + l) };
  // --resume <artifacts dir of a red run>: same held page, same variables (ns, seeded ids), start at the red step.
  const saved = values.resume ? JSON.parse(readFileSync(join(resolve(values.resume), 'state.json'), 'utf8')) : undefined;
  const r = await execute(journey, ctx, sniff, { from: saved?.failedAt ?? (values.from ? Number(values.from) : 0), vars: saved?.vars });
  if (r.failedAt !== undefined) {
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, 'state.json'), JSON.stringify({ failedAt: r.failedAt, vars: r.vars }));
  }
  const green = r.failedAt === undefined;
  console.log(`journey ${green ? 'GREEN' : `RED at step ${r.failedAt} [${r.results.at(-1)!.verdict}] → ${r.results.at(-1)!.bundle}\n  resume: --resume ${artifacts}`} in ${r.ms}ms (ns ${r.vars.ns}, ran ${r.results.length} steps)`);
  if (green && journey.cleanup?.length) {
    const c = await execute(journey, ctx, sniff, { steps: journey.cleanup, vars: r.vars });
    console.log(`cleanup ${c.failedAt === undefined ? 'done' : 'FAILED'} in ${c.ms}ms`);
  }
  const absorbed = d.findings.reduce<Record<string, number>>((m, f) => ((m[`${f.sig} (${f.fixedBy})`] = (m[`${f.sig} (${f.fixedBy})`] ?? 0) + 1), m), {});
  console.log('driver signatures:', JSON.stringify(absorbed));
  process.exit(green ? 0 : 1);
}

if (values.probe) {
  if (!cfg.openApp) throw new Error('lane has no openApp(): cannot probe');
  const { page, ui, relogin } = await cfg.openApp();
  const d = new Driver(page, { ui });
  const p0 = Date.now();
  const res = await probe(slice, d, page, state, await buildId(cfg.baseUrl), ui, relogin);
  console.log(`probe ${Date.now() - p0}ms`);
  for (const r of res) console.log(`  ${r.ok ? '✔' : '✘'} ${r.id} ${r.cached ? '(cached)' : `${r.ms}ms`} ${r.ok ? `${r.aria!.split('\n').length} snapshot lines` : r.error}`);
}
process.exit(0);

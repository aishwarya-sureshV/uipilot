import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { After, Before, BeforeAll, defineStep, setDefaultTimeout } from '@cucumber/cucumber';
import { Driver } from '@omniqa/driver-utils';
import type { LaneConfig } from './cli.ts';
import type { Step } from './dsl.ts';
import { runStep, TokenSniffer, type ExecCtx } from './exec.ts';
import { fromGherkin } from './gherkin.ts';
import type { Slice } from './slice.ts';
import { resolve } from 'node:path';

// The generic step library for emitted journeys: one pattern, "<verb> <json>", for every feature
// of every app. A lane's support file calls registerJourneySteps(laneDir); nothing else is written by hand.

const TARGET_ONLY = new Set(['tap', 'see', 'gone']);

export function registerJourneySteps(laneDir: string) {
  setDefaultTimeout(120_000);
  let ctx: ExecCtx & { sniff: TokenSniffer };
  let vars: Record<string, unknown> = {};

  // Deterministic: no slice, no LLM at test time. Each feature carries its own frozen screen map
  // (features/<name>.screens.json, written by the emitter), so a committed feature runs the same in CI.
  BeforeAll({ timeout: 300_000 }, async () => {
    const cfg: LaneConfig = (await import(join(laneDir, 'agent.config.ts'))).default;
    const { page, ui, relogin } = await cfg.openApp!();
    ctx = { d: new Driver(page, { ui, findingsDir: join(laneDir, 'findings') }), page, slice: { home: 'Home', screens: [] } as unknown as Slice, artifacts: join(laneDir, 'artifacts', `cucumber-${Date.now()}`), reset: relogin, sniff: new TokenSniffer(page) };
    ctx.sniff.keepAlive(cfg.keepAlive);
  });

  Before(function ({ gherkinDocument }) {
    const uri = (gherkinDocument as { uri?: string }).uri ?? '';
    const map = resolve(laneDir, uri.replace(/\.feature$/, '.screens.json'));
    if (existsSync(map)) ctx.slice = JSON.parse(readFileSync(map, 'utf8')) as Slice;
  });

  // One step definition for every sentence of every emitted feature (readable Gherkin, or the older "<verb> <json>" lines).
  // cucumber requires a step function to declare exactly (captures + 1 if the step has a doc string)
  // parameters. So: one definition for sentences that carry a doc string (they end in "with:"), one for
  // everything else, with patterns that cannot both match.
  const run = async (sentence: string, doc?: string) => {
    if (!vars.ns) vars = { ns: `qa${Date.now().toString(36).slice(-5)}` };
    const old = /^(open|tap|fill|select|see|gone|text|press|page|api) ([\[{"].*)$/.exec(sentence);
    const step = old
      ? ((TARGET_ONLY.has(old[1]) ? { do: old[1], target: JSON.parse(old[2]) } : { do: old[1], ...JSON.parse(old[2]) }) as Step)
      : fromGherkin(sentence, doc);
    const start = Date.now();
    try {
      await runStep(step, ctx, ctx.sniff, vars);
    } catch (e) {
      const b = await ctx.d.bundle(ctx.artifacts, `${step.do}-${start}`, e, start - 10_000);
      throw new Error(`${(e as Error).message}\n  bundle: ${b.json}`);
    }
  };
  defineStep(/^(.+ with:)$/, async function (sentence: string, doc: string) {
    await run(sentence, doc);
  });
  defineStep(/^(?!.* with:$)(.+)$/, async function (sentence: string) {
    await run(sentence);
  });

  After(() => {
    vars = {};
  });
}

#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { readRun, startRun, waitForVerdict, type RunInfo, type Verdict } from '../runner.ts';
import { writeReport } from '../report.ts';

const USAGE = `omniqa run    [--lane DIR] [--tags EXPR] [--wait MS]   start a detached run (optionally wait for its verdict)
omniqa wait   RUN_ID [--lane DIR] [--timeout MS]        bounded wait for a run's verdict
omniqa report RUN_ID [--lane DIR]                       (re)write summary.json/md for a run`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { lane: { type: 'string', default: '.' }, tags: { type: 'string' }, wait: { type: 'string' }, timeout: { type: 'string', default: '600000' } },
});
const [cmd, runId] = positionals;

function print(v: Verdict) {
  console.log(`verdict: ${v.status.toUpperCase()}  (${v.dir})`);
  for (const j of v.summary?.journeys ?? []) {
    console.log(`  ${j.status === 'passed' ? '✓' : '✗'} ${j.name}${j.failingStep ? `  — at "${j.failingStep}"` : ''}`);
    if (j.error) console.log(j.error.split('\n').map((l) => '      ' + l).join('\n'));
    if (j.screenshot) console.log(`      screenshot: ${j.screenshot}`);
  }
  if (v.logTail) console.log(`--- log tail ---\n${v.logTail}`);
  process.exitCode = v.status === 'passed' ? 0 : 1;
}

const ms = (s: string) => {
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`expected milliseconds, got "${s}"`);
  return n;
};

if (cmd === 'run') {
  const run: RunInfo = startRun({ lane: values.lane!, tags: values.tags });
  console.log(`started run ${run.runId} (pid ${run.pid})\n  log:      ${run.logPath}\n  progress: ${join(run.dir, 'progress.ndjson')}`);
  if (values.wait) print(await waitForVerdict(run, { timeoutMs: ms(values.wait) }));
} else if (cmd === 'wait' && runId) {
  print(await waitForVerdict(readRun(values.lane!, runId), { timeoutMs: ms(values.timeout!) }));
} else if (cmd === 'report' && runId) {
  const s = writeReport(readRun(values.lane!, runId).messagesPath);
  console.log(`${s.passed} passed, ${s.failed} failed → summary.md written`);
} else {
  console.log(USAGE);
  process.exitCode = cmd ? 2 : 0;
}

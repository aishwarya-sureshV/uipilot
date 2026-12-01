import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 80);

export type Journey = {
  name: string;
  uri: string;
  status: 'passed' | 'failed' | 'skipped' | 'undefined' | 'pending' | 'ambiguous' | 'unknown';
  durationMs: number;
  failingStep?: string;
  error?: string;
  screenshot?: string;
};
export type Summary = { success: boolean; finished: boolean; journeys: Journey[]; passed: number; failed: number };

const RANK = ['passed', 'skipped', 'pending', 'undefined', 'ambiguous', 'failed'];
const ms = (d?: { seconds: number; nanos: number }) => (d ? d.seconds * 1000 + Math.round(d.nanos / 1e6) : 0);

/** Fold cucumber's message stream into per-journey verdicts. The message file is the single source of truth. */
export function summarize(messagesPath: string): Summary {
  const lines = existsSync(messagesPath) ? readFileSync(messagesPath, 'utf8').split('\n').filter(Boolean) : [];
  const pickles = new Map<string, { name: string; uri: string; steps: Map<string, string> }>();
  const testCases = new Map<string, { pickleId: string; steps: Map<string, { pickleStepId?: string; hookId?: string }> }>();
  const started = new Map<string, string>(); // testCaseStartedId -> testCaseId
  const out = new Map<string, Journey>(); // by testCaseStartedId
  let success = false, finished = false;

  for (const line of lines) {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      continue; // a partially-written last line while the run is live
    }
    if (m.pickle) pickles.set(m.pickle.id, { name: m.pickle.name, uri: m.pickle.uri, steps: new Map(m.pickle.steps.map((s: any) => [s.id, s.text])) });
    else if (m.testCase) testCases.set(m.testCase.id, { pickleId: m.testCase.pickleId, steps: new Map(m.testCase.testSteps.map((s: any) => [s.id, s])) });
    else if (m.testCaseStarted) {
      started.set(m.testCaseStarted.id, m.testCaseStarted.testCaseId);
      const tc = testCases.get(m.testCaseStarted.testCaseId)!;
      const p = pickles.get(tc.pickleId)!;
      out.set(m.testCaseStarted.id, { name: p.name, uri: p.uri, status: 'passed', durationMs: 0 });
    } else if (m.testStepFinished) {
      const { testCaseStartedId, testStepId, testStepResult: r } = m.testStepFinished;
      const j = out.get(testCaseStartedId);
      if (!j) continue;
      j.durationMs += ms(r.duration);
      const status = String(r.status).toLowerCase() as Journey['status'];
      if (RANK.indexOf(status) > RANK.indexOf(j.status)) {
        j.status = status;
        if (status === 'failed') {
          const tc = testCases.get(started.get(testCaseStartedId)!)!;
          const step = tc.steps.get(testStepId);
          const p = pickles.get(tc.pickleId)!;
          j.failingStep = step?.pickleStepId ? p.steps.get(step.pickleStepId) : `(hook ${step?.hookId ?? '?'})`;
          j.error = String(r.message ?? r.exception?.message ?? '').split('\n').slice(0, 6).join('\n');
        }
      }
    } else if (m.testRunFinished) {
      finished = true;
      success = !!m.testRunFinished.success;
    }
  }

  const dir = dirname(messagesPath);
  const journeys = [...out.values()];
  for (const j of journeys) {
    const png = join(dir, `${slug(j.name)}.png`);
    if (j.status === 'failed' && existsSync(png)) j.screenshot = png;
  }
  return { success, finished, journeys, passed: journeys.filter((j) => j.status === 'passed').length, failed: journeys.filter((j) => j.status === 'failed').length };
}

/** Write summary.json + summary.md next to the messages file. */
export function writeReport(messagesPath: string): Summary {
  const s = summarize(messagesPath);
  const dir = dirname(messagesPath);
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(s, null, 2));
  const md = [
    `# OmniQA run — ${s.finished ? (s.success ? 'PASSED' : 'FAILED') : 'INCOMPLETE'}`,
    '',
    `${s.passed} passed · ${s.failed} failed · ${s.journeys.length} journeys`,
    '',
    '| Journey | Status | Time | Failing step |',
    '|---|---|---|---|',
    ...s.journeys.map((j) => `| ${j.name} | ${j.status} | ${(j.durationMs / 1000).toFixed(1)}s | ${j.failingStep ?? ''} |`),
    ...s.journeys
      .filter((j) => j.status === 'failed')
      .flatMap((j) => ['', `## ✗ ${j.name}`, '', `Step: \`${j.failingStep}\``, '', '```', j.error ?? '', '```', j.screenshot ? `\n![screenshot](${j.screenshot})` : '']),
  ].join('\n');
  writeFileSync(join(dir, 'summary.md'), md + '\n');
  return s;
}

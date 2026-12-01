import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { writeReport, type Summary } from './report.ts';

export type RunInfo = { runId: string; pid: number; lane: string; dir: string; logPath: string; messagesPath: string; startedAt: string; args: string[] };
export type Verdict = { runId: string; status: 'passed' | 'failed' | 'timeout' | 'crashed'; summary?: Summary; logTail?: string; dir: string };

const exited = new Set<number>(); // pids of children we spawned that have exited (zombies still answer kill 0)

const runDir = (lane: string, runId: string) => resolve(lane, process.env.OMNIQA_ARTIFACTS_DIR || 'artifacts', runId);

/** Launch cucumber for a lane as a detached background process. Returns immediately. */
export function startRun(opts: { lane: string; tags?: string; args?: string[]; env?: Record<string, string> }): RunInfo {
  const lane = resolve(opts.lane);
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = runDir(lane, runId);
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, 'run.log');
  const fd = openSync(logPath, 'a');
  const bin = join(dirname(createRequire(join(lane, 'package.json')).resolve('@cucumber/cucumber/package.json')), 'bin', 'cucumber.js');
  const args = [...(opts.tags ? ['--tags', opts.tags] : []), ...(opts.args ?? [])];
  const child = spawn(process.execPath, [bin, ...args], {
    cwd: lane,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, ...opts.env, OMNIQA_RUN_ID: runId, FORCE_COLOR: '0' },
  });
  child.on('exit', () => exited.add(child.pid!));
  child.unref();
  const info: RunInfo = { runId, pid: child.pid!, lane, dir, logPath, messagesPath: join(dir, 'messages.ndjson'), startedAt: new Date().toISOString(), args };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(info, null, 2));
  return info;
}

export function readRun(lane: string, runId: string): RunInfo {
  return JSON.parse(readFileSync(join(runDir(resolve(lane), runId), 'run.json'), 'utf8'));
}

const alive = (pid: number) => {
  if (exited.has(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const tail = (path: string, n = 40) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(-n).join('\n') : '');
const finished = (p: string) => existsSync(p) && readFileSync(p, 'utf8').includes('"testRunFinished"');

/**
 * Bounded verdict wait: poll the message stream until the run finishes, the process dies without
 * finishing (crashed), or the deadline passes (timeout — the run is left alive; caller decides).
 */
export async function waitForVerdict(run: RunInfo, opts: { timeoutMs: number; pollMs?: number }): Promise<Verdict> {
  const deadline = Date.now() + opts.timeoutMs;
  const verdict = (status: Verdict['status'], extra: Partial<Verdict> = {}): Verdict => ({ runId: run.runId, dir: run.dir, status, ...extra });
  for (;;) {
    if (finished(run.messagesPath)) {
      const summary = writeReport(run.messagesPath);
      return verdict(summary.success ? 'passed' : 'failed', { summary });
    }
    if (!alive(run.pid)) {
      if (finished(run.messagesPath)) continue; // exited right after the last write
      return verdict('crashed', { logTail: tail(run.logPath), summary: writeReport(run.messagesPath) });
    }
    if (Date.now() >= deadline) return verdict('timeout', { logTail: tail(run.logPath, 15), summary: writeReport(run.messagesPath) });
    await new Promise((r) => setTimeout(r, Math.min(opts.pollMs ?? 2_000, Math.max(0, deadline - Date.now()))));
  }
}

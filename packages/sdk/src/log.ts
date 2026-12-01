import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Two sinks, one call: `omniqa.log` for humans, `progress.ndjson` for machines.
 * Sync appends on purpose: a crashed run still leaves every line written before the crash.
 */
export class Logger {
  scenario = '';
  private human: string;
  private progress: string;

  readonly runId: string;
  readonly dir: string;

  constructor(runId: string, dir: string) {
    this.runId = runId;
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.human = join(dir, 'omniqa.log');
    this.progress = join(dir, 'progress.ndjson');
  }

  info(msg: string, data?: object) {
    const line = `${new Date().toISOString()} ${msg}${data ? ' ' + JSON.stringify(data) : ''}`;
    appendFileSync(this.human, line + '\n');
    if (process.env.OMNIQA_DEBUG) console.error(line);
  }

  record(entry: { call: string; target?: unknown; ms: number; ok: boolean; [k: string]: unknown }) {
    const ts = new Date().toISOString();
    appendFileSync(this.progress, JSON.stringify({ ts, runId: this.runId, scenario: this.scenario, ...entry }) + '\n');
    const { call, target, ms, ok, error } = entry;
    this.info(`${ok ? 'ok  ' : 'FAIL'} ${call}${target !== undefined ? ' ' + JSON.stringify(target) : ''} ${ms}ms${error ? ' — ' + error : ''}`);
  }

  /** Wrap any SDK call: times it, records it, rethrows on failure. */
  async timed<T>(call: string, target: unknown, fn: () => Promise<T>, extra?: () => object): Promise<T> {
    const t0 = performance.now();
    try {
      const out = await fn();
      this.record({ call, target, ms: Math.round(performance.now() - t0), ok: true, ...extra?.() });
      return out;
    } catch (e) {
      this.record({ call, target, ms: Math.round(performance.now() - t0), ok: false, error: String((e as Error).message ?? e).split('\n')[0], ...extra?.() });
      throw e;
    }
  }
}

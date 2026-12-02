import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

// One function the rest of the agent sees: complete(system, user) → text. Two adapters:
// the Claude Code CLI (here) and any OpenAI-compatible endpoint (other models, gateways).
// The model gets NO tools: every call is one self-contained question with everything it needs.

export type LlmConfig =
  | {
      provider: 'claude-cli';
      model: string;
      effort?: string;
      /** The binary: 'claude' here; any Claude-Code-like harness elsewhere (e.g. '<your-harness>'). */
      cli?: string;
      timeoutMs?: number;
      /** per-step override, keyed by purpose prefix: { slice: 'medium' } */
      effortFor?: Record<string, string>;
      /** Replace the default flags if the harness names them differently. Must keep it tool-less and session-less. */
      args?: (o: { model: string; effort: string; system: string; prompt: string; cwd: string }) => string[];
      /** How the prompt reaches the harness: on stdin (default) or inside args (then put o.prompt in args yourself). */
      promptVia?: 'stdin' | 'arg';
      /** Read the answer out of the harness's stdout, if it isn't Claude's {result, usage, stop_reason} JSON. */
      parse?: (stdout: string) => { text: string; inTokens?: number; outTokens?: number; truncated?: boolean };
    }
  | { provider: 'openai'; baseUrl: string; model: string; apiKeyEnv?: string; timeoutMs?: number };

export type LlmCall = { purpose: string; ms: number; inTokens?: number; outTokens?: number; ok: boolean; truncated?: boolean };

export class Llm {
  readonly calls: LlmCall[] = [];
  private cfg: LlmConfig;
  private logFile?: string;
  constructor(cfg: LlmConfig, logFile?: string) {
    this.cfg = cfg;
    this.logFile = logFile;
  }

  /** What identifies this model for cache keys: a different model may read the same code differently. */
  get id() {
    const { provider, model } = this.cfg;
    return { provider, model, effort: 'effort' in this.cfg ? this.cfg.effort : undefined, effortFor: 'effortFor' in this.cfg ? this.cfg.effortFor : undefined };
  }

  async complete(purpose: string, system: string, user: string): Promise<string> {
    const t0 = Date.now();
    try {
      const c = this.cfg;
      const effort = c.provider === 'claude-cli' ? (c.effortFor?.[purpose.split(':')[0]] ?? c.effort ?? 'high') : undefined;
      const call = (cfg: typeof c, u: string) => (cfg.provider === 'claude-cli' ? waitOutLimit(() => cli(cfg, system, u)) : openai(cfg, system, u));
      const lower = { max: 'xhigh', xhigh: 'high', high: 'medium', medium: 'low', low: 'low' }[effort ?? 'high'] ?? 'medium';
      // A timed-out call (long reasoning over a big prompt) gets one more go, one effort level lower.
      let r = await call(c.provider === 'claude-cli' ? { ...c, effort } : c, user).catch((e: Error) => {
        if (!/timed out|TimeoutError|aborted due to timeout/.test(e.message + e.name)) throw e;
        this.note({ purpose, ms: Date.now() - t0, ok: false });
        return call(c.provider === 'claude-cli' ? { ...c, effort: lower } : c, user);
      });
      // Output cap hit (reasoning counts toward it on some models): ask again, compact, one level lower.
      if (r.truncated) {
        this.note({ purpose, ms: Date.now() - t0, inTokens: r.inTokens, outTokens: r.outTokens, ok: false, truncated: true });
        const again = `${user}\n\nYour previous answer hit the output limit and was cut off. Answer again, COMPACT: no commentary, only the required JSON.`;
        r = await call(c.provider === 'claude-cli' ? { ...c, effort: lower } : c, again);
      }
      this.note({ purpose, ms: Date.now() - t0, inTokens: r.inTokens, outTokens: r.outTokens, ok: true });
      return r.text;
    } catch (e) {
      this.note({ purpose, ms: Date.now() - t0, ok: false });
      throw e;
    }
  }

  /** An agentic read-only session over source dirs (Read/Grep/Glob, like a person asking Claude Code): JSON out. */
  async agentJson<T>(purpose: string, system: string, user: string, dirs: string[], timeoutMs = 30 * 60_000): Promise<T> {
    const c = this.cfg;
    if (c.provider !== 'claude-cli') throw new Error('llm: agentic discovery needs the claude-cli provider; use discovery "llm" or "grep"');
    const t0 = Date.now();
    const effort = c.effortFor?.[purpose.split(':')[0]] ?? c.effort ?? 'high';
    const run = (u: string) => waitOutLimit(() => cli({ ...c, effort }, system, u, { tools: 'Read,Grep,Glob', dirs, timeoutMs }));
    let r: Reply;
    try {
      r = await run(user);
    } catch (e) {
      this.note({ purpose, ms: Date.now() - t0, ok: false });
      throw e;
    }
    this.note({ purpose, ms: Date.now() - t0, inTokens: r.inTokens, outTokens: r.outTokens, ok: true });
    try {
      return extractJson<T>(r.text);
    } catch (e) {
      return this.json<T>(`${purpose}:repair`, system, `Turn this answer into ONLY the JSON object (${(e as Error).message}):\n\n${r.text}`);
    }
  }

  /** JSON out. One repair round if the reply doesn't parse — weak models mostly get it on the retry. */
  async json<T>(purpose: string, system: string, user: string): Promise<T> {
    const text = await this.complete(purpose, system, user);
    try {
      return extractJson<T>(text);
    } catch (e) {
      const again = await this.complete(`${purpose}:repair`, system, `${user}\n\nYour previous reply was not valid JSON (${(e as Error).message}). Reply with ONLY the JSON object, nothing else.`);
      return extractJson<T>(again);
    }
  }

  private note(c: LlmCall) {
    this.calls.push(c);
    if (this.logFile) appendFileSync(this.logFile, JSON.stringify({ ts: new Date().toISOString(), call: 'llm', ...c }) + '\n');
  }
}

/** First balanced {...} in the reply (models wrap JSON in prose or ``` fences). */
export function extractJson<T>(text: string): T {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('no JSON object in reply');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error('unterminated JSON object');
}

/** ms to wait for "You've hit your session limit · resets 6:40am"-style errors; undefined if not a limit. */
export function limitWaitMs(msg: string, now = new Date()): number | undefined {
  if (!/hit your (session|usage|weekly)? ?limit|usage limit reached/i.test(msg)) return undefined;
  const m = /resets\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(msg);
  if (!m) return 15 * 60_000; // limit with no readable reset time: try again in 15 min
  let h = Number(m[1]) % 12;
  if (m[3]?.toLowerCase() === 'pm' || (!m[3] && Number(m[1]) >= 12)) h += 12;
  if (!m[3] && Number(m[1]) === 12) h = 12;
  const t = new Date(now);
  t.setHours(h, Number(m[2] ?? 0), 0, 0);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
  return t.getTime() - now.getTime() + 60_000; // a minute past reset
}

/** Session limit: sleep until it resets, then try again (no cap; an unattended run must not die on it). */
async function waitOutLimit(f: () => Promise<Reply>): Promise<Reply> {
  for (;;) {
    try {
      return await f();
    } catch (e) {
      const ms = limitWaitMs((e as Error).message);
      if (ms === undefined) throw e;
      console.error(`llm: session limit; waiting ${Math.round(ms / 60_000)} min until reset (${new Date(Date.now() + ms).toLocaleTimeString()})`);
      await new Promise((r) => setTimeout(r, ms));
    }
  }
}

type Reply = { text: string; inTokens?: number; outTokens?: number; truncated?: boolean };

type Tools = { tools: string; dirs: string[]; timeoutMs: number };
function cli(c: Extract<LlmConfig, { provider: 'claude-cli' }>, system: string, user: string, t?: Tools): Promise<Reply> {
  const cwd = t?.dirs[0] ?? tmpdir();
  if (c.promptVia === 'arg' && Buffer.byteLength(system + user) > 120_000) throw new Error(`llm: prompt is ${Math.round(Buffer.byteLength(system + user) / 1024)} KB, over the ~128 KB single-argument limit of Linux; use a stdin or endpoint provider for this harness`);
  const args = c.args ? c.args({ model: c.model, effort: c.effort ?? 'high', system, prompt: user, cwd }) : ['-p', '--model', c.model, '--effort', c.effort ?? 'high', '--output-format', 'json', '--tools', t?.tools ?? '', ...(t ? ['--allowedTools', t.tools, ...t.dirs.slice(1).flatMap((d) => ['--add-dir', d])] : []), '--no-session-persistence', '--setting-sources', '', '--system-prompt', system];
  if (t && c.args) throw new Error('llm: agentic discovery needs the default claude CLI flags (a custom args harness has no tool flags)');
  return new Promise((ok, fail) => {
    // cwd outside any project: the CLI must not pick up project context (CLAUDE.md, hooks).
    const child = spawn(c.cli ?? 'claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), t?.timeoutMs ?? c.timeoutMs ?? 300_000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => fail(new Error(`llm: could not run claude CLI: ${e.message}`)));
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      if (sig === 'SIGKILL') return fail(new Error(`llm: ${c.model} timed out`));
      if (c.parse) {
        try {
          return ok(c.parse(out));
        } catch (e) {
          return fail(new Error(`llm: could not read ${c.cli}'s output (${(e as Error).message}): ${(err || out).slice(0, 300)}`));
        }
      }
      try {
        const r = JSON.parse(out);
        if (r.is_error) return fail(new Error(`llm: ${String(r.result).slice(0, 300)}`));
        ok({ truncated: r.stop_reason === 'max_tokens', text: String(r.result ?? ''), inTokens: (r.usage?.input_tokens ?? 0) + (r.usage?.cache_read_input_tokens ?? 0) + (r.usage?.cache_creation_input_tokens ?? 0), outTokens: r.usage?.output_tokens });
      } catch {
        fail(new Error(`llm: claude exited ${code}: ${(err || out).slice(0, 300)}`));
      }
    });
    child.stdin.end(c.promptVia === 'arg' ? '' : user);
  });
}

async function openai(c: Extract<LlmConfig, { provider: 'openai' }>, system: string, user: string): Promise<Reply> {
  const key = process.env[c.apiKeyEnv ?? 'OMNIQA_LLM_API_KEY'];
  const res = await fetch(`${c.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: c.model, temperature: 0, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    signal: AbortSignal.timeout(c.timeoutMs ?? 300_000),
  });
  if (!res.ok) throw new Error(`llm: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  return { text: j.choices?.[0]?.message?.content ?? '', inTokens: j.usage?.prompt_tokens, outTokens: j.usage?.completion_tokens, truncated: j.choices?.[0]?.finish_reason === 'length' };
}

/** Per call type: max/avg input and output tokens. For checking a run against a model's limits. */
export function tokenReport(calls: LlmCall[]): string {
  const by = new Map<string, LlmCall[]>();
  for (const c of calls) by.set(c.purpose.split(':')[0], [...(by.get(c.purpose.split(':')[0]) ?? []), c]);
  const rows = [...by].map(([p, cs]) => {
    const i = cs.map((c) => c.inTokens ?? 0), o = cs.map((c) => c.outTokens ?? 0);
    return `${p.padEnd(7)} ×${String(cs.length).padEnd(3)} in max ${Math.max(...i)} avg ${Math.round(i.reduce((a, b) => a + b, 0) / i.length)} | out max ${Math.max(...o)}${cs.some((c) => c.truncated) ? ' | hit the output cap' : ''}`;
  });
  return rows.join('\n');
}

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Health = 'healthy' | 'suspect' | 'invalid';

export type Entry = {
  persona: string;
  contextId: string | null; // live context in the process that wrote it; meaningless across processes
  storageStatePath: string;
  sha256: string;
  loggedInAt: string;
  lastValidatedAt: string;
  health: Health;
  baseUrl: string;
};

type Registry = { version: 1; sessions: Record<string, Entry> };

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Write-then-rename: a crash mid-write leaves the old file intact, never half a JSON document. */
function writeAtomic(path: string, data: string) {
  writeFileSync(path + '.tmp', data);
  renameSync(path + '.tmp', path);
}

/**
 * JSON-backed session-login registry + one Playwright storageState file per persona.
 * ponytail: single-writer (one cucumber worker). Add a lockfile before enabling --parallel.
 */
export class Bank {
  private dir: string;
  private registryPath: string;
  private onDiscard: (persona: string, reason: string) => void;

  constructor(stateDir: string, onDiscard: (persona: string, reason: string) => void) {
    this.dir = join(stateDir, 'bank');
    this.registryPath = join(stateDir, 'registry.json');
    this.onDiscard = onDiscard;
    mkdirSync(this.dir, { recursive: true });
  }

  private read(): Registry {
    if (!existsSync(this.registryPath)) return { version: 1, sessions: {} };
    try {
      const r = JSON.parse(readFileSync(this.registryPath, 'utf8'));
      if (r?.version === 1 && r.sessions && typeof r.sessions === 'object') return r;
      throw new Error('unknown registry shape');
    } catch (e) {
      this.onDiscard('*', `registry unreadable (${(e as Error).message}); starting empty`);
      rmSync(this.registryPath, { force: true });
      return { version: 1, sessions: {} };
    }
  }

  private write(r: Registry) {
    writeAtomic(this.registryPath, JSON.stringify(r, null, 2));
  }

  /** The banked entry, only if every integrity check passes. Anything off → discarded, never trusted. */
  get(persona: string, want: { baseUrl: string; maxAgeMs: number }): Entry | undefined {
    const e = this.read().sessions[persona];
    if (!e) return undefined;
    const reason = this.verify(e, want);
    if (reason) {
      this.discard(persona, reason);
      return undefined;
    }
    return e;
  }

  /** Returns why an entry can't be trusted, or undefined if it can. */
  private verify(e: Entry, want: { baseUrl: string; maxAgeMs: number }): string | undefined {
    if (typeof e.storageStatePath !== 'string' || typeof e.sha256 !== 'string' || typeof e.loggedInAt !== 'string') return 'entry schema invalid';
    if (e.baseUrl !== want.baseUrl) return `banked for ${e.baseUrl}, now targeting ${want.baseUrl}`;
    const age = Date.now() - Date.parse(e.loggedInAt);
    if (!Number.isFinite(age) || age > want.maxAgeMs) return `older than OMNIQA_SESSION_MAX_AGE_MS (${Math.round(age / 60000)} min)`;
    if (!existsSync(e.storageStatePath)) return 'storage state file missing';
    const raw = readFileSync(e.storageStatePath, 'utf8');
    if (sha(raw) !== e.sha256) return 'storage state checksum mismatch (file edited or truncated)';
    try {
      const s = JSON.parse(raw);
      if (!Array.isArray(s.cookies) || !Array.isArray(s.origins)) return 'storage state is not a Playwright storageState';
    } catch {
      return 'storage state is not valid JSON';
    }
    // Integrity first, health last: report the most fundamental reason an entry can't be trusted.
    if (e.health === 'invalid') return 'entry marked invalid';
    return undefined;
  }

  put(persona: string, state: object, meta: { contextId: string; baseUrl: string; loggedInAt?: string }): Entry {
    const path = join(this.dir, `${persona}.json`);
    const raw = JSON.stringify(state);
    writeAtomic(path, raw);
    const now = new Date().toISOString();
    const r = this.read();
    const entry: Entry = {
      persona,
      contextId: meta.contextId,
      storageStatePath: path,
      sha256: sha(raw),
      loggedInAt: meta.loggedInAt ?? now,
      lastValidatedAt: now,
      health: 'healthy',
      baseUrl: meta.baseUrl,
    };
    r.sessions[persona] = entry;
    this.write(r);
    return entry;
  }

  mark(persona: string, health: Health) {
    const r = this.read();
    const e = r.sessions[persona];
    if (!e) return;
    e.health = health;
    e.lastValidatedAt = new Date().toISOString();
    this.write(r);
  }

  discard(persona: string, reason: string) {
    const r = this.read();
    const e = r.sessions[persona];
    if (e?.storageStatePath) rmSync(e.storageStatePath, { force: true });
    delete r.sessions[persona];
    this.write(r);
    this.onDiscard(persona, reason);
  }

  pathFor(persona: string) {
    return this.read().sessions[persona]?.storageStatePath ?? join(this.dir, `${persona}.json`);
  }
}

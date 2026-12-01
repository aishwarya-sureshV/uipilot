import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { InteractionService } from '@omniqa/sdk';
import { DriverGap, locate, nodes, semState, tapAt, type Driver } from '@omniqa/driver-utils';
import type { Slice } from './slice.ts';

// ③ probe — no LLM. Walk to each sliced screen IN-APP (a reload would drop an in-memory token),
// using the "reach" labels the slice read from source, and keep one semantics snapshot per screen.
// Walking is also the check: a reach label that doesn't exist is a slice error, reported per screen.
// Cached per app build, so the same build is never probed twice.

export type Probe = { id: string; ok: boolean; error?: string; aria?: string; ms: number; cached?: boolean; /** API calls the app made while reaching this screen: ground truth for discovery */ apis?: string[] };

/** Flutter web always serves main.dart.js (or .wasm): its hash identifies the build. */
export async function buildId(baseUrl: string): Promise<string> {
  for (const f of ['main.dart.js', 'main.dart.wasm']) {
    const r = await fetch(new URL(f, baseUrl)).catch(() => undefined);
    if (r?.ok) return createHash('sha256').update(Buffer.from(await r.arrayBuffer())).digest('hex').slice(0, 12);
  }
  return 'unknown-build';
}

export async function goHome(d: Driver, page: Page, home: string, reset?: () => Promise<void>) {
  for (let i = 0; i < 3 && (await semState(page)).dialogs > 0; i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    // Still up: tap Flutter's ModalBarrier ("Dismiss"), the same node in every app. Non-dismissible dialogs stay — and fail the walk, loudly.
    const barrier = (await nodes(page.getByRole('button', { name: 'Dismiss', exact: true }))).filter((n) => n.tappable).sort((a, b) => b.rect[2] * b.rect[3] - a.rect[2] * a.rect[3])[0];
    if ((await semState(page)).dialogs > 0 && barrier) await tapAt(page, barrier);
  }
  // A dialog that ignores Escape and its barrier guards something (type-to-confirm, destructive).
  // Never guess a button there: reload and log in again, which is always safe.
  if ((await semState(page)).dialogs > 0 && reset) await reset();
  if ((await nodes(locate(page, home))).some((n) => n.inView && n.tappable)) await d.tap(home);
}

export async function probe(slice: Slice, d: Driver, page: Page, cacheDir: string, build: string, ui?: InteractionService, reset?: () => Promise<void>, opts: { cachedOnly?: boolean } = {}): Promise<Probe[]> {
  const dir = join(cacheDir, 'screens', build);
  mkdirSync(dir, { recursive: true });
  const out: Probe[] = [];
  for (const s of slice.screens) {
    const file = join(dir, `${s.id}.yaml`);
    const apiFile = file.replace(/\.yaml$/, '.apis.json');
    if (existsSync(file)) {
      out.push({ id: s.id, ok: true, aria: readFileSync(file, 'utf8'), ms: 0, cached: true, apis: existsSync(apiFile) ? JSON.parse(readFileSync(apiFile, 'utf8')) : [] });
      continue;
    }
    if (opts.cachedOnly) continue;
    const t0 = Date.now();
    const calls = new Set<string>();
    const onReq = (r: import('playwright').Request) => {
      if (r.resourceType() === 'fetch' || r.resourceType() === 'xhr') calls.add(`${r.method()} ${new URL(r.url()).pathname}`);
    };
    page.on('request', onReq);
    try {
      // Two tries: if an interrupt fires on arrival (session expired → relogin, a popup), the screen
      // we'd snapshot is not the screen we walked to. Walk again rather than cache the wrong thing.
      let aria = '';
      for (let attempt = 0; attempt < 2 && !aria; attempt++) {
      await goHome(d, page, slice.home, reset);
      for (const label of s.reach) {
        // Exploration only: a label repeated per row (e.g. "Update") means "any row will do" — take the first.
        await d.tap(label).catch((e) => {
          if (e instanceof DriverGap && e.signatures[0] === 'AMBIGUOUS') return d.tap({ role: 'button', name: label, nth: 0 });
          throw e;
        });
      }
      await page.waitForTimeout(1_700); // ghost linger: let the previous screen's inert copy leave the tree
      if (ui && (await ui.sweep()) > 0) continue;
      aria = await page.locator('flt-semantics-host').ariaSnapshot({ timeout: 5_000 });
      }
      if (!aria) throw new Error('an interrupt fired on arrival twice; not caching a snapshot of the wrong screen');
      writeFileSync(file, aria);
      writeFileSync(apiFile, JSON.stringify([...calls]));
      out.push({ id: s.id, ok: true, aria, ms: Date.now() - t0, apis: [...calls] });
    } catch (e) {
      out.push({ id: s.id, ok: false, error: String((e as Error).message).split('\n')[0], ms: Date.now() - t0, apis: [...calls] });
    } finally {
      page.off('request', onReq);
    }
  }
  return out;
}

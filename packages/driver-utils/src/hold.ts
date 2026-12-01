import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

// The held browser: Chromium runs as its OWN process (not a child of the agent), reached over CDP.
// If the agent crashes or exits, the browser and its tabs live on, and so does an in-memory token.
// The next agent process reconnects to the same tab: no new login, no captcha, same page state.

type HoldState = { pid: number; port: number; userDataDir: string };
const stateFile = (dir: string) => join(dir, 'browser.json');

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function read(dir: string): HoldState | undefined {
  try {
    const s = JSON.parse(readFileSync(stateFile(dir), 'utf8')) as HoldState;
    return alive(s.pid) ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Start a detached Chromium with a debugging port. Returns once the port is known. */
async function start(dir: string, headless: boolean): Promise<HoldState> {
  const userDataDir = join(dir, 'browser-profile');
  mkdirSync(userDataDir, { recursive: true });
  const portFile = join(userDataDir, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const args = ['--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check', ...(headless ? ['--headless=new'] : []), 'about:blank'];
  const child = spawn(chromium.executablePath(), args, { detached: true, stdio: 'ignore' });
  child.unref();
  const deadline = Date.now() + 20_000;
  while (!existsSync(portFile)) {
    if (Date.now() > deadline) throw new Error(`held browser did not start (no ${portFile} after 20s)`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
  const s = { pid: child.pid!, port, userDataDir };
  writeFileSync(stateFile(dir), JSON.stringify(s));
  return s;
}

/**
 * Connect to the held browser, starting it if it isn't running. `dir` is the lane's state dir.
 * Tabs live in the browser's default context, which outlives every client connection.
 */
export async function connectHeld(dir: string, opts: { headless?: boolean } = {}): Promise<{ browser: Browser; context: BrowserContext; reused: boolean }> {
  mkdirSync(dir, { recursive: true });
  let s = read(dir);
  const reused = !!s;
  if (!s) s = await start(dir, opts.headless ?? true);
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${s.port}`, { timeout: 10_000 });
    return { browser, context: browser.contexts()[0], reused };
  } catch (e) {
    if (!reused) throw e;
    stopHeld(dir); // a stale state file: process alive but not our browser, or wedged
    return connectHeld(dir, opts);
  }
}

/** The tab already on `origin` (kept from an earlier run), else a fresh one. */
export async function heldPage(context: BrowserContext, origin: string, viewport = { width: 1600, height: 1600 }): Promise<{ page: Page; reused: boolean }> {
  const found = context.pages().find((p) => p.url().startsWith(origin));
  const page = found ?? (await context.newPage());
  await page.setViewportSize(viewport);
  return { page, reused: !!found };
}

export function stopHeld(dir: string) {
  const s = read(dir);
  if (s) process.kill(s.pid);
  rmSync(stateFile(dir), { force: true });
}

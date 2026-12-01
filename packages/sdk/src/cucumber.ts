import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { After, AfterAll, Before, BeforeAll, Status, World, setDefaultTimeout, setWorldConstructor } from '@cucumber/cucumber';
import { chromium, type Page } from 'playwright';
import { loadConfig, type Config } from './config.ts';
import { Logger } from './log.ts';
import { slug } from './report.ts';
import type { AuthSpec } from './session/auth.ts';
import { MultiSessionManager, type SessionHandle } from './session/manager.ts';
import { InteractionService } from './ui/interact.ts';
import { Vision } from './ui/vision.ts';

export type ScenarioContext = { scenario: string; runId: string; artifactsDir: string };

type Runtime = { cfg: Config; log: Logger; vision?: Vision; sessions: MultiSessionManager; setup: (ui: InteractionService) => void };
let rt: Runtime | undefined;

/** What every step sees as `this`. */
export class OmniWorld extends World {
  session!: SessionHandle;
  ui!: InteractionService;
  sessions!: MultiSessionManager;
  ctx!: ScenarioContext;
  cfg!: Config;
  /** session.logins when the scenario started — lets a step prove "no new login happened". */
  loginsAtStart = 0;
  eventsAtStart = 0;

  /** (Re)acquire the persona's session and give this scenario a fresh page on it. */
  async startSession(personaKey = rt!.cfg.persona.key) {
    if (this.ui && !this.ui.page.isClosed()) await this.ui.page.close();
    this.session = await rt!.sessions.acquire(personaKey);
    const page = await this.session.context.newPage();
    this.ui = new InteractionService(page, rt!.cfg, rt!.log, rt!.vision);
    rt!.sessions.wire(this.session, this.ui);
    rt!.setup(this.ui);
  }

  /** Session events since this scenario started. */
  eventsSinceStart() {
    return this.sessions.events.slice(this.eventsAtStart);
  }
}

/** Launch + close a throwaway browser: fail the whole run in seconds if the environment is broken. */
async function preflight() {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, no) => (t = setTimeout(() => no(new Error('chromium did not launch within 15s')), 15_000)));
  try {
    await Promise.race([chromium.launch({ headless: true }).then((b) => b.close()), timeout]);
  } catch (e) {
    throw new Error(`browser environment broken: ${(e as Error).message.split('\n')[0]} — try \`npx playwright install chromium\``);
  } finally {
    clearTimeout(t);
  }
}


/**
 * The lane calls this once from its support file. The SDK never discovers test code by itself.
 * Config is read HERE (at load time) so a bad environment refuses before any scenario starts.
 */
export function registerHooks(opts: { auth: (cfg: Config) => AuthSpec; root?: string; setup?: (ui: InteractionService) => void; stepTimeoutMs?: number }) {
  const cfg = loadConfig(opts.root);
  const runId = (process.env.OMNIQA_RUN_ID ??= new Date().toISOString().replace(/[:.]/g, '-'));
  const runDir = join(cfg.artifactsDir, runId);
  setDefaultTimeout(opts.stepTimeoutMs ?? 120_000); // vision + a full relogin bounce can take a while
  setWorldConstructor(OmniWorld);
  let anyFailed = false;

  BeforeAll({ timeout: 300_000 }, async () => {
    await preflight();
    const log = new Logger(runId, runDir);
    log.info(`run ${runId} persona=${cfg.persona.key} base=${cfg.baseUrl} headless=${cfg.headless} vision=${cfg.vision}`);
    const vision = cfg.vision ? new Vision({ cli: cfg.visionCli, model: cfg.visionModel, effort: cfg.visionEffort, timeoutMs: cfg.visionTimeoutMs }) : undefined;
    const sessions = new MultiSessionManager(cfg, log, opts.auth(cfg), vision);
    rt = { cfg, log, vision, sessions, setup: opts.setup ?? (() => {}) };
    await sessions.acquire();
    sessions.startKeepalive();
  });

  Before(async function (this: OmniWorld, { pickle }) {
    rt!.log.scenario = pickle.name;
    this.cfg = rt!.cfg;
    this.sessions = rt!.sessions;
    this.ctx = { scenario: pickle.name, runId, artifactsDir: runDir };
    this.eventsAtStart = rt!.sessions.events.length;
    await this.startSession();
    this.loginsAtStart = this.session.logins;
  });

  After(async function (this: OmniWorld, { result, pickle }) {
    const page: Page | undefined = this.ui?.page;
    if (result?.status === Status.FAILED) {
      anyFailed = true;
      if (page && !page.isClosed()) {
        const png = await page.screenshot({ fullPage: true }).catch(() => undefined);
        if (png) {
          mkdirSync(runDir, { recursive: true });
          const file = join(runDir, `${slug(pickle.name)}.png`);
          writeFileSync(file, png);
          this.attach(png, 'image/png');
          rt!.log.info(`FAILED "${pickle.name}" — screenshot ${file}`);
        }
      }
      if (rt!.cfg.keepBrowserOnFail) return; // leave the page exactly as it failed
    }
    if (page && !page.isClosed()) await page.close();
  });

  AfterAll({ timeout: -1 }, async () => {
    if (!rt) return;
    if (anyFailed && rt.cfg.keepBrowserOnFail && rt.sessions.browser) {
      rt.log.info('OMNIQA_KEEP_BROWSER_ON_FAIL=1: browser left open; close it to end the run');
      console.error('[omniqa] browser kept open on failure — close the window to finish');
      await new Promise((done) => rt!.sessions.browser!.on('disconnected', done));
      return;
    }
    await rt.sessions.close();
  });
}

/**
 * The lane's cucumber.mjs is just `export default profile()`. Loads .env, fixes the run id, and
 * points the message + html formatters into this run's artifacts dir.
 */
export function profile(root = process.cwd()) {
  const runId = (process.env.OMNIQA_RUN_ID ??= new Date().toISOString().replace(/[:.]/g, '-'));
  let artifacts = 'artifacts';
  try {
    artifacts = loadConfig(root).artifactsDir;
  } catch {
    /* registerHooks refuses with the full message; don't double-report here */
  }
  const dir = join(artifacts, runId);
  return {
    paths: ['features/**/*.feature'],
    import: ['support/**/*.ts', 'steps/**/*.ts'],
    format: ['progress', `message:${join(dir, 'messages.ndjson')}`, `html:${join(dir, 'report.html')}`],
  };
}

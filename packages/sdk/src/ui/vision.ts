import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import type { Page } from 'playwright';

export type VisionConfig = { cli: string; model: string; effort: string; timeoutMs: number };

const SYSTEM = 'You are the vision layer of a UI test harness. You look at screenshots and answer exactly what is asked, with no commentary.';

/**
 * Vision layer: reading text from images (captchas), last-resort locating, and on-screen questions.
 * Backed by the Claude Code CLI in headless mode (`claude -p`): the image goes in as a stream-json
 * user message, no tools are enabled, no session is persisted, and the reply is the final `result`
 * event. Auth is whatever the CLI is logged in with (`claude auth login`).
 */
export class Vision {
  private cfg: VisionConfig;

  constructor(cfg: VisionConfig) {
    this.cfg = cfg;
  }

  private ask(png: Buffer, prompt: string): Promise<string> {
    const args = [
      '-p',
      '--model', this.cfg.model,
      '--effort', this.cfg.effort,
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose', // required by the CLI for stream-json output in print mode
      '--tools', '', // a vision call never needs tools
      '--no-session-persistence',
      '--setting-sources', '', // don't load the project's/user's hooks, plugins or CLAUDE.md into a captcha read
      '--system-prompt', SYSTEM,
    ];
    const message = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
          { type: 'text', text: prompt },
        ],
      },
    };
    return new Promise((ok, fail) => {
      // cwd outside the project: the CLI must not pick up project context.
      const child = spawn(this.cfg.cli, args, { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), this.cfg.timeoutMs);
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => {
        clearTimeout(timer);
        fail(new Error(`vision: could not run "${this.cfg.cli}" (${e.message}) — is Claude Code installed? Set OMNIQA_VISION_CLI to its path.`));
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (signal === 'SIGKILL') return fail(new Error(`vision: ${this.cfg.model} gave no answer within OMNIQA_VISION_TIMEOUT_MS (${this.cfg.timeoutMs}ms)`));
        const result = out
          .split('\n')
          .filter(Boolean)
          .map((l) => { try { return JSON.parse(l); } catch { return undefined; } })
          .find((e) => e?.type === 'result');
        if (!result) return fail(new Error(`vision: claude -p exited ${code} without a result: ${(err || out).slice(0, 300)}`));
        if (result.is_error || /^Failed to authenticate/.test(result.result ?? '')) {
          const hint = /authenticat|login|oauth/i.test(result.result ?? '') ? ' — run `claude auth login` in a terminal' : '';
          return fail(new Error(`vision: claude -p failed: ${String(result.result ?? result.subtype).slice(0, 300)}${hint}`));
        }
        ok(String(result.result ?? '').trim());
      });
      child.stdin.end(JSON.stringify(message) + '\n');
    });
  }

  /** Read the text in an image. */
  readText(png: Buffer, hint = 'Read the characters in this image.'): Promise<string> {
    return this.ask(png, `${hint} Reply with only those characters, no spaces, no punctuation, no explanation.`);
  }

  /** Answer a question about what's on screen. */
  async query(page: Page, question: string): Promise<string> {
    return this.ask(await page.screenshot(), `${question} Reply with only the answer.`);
  }

  /** CSS-pixel point for a natural-language description, from a viewport screenshot. */
  async locate(page: Page, description: string): Promise<{ x: number; y: number }> {
    const png = await page.screenshot(); // viewport only
    const v = page.viewportSize() ?? { width: 1280, height: 720 };
    const dpr = await page.evaluate(() => window.devicePixelRatio).catch(() => 1);
    const [w, h] = [Math.round(v.width * dpr), Math.round(v.height * dpr)];
    const reply = await this.ask(
      png,
      `This screenshot is ${w}x${h} pixels. Find ${description}. Reply with only JSON: {"x": <int>, "y": <int>} for the centre of that element in this image's pixels, or {"x": null, "y": null} if it is not visible.`,
    );
    const json = reply.match(/\{[^}]*\}/)?.[0];
    const p = json ? (JSON.parse(json) as { x: number | null; y: number | null }) : undefined;
    if (!p || p.x === null || p.y === null) throw new Error(`vision: ${this.cfg.model} could not see ${description}`);
    if (!(p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h)) throw new Error(`vision: point (${p.x},${p.y}) is outside the ${w}x${h} screenshot`);
    return { x: p.x / dpr, y: p.y / dpr };
  }
}

import type { Page } from 'playwright';

// Local-only defaults: Ollama's OpenAI-compatible endpoint. Any MIDSCENE_* already set wins.
const DEFAULTS: Record<string, string> = {
  MIDSCENE_MODEL_BASE_URL: 'http://localhost:11434/v1',
  MIDSCENE_MODEL_API_KEY: 'ollama',
  MIDSCENE_MODEL_NAME: 'omniqa-vl', // qwen2.5vl:7b with num_ctx 4096 — see apps/demo/vision/Modelfile,
  MIDSCENE_MODEL_FAMILY: 'qwen2.5-vl',
};
for (const [k, v] of Object.entries(DEFAULTS)) process.env[k] ??= v;

type Agent = { aiLocate(p: string): Promise<{ center: [number, number]; dpr?: number }>; aiString(p: string): Promise<string> };

/** Vision layer: last-resort locating (Midscene) and reading text out of images (captchas). */
export class Vision {
  private agents = new WeakMap<Page, Agent>();

  private async agent(page: Page): Promise<Agent> {
    let a = this.agents.get(page);
    if (!a) {
      // Imported lazily so OMNIQA_VISION=off never loads Midscene at all.
      const { PlaywrightAgent } = await import('@midscene/web/playwright/agent') /* not '/playwright': that pulls in @playwright/test */;
      a = new PlaywrightAgent(page, { generateReport: false }) as unknown as Agent;
      this.agents.set(page, a);
    }
    return a;
  }

  /** Answer a question about what's on screen (Midscene aiString). */
  async query(page: Page, question: string): Promise<string> {
    return (await this.agent(page)).aiString(question);
  }

  /** Returns a CSS-pixel point for a natural-language description. */
  async locate(page: Page, description: string): Promise<{ x: number; y: number }> {
    const r = await (await this.agent(page)).aiLocate(description);
    const dpr = r.dpr ?? 1;
    return { x: r.center[0] / dpr, y: r.center[1] / dpr };
  }

  /**
   * Read the text in an image. Talks to the same OpenAI-compatible endpoint Midscene uses, directly,
   * because a captcha is one cropped element — sending the whole page through an agent adds noise.
   */
  async readText(png: Buffer, hint = 'Read the characters in this image.'): Promise<string> {
    const res = await fetch(`${process.env.MIDSCENE_MODEL_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.MIDSCENE_MODEL_API_KEY}` },
      body: JSON.stringify({
        model: process.env.MIDSCENE_MODEL_NAME,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: `${hint} Reply with only those characters, no spaces, no punctuation, no explanation.` },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
            ],
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`vision model ${process.env.MIDSCENE_MODEL_NAME} at ${process.env.MIDSCENE_MODEL_BASE_URL}: HTTP ${res.status} ${await res.text()}`);
    const out = (await res.json()) as { choices: { message: { content: string } }[] };
    return out.choices[0]?.message.content.trim() ?? '';
  }
}

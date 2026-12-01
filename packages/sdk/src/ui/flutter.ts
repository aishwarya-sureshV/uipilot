import type { Page } from 'playwright';

/**
 * Flutter web paints to a canvas; its accessibility tree (flt-semantics) is only built after the
 * hidden "Enable accessibility" placeholder is activated. Idempotent and cheap: one evaluate per call,
 * so it runs on every resolver tick — that also covers full reloads (relogin) without bookkeeping.
 * Returns 'dom' for non-Flutter pages so the same code path serves any SPA.
 */
export async function ensureSemantics(page: Page): Promise<'dom' | 'on' | 'enabling' | 'booting'> {
  return page
    .evaluate(() => {
      if (!document.querySelector('flutter-view, flt-glass-pane')) return 'dom' as const;
      if (document.querySelector('flt-semantics')) return 'on' as const;
      const ph = document.querySelector('flt-semantics-placeholder') as HTMLElement | null;
      if (ph) {
        ph.click();
        return 'enabling' as const;
      }
      return 'booting' as const;
    })
    .catch(() => 'booting' as const); // navigation in flight destroys the context; next tick retries
}

/**
 * Wait until the UI stops changing: two animation frames, then no DOM mutations for `quietMs`
 * (capped at `maxMs`). For Flutter the semantics host is what changes when a frame lands.
 * More correct than networkidle for a canvas app, which can be idle on the network mid-animation.
 */
export async function settle(page: Page, quietMs = 120, maxMs = 2_000): Promise<void> {
  await page
    .evaluate(
      ([quiet, max]) =>
        new Promise<void>((done) => {
          const root = document.querySelector('flt-semantics-host') ?? document.body;
          let timer = setTimeout(finish, quiet);
          const cap = setTimeout(finish, max);
          const obs = new MutationObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(finish, quiet);
          });
          function finish() {
            obs.disconnect();
            clearTimeout(cap);
            done();
          }
          requestAnimationFrame(() => requestAnimationFrame(() => obs.observe(root, { subtree: true, childList: true, characterData: true, attributes: true })));
        }),
      [quietMs, maxMs] as const,
    )
    .catch(() => {}); // page navigated away mid-settle: nothing to settle
}

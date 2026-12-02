import type { Locator, Page } from 'playwright';
import type { Target } from '@omniqa/sdk';

// Engine-level facts only. Everything here reads the DOM that Flutter's web engine emits
// (flt-semantics, flt-tappable, flt-semantics-placeholder, ARIA roles, rects) plus browser
// primitives (elementFromPoint). Nothing here knows any app.

/** One semantics node that matched a target, as seen at one instant. */
export type Node = {
  i: number; // index in the target's locator: how to reach THIS element when coordinates would hit something on top
  role: string | null;
  name: string;
  rect: [x: number, y: number, w: number, h: number];
  tappable: boolean; // engine marks nodes that have a tap action
  input: boolean; // a real <input>/<textarea> the engine overlays for text fields
  disabled: boolean;
  inView: boolean;
  /** Does a pointer at the centre land on this node? null = this node can't be hit-tested (pointer-events off). */
  hitOk: boolean | null;
  inDialog: boolean;
  /** Selected/checked/current per the engine (Flutter web marks a selected segment or tab with aria-current). */
  selected: boolean;
};

/** Whole-tree health at one instant. Cheap (one evaluate); also the per-step baseline. */
export type SemState = {
  flutter: boolean;
  placeholder: boolean; // "Enable accessibility" button still there = semantics never switched on
  nodes: number;
  dialogs: number;
  /** A full-screen tappable "Dismiss" node: Flutter's ModalBarrier. With no dialog, it's a leftover scrim. */
  barrier: boolean;
  emptyOptions: number; // option/menuitem rows with no name
  /** Tappable nodes inside open dialogs, barrier excluded. A popup with ≤2 (Cancel/Close) has no rows. */
  dialogTappables: number;
  dialogText: string; // topmost dialog's text, for evidence and findings
  /** Tappable rows inside the dialog with no name at all: text painted to the canvas only. */
  dialogUnlabeled: number;
  scrollable: boolean;
  names: string[];
};

/** Every node matching a target by name — ghosts included. Filtering is the caller's decision. */
export function locate(page: Page, t: Target): Locator {
  if (typeof t === 'string') {
    // Flutter nav items can append a shortcut hint drawn with icon placeholders (U+FFFC):
    // "Clients   ￼ then ￼\nClients". Such a name still means "Clients"; a plain "Recurring Invoices" does not.
    const decorated = new RegExp(`^(?=.*\uFFFC).*\\s${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'su');
// Role-based: these names are often text content (no aria-label), so getByLabel can't see them. A selected
    // nav item is exposed as a group, not a button.
    const nav = (['button', 'group', 'link', 'tab', 'menuitem'] as const).map((role) => page.getByRole(role, { name: decorated })).reduce((a, b) => a.or(b));
    return page.getByRole('button', { name: t, exact: true }).or(page.getByLabel(t, { exact: true })).or(page.getByText(t, { exact: true })).or(nav);
  }
  if ('vision' in t) throw new Error('vision targets go through the vision instance, not the semantics driver');
  if ('role' in t) return page.getByRole(t.role, { name: t.name, exact: typeof t.name === 'string' });
  if ('label' in t) return page.getByLabel(t.label, { exact: true }).or(page.getByRole('textbox', { name: t.label, exact: true }));
  if ('text' in t) {
    const exact = typeof t.text === 'string';
    // Table rows and pagers carry their text only in a group's combined label ("INV-0001 Acme $10.00 Draft"):
    // a whole-word run inside an accessible name counts too.
    const inName = typeof t.text === 'string' ? new RegExp(`(^|[^\\p{L}\\p{N}])${t.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u') : t.text;
    // A row's text is often split across child nodes / line breaks ("QC⏎Name⏎United States · #0001"): hasText
    // matches the node's whole text, whitespace-normalised, so a regex spanning the parts still finds it.
    const whole = typeof t.text === 'string' ? page.locator('flt-semantics', { hasText: inName }) : page.locator('flt-semantics', { hasText: t.text });
    return page.getByText(t.text, { exact }).or(page.getByLabel(t.text, { exact })).or(page.getByLabel(inName)).or(whole);
  }
  return page.getByTestId(t.testId);
}

export const describeTarget = (t: Target) => (typeof t === 'string' ? t : JSON.stringify(t, (_k, v) => (v instanceof RegExp ? String(v) : v)));

/** Snapshot the matches in ONE evaluate, so rects and hit-tests are mutually consistent. */
export async function nodes(loc: Locator): Promise<Node[]> {
  return loc
    .evaluateAll((els) => {
      // getByRole/getByText can match a node and its own label child: keep the outermost.
      const keep = els.map((e, i) => [e, i] as const).filter(([e]) => !els.some((o) => o !== e && o.contains(e)));
      return keep.map(([e, i]) => {
        const r = e.getBoundingClientRect();
        const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
        const inView = r.width > 2 && r.height > 2 && cx >= 0 && cy >= 0 && cx < innerWidth && cy < innerHeight;
        const hittable = getComputedStyle(e).pointerEvents !== 'none';
        const hit = inView && hittable ? document.elementFromPoint(cx, cy) : null;
        return {
          i,
          role: e.getAttribute('role'),
          name: (e.getAttribute('aria-label') || (e as HTMLElement).innerText || '').trim().slice(0, 120),
          rect: [r.x, r.y, r.width, r.height].map(Math.round) as [number, number, number, number],
          tappable: e.hasAttribute('flt-tappable'),
          input: e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement,
          disabled: e.getAttribute('aria-disabled') === 'true' || (e as HTMLInputElement).disabled === true,
          inView,
          // Covered only if what sits on top is itself INTERACTIVE (another control, a dialog, a barrier).
          // A non-interactive container on top (scroll/semantics wrappers) says nothing: null, not false.
          hitOk: (() => {
            if (!inView || !hittable || !hit) return null;
            if (hit === e || e.contains(hit)) return true;
            const cover = hit.closest('flt-semantics');
            if (!cover || cover.contains(e)) return null;
            const interactive = cover.hasAttribute('flt-tappable') || /^(alert)?dialog$/.test(cover.getAttribute('role') ?? '') || !!cover.closest('[role=dialog],[role=alertdialog]');
            return interactive ? false : null;
          })(),
          inDialog: !!e.closest('[role=dialog],[role=alertdialog]'),
          selected: ['aria-current', 'aria-selected', 'aria-checked', 'aria-pressed'].some((a) => e.getAttribute(a) === 'true'),
        };
      });
    })
    .catch(() => []); // context destroyed mid-navigation: "nothing yet", the poll retries
}

export async function semState(page: Page): Promise<SemState> {
  return page
    .evaluate(() => {
      const all = [...document.querySelectorAll('flt-semantics')];
      const nameOf = (e: Element) => (e.getAttribute('aria-label') || (e as HTMLElement).innerText || '').trim();
      const vw = innerWidth * innerHeight;
      return {
        flutter: !!document.querySelector('flutter-view, flt-glass-pane'),
        placeholder: !!document.querySelector('flt-semantics-placeholder'),
        nodes: all.length,
        dialogs: document.querySelectorAll('[role=dialog],[role=alertdialog]').length,
        barrier: all.some((e) => {
          if (!e.hasAttribute('flt-tappable') || nameOf(e) !== 'Dismiss') return false;
          const r = e.getBoundingClientRect();
          return r.width * r.height > vw * 0.5;
        }),
        emptyOptions: document.querySelectorAll('[role=option]:not([aria-label]),[role=menuitem]:not([aria-label])').length,
        dialogText: (([...document.querySelectorAll('[role=dialog],[role=alertdialog]')].pop() as HTMLElement | undefined)?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 200),
        dialogUnlabeled: [...document.querySelectorAll('[role=dialog] [flt-tappable],[role=alertdialog] [flt-tappable]')].filter((e) => !nameOf(e)).length,
        dialogTappables: [...document.querySelectorAll('[role=dialog] [flt-tappable],[role=alertdialog] [flt-tappable]')].filter((e) => nameOf(e) !== 'Dismiss').length,
        scrollable: all.some((e) => {
          const s = getComputedStyle(e);
          return /(auto|scroll)/.test(s.overflowY + s.overflowX) && (e.scrollHeight > e.clientHeight + 2 || e.scrollWidth > e.clientWidth + 2);
        }),
        names: [...new Set(all.map(nameOf).filter(Boolean))].slice(0, 400),
      };
    })
    .catch(() => ({ flutter: false, placeholder: false, nodes: 0, dialogs: 0, barrier: false, emptyOptions: 0, dialogTappables: 0, dialogText: '', dialogUnlabeled: 0, scrollable: false, names: [] }));
}

/** Switch the semantics tree on the way a screen reader would. Idempotent. */
export const enableSemantics = (page: Page) =>
  page.evaluate(() => (document.querySelector('flt-semantics-placeholder') as HTMLElement | null)?.click()).catch(() => {});

/**
 * Bring back a tree that went empty without the placeholder returning. A synthetic pointer event on
 * `document` reaches document-level listeners (assistive-tech style re-arm) but never Flutter's own
 * hit-testing, so it can't tap anything or dismiss a dialog by accident.
 */
export async function rearm(page: Page) {
  await enableSemantics(page);
  await page.evaluate(() => {
    for (const type of ['pointerdown', 'pointerup']) document.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
  }).catch(() => {});
}

const centre = (n: Node) => ({ x: n.rect[0] + n.rect[2] / 2, y: n.rect[1] + n.rect[3] / 2 });

/** A real pointer tap at the node's centre. DOM clicks can land on inert overlay nodes; Flutter's own hit-test can't. */
/** Pointer tap at the node's centre; holdMs > 0 = press and hold (long-press / hold-to-confirm controls). */
export async function tapAt(page: Page, n: Node, holdMs = 0) {
  const { x, y } = centre(n);
  if (!holdMs) return page.mouse.click(x, y);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForTimeout(holdMs);
  await page.mouse.up();
}

/**
 * Type into a Flutter text field like a person: pointer-focus it, wait for the engine's <input> to
 * take focus, clear by Backspace (select-all shortcuts get dropped by Flutter's editing sync), type
 * with a per-key delay, then read the value back.
 */
export async function typeAt(page: Page, n: Node, value: string, focus?: () => Promise<void>) {
  if (focus) await focus();
  else await tapAt(page, n);
  await page.waitForFunction(() => {
    const a = document.activeElement;
    return a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement;
  }, null, { timeout: 3_000 });
  const read = () => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value ?? '');
  // Flutter syncs its editing state to the DOM <input> asynchronously: a value read right after a
  // keystroke can be stale. So: wait for the value to stop changing before trusting it, clear until
  // it is REALLY empty (re-reading), type, settle again, compare. Idempotent: a retry starts clean.
  const settled = async () => {
    let last = await read();
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(60);
      const now = await read();
      if (now === last) return now;
      last = now;
    }
    return last;
  };
  await page.waitForTimeout(150); // ponytail: Flutter attaches its text-input connection async with no DOM signal; raise if keys get lost
  const clear = async () => {
    for (let round = 0; round < 5 && (await settled()).length > 0; round++) {
      await page.keyboard.press('End');
      const len = (await read()).length;
      for (let i = 0; i < len; i++) await page.keyboard.press('Backspace');
    }
    if ((await settled()).length > 0) throw new Error(`could not clear the field (still holds "${await read()}")`);
  };
  // Input masks reformat as you type ("123456789012" → "1234 5678 9012", "1500" → "15.00"): same characters, different separators.
  const bare = (x?: string) => (x ?? '').replace(/[^\p{L}\p{N}]/gu, '');
  // A busy page can drop a keystroke (Flutter syncs its editor async): verify, then retype slower, then insert whole.
  let got = '';
  for (const how of [25, 80, 'insert'] as const) {
    await clear();
    if (how === 'insert') await page.keyboard.insertText(value);
    else await page.keyboard.type(value, { delay: how });
    got = await settled();
    if (got === value || bare(got) === bare(value)) return;
  }
  throw new Error(`TYPING: typed "${value}" but the field holds "${got}"`);
}

/** Wheel-scroll the content under the viewport centre (Flutter scrollables only build what's on screen). */
export async function wheel(page: Page, dy = 400) {
  const v = page.viewportSize() ?? { width: 1280, height: 720 };
  // Aim at the biggest scrollable on screen (a table off-centre would ignore a wheel at the viewport centre).
  const at = await page
    .evaluate(() => {
      let best: number[] | undefined, area = 0;
      for (const e of document.querySelectorAll('*')) {
        const s = getComputedStyle(e);
        if (!/(auto|scroll)/.test(s.overflowY) || e.scrollHeight <= e.clientHeight + 2) continue;
        const r = e.getBoundingClientRect();
        const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0), h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
        if (w > 0 && h > 0 && w * h > area) (area = w * h), (best = [Math.max(r.left, 0) + w / 2, Math.max(r.top, 0) + h / 2]);
      }
      return best;
    })
    .catch(() => undefined);
  await page.mouse.move(at?.[0] ?? v.width / 2, at?.[1] ?? v.height * 0.6);
  await page.mouse.wheel(0, dy);
}

/** Cheap "did anything happen?" fingerprint: tree shape, labels, toggle states, URL. */
export const fingerprint = (page: Page) =>
  page
    .evaluate(() => {
      const all = document.querySelectorAll('flt-semantics');
      let h = 0;
      for (const e of all) for (const ch of (e.getAttribute('aria-label') || [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('')) + (e.getAttribute('aria-checked') || '') + (e.getAttribute('aria-expanded') || '') + (e.getAttribute('aria-selected') || '') + (e.getAttribute('aria-current') || '') + (e.getAttribute('aria-pressed') || '')) h = (h * 31 + ch.charCodeAt(0)) | 0;
      return `${location.href}|${all.length}|${h}`;
    })
    .catch(() => 'navigating');

/** Unlabeled tappable rows of the open dialog, in tree (= visual) order. */
export const unlabeledRows = (page: Page) =>
  page
    .evaluate(() =>
      [...document.querySelectorAll('[role=dialog] [flt-tappable],[role=alertdialog] [flt-tappable]')]
        .filter((e) => !(e.getAttribute('aria-label') || (e as HTMLElement).innerText || '').trim())
        .map((e) => {
          const r = e.getBoundingClientRect();
          return [r.x, r.y, r.width, r.height].map(Math.round) as [number, number, number, number];
        })
        .filter((r) => r[2] > 2 && r[3] > 2),
    )
    .catch(() => [] as [number, number, number, number][]);

/** Where does `option` sit in a list inside this JSON? First array whose element equals it (or has a field equal to it). */
export function indexInData(json: unknown, option: string): { index: number; length: number } | undefined {
  const hit = (x: unknown) => x === option || (!!x && typeof x === 'object' && Object.values(x as object).some((v) => v === option));
  const stack = [json];
  while (stack.length) {
    const v = stack.shift();
    if (Array.isArray(v)) {
      const i = v.findIndex(hit);
      if (i >= 0) return { index: i, length: v.length };
      stack.push(...v);
    } else if (v && typeof v === 'object') stack.push(...Object.values(v));
  }
}

/** Deeper evidence for hard cases: an outline of the semantics DOM (role, name, rect, tappable, pointer-events), capped. */
export const outline = (page: Page, max = 250) =>
  page
    .evaluate((cap) => {
      const lines: string[] = [];
      const walk = (e: Element, depth: number) => {
        if (lines.length >= cap) return;
        if (e.tagName === 'FLT-SEMANTICS' || e.tagName === 'INPUT') {
          const r = e.getBoundingClientRect();
          const name = (e.getAttribute('aria-label') || [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim()).replace(/\s+/g, ' ').slice(0, 60);
          lines.push(`${'  '.repeat(depth)}${e.getAttribute('role') ?? '-'} "${name}" [${[r.x, r.y, r.width, r.height].map(Math.round)}]${e.hasAttribute('flt-tappable') ? ' tappable' : ''} pe=${getComputedStyle(e).pointerEvents}${e.getAttribute('aria-disabled') === 'true' ? ' disabled' : ''}${['aria-current', 'aria-selected', 'aria-checked', 'aria-pressed'].some((a) => e.getAttribute(a) === 'true') ? ' selected' : ''}`);
        }
        for (const c of e.children) walk(c, e.tagName === 'FLT-SEMANTICS' ? depth + 1 : depth);
      };
      const host = document.querySelector('flt-semantics-host');
      if (host) walk(host, 0);
      return lines.join('\n');
    }, max)
    .catch(() => '');

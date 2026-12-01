# OmniQA — Design (v0, for approval)

Status: **approved 2026-12-01, implemented.** Where the build proved the draft wrong, the text below is updated and the change is marked **[as built]**.

Toolchain found on this machine: Node 26.8, npm 11, git, Flutter (`/opt/homebrew/bin/flutter`), Claude Code CLI (vision). No tesseract.

---

## 0. Guiding decisions

| Decision | Choice | Why |
|---|---|---|
| Repo shape | npm workspaces monorepo: `packages/sdk`, `lanes/demo`, `apps/demo` | One `npm install`, the lane depends on `@omniqa/sdk` via `workspace:*` exactly as an external suite would via the registry. |
| TS execution | SDK compiled with `tsc` to `dist/` (it's a package). Lane `.ts` runs on **Node 26 native type stripping** — no ts-node/tsx. | Fewer deps. Constraint: lane code uses erasable TS only (no `enum`, no parameter properties). `tsc --noEmit` still type-checks. |
| `.env` loading | `process.loadEnvFile()` (stdlib) | No `dotenv` dependency. |
| Config validation | ~30-line hand-rolled reader, not zod | Flat string env vars; a schema library buys nothing here. |
| Vision | **[changed 2026-12-01, at your request]** the Claude Code CLI in headless mode: `claude -p --model claude-haiku-5-5 --effort medium`, image sent inline as a stream-json user message, no tools, no session persistence, no settings sources. *Previously* Midscene + local Ollama `qwen2.5vl` (kept in git history: 4k-context Modelfile took reads from 223 s to ~10 s). | One dependency fewer (Midscene removed) and one code path for all three vision jobs. Trade-off: **no longer localhost-only** — captchas and fallback screenshots are sent to Anthropic under the CLI's logged-in account. Vision stays the *last* locator fallback and the captcha reader, never the primary path. |
| Concurrency | One cucumber worker per lane run (no `--parallel` in v0) | Session banking + one context per persona is trivially correct single-process. Parallel needs a file lock on the bank — noted as upgrade path, not built. |

---

## 1. Module map

```
omniqa/
├─ packages/sdk/                  @omniqa/sdk  — knows nothing about any feature
│  └─ src/
│     ├─ index.ts                 public surface (re-exports only)
│     ├─ config.ts                env contract: read, default, refuse
│     ├─ log.ts                   human log + progress.ndjson; `timed()` wrapper
│     ├─ session/
│     │  ├─ manager.ts            MultiSessionManager: browser, persona→context, keepalive
│     │  ├─ bank.ts               JSON registry + storageState files, checksum, discard
│     │  └─ auth.ts               login bounce, captcha retry, invalid-session recovery
│     ├─ ui/
│     │  ├─ target.ts             Target type + resolution chain (semantics → text → vision)
│     │  ├─ flutter.ts            semantics-tree enablement + Flutter quirks
│     │  ├─ interact.ts           InteractionService + interrupt sweep + paginate
│     │  └─ vision.ts             `claude -p` wrapper: readText(png), locate → {x,y}, query
│     ├─ cucumber.ts            OmniWorld + registerHooks() + profile()  [as built: one file —
│     │                         the World needs the runtime the hooks own]
│     ├─ runner.ts                startRun() detached + waitForVerdict()
│     ├─ report.ts                summary.json/md from cucumber messages
│     └─ bin/omniqa.ts            CLI: `omniqa run|wait|report`
│
├─ lanes/demo/                    a test suite ("lane") — imports SDK, never the reverse
│  ├─ .env.example
│  ├─ cucumber.mjs                profile: paths, import, formats
│  ├─ support/setup.ts            one line: registerHooks()
│  ├─ features/*.feature          5–8 journeys
│  ├─ steps/*.steps.ts            one-liners calling verbs
│  └─ helpers/verbs.ts            screen-scoped verbs built from InteractionService
│
└─ apps/demo/                     local system under test (see §7)
   ├─ auth/                       Node http server: /authorize (captcha), /token
   └─ portal/                     Flutter web app (semantics on), served static
```

Dependency rule enforced by construction: `packages/sdk/package.json` has no reference to `lanes/*`; lane hooks are *registered by the lane calling* `registerHooks()` — the SDK never globs for test files.

---

## 2. Interaction service

```ts
export type Target =
  | string                                   // accessible name, exact-then-substring
  | { role: AriaRole; name?: string | RegExp; nth?: number }
  | { label: string }                        // form field by its label
  | { text: string | RegExp }                // visible text
  | { testId: string }
  | { vision: string };                      // natural-language description, vision only

export type Direction = 'up' | 'down' | 'left' | 'right';

export interface InteractionService {
  tap(target: Target): Promise<void>;
  fill(target: Target, value: string): Promise<void>;
  select(target: Target, option: string): Promise<void>;     // opens popup, picks, verifies
  query(target: Target): Promise<string>;                    // text/value of the element
  queryAll(target: Target): Promise<string[]>;               // rows, list items
  press(key: string): Promise<void>;                         // Playwright key names
  scroll(direction: Direction, within?: Target): Promise<void>;
  expectVisible(target: Target, timeoutMs?: number): Promise<void>;
  page: Page;                                                // escape hatch, deliberately public
}
```

Every method goes through one private `act(name, target, fn)` that does, in order:

1. **Interrupt sweep** — run every registered interrupt whose match fires (§3.3). **[as built]** The session gate is one of these interrupts (match: keepalive flagged it, *or* the page is on the auth origin), so it is checked on every resolver tick, not only between actions — a run showed the app can bounce to the login page while we wait for a button. Time spent in handlers extends the action's deadline.
2. *(merged into 1)*
3. **Resolve** the target through the locator chain (§3.1).
4. **Perform** with bounded retry on *transient* errors only (element detached, intercepted by overlay, not stable, re-render). **[as built]** A *disabled* control is deliberately **not** transient: it fails fast with "target is disabled", because retrying lets a late-enabling (or wrongly enabled) control pass silently — a missed bug costs more than a slow failure. Max `OMNIQA_ACTION_RETRIES` (default 2), each preceded by another interrupt sweep.
5. **Log** `{call, target, ms, ok, strategy, error?}` to the progress file.

Verbs never see Playwright locators. That is the whole point: when the locator strategy changes, no lane changes.

---

## 3. Locator strategy & quirk handling

### 3.1 Resolution chain

For a `Target`, try strategies in order; first one that yields **exactly one visible** element wins (ambiguity is a failure, not "pick the first" — `nth` is the explicit opt-in):

| # | Strategy | Playwright | Notes |
|---|---|---|---|
| 1 | Semantics role+name | `getByRole(role, {name})` | Primary. Flutter's `flt-semantics` nodes carry `role`/`aria-label`. |
| 2 | Label | `getByLabel` | Text fields; Flutter exposes `aria-label` on the `<input>` it overlays. |
| 3 | Accessible-name sweep | `[aria-label="…"]`, then `getByText(…, {exact})`, then substring | Bare-string targets land here when role is unknown. |
| 4 | Test id | `getByTestId` | Only when the app provides them. |
| 5 | **Vision** | viewport screenshot → `claude -p` returns `{x,y}` JSON (bounds-checked) → `mouse.click` | Last resort, logged as `strategy:"vision"` so overuse is visible in the progress file. Disabled by `OMNIQA_VISION=off`. |

**[as built]** All DOM strategies are polled *together* in one loop (100 ms ticks, up to `OMNIQA_ACTION_TIMEOUT_MS`), in priority order each tick. Exact strategies may win immediately; fuzzy (substring) strategies only after `OMNIQA_PROBE_MS`, so a loose match can't win while the real target is still rendering. The same tick also enables Flutter semantics and sweeps interrupts — one loop handles latency, popups and Flutter boot. The draft's "short probe per strategy" charged a slow screen N probes and is gone; memoising winners was dropped as unnecessary once polling is parallel.

### 3.2 Flutter specifics (`flutter.ts`)

- **Semantics enablement.** Flutter web builds the a11y tree lazily. On every navigation that lands on a Flutter app (`flt-glass-pane` or `flutter-view` present), click the hidden `flt-semantics-placeholder` ("Enable accessibility") via `dispatchEvent('click')`, then wait for the first `flt-semantics` node. Idempotent.
- **Tapping. [as built]** Probing Flutter 3.50 showed `locator.click()` on a semantics node *does* fire the Flutter tap, so we keep Playwright's actionability checks (stable, not covered) instead of raw mouse clicks. Mouse clicks are used only for vision-located points.
- **Filling.** Focus the field, select-all, `keyboard.type`, then read back `document.activeElement.value`; a mismatch is a transient error (retried). Plain DOM inputs use `locator.fill` + `inputValue` check.
- **Semantics facts learned by probing [as built]:** labels are node *text*, not `aria-label` (role+name still works via computed name); `AlertDialog` is `role=alertdialog` with **no name** → interrupts match by contained text; `ListView` only emits semantics for on-screen rows → pagination scrolls within a page first; text fields are real `<input aria-label>` nodes.
- **Frame settle.** After each action, wait for two `requestAnimationFrame` ticks + semantics tree mutation quiet for 100 ms. Cheaper and more correct than `networkidle` for a canvas app.

### 3.3 Quirks

| Quirk | Handling |
|---|---|
| **Overlay popups** (dropdowns/menus render in a top-level overlay, not under the field) | `select(target, option)` = tap target → wait for a `listbox`/`menu` role **anywhere on page** → resolve option by role `option`/`menuitem` + name → tap → assert target's `query()` now contains the option. Scrolls the popup if the option is off-screen. |
| **Dialogs** | Interrupt watchdog: a list of `{match: Target, handle: (ui) => Promise}` registered by SDK (Session-Invalid → relogin) and by the lane (e.g. "What's new" → close). Swept before each action and after a transient failure. Unmatched dialog that blocks the target ⇒ fail with the dialog's text in the error. |
| **Paginated tables** | `ui.paginate(rowTarget, nextTarget, predicate, maxPages=20)`: scan rows, check predicate, tap Next until found or Next disabled/absent. Returns the row text. A verb, not magic in `query`. |
| **Latency** | The polling resolver + per-action timeout knob. No fixed sleeps used for synchronisation; the only waits are polling intervals inside bounded loops. (The demo API adds 150–700 ms random latency to keep this honest.) |
| **Races** (stale node after re-render, click lands mid-animation) | Re-resolve the locator on every retry (never hold element handles), frame-settle after each action, transient-error retry bounded. |

---

## 4. Session banking

### 4.1 Files (`$OMNIQA_STATE_DIR`, default `<lane>/.omniqa`)

```
.omniqa/
  registry.json          { version:1, sessions: { [persona]: Entry } }
  bank/<persona>.json    Playwright storageState (cookies + localStorage per origin)
```

```ts
type Entry = {
  persona: string;
  contextId: string;            // uuid of the live context in this process (null across processes)
  storageStatePath: string;
  sha256: string;               // of the storageState file
  loggedInAt: string;           // ISO
  lastValidatedAt: string;
  health: 'healthy' | 'suspect' | 'invalid';
  baseUrl: string;              // bank is only valid for the same target environment
};
```

### 4.2 Lifecycle

```
BeforeAll → manager.acquire(persona)
  ├─ live context in this process & healthy?  → reuse context (fastest; cross-scenario)
  ├─ registry entry exists?
  │    ├─ verify: JSON parses, schema ok, sha256 matches, baseUrl matches, age < OMNIQA_SESSION_MAX_AGE
  │    │    └─ any fail → delete entry + file, log 'bank.discard{reason}', fall through to login
  │    └─ new context with storageState → probe()
  │         ├─ valid   → health=healthy, reuse
  │         └─ invalid → discard, login
  └─ login(): full auth bounce (§5) → save storageState → write entry (atomic: write tmp + rename)
```

**Probe** = "provably valid" test, configurable:
- `OMNIQA_SESSION_PROBE_URL` set → `context.request.get(url)`; 2xx valid, 401/403 invalid, anything else → `suspect` (retry once, then treat invalid).
- unset → load `OMNIQA_BASE_URL` in a page and check we did **not** end up on the auth origin.

Relogin happens only on a *provably* invalid probe, never on a guess.

Known limitation: `storageState` does not capture `sessionStorage`. If an app keeps tokens there, `auth.ts` snapshots it and restores via `context.addInitScript`. Built only if the demo app needs it — it won't (portal stores in localStorage).

### 4.3 Keepalive

`setInterval(probe, OMNIQA_KEEPALIVE_MS)` (default 60 s, `0` disables), `.unref()`'d so it never holds the process open. It **only flags** — it does not relogin from the timer, because relogging in while a step drives the same page is a race. The flag is consumed by the session gate at the start of the next `act()`. Events emitted on a typed `EventEmitter`: `login`, `relogin`, `expired`, `bank.hit`, `bank.discard` → wired to the logger.

---

## 5. Auth flow (`auth.ts`)

Configured, not hard-coded, so it's product-agnostic — the lane supplies an `AuthSpec`:

```ts
type AuthSpec = {
  start: string;                         // portal URL that triggers the bounce
  authOrigin: string;                    // to recognise "we are on the auth app"
  username: Target; password: Target; submit: Target;
  captcha?: { image: Target; input: Target; wrong: RegExp; hint?: string; zoom?: number; normalize?: (s: string) => string };  // [as built]
  done: Target;                          // proves we're back in the portal, logged in
  invalidDialog?: Target;                // e.g. {role:'dialog', name:/session invalid/i}
};
```

Login: goto `start` → wait for `authOrigin` → fill creds → if captcha: `screenshot(image)` → `vision.readText(png)` → normalise (strip spaces, uppercase if spec says) → fill → submit → if `error` visible and attempts < `OMNIQA_CAPTCHA_RETRIES` (default 3): retry with the new captcha the page re-rendered; else refuse with "captcha unreadable after N attempts" + the last screenshot saved → wait for redirect back to portal (`?code=` handled by the app's own token exchange) → `expectVisible(done)`.

PKCE itself is the *app's* job (portal generates verifier/challenge, auth app checks it). The SDK's job is to drive the bounce and recognise each leg — it never fabricates codes or calls `/token` directly, because that would test a fake path.

Mid-journey "Session Invalid": registered as an SDK interrupt handler → dismiss → `login()` → navigate back to the URL the page was on → re-run the action that was interrupted.

---

## 6. Hooks, world, runner, reporting

Persona resolution lives in `config.ts` (`loadConfig` for the active one, `resolvePersona(key)` for others) **[as built]**.

**World** — `OmniWorld { session: SessionHandle; ui: InteractionService; ctx: { scenario, runId, artifactsDir } }`.

**Hooks** (`registerHooks(opts)` called from the lane):
- `BeforeAll`: load config (refuse on missing) → **preflight**: `chromium.launch()` + `close()` with a 15 s timeout, failing the whole run with "browser environment broken: <cause>" → `manager.acquire(persona)` → start keepalive.
- `Before`: new page in the persona's context, build `ui`, set `ctx`.
- `After`: pass → close page (context stays banked). Fail → full-page screenshot → `this.attach(png)` + write to `artifacts/<runId>/<scenario>.png`; then close page, or keep the browser if `OMNIQA_KEEP_BROWSER_ON_FAIL=1` (also forces headed).
- `AfterAll`: persist bank, stop keepalive, close browser.

**Runner** (`runner.ts` + `omniqa` CLI):
- `startRun({lane, tags?, profile?})` → `spawn('npx', ['cucumber-js', …], {detached:true, stdio:['ignore', logFd, logFd]})`, `child.unref()`, writes `artifacts/<runId>/run.json {pid, runId, logPath, messagesPath, startedAt}`, returns immediately.
- `waitForVerdict(runId, {timeoutMs, pollMs=2000})` → polls: messages file has `testRunFinished` → verdict from it; pid gone without it → `crashed` + last 40 log lines; deadline passed → `timeout` (run left alive, caller decides). Never blocks beyond `timeoutMs`.

**Reporting**: cucumber's `message` formatter is the single source of truth (it includes attachments). `report.ts` folds it into `summary.json` + `summary.md`: per journey → status, duration, failing step text + error, screenshot path. Cucumber's own `html` formatter is enabled too, for free.

**Progress log**: `artifacts/<runId>/progress.ndjson`, one line per SDK call `{ts, runId, scenario, call, target, strategy, ms, ok, error?}`; `omniqa.log` is the human-readable twin.

---

## 7. Config contract

| Var | Default | Required |
|---|---|---|
| `OMNIQA_PERSONA` | — | **yes** |
| `OMNIQA_USER_<KEY>_USERNAME` / `_PASSWORD` | — | **yes** (for the active persona) |
| `OMNIQA_BASE_URL` | — | **yes** |
| `OMNIQA_AUTH_URL` | — | if lane's AuthSpec uses it |
| `HEADLESS` | `true` | |
| `OMNIQA_ACTION_TIMEOUT_MS` | `10000` | |
| `OMNIQA_PROBE_MS` | `1500` | |
| `OMNIQA_ACTION_RETRIES` | `2` | |
| `OMNIQA_NAV_TIMEOUT_MS` | `30000` | |
| `OMNIQA_CAPTCHA_RETRIES` | `3` | |
| `OMNIQA_KEEPALIVE_MS` | `60000` (`0` = off) | |
| `OMNIQA_SESSION_PROBE_URL` | — (falls back to page check) | |
| `OMNIQA_SESSION_MAX_AGE_MS` | `28800000` (8 h) | |
| `OMNIQA_ARTIFACTS_DIR` | `<lane>/artifacts` | |
| `OMNIQA_STATE_DIR` | `<lane>/.omniqa` | |
| `OMNIQA_KEEP_BROWSER_ON_FAIL` | `0` | |
| `OMNIQA_VISION` | `on` | |
| `OMNIQA_VISION_CLI` | `claude` | if vision on (CLI must be logged in: `claude auth login`) |
| `OMNIQA_VISION_MODEL` | `claude-haiku-5-5` | |
| `OMNIQA_VISION_EFFORT` | `medium` (low/medium/high/xhigh/max, validated) | |
| `OMNIQA_VISION_TIMEOUT_MS` | `60000` | |

Refusal format (all problems at once, not first-only):
```
OmniQA refused to start — missing configuration:
  • OMNIQA_USER_ADMIN_USERNAME  (persona "admin" selected via OMNIQA_PERSONA)
  • OMNIQA_USER_ADMIN_PASSWORD
Set them in lanes/demo/.env or the environment.
```
Numeric vars that don't parse are refused the same way (no silent `NaN`).

---

## 8. Demo system under test + lane

**`apps/demo/auth`** (Node `http`, port 4200): `/authorize` page with username/password + a server-rendered **captcha PNG** (random 5 chars, mild noise, so a vision model reads it most of the time and the retry path gets real exercise); wrong captcha → error + new image. `/token` does the PKCE check. `/admin/invalidate?user=` kills a user's tokens (for the session-invalid journey).

**`apps/demo/portal`** (Flutter web, port 4100, built once with `flutter build web`): PKCE redirect to auth, token in localStorage, screens: Home, Orders (paginated table, 25 rows/page over ~120 rows, status filter **dropdown**), Order detail with **Cancel → confirm dialog**, and a global "Session Invalid" dialog shown when an API call gets 401.

**Journeys (9, as built):** features/01…09 — numbered because reuse (02) must follow the logged-out login (01). Journey 7 (keepalive) was added; the demo server runs with `DEMO_CAPTCHA_REJECT_FIRST=1` so *every* login exercises the wrong-captcha retry.
1. Login through the bounce with captcha (fresh bank) → lands on Home.
2. Second scenario re-uses the banked session — asserts no auth-origin navigation happened (`bank.hit` event).
3. Filter orders by status via the dropdown popup → every visible row matches.
4. Find an order on a later page via pagination.
5. Cancel an order → confirm dialog → status updated; dismiss path also checked.
6. Server invalidates token mid-journey → Session Invalid dialog → SDK relogs in → journey resumes and completes.
7. Corrupted bank entry (lane step edits the file) → SDK discards it and logs in fresh.
8. **[as built]** Keepalive flags a revoked session; the next action reloggs in transparently.
9. **[as built]** Two personas side by side: viewer then admin, each sees its own name (shared storage would show the last login), different contexts.

---

## 9. Milestones (one commit each)

1. Workspace skeleton + config/refusal + logger (+ tiny assert self-check for config).
2. Demo apps (auth server + Flutter portal) — runnable by hand.
3. InteractionService + locator chain + Flutter semantics.
4. Session manager, bank, auth bounce, keepalive.
5. Hooks/world + demo lane journeys 1–5.
6. Invalid-session recovery + corrupted bank (journeys 6–7).
7. Detached runner, verdict waiting, report.

---

## 10. Open questions for you

1. **Portal in Flutter or plain HTML?** Flutter exercises the real semantics path (my recommendation, Flutter is installed) but adds a build step and ~1 min first build. Plain HTML is faster to iterate but leaves the Flutter path untested.
2. **Vision model:** OK to `ollama pull qwen2.5vl:7b` (~6 GB) for captcha + vision fallback? Alternative is a smaller model with worse captcha accuracy.
3. **Location:** repo at `~/Documents/omniqa` (where this doc is). Move it if you prefer elsewhere.

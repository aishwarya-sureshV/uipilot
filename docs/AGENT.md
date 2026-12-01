# OmniQA Agent — Design (v0, for approval)

Input: a feature name. Output: a green, committed journey (`.feature` + steps on `@omniqa/sdk`).
Constraints: **one account, one live session, strictly serial UI**; weak/fast model (a fast model such as GLM 5.3 Flash in the target environment, `claude -p --model claude-haiku-5-5 --effort high` here); frontend repo + services repo + local env all available.

---

## 0. Why the old agent took 2 h, and the one rule that fixes it

An agent that *drives* the browser with the LLM pays one model round-trip per action (observe → think → act → observe). A journey is 100–300 actions, plus retries, at several seconds each — and a flash model makes more wrong turns, so the loop grows.

**Rule: the LLM is a compiler, not a driver.** It writes the journey once from a precomputed picture of the app, and is called again only when a step fails *and* the deterministic fixes below couldn't fix it. The browser runs at SDK speed with no LLM in the loop.

| | Driver agent | This design |
|---|---|---|
| LLM calls / journey | 100–600 | **1 plan + 0–1 repair + 0–3 heals** |
| Model sees | screenshots / full DOM every step | ~6k-token feature slice, once |
| On failure | rerun from the start | resume at the failing step |
| Exploration | live clicking | read source (free) + 1 a11y snapshot per screen (cached) |
| Data setup | click through UI | API seeding via the page's own token |

Target: first journey on a new app ≈ minutes (dominated by one login + captcha + probe); later journeys reuse every cache.

### 0.1 Evidence from the previous agent, and what it changed here

| Finding (prev agent, 4,380 calls) | Change in this design |
|---|---|
| Time went to **diagnosis**, not model latency: 54% shell, 13% `hold_eval` on a parked page, 11% code archaeology | The LLM has **no tools**. Diagnosis is one deterministic **failure bundle** captured at the red step (§1 ⑦), not an open-ended probe loop |
| **Driver bugs fixed as glue**: the same Flutter-semantics root cause re-proved 3×, ~590 evals over ~4 root causes | Heal has 3 verdicts — `test` (patch the journey), `driver` (fix it **once in `driver-utils`**, never in journey glue), `app` (product bug: stop, report). The SDK is read-only. A mechanical gate refuses journey patches for driver-class signatures, and each driver fix is filed under its signature, so the next journey inherits it instead of fighting it again |
| Flutter semantics lies ≈ **50% of lost time** (ghost nodes, emptied tree, empty option labels, recycled ids/rects, tree ≠ pixels) | Fixed **once, in `driver-utils`** (wraps the SDK, never edits it), deterministically — phase 1 of the build, against wallet-admin's replica of that taxonomy (§6) |
| Popup race: shell renders before options; early clicks are silent no-ops | `select` waits until the option list is non-empty **and stable** for 2 ticks, then verifies the selection took |
| **False green**: a phase wrapper swallowed mid-journey failures | Emit writes **one cucumber step per DSL step** (no wrappers). Green requires the cucumber messages to show exactly *N* passed steps for *N* DSL steps |
| Think-loops (144 stall-cuts), context at 101k median | Each LLM call is fresh, single-purpose, ≤ ~10k tokens, hard-capped; a repeated error signature or repeated patch stops healing instead of looping |
| Re-diagnosing after handovers | No handovers: state lives in files (`findings/`, `heals.json`, caches), not in a context window |
| Parked browser died with its parent 3× | The browser runs as its **own process** (`launchServer`); the agent connects over its endpoint and reconnects after a crash, so the held page survives |
| Logins every generation; cold resets wiped the bank | One login per run; nothing in the agent deletes the bank except a probe that proves it invalid |
| 90–107 s waits on dead channels | Network-aware waits: an API request pending longer than `OMNIQA_DEAD_REQUEST_MS` fails the step at once, naming the endpoint |
| Leftover rows; empty dropdowns that were really 403s | Run namespace (§3); the failure bundle includes that step's API responses, so a 403/empty payload is classified as data/permission, not UI |
| **Kept**: hold-first on red, walk-once gate, teaching refusals, evidence-file-per-finding, per-call progress log | Hold = held page in the browser server. Walk-once = ⑥ is the walk, and ⑧ emits only after it. Lint errors are teaching messages. `findings/<sig>.md` + artifact per driver/app finding. Progress log gains LLM calls (latency, tokens) |
| GLM-Flash did **not** hallucinate targets or break JSON | Lint stays (it's free), but repair is rarely needed; prompt effort goes into the heal verdict instead |

---

## 1. Pipeline

```
feature name
   │
   ▼
① find ──────── no LLM · plain grep, no per-language patterns
   feature words (+ simple variants: settlement-config, settlementConfig, SettlementConfig)
   → candidate files in FE + services, ranked by hit count
   │
   ▼
② slice ─────── 1–2 LLM calls · cached by the files' content hash
   LLM reads the candidate files → slice.json (≤ ~6k tokens):
   screens/routes, endpoints + bodies, validation messages, and the API paths each screen calls.
   One grep pass for those API paths finds the OTHER screens that use them ("create here, shows there"),
   and those files get one more read.
   │
   ▼
③ probe ─────── no LLM · one login for the whole run · cached by route + build hash
   visit each sliced route, record a compacted aria snapshot; sniff the app's
   Authorization header from its own API traffic → API client for seeding (same session)
   │
   ▼
④ plan ──────── 1 LLM call
   slice + snapshots + coverage rubric → Journey DSL (JSON)
   │
   ▼
⑤ lint ──────── no LLM            ──fail──► repair (1 LLM call, errors only) ─┐
   every target exists in its screen's snapshot or the slice's string set;     │
   every api step matches a slice endpoint + required fields                ◄┘
   │
   ▼
⑥ execute ───── no LLM · one persistent page, step-by-step interpreter over InteractionService
   │  step i fails
   ▼
⑦ heal ──────── page stays held · deterministic first, LLM last
   bundle (captured once): error, live aria snapshot, screenshot, this step's API requests+responses, console
   classify: known driver signature (findings/) → driver · 4xx/5xx contradicting the slice → app
   a. ambiguous → exact/nth   b. text drift → single fuzzy match ≥0.85 in live snapshot
   c. slow → one retry at 2× timeout   d. LLM: {failing step, bundle, slice strings}
      → {verdict: test, patch steps[i..j]}
      | {verdict: driver, fix in driver-utils + findings/<sig>.md, then retry step i}
      | {verdict: app, evidence}  (stop; never heal a real bug green)
   resume at i; if the page is no longer where step i expects, replay from the last `open` checkpoint
   │  all steps green
   ▼
⑧ emit ──────── no LLM · DSL → features/<feature>.feature + steps/<feature>.steps.ts
   one confirmation run through the existing cucumber runner → green = done
```

### 1.1 Semantics triage: root cause in seconds, not 40 min

The old agent *explored*: a weak model wrote a JS probe, read it, guessed, wrote another (164 evals in one 52-min window). It had no baseline, so it couldn't tell what had changed. It only looked at the DOM, so "tree ≠ pixels" was invisible to it. And nothing it learned survived the run. Here, diagnosis is **classification plus experiment**:

**A. Baseline.** After every passing step, store a ~1 ms tree fingerprint: node count, `id → label` map, dialog count, rects of the named nodes. At a failure, "what changed since the last good step" is a diff, not a hunt.

**B. One triage probe.** One `page.evaluate` (<200 ms) plus one screenshot crop returns a fixed **symptom vector**:

| Field | Catches |
|---|---|
| `nodes`, `baselineNodes`, `placeholderPresent` | emptied tree, semantics switched off |
| per candidate: `role name rect tappable inert inViewport hitOk` (`hitOk` = `elementFromPoint(centre)` lands inside the node) | ghosts, dupes, tree ≠ pixels, occlusion |
| `recycledIds` (same id, label differs from baseline) | recycled ids/rects |
| `dialogs` vs baseline | lingering dialog ghosts, reverse ghosts |
| `emptyLabelOptions` | option rows with empty labels |
| `inflight` (API requests + age), last status codes | popup race, dead channel, 403 that looks like an empty UI |
| `pixelDelta` / `mutations` / `network` since the action | silent no-op tap |
| `inSource` (target string is in the slice but absent from the tree) + scrollable present | virtualised / lazy list |

**C. Decision table → signature → fix** (lives in `driver-utils/signatures.ts`):

| Signature | Rule over the vector | Experiment (= fix) |
|---|---|---|
| `TREE_EMPTIED` | `nodes≈0`, host present | re-enable semantics, wait for first mutation |
| `GHOST` | >1 candidate, exactly 1 `tappable && hitOk` | filter to live nodes |
| `TREE_PIXEL_MISMATCH` | 1 candidate, `hitOk=false` | settle 2 frames, re-read rect, coordinate tap |
| `RECYCLED` | target id ∈ `recycledIds` | re-resolve by name immediately before acting, never reuse handles |
| `EMPTY_OPTION_LABELS` | options present, names empty | match by order or neighbouring text; else one vision read of the crop |
| `POPUP_RACE` | popup open, 0 options, request in flight | wait for the request, then for stable options |
| `SILENT_NO_OP` | no pixel delta, mutation or network after the tap | coordinate tap after settle |
| `STALE_LABEL` | text mismatch, label changes on re-poll | poll until the label converges |
| `VIRTUALISED` | `inSource`, not in tree, scrollable present | scroll within the container |
| `CANVAS` | target inside a canvas container | vision only |
| `DATA_REFUSAL` | empty UI + 4xx in `inflight` | not a driver bug → `app`/permissions verdict |

**D. Confirm by experiment, not argument.** Rank the matching signatures. Apply each fix on the **held page** and retry the step once (seconds each, max 4). The first fix that turns the step green *is* the root cause. Write `findings/<sig>.md` with the vector and the fix, so the next occurrence is a table lookup.

**E. Unknown vector.** The LLM gets only the vector (~1–2k tokens) plus the list of available experiments, and must **pick an experiment**. Free-form JS is not an option. If none works: verdict `driver:unknown`, save the bundle, and add a replica widget to wallet-admin so it becomes a known signature.

**F. Bench.** `wallet-admin/portal/lib/hard.dart` already has a widget per class (GhostNode, GhostHost, StaleLabel, VTable, SearchPick race, canvas chart…). A self-test drives each one and asserts that triage names the right signature, so the classifier is proven here before it meets the work app.

Budget: probe <1 s; known signature 5–20 s; unknown ≈ 1 LLM call + ≤4 experiments ≈ 1–3 min.

Learned heals go to `.omniqa/agent/heals.json` (`screen + intended target → what worked`), and the next plan for the same app is given them, so the app gets cheaper over time instead of paying the same fixes again.

---

## 2. Journey DSL (what the LLM writes, what lint checks, what emit compiles)

```jsonc
{ "feature": "Settlement Config", "ns": "qa7f3a",          // run namespace, prefixes all created data
  "steps": [
    { "do": "api",    "call": "POST /config/create", "body": {...}, "as": "seeded", "repeat": 11 },
    { "do": "open",   "screen": "/settlement-configs" },
    { "do": "fill",   "target": {"label":"Value"}, "value": "${ns}" },
    { "do": "tap",    "target": "Get Settlement Configs" },
    { "do": "see",    "target": {"text":"No settlement configs found"} },
    { "do": "tap",    "target": "Add New Settlement Config" },
    { "do": "select", "target": {"label":"Sub Product"}, "option": "SP1" },
    { "do": "tap",    "target": "Submit" },
    { "do": "see",    "target": {"text":"Sub Product is mandatory"}, "why": "validation" },
    { "do": "page",   "row": {...}, "next": "Next", "find": "${ns}-11" }   // pagination
  ],
  "cleanup": [ { "do": "api", "call": "POST /config/revoke", "each": "seeded" } ] }
```

Verbs map 1:1 to `InteractionService` (`open tap fill select see text page press`) plus `api`. `Target` is the SDK's own type — no new locator language. **Every verb resolves through the semantics tree** (role+name → label → text → testId).

**Vision policy: semantics is primary; vision is opt-in per target, never an automatic fallback.** The SDK falls back to vision on its own whenever DOM resolution times out. That would hide semantics gaps behind slow, paid screenshots. So `driver-utils` builds its main `InteractionService` **without** a `Vision` instance, which turns the fallback off with no SDK change. Vision runs only through a second, vision-enabled instance, and only for a target that triage has classified as genuinely hard:
- `CANVAS`: no semantics exist (charts, custom painters).
- `EMPTY_OPTION_LABELS`: only after order- and neighbour-text matching have failed.
- Captcha: unchanged; the SDK's `login()` already reads it with `Vision` directly.

A vision-routed target is recorded in `findings/` per screen + target, so it's a known, visible exception rather than a silent habit. The report counts vision steps per journey.

**Coverage rubric** given to the planner (it picks the parts that apply): empty state → create via UI → one validation error from the services source → appears in list → appears on the other screens the slice found → filter → pagination (seed via API until there are ≥2 pages) → update → state toggles → cleanup. Rule: anything that is *setup* rather than *the thing under test* is an `api` step.

---

## 3. One account: how it still goes fast

- **One login per agent run**, reused by every journey (SDK session + keepalive). The captcha is paid once.
- **Seeding via the live session**: token sniffed from the page's own requests, so seeding never needs a second login.
- **Run namespace** (`ns`) on every created record → filters isolate this run's data from seed data and from earlier runs; no reset needed.
- **Pipelining without a second session**: the LLM never needs the browser, so *plan* for journey N+1 runs while journey N *executes*.
- **Account #2** (you have max 2): not used in v0. Upgrade path: probe/crawl on B while A executes, or a permission-variant journey (viewer sees 403).

---

## 4. Scaling across teams

Per app, the team writes **one lane config** — no feature knowledge, no prompts:

```ts
// lanes/<app>/agent.config.ts
export default {
  sources: { frontend: '../wallet-admin/portal/lib', services: '../wallet-admin/server' },
  llm: { provider: 'claude-cli', model: 'claude-haiku-5-5', effort: 'high' }, // or { provider:'openai', baseUrl, model:'glm-5.3-flash' }
  auth: /* the AuthSpec the lane already has */,
};
```

- **No per-stack code.** Source is found by plain grep and understood by the LLM, so a Spring, Go or FastAPI team needs no new patterns. The deterministic parts (`driver-utils`, triage) depend only on Flutter's web-engine DOM contract (`flt-semantics`, `flt-tappable`, `flt-semantics-placeholder`, ARIA roles, rects, `elementFromPoint`), which is the same in every Flutter web app. An engine upgrade that renames those attributes is one place to update.
- **LLM provider** is one function `complete(system, user) → JSON`; adapters: `claude-cli`, `openai-compatible` (GLM, gateways).
- **Prompts written for a weak model**: one task per call, JSON-only, schema + a worked example, temperature 0, never "explore and write" in the same call.
- **Caches** are content-hashed under `.omniqa/agent/`, so the same commit never pays for indexing or probing twice.

---

## 5. Module map

```
packages/agent/src/
  cli.ts        omniqa-agent <feature> --lane lanes/<app>
  llm.ts        provider adapters + JSON extraction/retry
  find.ts       grep feature words → ranked files        (①)
  slice.ts      feature → slice.json                    (②)
  probe.ts      aria snapshots + token sniff            (③)
  dsl.ts        types + lint                            (⑤)
  plan.ts       prompt + repair                         (④)
  exec.ts       interpreter + checkpoints               (⑥)
  heal.ts       deterministic heals + LLM heal + verdict (⑦)
  emit.ts       DSL → feature + steps                   (⑧)
packages/driver-utils/src/   wraps InteractionService (same verbs, same Target type); SDK untouched
  flutter.ts    live-node filter, fresh-box coordinate tap, hit-test check, tree-empty recovery, stable-options select
  signatures.ts failure signature → fix registry (what findings/ points at)
lanes/wallet-admin/   new lane: AuthSpec, interrupts, agent.config.ts
```

## 6. Build order

1. **Build `driver-utils` (a layer over the SDK, which is never edited) against the semantics taxonomy** wallet-admin already reproduces (ghosts, reverse ghosts, scroll, dupes, canvas, toasts, boot order): live-node filter (`flt-tappable`), re-resolve the box right before a coordinate tap, hit-test the box centre before tapping, re-enable semantics when the tree empties, stable-options `select`. A `wallet-admin` lane proves it with hand-written journeys first. This is the ≈50% item, and no agent design can buy it back later.
   **[as built 2026-12-01]** `packages/driver-utils` + `lanes/wallet-admin/bench.ts`. What the bench taught (each is now an engine-level rule, no app text):
   - A dropped tree leaves the engine's 2 root wrapper nodes, not 0 → `TREE_EMPTIED` = ≤3 nodes and no placeholder.
   - An API error is often the very message the journey expects → `DATA_REFUSAL` ranks last and is the verdict only when no driver fix worked.
   - Pickers that drop a first page do it per request → `POPUP_EMPTY` reopens up to 3× (only while a `select` is open; the opener is cleared afterwards so it can't be re-tapped from another screen).
   - **Reverse ghosts**: a dismissed dialog's copy (role region, still tappable) sits *on top of* the next dialog and wins the hit-test. Rules: while a modal is open, only nodes inside it are actionable; a covered target is activated directly on its element; every tap must prove an effect (tree/URL/request) within 1.2 s, else one direct activation, else `SILENT_NO_OP`.
   - `see`/`text` need only "on screen": text is visible even under a stacked copy; duplicates prefer the dialog's copy, else the topmost.
   - Taps wait for the target's rect to be stable for one tick (entrance animations).
   - A dialog hiding the target is `BLOCKED_BY_DIALOG` (test verdict, quotes the dialog text) — never auto-closed, since that could mask a bug.
2. Browser server + held page + failure bundle + network-aware waits.
   **[as built 2026-12-01]** `driver-utils/src/hold.ts`: Chromium runs as its own detached process reached over CDP; tabs live in the default context, so a new agent process reattaches to the logged-in tab in ~50 ms (in-memory token intact) instead of logging in. `Driver.bundle()` writes screenshot + semantics snapshot + the step's API calls (bodies of 4xx/5xx) + console errors + the triage result once, while the page is held. `DEAD_REQUEST` (`OMNIQA_DEAD_REQUEST_MS`, default 15 s): any API call pending that long fails the step at once with an app verdict and no fix attempts.
3. **[as built 2026-12-01]** `packages/agent` (`find.ts`, `slice.ts`, `probe.ts`, `llm.ts`, `cli.ts`) + `lanes/wallet-admin/agent.config.ts`. Settlement Config: 6 source files found by grep; 2 LLM calls (read, then a *delta* follow-up with requested definitions + screens sharing the API paths) → 5 screens, 10 endpoints, all 20 create validations verbatim and in server order, cascade/toast/race/seed notes, and a list of what it could not verify. Cached by file content: re-run 6 ms. Probe walks every screen in-app via the slice's `reach` labels (5/5 reached, ~2–4 s each, cached per build hash) — which also verifies those labels, and fills what source left unclear (e.g. the revoke dialog's "Type to confirm" field and initially disabled Confirm). The probe sweeps interrupts before each snapshot: an idle-expired session during a long LLM call once produced a "Session Invalid" snapshot, now re-walked instead of cached. Cost: first slice ≈ 3 min at Haiku 5.5 high; **slice now runs at medium** (`effortFor: { slice: 'medium' }`): measured side by side, identical endpoints / required fields / validation messages, 6 screens vs 5 once the prompt requires one entry per screen, form mode and confirm dialog — 121 s vs 184 s. Plan and heal stay at high. Same feature, same code, same build: slice 5 ms + probe 26 ms. A dialog that ignores Escape and its barrier (type-to-confirm) is never closed by guessing a button: the probe reloads and logs in again.
   Original plan: find → slice (LLM, cached) → probe. Check: the settlement-config slice finds the list screen, the form, `/config/*`, and its validation messages.
4. DSL + lint + interpreter, driven by a hand-written DSL file (still no LLM).
   **[as built 2026-12-01]** `agent/src/dsl.ts` (journey JSON + lint), `exec.ts` (interpreter), `omniqa-agent run <journey.json> --lane <lane> [--resume <dir>]`, and `lanes/wallet-admin/journeys/settlement-config.json` (hand-written, 40 steps + 2 cleanup). GREEN twice in a row in ≈53 s (+ ≈12 s API cleanup): empty state → server validation → full UI create → listed → 11 records seeded via API → page 1/2 and 2/2 → filter to exactly one → the UI record `gone`. Seeding uses the app's own bearer token, sniffed from its traffic: no second login, no second account. A red step writes `state.json` (variables + step); `--resume` restarts there on the held page: a fix at step 31 re-ran in 7.3 s instead of 56 s.
   What the run taught (all engine/HTTP-level):
   - Canvas-only option rows (no semantics name): the option's position comes from the list the app just fetched; tap that row, prove it by the opener's label (`EMPTY_OPTION_LABELS`, no vision).
   - A fix changes the page; after a failed retry the driver re-diagnoses and queues new signatures (an empty popup, reopened, revealed unnamed rows).
   - Input masks reformat typing ("1234 5678 9012"): fill verifies the characters, not the separators.
   - Lint tests regexes against snapshot names, not raw YAML lines; unseen labels warn (UI that appears after an action), structural problems error.
   - Bundles include the previous step's API calls: "what did the last action trigger" is usually the question.
5. plan + heal with the LLM; emit; confirmation run. Done = settlement-config journey green from `omniqa-agent "Settlement Config"`.

## 7. Not in v0 (with the trigger to add it)

- Vision-based planning: only if snapshots prove too thin on a real app.
- Multi-journey discovery for a whole app: v0 is one feature → one journey (with branches as scenarios).
- Account #2 parallelism: when a single-account run is shown to be browser-bound, not LLM-bound.

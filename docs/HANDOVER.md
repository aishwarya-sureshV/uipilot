# OmniQA UI agent: handover (2026-12-01)

Read this first, then `docs/AGENT.md` (design + "as built" notes). Nothing is committed yet: `git status` in `~/Documents/omniqa` shows `docs/AGENT.md`, `docs/HANDOVER.md`, `packages/agent/`, `packages/driver-utils/`, `lanes/wallet-admin/`, and `package-lock.json`.

## Goal (user's words, condensed)
Input: only a feature name. The agent discovers the UI journey from frontend + services source and the live app, writes it, fixes issues itself, and ends with a **green journey** in **Gherkin** on the user's cucumber+Playwright SDK (`packages/sdk`). It must scale to other teams and apps (Flutter web). Target environment: **one account** (max 2), a second tab kills the first; a fast model (e.g. GLM 5.3 Flash) behind a **Claude-Code-like harness** with **128k input / 32k output per response**. Here: `claude -p`, Haiku 5.5, high effort.

## Standing rules from the user (also in memory)
- **No caps anywhere.** A run ends only at GREEN or a CONFIRMED app bug. Stuck = escalate (heal, then re-plan from checkpoint, then re-plan from scratch, alternating). Time budgets are not acceptable; focus on speed.
- **Claude fixes only tool/harness bugs.** Never author, edit or prune agent outputs: journeys, heals, lessons, learned driver fixes, findings. Don't change the tool between a run's start and its result. Label each change "tool bug" or "agent shortfall".
- Don't hand the user code tasks (no Learn-by-Doing). Claude starts and stops servers itself.
- **Clear everything before each feature run** (from-zero measurements): `lanes/wallet-admin/{artifacts,features,findings,lessons.json,.omniqa}`, `journeys/*.agent.json`, `packages/driver-utils/learned/*`, held browser, server data (restart).
- Parallelise as much as possible; LLM calls don't use the app account.
- Test only on `wallet-admin` until told otherwise.

## Layout
- `packages/sdk`: the user's SDK. **Read-only.**
- `packages/driver-utils`: Flutter-semantics driver over the SDK (built with `tsc`, so run `npx tsc -p .` after edits). `src/flutter.ts` (probes, hit-test, typing), `src/signatures.ts` (15+ signatures + verdicts), `src/driver.ts` (verbs, triage queue, fixes, **learned-fix loader** + restricted FixKit; "done" only if the fix acted), `src/hold.ts` (held Chromium over CDP, survives agent restarts), `learned/` (agent-written fixes, loaded at runtime).
- `packages/agent` (runs as raw TS, no build):
  - `cli.ts`: `omniqa-agent "<feature>" --lane <lane>`, `"A" "B"` (multi), `slice`, `run <journey.json> [--resume dir]`.
  - `agent.ts`: the loop. Slice, probe, **live-traffic slice check**, plan or reuse, execute, then heal / learn / escalate; then the **review gate**, regression (unit + bench), emit, cucumber confirmation. `runMany` = parallel slices, then per-account workers.
  - `index.ts`: **LLM discovery (default)**. LLM-written card per file (cached by content hash, parallel, concurrency 8), then LLM search over the cards (sharded under the input cap). **Wired in, but not yet used by a feature run.**
  - `find.ts`: grep + link-following (`discovery: 'grep'` fallback); `batches()`.
  - `discover.ts`: observed API calls from the probe, `missing()`, path-tail search, guided search, vocabulary + phrase resolution.
  - `slice.ts`: LLM reads code into a slice (`augment`, `unionMerge`, `merge`).
  - `plan.ts`: plan, heal (whole journey + run variables + lesson field), replan, assertions.
  - `learn.ts`: driver-fix search. 20 min/gap, 3 parallel hypotheses per round (targeting / timing / method), verified on the held page, "notDriver" exit.
  - `exec.ts`: interpreter, TokenSniffer (bearer token for API seeding), keepAlive, replay after an interrupt, empty-assertion evidence.
  - `review.ts`: grounding, masked-expectation, vacuous-assertion, LLM intent review, `review.md`.
  - `dsl.ts`: journey language + lint.
  - `gherkin.ts`: single phrase table (journey ⇄ Gherkin), round-trip tested.
  - `emit.ts`: `.feature` + frozen `.screens.json`.
  - `cucumber.ts`: generic step library (two defineSteps: doc-string / not).
  - `llm.ts`: `claude-cli` (configurable `cli`, `args`, `promptVia`, `parse`) and `openai` adapters, truncation retry, `tokenReport`.
- `lanes/wallet-admin`: `agent.config.ts` (sources, llm, keepAlive, bench, discovery), `app.ts` (held browser + login via the test captcha hook), `bench.ts` (driver regression bench, 6 hostile cases), `support/journey.ts`, `journeys/settlement-config.json` (hand-written reference; keep).

## How to run
```bash
cd ~/Documents/wallet-admin && PORTAL_PORT=8090 TEST_CAPTCHA=1 node server/index.js   # in the background; API :8081, auth :9000
cd ~/Documents/omniqa && node packages/agent/src/cli.ts "View Transaction" --lane lanes/wallet-admin
node lanes/wallet-admin/bench.ts                      # driver regression
(cd packages/driver-utils && npx tsc -p . && node --test test/)   # 16 tests
(cd packages/agent && npx tsc -p . && node --test test/)          # 36 tests
```
**State at handover:** the wallet-admin server and held browser are **stopped**, and all run state is **cleared** (ready for a from-zero run).

## Results so far (wallet-admin, Haiku 5.5 high)
| Feature | Result | Notes |
|---|---|---|
| Settlement Config | GREEN (earlier build) | 55/55 cucumber, 271 s, 3 LLM calls |
| Auto Top Up Config | RED after 5 runs (old give-up rules) | ~20 journey heals (wizard misread, money mask "1" = 0.01); 2 driver fixes learned. **Re-run under the no-cap loop + review gate** |
| Limits | GREEN 59/59 cucumber, 43.5 min, 45 LLM calls, 13 heals, 7 escalations, 3 learned fixes | Coverage partial: mapping screens used a seed limit and no mapping was submitted. Ran before the review gate existed; would fail it |
| View Transaction | not finished | 1st attempt: grep found 1 screen / 0 endpoints. 2nd (link-following) was stopped to use LLM discovery. **Next: run it from zero with LLM discovery** |

Learned driver fixes the agent wrote itself (all cleared since): COVERED_TAP_TARGET, LABEL_ON_CONTAINER_NAME_SUFFIX, DIGIT_FILL_WRAPPER_INERT, PICKER_VIRTUALISED_UNSELECTED, PICKER_ZERO_RESULTS_STALE, TARGET_BELOW_FOLD / OFFSCREEN_TARGET / TAPPABLE_BELOW_FOLD_NO_LIVE (same root cause, 3×). Most verified on the 1st attempt, in 23–46 s.

LLM discovery check: correct files for "View Transaction", "Settlement Rules" and "freeze a customer's wallet" (a description); index 31 s (4 calls), search 7–13 s, ~7.6k input tokens.

Token peaks: input 30.6k (slice), **output up to 40k (replan) — over the target's 32k output cap**.

## Next steps, in order
1. **View Transaction from zero with LLM discovery** (clear everything first). Check `features/view-transaction.review.md`, the cucumber count, and coverage by hand.
2. **Output-cap work for the target model:** `maxInputTokens` / `maxOutputTokens` in the lane llm config; size slice batches from it; trim heal/replan context near the cap; tell planners their output budget (short `why`); `effortFor: { replan: 'medium' }` in the work lane; flag >80% in `tokenReport`.
3. Feature 1 (Auto Top Up Config) from zero under the new loop.
4. **Learned-fix dedup:** before saving, if an existing learned fix's `match()` fires on the failure, extend it instead of adding a near-copy.
5. Per-case sections in the emitted features (planner tags the coverage case; report per case); friendlier phrases.
6. **Portability** (distribution: an internal npm registry): build `packages/agent` to `dist` with a bin; learned/lessons/findings into the user repo's `.omniqa/`; auth as config data (generic held-browser login); `omniqa-agent init` + `doctor`; prove with `npm pack` into a scratch repo. Don't publish (that's the user's step).
7. **The target harness (`<your-harness>`):** its flags differ from Claude's (`-p PROMPT` as an argument, `--output-format`, `--max-steps`, `--cwd`; no system-prompt/tools/model flags). The user ran the test commands and **got no output**; the diagnostic commands (exit code, plain/json/stream-json, `--max-steps 1`, `--export`) are still waiting for their reply. The adapter supports `promptVia: 'arg'` (120 KB guard), custom `args` and `parse`. Ask whether a direct OpenAI-compatible GLM endpoint exists (cleaner).
8. **Invoice Ninja** (approved by the user after the wallet features): Flutter admin-portal + Laravel backend via the official dockerfiles. Needs Docker Desktop running (not running now). Downloads need the user's go-ahead (already given for this repo).
9. **Toll platform issuer** (`~/Documents/toll-platform`): only after the above, per the user.
10. Monorepo batching quality: split batches lost validation messages (19 vs 30); group batches by related code and shared helpers before relying on them.

## Known open issues
- Coverage floor counts assertions; empty ones are caught only by the review gate (new, not yet exercised in a full run).
- `catalog.dart` outranks `txn.dart` in grep link-following (irrelevant with LLM discovery).
- Vision fallback with Haiku is weak on captchas (4/4 misreads at low; Haiku 5.5 returned empty).

## Nightly run 2026-12-02 (stopped at 05:50: Claude session limit, resets 06:40 IST)
Tool fixes, all "tool bug", each with tests (driver-utils 16/16, agent 43/43, bench green):
- driver: Flutter web marks a selected segment/tab with `aria-current`. Nodes now carry `selected`, the fingerprint reads aria-current/pressed, and a tap on an already-selected item counts as done. This caused run 1's false "APP BUG (confirmed)" on the Credit filter.
- driver: outline/fingerprint read labels written as text content (newer Flutter), not only aria-label.
- `run` replays a journey against its `basedOn` slice.
- review gate grounding: passed see/text/page/tap count as seen live; template-aware source match (numbers, one run of words/ids, regex skeletons, anchors). False masked/ungrounded flags blocked runs 2, 3, 4 and 7.
- `tap.holdMs` (press-and-hold) across DSL/exec/driver/Gherkin ("I press and hold … for N ms") and FixKit `holdNode`. Verified live on the wallet freeze dialog.
- `${a.items[0].x}` bracket paths render; any unparsed `${…}` now fails loudly instead of being typed into the app.
View Transaction: 7 from-zero runs. Runs 3, 5 and 7 reached journey GREEN; none passed the review gate before stopping. Logs: scratchpad runs/.
Invoice Ninja: lane `lanes/invoice-ninja` (env.sh = from-zero server reset + Flutter UI + company name; two-step login). The served UI is the new Flutter app `~/Documents/ninja/app` @ v5.1.35, not admin-portal. Run 1 indexed 4760 files in 646 calls (~37 min), then died on the LLM session limit during slicing.
Open: (1) TOOL BUG: runMany indexes once per feature in parallel (3×646 calls); memoise buildIndex per cacheDir. (2) driver: `see {text}` should match accessible names (row/pager text lives in group labels); virtualised-table scroll to an off-screen row. (3) the LLM adapter should wait out a session limit instead of crashing the run. Then: rerun Ninja and View Transaction from zero.

## Session 2026-12-02 (morning): discovery redesign
Tool fixes, all "tool bug", with tests (agent 47/47, driver-utils 16/16, wallet bench green):
- `buildIndex` memoised per cacheDir+roots (in-process promise): runMany's parallel features share one index build (verified live: one 646-call build, not 3×).
- claude-cli adapter waits out "You've hit your session limit · resets HH:MMam" (`limitWaitMs`) and retries; no cap.
- A timed-out LLM call is retried once, one effort level lower.
- Search shards share one pool of 8 (run 2 started ~100 CLI processes at once; all timed out at 300s).
- driver: `see {text}` also matches a whole-word run inside an accessible name (row/pager group labels); VIRTUALISED wheels over the biggest scrollable, down then up.
- **Discovery redesign (default `discovery: 'agent'`)**: one read-only `claude` session per feature (Read/Grep/Glob over the source roots) returns the slice JSON, instead of index (646 calls, ~35 min) + search (~100 calls) + batch slice (100 calls, ~45 min, ~267s each from contention). Measured: Ninja Create Client 75–80s / 1 call, Create Invoice 86s, Enter Payment 103s, wallet View Transaction 88s. `llm`/`grep` discovery still selectable. Review grounding uses the whole source tree, so it is unaffected.
- Agent source paths normalised (`sourceRel`: absolute, root-relative or repo-relative; non-existent dropped). Run 4's Create Invoice slice had 0 sources before this.
- Probe failures are now logged per screen (`probe ✘ id: error`).
Runs: Ninja 1 (timeout crash after index), 2 (search contention crash), 3 (stopped mid-journey for the redesign), 4 (agent discovery; stopped to fix sources + probe logging). Run 3's "blank email accepted" app-bug claim is FALSE: `StoreClientRequest.php:62` makes `contacts.*.email` nullable.
Open: (1) run 4 probed 0/17 screens (run 3: 13/24); cause unknown until a run with the new probe logging (suspect sidebar glyph labels needing the learned PLACEHOLDER_GLYPH_NAME fix, wiped from zero). (2) Rerun Ninja ×3 and wallet View Transaction from zero; record timings and LLM calls.

## Session 2026-12-02 (afternoon/evening): Ninja runs 4–27
All "tool bug" unless noted; agent 56/56, driver-utils 16/16, wallet bench green.
- Probing (0/17 → every walkable screen): lane closes Ninja's first-run welcome overlay (lane harness); driver matches decorated nav names (U+FFFC) on any role, incl. a selected item exposed as `group`; discovery reach labels cleaned (`cleanLabel`, `*row*` not probed); `goHome` reloads when nav is hidden; `open`/probe arrive by route for empty or one-tap reach (`arriveByRoute`). NOTE: the reload-based fallbacks break on bearer-in-memory apps; the work branch's evidence-ranked goHome + measured home.yaml + arrival proof should replace them.
- Plan checker: dotted/array fields (`hasField`), "required" a warning, unknown cleanup endpoint a warning, `samePath` (API prefix, :id/{id}/${x}), slice endpoint paths/methods cleaned; checker rejections logged. Screens merge by route+title (run 9 lost 3 of 6 screens → 57 silent re-plans).
- Execution: token sniffer takes any credential header/cookie (Ninja X-API-TOKEN); api steps send Accept: json, never follow redirects, readable non-JSON errors; call path completed with the known API prefix (`withKnownPrefix`).
- Loop: rejected heal patch goes back to the healer once (`healChecked`); product-bug claims source-checked by a read-only agent session (two false claims refuted with file:line); step-tied review findings healed in place; pre-flight review of the plan's coverage with one re-plan; planner/healer told the gate's assertion rules; reviewer told the engine's semantics.
- Grounding corpus includes the project's English translation files.
- Driver: `fill` via a zero-size labelled proxy input; retype on dropped keystrokes; `text` on an input returns its value; regex text matches rows split across children/lines (`hasText`).
Ninja results: Create Client first GREEN in 8.2 min / 20 LLM calls (run 23, 7 heals, 0 escalations); review gate not passed yet (19 → 13 → 9 findings over rounds); Create Invoice / Enter Payment journeys not reached (serial on one account). Run 3's and run 10's "app bugs" were false (verified in source).
Open: Ninja to GREEN+gate+cucumber; wallet View Transaction from zero; replace reload fallbacks with arrival proof; parallel accounts per feature.

# Downtime Dispatcher: Leader Election + Shared Coordination File

The herdr plugin's **downtime worker** (decomposed into a re-export barrel,
`packages/herdr/src/downtime-worker.ts`, over ~24 sibling modules — see
[Module layout](#module-layout))
uses local-LLM idle compute to advance the worklog backlog automatically
(dispatch `/skill:audit`, `/skill:plan`, `/skill:implement`, scheduled
prompts). The 2026-08 refactor (work item **WL-0MST3OJ8S0001ROL**) changed the
dispatcher from "every herdr instance polls the llama-proxy and dispatches" to
a single-leader model: **one elected leader** handles all proxy polling and
dispatch while the other herdr instances coordinate instead of polling.

This page is the deep-dive reference for operators and agents. The
package-level overview lives in
[`packages/herdr/README.md`](../../packages/herdr/README.md) *Downtime worker
(local-LLM idle dispatch)*.

The Pi Durable migration evaluation (WL-0MWXBZEYH001GFBX) maps this dispatcher
against `@earendil-works/pi-durable` and concludes the orchestration layer should
stay here — see
[pi-durable-migration-evaluation.md](./pi-durable-migration-evaluation.md).

Audit lifecycle contract for epic children — what a parent audit may and may not
do to a child's status/stage, and how a producer recovers a demoted child — is
documented in [audit-child-lifecycle.md](./audit-child-lifecycle.md)
(WL-0MX58L8GA003HXM6).

## Dispatcher diagnostics: TUI vs CLI (WL-0MX7YMCBH002L1LQ)

The downtime dispatcher runs **in the same process and pty as the interactive
worklist pane** (`src/start.ts` → `index.ts main()` → `runWorklistTui`). Its
diagnostic lines (host-budget skips, audit-tier skips, budget-reconciliation
failures, pane spawn/lifecycle warnings, local-starved warnings) therefore must
**not** be written straight to `process.stderr` while the TUI owns the
terminal: a hidden pane's auto-refresh is visibility-gated, so stray stderr
writes would sit on screen instead of being repainted away.

### The `DispatcherDiagnosticSink` seam

Every dispatcher diagnostic is emitted through an injectable sink
(`packages/herdr/src/downtime-worker.diagnostic-sink.ts`):

```ts
export type DispatcherDiagnosticSink = (message: string) => void;
```

- **Message contract:** the sink receives the diagnostic **body only** — no
  `[worklog-plugin] ` prefix and no trailing newline. The default sink adds both.
- **One bounded line:** a body which may carry arbitrary tool output is passed
  through `singleLineDiagnostic()` (`downtime-worker.diagnostic-sink.ts`) first
  — whitespace runs (including the embedded newlines of a raw `wl` JSON error)
  collapse to one space and the body is capped at 500 characters
  (`…[truncated]` marks a shortened body, the marker counting toward the cap).
  A multi-line `wl` error therefore can never break the sink's
  one-body-per-line contract, the log's line structure, or the rendered frame.
- **Default sink:** `defaultDispatcherDiagnosticLog` writes
  `[worklog-plugin] <message>\n` to `process.stderr` (byte-identical to the
  historical direct writes), so standalone/CLI callers are unchanged.
- **Resolution:** modules with a deps bag use `sinkFromDeps(deps)` (reads
  `deps.diagnostics`, else the default). Standalone helpers
  (`logHostAuditSaturation`, `emitHostBudgetSkipLine`, `paneLifecycleWarn`,
  `observeDispatchedPaneOutcome`) take the sink (or the deps bag) as an optional
  argument defaulting to the stderr sink.

The sites routed through the seam live in the six dispatch modules
(`downtime-worker.orchestrator-dispatch.ts`, `.dispatch.ts`,
`.dispatch-claims.ts`, `.budget-reconcile.ts`, `.route-outcome.ts`, `.pane.ts`);
no `process.stderr.write` remains in them.

The **tick-driven** sites inside the interactive dispatcher dependency factory
(`index.ts` `createDowntimeDeps`) are routed too, and no `process.stderr.write`
remains in that factory's object literal (WL-0MXLS9FW3006IFMN):

| Site | Diagnostic body | Sink resolution |
|---|---|---|
| `claimItem` | `Downtime claim failed for <item>: <wl error> [(another pane won the claim race — dispatch aborted)]` | `sinkFromDeps(this)` |
| `runPaneCloseReaper` | the pass's warnings (`onWarn`) and `Pane-close reaper: <error>` | `sinkFromDeps(this)` |
| `getDueScheduledPrompt` | the `migrateScheduledPromptState` / `loadScheduledPrompts` loggers (`scheduled-prompts: …`) | `sinkFromDeps(this)` |

Interactive, user-initiated feedback sites (`index.claim.ts`,
`index.background.ts`, `index.ts` `notify` / host-budget-gate /
background-dispatch notices, `worklist.ts` `[herdr] …` errors) and the
CLI/standalone entrypoints keep their own stderr behaviour — they never share a
pty with the rendered worklist frame.

### TUI-owned sink → bounded durable log

`index.ts main()` (the interactive path only) injects a TUI-owned sink built by
`createBoundedLogSink(<cwd>/.worklog/downtime-console.log)`:

- Diagnostics are **appended** to `.worklog/downtime-console.log` in the same
  `[worklog-plugin] …\n` form — one line per diagnostic (a body that arrived
  multi-line is collapsed by `singleLineDiagnostic()` and capped at 500
  characters) — **not** to the pane's pty.
- The file is **bounded**: past a 512 KiB soft cap it is rotated in place to its
  most recent ~half, so it can never grow without bound.
- **Fail-closed:** any filesystem error is swallowed — a broken log never crashes
  the dispatcher or blocks a dispatch.

CLI/standalone entrypoints never reach `main()`, so they keep the default stderr
sink.

### Observability of record is unchanged

The seeded decision/dispatch logs remain the source of truth:
`.worklog/downtime-coordination.log` (decision entries, including the
`host-budget-*` refusals) and `.worklog/downtime-dispatches.log` (dispatch
markers). `downtime-console.log` is an **additional** human-facing channel for
the dispatcher's stderr-style diagnostics; suppressing the pty copy discards
nothing indispensable.

### Immediate repaint on focus regain

While a pane is hidden its auto-refresh/sync are visibility-gated
(`createGatedTick`), so a stale frame can linger. On the hidden → visible
transition, `worklist.ts` `onPaneFocused` now calls `render()` **synchronously**
to paint the last-known (clean) frame **before** `doRefresh(true)` kicks the
async `wl` fetch — so the operator sees a clean list immediately instead of
waiting seconds for the fetch to land. The refresh then repaints with fresh data.

## Module layout (WL-0MVF3F9A7000HKP7)

`packages/herdr/src/downtime-worker.ts` is a **thin barrel** — a module-level
doc comment plus re-export statements only, re-exporting exactly the symbols
consumers import from `./downtime-worker.js` (Q2 refinement: unused exports
stay internal to their module). Every behaviour lives in the sibling modules
below; each one carries a doc comment stating its single responsibility.

| Module | Single responsibility | Key exports (consumer-facing) |
|---|---|---|
| `downtime-worker.constants.ts` | Tuning constants, floors/maxima, tier ordering and decision helpers | `DEFAULT_DOWNTIME_POLL_INTERVAL_MS`, `DOWNTIME_AUDIT_STALE_WINDOW_MS`, `DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS` (+ `HERDR_AUDIT_LEAK_GRACE_WINDOW_MS` override), `withTransientRetry`; re-exports `decisionHeaderToken` |
| `downtime-worker.decision-token.ts` | The short, stable header token for a no-dispatch reason (extracted from `downtime-worker.constants.ts` to stay under the split family's 1,000-line ceiling) | `decisionHeaderToken` |
| `downtime-worker.proxy-refusal-tokens.ts` | The ONE proxy refusal-reason → decision-log token mapping (the log's vocabulary of record never moves; the proxy's open reason is preserved verbatim in `proxyReason`) | `PROXY_REFUSAL_TOKEN_MAP`, `mapProxyRefusalReason`, `NEUTRAL_PROXY_REFUSAL_TOKEN`, `DOCUMENTED_PROXY_ADMIT_REASONS` |
| `downtime-worker.types.ts` | Pure-data type surface (status/slot/poller, candidates, claim/result, config/worker) | `LlamaStatus`, `DowntimeCandidate`, `DowntimeStage`, `RunningPanesResult`, `HerdrPaneRecord` |
| `downtime-worker.clamps.ts` | The ten `clampDowntime*` settings normalisers (floors/ceilings) | `clampDowntimePollInterval`, `clampDowntimeAuditBatchMax`, … |
| `downtime-worker.idle.ts` | Idle evaluation, idle-duration tracker, per-slot tracker | `evaluateIdle`, `isIdleStatus`, `createIdleTracker`, `createPerSlotIdleTracker` |
| `downtime-worker.poller.ts` | One `GET {proxyUrl}/llama/local/status` poll (fail-closed parse) | `parseLlamaStatus`, `fetchLocalStatus`, `createDowntimePoller` |
| `downtime-worker.admission-probe.ts` | The DRY-RUN local admission probe: ask the proxy for its OWN verdict (`POST /llama/local/reserve` + `dry_run: true`) without claiming a ticket; fail-open, no ContextHub-side capacity arithmetic | `createLocalAdmissionProbe`, `buildAdmissionProbeRequest`, `parseAdmissionProbeResponse`, `AdmissionProbeOutcome` |
| `downtime-worker.parsers.ts` | Raw `wl` CLI stdout → typed candidates/results | `parseNextCandidatesOutput`, `parseAuditCandidatesOutput`, `parseShowItemOutput`, `skillKindFromPrompt` |
| `downtime-worker.selection.ts` | Per-tier candidate selection, rotation, critical-first, dependency frontier | `selectNextCandidate`, `selectAuditCandidate`, `selectWithRotation`, `resolveDependencyFrontier` |
| `downtime-worker.pane.ts` | Pane identity, in-flight resolution, spawn invocation, pane-lifecycle monitor | `buildDowntimePaneArgs`, `spawnDowntimePane`, `monitorDispatchedPanes`, `parseHerdrPaneListOutput` |
| `downtime-worker.gates.ts` | Every "may the worker dispatch X?" decision (holds, depth, attempt budget, classification) | `classifyItemForDispatch`, `evaluateCriticalFirstGuard`, `readReviewQueueGate`, `isAttemptBudgetExhausted` |
| `downtime-worker.prep-supply.ts` | The READ-ONLY per-root prep-supply bucket classification (measurement vocabulary only — no I/O, no dispatch decision) | `PREP_SUPPLY_BUCKETS`, `classifyPrepSupplyItem`, `classifyPrepSupplyWindow` |
| `downtime-worker.prep-supply-report.ts` | The READ-ONLY per-root prep-supply report: merges the worklist read with the full per-root fallback, assembles the stable payload and renders the table (no I/O — reads arrive through an injected seam) | `buildPrepSupplyReport`, `collectPrepSupplyReport`, `renderPrepSupplyReportJson`, `renderPrepSupplyReportTable` |
| `downtime-worker.prep-supply-source.ts` | The report's ONLY I/O half: `wl worklist`/`wl list` reads, batched dependency edges (in-process, `wl dep list` fallback), rolling dispatch log | `createPrepSupplyReportDeps`, `parseWorklistItems`, `parseListItems`, `PREP_SUPPLY_FALLBACK_STATUSES` |
| `prep-supply-report-cli.ts` | The `worklog-prep-supply` operator CLI (`--root`, `--now`, `--json`) over the report core | `main`, `parsePrepSupplyArgs`, `PREP_SUPPLY_USAGE` |
| `downtime-worker.prompts.ts` | The prompt a dispatched pane receives (incl. blocked-questions instruction) | `buildDowntimePrompt`, `BLOCKED_QUESTIONS_INSTRUCTION`, `buildDowntimeDispatchComment` |
| `downtime-worker.dispatch-filter.ts` | The Herdr list-head FILTER pipeline (sequential safety filters; critical-first selector) | `selectCriticalFirstCandidates` |
| `downtime-worker.dispatch-cpu-gate.ts` | Host-CPU dispatch gate (host-utilisation seam) | `CPU_SATURATED_REASON` |
| `downtime-worker.dispatch-claims.ts` | The claim → admission → placement → reservation → marker → spawn pipeline for one selected candidate | *(internal to the dispatch entry)* |
| `dispatcher-claim-lifecycle.ts` | Durable claim-attempt evidence, retried claim-release with durable pending-release fallback, and the dispatch-record predicate feeding the sweep (SA-0MXQ493DA006RB9E) | `recordClaimAttemptEvidence`, `releaseClaimWithPendingFallback`, `claimHasDispatchRecord` |
| `dispatcher-claim-sweep.ts` | Automated sweep: executes pending-release entries and releases dispatcher-family claims with no dispatch record, no matching pane and no live lock holder; fail-closed on unavailable evidence | `runDispatcherClaimSweep` |
| `dispatcher-claim-sweep-pass.ts` | Cadence-gated worker pass for the sweep: runs on the first tick (startup) and every 5 minutes | `maybeRunDispatcherClaimSweepPass`, `dispatcherClaimSweepDue` |
| `downtime-worker.dispatch-placement.ts` | Dispatch pane placement resolution (project workspace + item-ID tab, per-prefix tab, legacy anchor), the fail-safe placeholder root-pane cleanup, and the `Dispatcher` workspace's initial-terminal retirement on the scheduled-dispatch success path (repoint-then-close) | *(internal to the dispatch entry)* |
| `downtime-worker.dispatch-contract.ts` | The dispatch pipeline's dependency boundary + event/outcome types | `DowntimeDispatchEvent`, `DowntimeErrorEvent`, … |
| `downtime-worker.dispatch.ts` | The dispatch entry point + the single `dispatchInFlightCount` (single-flight) | `dispatchDowntimeWork` |
| `downtime-worker.local-reservation.ts` | The local-capacity reservation handshake (wire contract, tolerant 429s, proxy-published sizing) | `createLocalReserver`, `parseLocalReservationResponse`, `buildLocalReservationRequest`, `estimateReservationTokens` |
| `downtime-worker.audit-availability.contract.ts` | The proxy audit-availability read's WIRE types + fail-closed parser (shipped path + numeric `0`/`1` verdict, sibling proxy item `LP-0MW95FYMH006XYNK`) | `parseAuditAvailabilityResponse`, `AuditAvailability`, `AUDIT_BUDGET_SATURATED_REASON`, `AUDIT_BUDGET_UNKNOWN_REASON` |
| `downtime-worker.audit-availability.ts` | The fail-closed audit-availability `GET` client — one bounded call, one typed outcome; consumed by the audit pre-check and admission (WL-0MWAMSDNW000SL0E) | `createAuditAvailabilityClient` |
| `downtime-worker.audit-lease.ts` | The audit-lease wire client (`acquire`/`renew`/`release`), item-derived session id, pure renewal decision helper and failure classifier (WL-0MWFJH3NW006F5GN, WL-0MXMH5P790053EKZ) | `createAuditLeaseClient`, `auditLeaseSessionId`, `decideAuditLeaseRenewal`, `classifyAuditLeaseRenewFailure`, `DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS`, `AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS`, `DEFAULT_AUDIT_LEASE_RENEWAL_BOUND` |
| `downtime-worker.audit-lease-renew.ts` | The audit-lease renewal SWEEP (WL-0MXMH5WB10025E19, parent WL-0MXM21EC800532WG): reads the host-budget ledger's `kind: "audit"` entries, re-derives the trusted live-pane projection every pass, renews or re-acquires via the lease client and emits lifecycle evidence — never releases a lease | `runAuditLeaseRenewPass`, `maybeRunAuditLeaseRenewPass`, `resetAuditLeaseRenewEpisodes`, `AuditLeaseRenewPassInput`, `AuditLeaseRenewPassResult` |
| `downtime-worker.stalled-resume.ts` | Prefer resuming a stalled pane in place over opening a new one | `resumeStalledWorkIfAble` |
| `downtime-worker.coordination.ts` | The coordination OFFER computation (the single most-important offer + the per-bucket nominees of the same window) | `computeMostImportantItem`, `coordinationTierRank`, `toCoordinationCandidate` |
| `downtime-worker.coordination-leader.ts` | Leader-side coordination dispatch (per-offer iteration), own-head fallback, check-in | `dispatchFromCoordination`, `runCoordinationCheckIn` |
| `downtime-worker.offer-selection.ts` | The leader's drain-aware tie-break over one entry's ADMISSIBLE offers (pure ordering arithmetic — never a gate, never a cross-root ranking) | `entryOffers`, `drainAwareRank`, `orderAdmissibleOffers` |
| `downtime-worker.fairness.ts` | Per-project fairness accounting: whole-set candidate ordering, the twice-in-succession run-length bound (machine-run-ledger-sourced with a decision-log fallback, fail-open), the fairness decision evidence and the no-dispatch per-root offer summary (additive `rootOfferSummary`, snapshot-derived, absent when no root is known — WL-0MXSUUC15006LB1J, WL-0MXSUUAVW0075ENX). The run-length ceiling is **the only enforced fairness bound** — ordering-only, with no hard even-share bound; held-peer fall-through emits `fairness-run-exceeded` (WL-0MXSUU7PP004ZOOM) | `orderCoordinationEntriesForDispatch`, `deferRunLengthCeilingRoot`, `RUN_LENGTH_CEILING`, `selectedRootForTick`, `readPreviousDispatchRun`, `dispatchDecisionFairness`, `rootOfferSummary`, `rootOfferSummaryFields` |
| `downtime-worker.fairness-selfcheck.ts` | Periodic fairness SELF-CHECK (WL-0MXPE9D5Y001G1F1, parent WL-0MXPCY08O002C0EQ R6/AC7): read-only evaluation of the decision log against the three documented thresholds (even share > 2×, `consecutiveRunLength > 2`, selection-override ratio), emitting one non-blocking `fairness-violation` record per breach — cadence-gated inside the leader's pane-maintenance path. Its even-share denominator is the window's **served projects** (distinct `dispatchingRoot`s), matching the *Counting rules* measurement denominator; it is non-blocking end to end (WL-0MXSUU7PP004ZOOM) | `evaluateFairnessSelfCheck`, `runFairnessSelfCheckPass`, `maybeRunFairnessSelfCheckPass`, `FAIRNESS_VIOLATION_REASON` |
| `downtime-run-ledger.ts` | Machine-scoped consecutive-run ledger (`~/.herdr/downtime/downtime-run-by-root.json`, one `{ root, runLength, at }` record written INSIDE the round-robin charge critical section on every consumed outcome) — the leadership-independent run-length source that replaced the per-leader decision-log tail (WL-0MWT3Z9M9002Z9BF, WL-0MWT54AR8005LMKN). Persists across a dispatcher restart by design — no reset, no age-out (WL-0MXSUU8SF005CDNT, verdict 2 of WL-0MXSI72TJ002NNH5) | `writeDispatchRunLocked`, `readCurrentDispatchRun`, `loadDispatchRun`, `RUN_LEDGER_FILE_NAME` |
| `downtime-worker.terminal-reason.ts` | The neutral terminal-reason precedence chain for a tick that dispatched nothing, attaching the audit rung's clarity evidence | `resolveTerminalOutcome` |
| `downtime-worker.audit-budget-clarity.ts` | The audit rung's decision-log clarity projection: the head read's advertised buckets plus the non-audit holds recorded OUTSIDE `offerRejections` (pure — never a gate, ranking or verdict) | `collectAuditBudgetClarity` |
| `downtime-worker.audit-budget-clarity.types.ts` | The clarity evidence shapes as a dependency-free leaf, so `constants.ts` and `dispatch-contract.ts` need no mutual import | `AuditBudgetClarityEvidence`, `AuditBudgetAdvertisedOffer`, `AuditBudgetSilentHold` |
| `downtime-worker.head-scan.ts` | Bounded head/extension candidate scan over ONE root, plus the registered-root sweep that applies it per root in round-robin order | `dispatchFromOwnHead`, `dispatchFromRegisteredRoots` |
| `downtime-worker.worker-contract.ts` | The injected dependency boundary (`DowntimeWorkerDeps`) + config/result/handle types | `DowntimeWorker`, `DowntimeWorkerDeps` |
| `downtime-worker.launch-fence.ts` | One-per-idle-window launch fence (closes the stale-status launch window) | `createIdleWindowLaunchFence` |
| `downtime-worker.dependency-blocked.ts` | Per-offer quarantine for live `dependency-blocked` coordination offers (WL-0MXYKKJGH000TMMS): a blocked offer is skipped (attributed, no re-attempt) for a 15 min TTL instead of being re-attempted every tick | `isDependencyOfferQuarantined`, `quarantineDependencyOffer` |
| `downtime-worker.orchestrator-dispatch.ts` | Per-tick dispatch admission and the dispatch attempt (shared tick context) | *(internal to the orchestrator)* |
| `downtime-worker.orchestrator-signals.ts` | The observation/state writers the orchestrator composes: the three-strike pause, the capacity-starvation signal and the shared refusal-field composition | `refusalDecisionFields`, `pauseAfterPersistentErrors`, `writeCapacityStarvationSignal` |
| `downtime-worker.orchestrator-tick.ts` | The per-tick state machine: markers, leader/check-in, cooldown/three-strike, decision log | *(internal to the orchestrator)* |
| `downtime-worker.orchestrator.ts` | The worker factory and returned handle | `createDowntimeWorker` |
| `host-dispatch-budget.ts` | Machine-scoped dispatch-budget ledger + machine configuration (`budget.json`, env overrides, clamps) and its pure decision helpers (F1) | `readBudget`, `reserve`, `release`, `reap`, `sweepClosedPanes`, `liveCount`, `freshCount`, `readBudgetConfig`, `computeOverQuota`, `reduceAuditDisplayCounts` |
| `host-dispatch-budget.remote.ts` | Remote-session exclusion for the budget (WL-0MY7IEXX50099YJB): re-classifies live dispatch sessions from the route log on every read (`classifySessionRoute` / `readLocalRouteLogEntriesSync`; the tail of classifiable responses must be ≥2 consecutive remote responses) and scopes both the ledger and pane halves of the count. The marker file is a re-validated hint, never authoritative | `observeRemoteSessions`, `excludeRemoteWork`, `readRemoteSessionMarks`, `pruneRemoteSessionMarks` |
| `host-dispatch-budget.audit.ts` | Append-only audit trail for ledger mutations: one JSONL line per reserve/confirm/release/reap/sweep/repair, bounded by the coordination-log retention policy, fail-open (WL-0MWFJDGXQ001OXP8) | `appendBudgetAuditLine`, `budgetAuditTrailPath`, `readBudgetAuditTrail`, `budgetAuditRotatedFiles` |
| `host-dispatch-budget.admission.ts` | The dispatcher's single host-budget admission read for every capped kind (proxy-derived audit admission, fail closed; the bounded audit-lease leak self-heal) (F2/F3) | `admitHostDispatch`, `decideAuditAvailability`, `detectAuditDivergence`, `readAuditBudgetState` (legacy only), `confirmHostDispatch`, `releaseHostDispatch` |
| `host-dispatch-budget.repair.ts` | Explicit operator repair of a damaged ledger from the live pane list: decoration-stripping label decode for every dispatcher form, conservative tier fallback, all-or-nothing reconstruction (WL-0MWFJD8ZO000J1R8) | `decodeBudgetPaneLabel`, `planBudgetRepair`, `repairBudgetLedgerFromPanes` |
| `host-dispatch-budget.live-panes.ts` | The budget's LIVE-pane projection (`liveBudgetPanesFromRecords`): trims `done`/`exited` agents AND marker-finished panes (given the `finishedSessionPaneIds` set) from the full pane-record set, so a finished session whose pane stays open (including a settled-to-`idle` implement pane) no longer counts against its tier (WL-0MWJVY6NR001E0FS, WL-0MX7YDJUT006W9YI) | `liveBudgetPanesFromRecords` |
| `host-dispatch-budget.finished-sessions.ts` | Detects live dispatch panes whose Pi session is FINISHED (the shared `</end_session>` marker in the pane's session file in its accepted placement — last content or immediately before the documented closing summary line, partner `SA-0MXP880D20051J6J` — or an `exited` status — deliberately NOT `done`, which is "ready for input") so the tick reconcile pass can free their budget slot independent of `paneCloseEnabled`; also exports the production session reader (WL-0MX7TX1VN003O3OM, WL-0MX7YDJUT006W9YI) | `finishedSessionPaneIds`, `defaultFinalAssistantTextReader`, `FinalAssistantTextReader` |
| `host-dispatch-budget.reconcile.ts` | The tick reconciliation pass: sweep closed panes (against RAW pane presence, so a transiently-terminal fresh pane is never swept as closed), reap stale, release finished sessions (identity-safe, kind-general — implement and audit), adopt pane-less entries; UNKNOWN read writes nothing (WL-0MWFJDEY5002FBRE, WL-0MX7TX1VN003O3OM, WL-0MX7YDJUT006W9YI) | `reconcileBudgetLedger`, `budgetReconcileDue`, `HOST_BUDGET_RECONCILE_INTERVAL_MS` |
| `host-dispatch-budget.audit-leak.ts` | The leaked-audit-slot detector and its persisted grace-window marker (evidence only — never admits or releases) | `isAuditLeakCandidate`, `detectAuditLeak`, `observeAuditLeak`, `withAuditLeakEvidence`, `readAuditLeakMarker` |
| `host-dispatch-budget.audit-leak-heal.ts` | The bounded, idempotent self-heal for a confirmed leak: release the SAME still-served stale lease, or escalate (fail closed) — never admits a dispatch | `decideAuditLeakHeal`, `performAuditLeakHeal` |
| `host-dispatch-budget.interactive.ts` | User-fired over-quota gate half: kind detection (all five kinds) and prompt-then-claim (F4) | `budgetKindForAgentCommand`, `prepareInteractiveAgentDispatch` |
| `host-budget-dialog.ts` | Pure bottom-anchored over-quota dialog + the renderer↔awaiter prompt host (F4) | `formatHostBudgetDialog`, `overlayHostBudgetDialog`, `createHostBudgetPromptHost` |
| `host-budget-status.ts` | Read-only host-budget status for the worklist `n/max` counter (one segment per configured kind) and the stderr skip line (F5) | `readHostBudgetStatus`, `hostBudgetStatusText`, `hostBudgetSkipLine` |

Layering: extracted modules import concrete siblings — never the barrel — so
the import graph stays acyclic (enforced by
`packages/herdr/test/split-guard/scan.ts`, suite
`downtime-worker.split-guard.test.ts`).

### Dispatcher claim lifecycle: attempt evidence, pending release, sweep (SA-0MXQ493DA006RB9E)

The claim → spawn pipeline must never leave an unreleased, unrecorded claim:

- **Attempt evidence (AC2).** Immediately after the CAS claim succeeds the
  dispatch writes a bounded `dispatcher-claim-attempts.log` entry under
  `<cwd>/.worklog/` (`itemId`, `kind`, `claimAssignee`, `attemptedAt`,
  `stage`). A failed evidence write aborts the dispatch and releases the claim
  (fail-closed). This makes a claim with NO dispatch record mechanically
  detectable; the rolling `downtime-dispatches.log` keeps its own marker
  semantics and 100-entry bound.
- **Verified release + pending-release fallback (AC1).** Every abort path
  (admission refusal, placement failure, reserve refusal, marker-write
  failure, spawn failure or a throwing `spawnAgentPane`) releases the claim
  through `releaseClaimWithPendingFallback`: the CAS rollback is retried once
  and, if it still fails, a durable entry is appended to
  `<cwd>/.worklog/dispatcher-claim-pending-release.log`. No abort path leaves
  the item silently claimed.
- **Startup/scheduled sweep (AC4).** `maybeRunDispatcherClaimSweepPass` runs
  on the worker's first tick (startup) and every 5 minutes from
  `runPaneMaintenance`. It first executes pending-release entries (dropping an
  entry superseded by a newer claim-attempt record), then releases any
  dispatcher-family claim that has no dispatch record (attempt evidence or
  success marker for the claim's tier/stage), no matching live pane and no
  live claim-lock holder. Releases reuse the CAS rollback seam (status-neutral
  for non-`in_progress` claims); a failed release becomes a pending-release
  entry. An unavailable item list, pane list or lock probe releases nothing
  (fail-closed).

### dispatcher-anchor module layout (WL-0MVGKHCP9005SJPZ)

`packages/herdr/src/dispatcher-anchor.ts` is likewise a **thin barrel** — a
module-level doc comment plus re-export statements only, re-exporting exactly
the 32 symbols consumers import from `./dispatcher-anchor.js`. Every behaviour
lives in the sibling modules below; each carries a doc comment stating its
single responsibility, and no family module exceeds 1,000 lines (enforced by
`dispatcher-anchor.split-guard.test.ts`).

| Module | Single responsibility | Key exports (consumer-facing) |
|---|---|---|
| `dispatcher-anchor.contract.ts` | Constants and shared type declarations; a pure leaf with no imports | `DISPATCHER_ANCHOR_FILE`, `DISPATCHER_WORKSPACE_LABEL`, `PLUGIN_PANE_LABEL`, `DispatcherAnchor`, `DispatcherAnchorDeps`, … |
| `dispatcher-anchor.cli-parsers.ts` | Decode raw `herdr` JSON envelopes and `/proc/<pid>/environ` blobs into the contract types | `parseTabListOutput`, `parseTabCreateOutput`, `parsePaneListOutput`, `parseMachinePaneListOutput`, `parsePaneProcessInfoOutput`, `parseProcEnviron` |
| `dispatcher-anchor.herdr-cli.ts` | Run the `herdr` binary, read pane process environments, and build the production deps object | `createDispatcherAnchorDeps`, `listMachinePanes`, `getPaneProcessInfo`, `readProcEnvironFile`, `listTabsInWorkspace`, `listPanesInWorkspace`, `createTabInWorkspace` |
| `dispatcher-anchor.persistence.ts` | Atomic anchor and per-prefix tab-anchor file persistence (fail-closed reads) | *(internal to the family — not re-exported by the barrel)* |
| `dispatcher-anchor.tab-anchors.ts` | Strategies 2 and 3: per-prefix tabs and the machine-wide Dispatcher anchor, including the coordination lock, stale-pane re-provision and dormant-workspace adoption | `getDispatcherAnchor`, `getDispatcherTabAnchor` |
| `dispatcher-anchor.placement.ts` | Strategy 1: project-workspace resolution and the item-ID tab anchor (ambiguity rules, create-vs-reuse) | `resolveProjectWorkspace`, `getItemTabAnchor` |

Layering: extracted modules import concrete siblings (and the coordination
primitives), never the `dispatcher-anchor.js` barrel at runtime, so the import
graph stays acyclic.

### downtime-log module layout (WL-0MVGKHFT4003X6JW)

`packages/herdr/src/downtime-log.ts` is likewise a **thin barrel** — a
module-level doc comment plus re-export statements only, re-exporting exactly
the 54 symbols the pre-split module exported from `./downtime-log.js` (44 of
them are actually consumed). Every behaviour lives in the sibling modules
below; each carries a doc comment stating its single responsibility, and no
family module exceeds 1,000 lines (enforced by
`downtime-log.split-guard.test.ts` over the frozen surface recorded in
`downtime-log.split-baseline.json`).

| Module | Single responsibility | Key exports (consumer-facing) |
|---|---|---|
| `downtime-log-storage.ts` | File names, retention/rotation policy, atomic bounded JSONL append, tolerant line parsing | `DOWNTIME_LOG_FILE`, `COORDINATION_LOG_FILE`, `DOWNTIME_LOG_MAX_ENTRIES`, `COORDINATION_LOG_MAX_ENTRIES`, `resolveCoordinationLogPolicy`, `coordinationLogPolicyFromConfig`, `CoordinationLogPolicy` |
| `downtime-log-budget.ts` | Host-budget refusal vocabulary + evidence shape (pure leaf, no imports) | `HOST_BUDGET_IMPLEMENT_REASON`, `HOST_BUDGET_AUDIT_REASON`, `HOST_BUDGET_UNKNOWN_REASON`, `HOST_BUDGET_DECISION_REASONS`, `isHostBudgetDecisionReason`, `HostBudgetEvidence` |
| `downtime-log-coordination.ts` | Coordination/decision entry shape, its fail-closed append, the readers (current file and rotated history) and the per-hour reason tally | `CoordinationLogEntry`, `appendCoordinationLogEntry`, `readCoordinationLogEntries`, `readCoordinationLogAllEntries`, `hourlyReasonTally`, `HourlyReasonCount` |
| `downtime-log-entries.ts` | Dispatch-log entry shapes, pane-close lifecycle entries, fail-closed appends, fail-safe reader, and the marker-vs-lifecycle predicate | `DowntimeLogEntry`, `PaneCloseLogEntry`, `PaneLifecycleOutcome`, `PaneLifecycleKind`, `appendDowntimeLogEntry`, `appendPaneCloseLogEntry`, `readDowntimeLogEntries` |
| `downtime-log-markers.ts` | Dispatched-marker readers, staleness/stage guards, per-item attempt budget, non-terminal pane-close cooldown | `auditDispatchedItemIds`, `implementDispatchedItemIds`, `recentAuditDispatchedItemIds`, `dispatchedItemMarkers`, `markerStillExcludes`, `countAttempts`, `isNonTerminalCooldownActive`, `planDispatchedItemStages`, `intakeDispatchedItemStages` |
| `downtime-log-recent.ts` | Read-only "recent dispatches" projection and its 4-hour UTC time blocks | `recentDispatchedItems`, `RecentDispatchRow`, `groupRecentDispatchesByTimeBlock`, `DispatchTimeBlock`, `dispatchTimeBlockLabel`, `DISPATCH_TIME_BLOCK_HOURS` |

Layering: `downtime-log-storage.ts` and `downtime-log-budget.ts` are leaves;
`downtime-log-entries.ts` builds on storage; `downtime-log-markers.ts` and
`downtime-log-recent.ts` build on entries. No family module imports the
`downtime-log.js` barrel, so the import graph is acyclic (asserted by
`downtime-log.split-guard.test.ts`).

## Ranking contract (WL-0MTK1ILM2009QYB2) — dispatcher == Herdr list head

The downtime dispatcher does **not** maintain its own ranking. The Herdr selection list
(`packages/herdr/src/fetcher.api.ts:fetchNextItems` → `smart-selection.ts:selectWorkItems` →
`grouping.ts:regroupWorkItems`) is the **sole** ranking path (mandatory-always for critical +
`completed`/`in_review`, `browseItemCount` windowing of "other" items, grouping logic,
`reSort`/`computeScore` as used by the fetcher). The dispatcher (`dispatchDowntimeWork`,
and the coordination leader path `dispatchFromCoordination`) derives
its candidate from the **Herdr list head** (first ordered item) and applies every remaining
safety gate as a **sequential filter** on that ordered sequence (scheduled-prompt → code-freeze
→ producer-review gate (WL-0MTIAL65N004T22F) → dispatched-marker → free-slot minimums →
host-wide dispatch budget → freshness/recency → CAS claim → spawn). **Critical escalation
(WL-0MU6UL3XY001M3VT):** before the normal sequence walk, open critical items in the head are
escalated by `selectCriticalFirstCandidates` — a blocked critical item bypasses the NON-safety
filters (dispatched-marker, review-queue hold) while the safety gates above still apply — so
critical work is never starved by lower-priority items occupying the window (see the
*Critical-first tier* section). If no head item passes the filters, the dispatcher reports
"no candidate" rather than falling back to a second ranking.
No `wl next`/database scoring change is required; the observable contract is
"dispatcher == Herdr list head". The head is fetched with the **live per-root
`browseItemCount`** limit (clamped 1–50) as its *initial* window — see
*Whole-backlog dispatch window* below.

### Audit-first precedence and the overnight audit-only mode (parent WL-0MY1K4TY0004R02W)

**The precedence rule (producer decision `a`).** Audit-eligible items rank
**above every non-`critical` dispatchable item and below `critical`** — using
the same `classifyItemForDispatch` predicate that classifies dispatch, so no
second eligibility definition exists. The rule is applied as a **stable
partition** (`applyAuditFirstPrecedence`, `downtime-worker.gates.ts`) over the
head order: `critical` first, audit-eligible next, every other candidate last,
canonical order preserved inside each band. When no audit-eligible candidate
exists the partition does not fire and the canonical order is returned
byte-for-byte — it expresses the precedence rule around the existing head
placement and never introduces a second ranking
(`COORDINATION_TIER_ORDER` / `coordinationTierRank` stay retired). All three
candidate walks apply it: the direct head scan
(`dispatchFromHerdrList`/`dispatch-filter.ts`), the registered-root scan
(`head-scan.ts`) and the coordination offer computation (`coordination.ts`).

**The overnight band.** Three settings (defaults in `overnight-band.ts`,
shared by `settings.ts` clamps and the gate):

| Setting | Default | Range / rules |
|---|---|---|
| `downtimeOvernightAuditOnly` | `true` (enabled) | boolean; non-boolean falls back to the default |
| `downtimeOvernightStartHour` | `0` (00:00 UTC, inclusive) | integer 0–23; non-integers round, out-of-range clamps, non-finite falls back to the default |
| `downtimeOvernightEndHour` | `7` (07:00 UTC, **exclusive**) | same rules as the start hour |

Hours are UTC and the band is **half-open `[start, end)`**. `start > end`
wraps midnight (e.g. `22` → `6` spans 22:00–06:59 UTC); `start === end` is an
empty band. The default band reproduces the documented 00:00–07:00 UTC quiet
band from `quiet-hour-gate-report.ts`.

**When the mode turns ON.** `resolveOvernightAdmission`
(`downtime-worker.gates.ts`) turns the mode ON only when **all three** hold:
the switch is ON, the UTC hour of the tick lies inside the configured band, and
the **audit-eligible depth is at least 1**. The depth is derived from the
ALREADY-FETCHED head (`computeAuditEligibleDepth`, the one eligibility
predicate — no extra `wl` subprocess) and is reused by the audit-batch
finalisation, so admission and batching always agree on the same depth. Every
other input — a non-boolean switch, unusable settings, an unparseable clock, a
depth of 0 — fails **closed** (mode OFF) without throwing, leaving the
dispatch chain byte-for-byte unchanged.

**What the mode does inside the band.** In every candidate walk, any candidate
whose priority is not `critical` and whose kind is not `audit` is **held** (the
head-scan `overnightHeld` flag). Critical work is exempt at every hour; audits
— the review-queue drain — flow normally. Depth 0 never arms the mode, so a
night with nothing to audit changes nothing.

**The decision reason: `overnight-audit-hold`.** When a tick dispatched
nothing because the overnight gate held the only candidates, the terminal
reason is the dedicated neutral `overnight-audit-hold`
(`OVERNIGHT_AUDIT_HOLD_REASON`), carrying the arming depth as
`auditEligibleDepth` evidence. In the shared terminal-reason chain
(`downtime-worker.terminal-reason.ts`, `resolveTerminalOutcome`) it sits **one
documented rung below the safety gates and above the review-queue hold**: `code-freeze`
→ CPU → `overnight-audit-hold` → `review-queue-hold` → … . On the direct
dispatch path it is composed after the audit-skip rungs (`fresh-audit-skip`,
`audit-in-flight`, `wl-error`) and immediately before `review-queue-hold`.
Neutral like every hold rung: never `no-candidate`, never arming the
empty-backlog cooldown, never a strike — polling resumes the moment the band
ends or the depth drains.

**Interaction with the existing gates.** The overnight rung is evaluated
**before** the review-queue depth gate, so during the band a deep review queue
whose only remaining candidates are non-audit implements reports
`overnight-audit-hold` rather than `review-queue-hold` — the audits the queue
gate wants are exactly what the mode dispatches, and the two gates can never
contradict. The depth-aware audit batching (`downtimeAuditBatchMax`) is
unchanged by the mode: inside the band the batch cap keeps draining the audit
queue across consecutive idle windows exactly as it does outside it, and both
paths read the same head-derived depth.

### Derived epic readiness — inherited through `wl next` (WL-0MXHSMQH40011TG4)

An epic's readiness is derived from its children inside `wl next`'s shared
stage-8 candidate gate (`filterBlockedCandidates` →
`packages/shared/src/database/child-readiness.ts`): when every non-closed child
is itself held — dependency-blocked, or inside an in-progress subtree — the epic
is not a `wl next` candidate, even though its own `status` stays `open` and it
owns no blocking edge. The derivation is **read-time only**: no status, stage or
edge is written and no reconciler exists, so unblocking one child makes the very
next read offer the epic again. Leaves and epics with a startable child are
untouched, and `--include-blocked` stays the escape hatch that offers the held
epic anyway.

What that means for this dispatcher:

- **Stage-filtered tier lookups need no dispatcher change.** `getNextItem` runs
  `wl next --stage <stage> -n 10 --json` without `--include-blocked`, so a held
  epic is simply absent from the plan / intake / risk-effort candidate list.
- **The Herdr list head still SHOWS it; the dispatcher now refuses it.**
  The head is the selection list (`dispatcher == Herdr list head`), whose browse
  feed reads `wl worklist` / `wl next … --include-blocked` under the display
  invariant below (*display includes blocked items*). A child-held epic
  therefore remains a ranked head item — deliberately, so the operator can
  still see parked work — carrying its `child_readiness` evidence. The
  dispatch classifier (`classifyItemForDispatchDetail`) refuses that item with
  the `children-held` gate, so no dispatch or offer ever targets it
  (WL-0MXHSMXF8006QFDL, `child-readiness-hold.ts`). The hold clears by itself:
  the CLI stops attaching the evidence the moment one child becomes startable,
  so the epic is dispatchable again on the very next read. When a head holds
  nothing but held epics the tick reports the neutral `child-readiness-hold`
  reason — never `no-candidate`, which would arm the empty-backlog cooldown.
- **The held-epic evidence rides the selection payload.** `wl next --json`
  carries `child_readiness` on a single held result (`{ id, holding_children:
  [{ id, status, blockers }] }`) and `held_items` on a batch read (`wl next -n
  N --json`) naming every open held epic with its holding children and their
  dependency-edge targets. The dispatcher carries the per-item view onto the
  head item (the browse entry's key, beside `workItem`) and gates on it; the
  keys themselves are not copied into the decision-log fields. A run report
  that cites the selection payload names the hold instead of a bare absence.

### Per-bucket nominees from one head read (parent WL-0MWDDHQON0015T3P AC2/AC3)

A root that offers only ONE item can hide its whole backlog behind a single
refused offer (observed 2026-11-12: ContextHub offered an implement head while
the machine-wide implement cap was full, and its 5 `idea` / 4 `intake_complete`
/ 5 `plan_complete` candidates were never visible to any leader).
`computeMostImportantItem` therefore returns the single offer **and** a
`nominees` array — at most one nominee per dispatch bucket:

| bucket | classifier kinds |
|---|---|
| `implement` | `implement` |
| `audit` | `audit` |
| `prep` | `plan`, `intake`, `risk-effort` |

Contract:

- **Buckets, not a second ranking.** Each nominee is the canonical FIRST
  offerable item of its bucket in the same window order the single-offer path
  uses; no priority/age/scoring logic is added and `classifyItemForDispatch`
  stays the single classifier (no bucket logic lives in it).
- **One head read.** All three nominees are partitioned from the SAME single
  `getHerdrListHead(cwd, sprintWindow)` read — no per-bucket `wl` list spawn.
- **Filters preserved per bucket.** The same sequential filter chain the
  single-offer path applies (classifier gates, dispatched marker, attempt
  budget, non-terminal cooldown, code-freeze split, in-flight guard,
  review-queue hold) decides each bucket's nominee, in one pass over the
  window. The pass stops as soon as both the single offer and every bucket are
  resolved, so filter side effects never extend past the window-first offerable
  item.
- **Nothing is widened to fill a bucket.** A bucket with no offerable item in
  the window nominates nothing (the window is never extended per bucket), and
  the stall-scan short-circuit plus the `{ok:false}` fail-open contract are
  unchanged.
- **Escalation and extension paths keep the single offer.** A critical item
  escalated ahead of the window walk, and an offer found only by the
  whole-backlog extension (see *Whole-backlog dispatch window* below), return
  `nominees: []`; the check-in then writes a single-offer `offers` payload,
  exactly the pre-tier-aware entry.

The check-in writes the nominees as the v2 `offers` array (canonical bucket
order `implement` → `audit` → `prep`) with `workItemId` mirroring the first
offer, so a v1-era leader keeps reading exactly one offer.

### Per-project implement/audit offer spreading (WL-0MXBZ1O7K001WI0X)

The host dispatch budget for `implement` (2) and `audit` (1) is
**machine-wide**, but every project's check-in used to offer an
implement/audit nominee regardless of whether that project was already running
one. A single active project could therefore absorb the shared
implement/audit budget while other projects with ready work sat idle.

**The rule.** When a project root already has a **live implement or audit
dispatch** *and* at least one **offerable plan or intake item** exists, the
project's check-in offers **only its prep work**: the single offer and the
`offers` payload fall through to the `prep` bucket, and no `implement` or
`audit` nominee is advertised. When the project has **no** offerable plan or
intake item, its implement/audit candidates stay eligible — the machine budget
is never left idle. That is the "nothing else to do" fallback, not an
implement-first ladder: the existing bucket order and the leader's
`drainAwareRank` precedence are unchanged (producer Q3 = A).

**Liveness is the host-budget ledger's own rule.** "Running" is a
host-dispatch ledger entry whose `root` is the project, whose `kind` is
`implement` or `audit`, and whose confirmed `paneId` is in the machine-wide
**LIVE** pane projection: non-terminal agent status, not a
finished-session/`</end_session>` pane (`liveBudgetPanesFromRecords`), and a
heartbeat inside the 2 h stale window. A dispatch marker alone never counts
(markers outlive panes), a pane-less ledger entry never counts, and a stale
entry never counts (producer Q2 = A).

**Plan/intake are never suppressed.** A plan or intake offer is subject to the
unchanged gates (producer review, marker, attempt budget, cooldown, freeze,
dependency, in-flight) and is offered whenever it would otherwise be offered.
`risk-effort` is also a prep-bucket kind but does **not** satisfy the fallback:
the rule reads "no plan or intake available" literally, so a project whose only
prep work is `risk-effort` keeps offering implement/audit. That is a documented,
cheap-to-reverse assumption.

**Critical implement/audit escalations are deferred, not dropped.** While the
project is active, a critical implement/audit escalation waits for the window
scan: if offerable plan/intake work exists it yields to that prep offer (AC1);
if not, the critical offer is returned unchanged (the AC3 fallback, same
single-offer/no-nominees entry shape as before). Critical prep escalations are
never suppressed.

**Cheap and fail-open.** The activity read joins the **local ledger file** to
the LIVE projection of the machine-wide pane read the offer computation already
performs (`resolveInFlightPanes` returns the records), so there is **one head
read and one pane read per check-in** — no extra `wl` or `herdr` subprocess. An
unreadable ledger, an unresolvable coordination dir or an unavailable pane read
resolves "not active", i.e. exactly today's behaviour.

**Attribution.** The suppression is ONE additional step over the unchanged
filter chain and records the stable token
`active-implement-or-audit-in-project`. It is surfaced on the successful
check-in log line as `suppressedImplementOrAudit: { gate, itemIds }` (the token
is also a `DispatchGateToken`). The gate can never be the only hold — it fires
only when a prep offer survives — so it has no dedicated `EmptyOfferReason` and
the empty-offer attribution and the 60-minute `no-candidate` cooldown are
unchanged.

**Tests.** `coordination-dispatch.test.ts` covers AC1–AC6 end-to-end
(suppression, inactive/unchanged, nothing-else fallback, plan/intake
unaffected, terminal/pane-less/stale/unreadable/unavailable fail-open, the
attribution token and the deferred critical escalation);
`host-dispatch-budget.test.ts` pins the per-root live helper and
`host-dispatch-budget.live-panes.test.ts` the live pane-id projection.

### Prep-supply buckets (WL-0MWTBJ5N1005BNXZ, child of WL-0MWTAD1KM0081UUD)

Why the dispatcher's plan/intake fallback can be empty is measured, not
sampled. `packages/herdr/src/downtime-worker.prep-supply.ts` classifies one
root's prep-stage items into exactly ONE bucket each — the **primary cause**,
first match wins — so a past window (a frozen `now`, the root's rolling
dispatch log and its items) can be replayed deterministically and diffed.

**Scope.** Prep supply is `idea` and `intake_complete` only. These items are
never prep supply and appear in no bucket:

| exclusion | predicate |
|---|---|
| `soft-deleted` | non-empty `deletedBy` |
| `terminal-status` | status `completed` or `deleted` |
| `not-prep-stage` | any other stage (`plan_complete` is an implement candidate) |

**Buckets, in primary-cause precedence order** (bucket names are the
exported `PREP_SUPPLY_BUCKETS` constant, and this table is asserted against it
by `downtime-worker.prep-supply.test.ts` — drift fails the suite; one source
of truth in two places):

| # | bucket | the item was refused because | predicate reused |
|---|---|---|---|
| 1 | `producer-review` | `needsProducerReview` is set (the only persistent hold) | `classifyItemForDispatchDetail` → `producer-review` |
| 2 | `dispatch-marker` | a fresh `plan`/`intake` success marker exists at the item's CURRENT stage | `dispatchedItemMarkers` + `markerStillExcludes` (`stage-guard`) |
| 3 | `assignee-hold` | a non-empty assignee holds it (the producer sentinel included; no member of the dispatcher claim family — `Audit (D)` … `Risk-effort (D)` or the legacy `dispatcher` — is a hold) | `classifyItemForDispatchDetail` → `assignee-hold` → `isAssigneeHeld` / `isDispatcherAssignee` |
| 4 | `dependency` | a dependency edge points at a non-terminal blocker (an unresolvable blocker counts as unmet) | `wl` dependency edges |
| 5 | `startOn` | the effective start instant (`startOn ?? createdAt`) is still in the future | `classifyItemForDispatchDetail` → `startOnNotReached` |
| 6 | `other-gated` | the classifier refuses for a reason with no dedicated bucket (e.g. an `in-progress` claim at a prep stage) | any other classifier gate |
| 7 | `attempt-budget` | the per-item, per-kind attempt cap is exhausted at the current stage | `isAttemptBudgetExhausted` |
| 8 | `cooldown` | a non-terminal pane close is still inside the cooldown | `isNonTerminalCooldownActive` |
| 9 | `offerable` | nothing above applies — this is real prep supply | — |

**Precedence is a reporting label, never a gate.** The report orders the
predicates (`producer-review` → `dispatch-marker` → holds → worker-side gates →
`offerable`) so a fixture with several simultaneous causes still reports one
primary cause. The dispatcher's own filter chain (classify → marker → attempt
budget → cooldown) is untouched and no predicate is restated here — every
bucket quotes the module that owns it.

**Read-only.** The classifier takes plain data only: no `wl` call, no
subprocess, no file write, and it never mutates its input. A regression test
asserts the classified dispatch decisions are identical with and without the
module loaded, so the measurement can never licence a behaviour change.

### Prep-supply report command (WL-0MWTBJ7G1004Y29B, child of WL-0MWTAD1KM0081UUD)

The classifier above answers *why* one item is refused; this command answers
*how much prep work a root could actually offer, and why not* — repeatably,
from data instead of a hand-classified sample. It is the AC1/AC2 measurement
the parent investigation (WL-0MWTAD1KM0081UUD) and its evidence children
(WL-0MWTBJ9AM003MLLL, WL-0MWTBJAV7002ZZQI, WL-0MWTBJGBS0085DG1) are built on:
`docs/dev/downtime-dispatcher.md` section *Prep-supply buckets* defines the
nine buckets, and that table is the single source of truth for their meaning.

```bash
# Every registered active root, frozen at the overnight window's evaluation
# instant, machine payload only:
npx tsx packages/herdr/src/prep-supply-report-cli.ts --json \
  --now 2026-11-23T10:15:00Z

# Explicit roots (repeatable) — the replay the recorded table must cite:
npx tsx packages/herdr/src/prep-supply-report-cli.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/SorraAgents \
  --now 2026-11-23T10:15:00Z
```

`worklog-prep-supply` is the built (`packages/herdr/package.json` `bin`) form of
the same entry point.

**Inputs — the worklist gap and its fallback.** `wl worklist --json` (the
consolidated read the Herdr worklist already issues) is read first, and wins on
item fields when an item is present in it. That payload has **no prep-stage
subset**: it covers the browse feed (default 20 items) plus the critical /
review-queue / in-progress-root / blocked-root subsets, so a prep item outside
that coverage is invisible to it. The gap is closed by a full per-root fallback
read, one `wl list --json` per prep stage, which also carries the dependency
edges the worklist payload lacks (read in one batched in-process pass, falling
back to `wl dep list <id> --json` per item):

```bash
wl list --json --status open,blocked,in-progress,input-needed,completed \
  --stage idea|intake_complete --include-not-started
```

`--include-not-started` is required — the CLI's default search hides future
`startOn` items, and hiding them would silently empty the `startOn` bucket. The
report merges the two sources by item id and emits the per-root coverage
(`worklistItems`, `fullItems`, `mergedItems`, `worklistOnly`, `fullOnly`) so the
gap is measured rather than assumed. The rolling dispatch log
(`<root>/.worklog/downtime-dispatches.log`) supplies the marker, attempt-budget
and cooldown evidence.

**Buckets and output.** Every root reports a count per bucket (all nine, zero
when empty), the item ids per bucket, and the `offerable` ids spelled out —
plus the excluded items (`soft-deleted` / `terminal-status` /
`not-prep-stage`) so nothing silently disappears. Default output is the human
table followed by the JSON payload; `--json` emits the payload alone. Both are
**stable and diffable**: roots sorted by path, buckets alphabetical (the
primary-cause precedence lives in the classifier's documented table, not in this
output's key order), item ids lexicographic within a bucket. Two runs with the
same `--now` are byte-identical, which is what makes a window comparable in
review.

**Replay.** `--now <iso>` freezes the evaluation instant; omitted, it defaults
to the wall clock. `--root <path>` is repeatable; omitted, the roots come from
the `downtimeWorklogRoots` active-root registry in
`~/.config/herdr/worklog-plugin.json`. The command resolves that path without
`getDefaultSettingsPath()` (which would create the config directory), so even a
missing config is a pure read.

**Strictly read-only.** No `wl` write, no marker/flag/assignee mutation, no
dispatch decision: `downtime-worker.prep-supply-report.ts` performs no I/O at
all (reads arrive through an injected seam), and a regression test asserts the
dispatcher's `classifyItemForDispatchDetail` set over the fixture is
byte-identical before and after a report run. The report quotes the
classifier's own gate token per item (`verdicts[].classifierGate`) instead of
paraphrasing it.

**Exit codes.** `0` success; `1` one or more roots failed to read (the other
roots are still reported, and the failure is named in the payload and on
stderr); `2` usage error or no roots available. An unreadable source is never
rendered as an empty, healthy-looking bucket set.

### Recorded prep-supply window (2026-11-23 10:15Z, WL-0MWTBJ9AM003MLLL)

Child 3 of WL-0MWTAD1KM0081UUD records the AC1 evidence: the per-root
prep-supply table produced by the command above — not a hand sample — for the
six active roots, pinned to the overnight window's evaluation instant and
reconciled against the intake snapshot in the parent item.

**Recorded command (the raw-JSON reference).**

```bash
npx tsx packages/herdr/src/prep-supply-report-cli.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/Tableau-Card-Engine \
  --root /home/rgardler/projects/tce-the-rising \
  --root /home/rgardler/projects/games_curator \
  --now 2026-11-23T10:15:00Z --json
```

`--now 2026-11-23T10:15:00Z` is the intake snapshot's evaluation instant. The
payload is schema v1 and two consecutive runs were byte-identical
(`sha256 d176cc3e5387f2da1c5ca47760e5d4dc68705ea5e358176f019a47f137f450c0`),
which is what makes the window reproducible. The command, the `--now` and the
payload hash are recorded on WL-0MWTAD1KM0081UUD; re-running the command
regenerates the raw JSON.

**Per-root buckets (command output, `--now 2026-11-23T10:15:00Z`).**

| Root | producer-review | dispatch-marker | assignee-hold | dependency | startOn | other-gated | attempt-budget | cooldown | offerable | prep total |
|---|---|---|---|---|---|---|---|---|---|---|
| ContextHub | 3 | 1 | 0 | 19 | 3 | 0 | 0 | 0 | 10 | 36 |
| AI_Hell | 5 | 0 | 0 | 64 | 1 | 0 | 0 | 0 | 13 | 83 |
| SorraAgents | 9 | 1 | 0 | 147 | 1 | 0 | 0 | 0 | 83 | 241 |
| Tableau-Card-Engine | 0 | 0 | 0 | 0 | 11 | 0 | 0 | 0 | 1 | 12 |
| tce-the-rising | 1 | 0 | 0 | 26 | 1 | 0 | 0 | 0 | 15 | 43 |
| games_curator | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 1 |
| **total** | 18 | 2 | 0 | 256 | 17 | 0 | 0 | 0 | 123 | 416 |

`prep total` is the sum of the nine buckets — the arithmetic invariant, not a
claim: every in-scope prep item gets exactly one bucket, so `prep total`
reconciles with no silent drops. Non-prep items appear in no bucket; the
per-root excluded `terminal-status` / `not-prep-stage` counts are ContextHub
174/14, AI_Hell 14/9, SorraAgents 66/3, Tableau-Card-Engine 134/2,
tce-the-rising 23/2 and games_curator 4/0, so `prep total + excluded == merged
items` for every root.

**Snapshot vs command: the historical-vs-current divergence.**

The parent item's 10:15Z snapshot was a hand reading of the dispatch window;
the command's full per-root read measures the whole root. Every row corrects,
so every row carries a note saying why:

| Root | 10:15Z snapshot (prep / admissible) | Command prep total | Existed at 10:15Z (`createdAt` filter) | Offerable | Correction note |
|---|---|---|---|---|---|
| ContextHub | 3 / 0 | 36 | 27 | 10 | Snapshot was a windowed reading, not the root's prep set: 27 prep items existed at 10:15Z, 10 of them offerable. |
| AI_Hell | 4 / 0 | 83 | 78 | 13 | Same windowed undercount; 78 prep items existed, 13 offerable. |
| SorraAgents | 1 / 0 | 241 | 238 | 83 | Same; 238 existed (93 `open`, 145 `blocked`), 83 offerable. |
| Tableau-Card-Engine | 0 / 0 | 12 | 11 | 1 | Snapshot's "no prep items" was a windowed miss; 11 existed, 1 offerable. |
| tce-the-rising | 0 / 0 | 43 | 42 | 15 | Snapshot's "no prep items" was a windowed miss; 42 existed, 15 offerable. |
| games_curator | 0 / 0 | 1 | 1 | 1 | Snapshot's "no prep items" was a windowed miss; 1 existed and was offerable. |

The re-derived counts filter the command's full read by `createdAt <=
2026-11-23T10:15:00Z`; every `offerable` id was created at or before the
snapshot instant, so the offerable column is not an artefact of later-created
items. The correction's direction is unambiguous: the snapshot under-counted
prep supply by roughly an order of magnitude on the large roots, so the "empty
prep bucket" was a **window/visibility** finding, not an absence of prep work.
Reconciled with the evidence logs, the leader's 10:14–10:16Z check-ins
(ContextHub `10:14:51Z`, AI_Hell `10:15:10Z`, SorraAgents `10:14:33Z`,
tce-the-rising `10:11:08Z`/`10:16:13Z`, games_curator `10:14:52Z`) each offered
exactly ONE candidate and it was never a prep item — a `plan_complete` item on
ContextHub and `in_review`/`completed` audit candidates on the others — which
confirms the prep *offer* starved while prep *supply* existed. The full
root-cause statement (counts and remediation) is child 5
(WL-0MWTBJCIV006BEGE) and child 6 (WL-0MWTBJEI2008UGUR); this section records
only the measurement.

**What `--now` pins — and what it cannot.** `--now` freezes the time-derived
gates (`startOn`, dispatch-marker staleness, non-terminal cooldown). It does
NOT version item state: `wl` has no historical item snapshots, so status,
dependency, assignee and `needsProducerReview` are read live. The table is
therefore "live item state, 10:15Z clock". That is why the re-derivation uses
`createdAt` (the one field that pins an item to the window) rather than claiming
an exact replay of 10:15Z state; a true historical replay would need a
versioned item store.

### Prep-supply re-run and seeding (2026-11-30 21:58Z, WL-0MWTVPM0D009FMG3)

Child 4d of WL-0MWTAD1KM0081UUD re-runs the command live to check whether any
active root still has no offerable prep supply, and seeds prep items on any
root that does not. The read is the same command as the 10:15Z window, with no
`--now` (wall clock `2026-11-30T21:58:55.473Z`):

```bash
npx tsx packages/herdr/src/prep-supply-report-cli.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/Tableau-Card-Engine \
  --root /home/rgardler/projects/tce-the-rising \
  --root /home/rgardler/projects/games_curator --json
```

| Root | producer-review | dispatch-marker | assignee-hold | dependency | startOn | other-gated | attempt-budget | cooldown | offerable | prep total |
|---|---|---|---|---|---|---|---|---|---|---|
| ContextHub | 3 | 3 | 0 | 15 | 0 | 0 | 0 | 0 | 7 | 28 |
| AI_Hell | 1 | 0 | 0 | 58 | 0 | 0 | 0 | 0 | 18 | 77 |
| SorraAgents | 9 | 0 | 0 | 197 | 0 | 0 | 0 | 0 | 115 | 321 |
| Tableau-Card-Engine | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | **0** | 0 |
| tce-the-rising | 3 | 0 | 0 | 60 | 0 | 0 | 0 | 0 | 16 | 79 |
| games_curator | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 1 |
| **total** | 16 | 3 | 0 | 330 | 0 | 0 | 0 | 0 | 157 | 506 |

`prep total` is again the sum of the nine buckets. **Five roots were non-empty**
(ContextHub 7, AI_Hell 18, SorraAgents 115, tce-the-rising 16, games_curator 1
offerable) and needed no seeding.

**Tableau-Card-Engine had zero offerable prep supply** — its worklog was fully
terminal (3 088 completed, 0 non-terminal, `prep total 0`). It is an active
root (it committed code on 2026-11-30) whose backlog was freshly drained, so
two `idea`-stage prep items were seeded with plain `wl create` (no threshold,
gate or dispatcher-selection change), each linked to follow-ups explicitly
deferred from the completed shared-context-menu item CG-0MX231BJF00501F6:

| Seeded id | Title | Stage |
|---|---|---|
| CG-0MX3TELSY0074SKV | Extended accessibility (a11y) for the shared ContextMenu component | `idea` |
| CG-0MX3TFCUA003TPAA | Touch long-press support for the shared ContextMenu component | `idea` |

After seeding, a re-run of the command for Tableau-Card-Engine reports
`offerable = 2` (those two ids). Duplicate check: `wl search` for "context menu
accessibility a11y", "touch long-press context menu", "ContextMenu a11y
follow-up" and "long-press menu" returned no existing non-terminal items (the
only hit was the completed source item itself).

### Producer-review provenance (WL-0MWTBJAV7002ZZQI, child of WL-0MWTAD1KM0081UUD)

`needsProducerReview === true` is the dispatcher's only persistent hold, and
nothing records where it came from: the intake/plan/interview question loop, an
audit rejection, attempt-budget exhaustion, a release escalation and a
hand-written `wl reviewed` all write the same boolean. A stale flag is therefore
indistinguishable from a live producer question, which is what starved the prep
fallback in the 2026-11-22/23 run. This rule makes the flag auditable per item:
**which evidence set it, how old that evidence is, whether a question is still
unanswered, and therefore whether it can be cleared now.**

The module's home is `@worklog/shared`: source
`packages/shared/src/producer-review-provenance.ts`, subpath
`@worklog/shared/producer-review-provenance`. It is the single implementation of
the rule (`classifyProducerReviewProvenance`), shared by the batched herdr
interview and by `wl interview` (which exposes the payload as
`producerReviewProvenance` under `wl interview --json` and embeds the same
provenance in its explanation);
`packages/herdr/src/downtime-worker.producer-review-provenance.ts` is a thin
re-export of it, and no consumer re-derives the rule. This section remains the
canonical statement of the rule.
`downtime-worker.producer-review-provenance.test.ts` pins the rule, including
this table, and `downtime-worker.producer-review-provenance.reexport.test.ts`
asserts the single implementation (a second copy fails the suite). The source
names are the exported `PRODUCER_REVIEW_SOURCES` constant and are asserted
against this table — drift in either fails the suite.

**The rule.** A flag source is claimed only from durable evidence; the
**newest** such evidence wins, and ties break by authority order (audit >
attempt budget > question > escalation > manual). The flag age is measured from
**that evidence's own timestamp** — never from the item's `updatedAt`, which
bulk worklog operations move without touching the flag.

| # | source | evidence fields it keys on | fail-closed behaviour |
|---|---|---|---|
| 1 | `audit-reject` | stored audit record `readyToClose === false` (`wl audit-show`), timestamped by `generatedAt` then `auditedAt`; `auditResult` is the item-level mirror | a **passing** audit (`readyToClose === true`) is never a flag source; a reject with no timestamp is `ambiguous` |
| 2 | `attempt-budget-exhaustion` | dispatch markers at the item's CURRENT stage: non-enrichment, non-`spawn-failed` entries for the item, counted per kind (`isAttemptBudgetExhausted` / `countAttempts`), aged from the marker that exhausted the cap (`attempts >= downtimeMaxAttempts`, default 3) | markers rotated out of the rolling log, or fewer than the cap, claim nothing; the source is never inferred from the flag alone |
| 3 | `question-loop` | newest question comment: author + body markers (`question:`, `OPEN QUESTIONS`, `Questions for producer`, `Producer decision required`, `awaiting producer`, `remains open for the producer`, `please confirm/approve/answer/reject`), or the description's `OPEN QUESTION` appendix when no question comment survives | a description-only question carries no timestamp ⇒ `flagAgeMs: null`; it is open unless a later comment records an answer (`Answer:` / `producer answer:` / `answered by`) |
| 4 | `ship-escalation` | newest comment that both mentions an escalation and the producer (the ship skill's child-to-ancestor escalation), aged from its `createdAt` | an escalation for another item, or an untimeable comment, claims nothing |
| 5 | `manual` | an explicit `wl reviewed <id> true` / `needs-producer-review: true` comment, aged from its `createdAt`; with no such comment the flag has no recorded cause | no evidence at all ⇒ `source: manual`, `flagAgeMs: null`, grouped `needs-producer-input` (clearing is not provably safe) unless an independent hold proves no dispatch can follow |

**Ambiguity is never silently resolved.** `ambiguous` is returned when the only
flag-causing evidence has no timestamp, when the newest evidence postdates the
evaluation instant (it cannot have set the flag in a replay), or when a passing
audit is the only audit on record. An ambiguous or evidence-less row is grouped
`needs-producer-input` — the audit never overrides history to make a row
clearable.

**Groups (parent AC2).** Rows are grouped `can-clear-now` (no unanswered
question AND the provenance is provable) and `needs-producer-input` (an
unanswered question is recorded, or the provenance cannot be proved). A
recorded, **later** answer to the question closes it and makes the stale flag
clearable. The one fail-closed exception: when an independent dispatcher hold
(`dependency`, `assignee-hold`, `startOn`, `attempt-budget`, `cooldown`) already
blocks the item, clearing the flag cannot cause a dispatch, so an
ambiguously-sourced row may be listed `can-clear-now` **with the hold named** —
the hold is reported, never relaxed.

**Read-only.** The classifier is pure: plain data in, a verdict out — no `wl`
call, no subprocess, no file write, no input mutation, and it never clears a
flag, reassigns an item or changes a dispatch decision. Clearing flags and
batching producer interviews are separate follow-ups; the audit only records
what the evidence proves.

### Provenance audit command (WL-0MWTWQSN8005FK5P, child of WL-0MWTAD1KM0081UUD)

The rule above answers *why* one item's flag is set; this command applies it to
every flagged prep item on every root — repeatably, from data instead of a
one-off script. It is the packaged form of the read behind the recorded audit
and the stale-flag clearing run: *Producer-review provenance* remains the single
source of truth for the sources, the evidence and the fail-closed behaviour, and
this section documents only the command contract.

```bash
# Every registered active root, frozen at the recorded window's instant,
# machine payload only:
npx tsx packages/herdr/src/downtime-worker.provenance-audit-cli.ts --json \
  --now 2026-11-23T22:15:00Z

# Explicit roots (repeatable) — the replay a recorded table must cite:
npx tsx packages/herdr/src/downtime-worker.provenance-audit-cli.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/SorraAgents \
  --now 2026-11-23T22:15:00Z
```

`worklog-provenance-audit` is the built (`packages/herdr/package.json` `bin`)
form of the same entry point.

**Inputs — one read per root.** `wl list --json --needs-producer-review
--include-not-started` is the flagged set, filtered to the prep stages (`idea`,
`intake_complete`); `--include-not-started` is required, because the default
search hides a future `startOn` item and a hidden flagged item is exactly the
stale-flag case the audit exists to expose. Per flagged item the command reads
`wl show <id> --json` (comments) and `wl audit-show <id> --json` (the stored
record; `null` means none is stored, a fact the rule reasons about, never an
error), plus the root's rolling dispatch log
(`<root>/.worklog/downtime-dispatches.log`) for attempt markers and pane-close
cooldowns. Dependency edges come from a batched in-process read over the flagged
ids, falling back to one `wl dep list <id> --json` per item.

**Output — one row per flagged item.** The human table prints a section per root
followed by the JSON payload; `--json` emits the payload alone. Each row carries
the item `id` and `title`, the `root`, the flag `source`, the deciding `evidence`
reference (`audit:<iso>`, `comment:<id>`, `dispatch:<kind>@<iso>#<n>`, …) with
its own timestamp, the `flagAgeMs` flag age, the `openQuestion` boolean (and
which marker raised it), the derived `holds`, the `group` and a `reason`. Roots
sort by path, rows by item id and holds in the published vocabulary order, so
two runs at the same `--now` are byte-identical and a later `--now` changes only
the ages. `-h` / `--help` prints the usage text (the same text is printed on a
usage error).

**Holds come from the dispatcher, outbound edges only.** The holds are the
dispatcher's own predicates applied to the same item — `dependency` from the
item's **outbound** `depends-on` edges to non-terminal blockers,
`assignee-hold` and `startOn` from the dispatch classifier, and
`attempt-budget`, `cooldown` and `dispatch-marker` from the rolling log — never
a local restatement of the gates. Holds are additive: a row reports every hold
that applies, because the audit answers "what holds this item", not "which
bucket". The inbound `depended-on-by` direction is **never** a hold: those are
items that depend on this one. This is the correction recorded above — the
2026-11-23 audit's `AH-0MWLLPA1Q0006U2P` row treated six inbound edges as
dependencies and was regraded `needs-producer-input`; the edge read filters the
direction, so that misread cannot recur. An edge whose blocker status cannot be
resolved reads as unmet (fail-closed → `dependency`).

**Replay.** `--now <iso>` freezes the evaluation instant; omitted, it defaults
to the wall clock. `--root <path>` is repeatable (duplicates collapse,
first-seen order kept); omitted, the roots come from the `downtimeWorklogRoots`
active-root registry in `~/.config/herdr/worklog-plugin.json`. The command
resolves that path without `getDefaultSettingsPath()` (which would create the
config directory), so even a missing config is a pure read.

**Fail closed.** An unknown flag age (evidence with no timestamp, or none at
all) renders `unknown` and the row is grouped `needs-producer-input` — a
fabricated age is never printed. An unreadable root is that root's named error,
not an empty healthy set: the other roots are still reported and the failure is
repeated on stderr.

**Exit codes.** `0` success; `1` one or more roots failed to read (the other
roots are still reported, and the failure is named in the payload and on
stderr); `2` usage error or no roots available.

**Strictly read-only.** No `wl` write, no marker/flag/assignee mutation, no
dispatch decision: the acquisition seam
(`downtime-worker.provenance-audit-source.ts`) is the only reader and opens the
database read-only, and the assembly (`downtime-worker.provenance-audit.ts`) is
a pure join that never touches the filesystem. Clearing a flag stays a separate,
decided action: the audit only records what the evidence proves.

### Recorded producer-review provenance audit (2026-11-23 22:15Z, WL-0MWTBJAV7002ZZQI)

Child 4 of WL-0MWTAD1KM0081UUD applies the rule above to every prep item that
carried `needsProducerReview=true` in the 2026-11-23 audit window, on each
active root. Rows are read-only findings: **no flag was cleared and no item was
reassigned** by this audit.

**Evidence read (read-only).** Per root:

```bash
wl --worklog-dir <root>/.worklog list --json --needs-producer-review --include-not-started
wl --worklog-dir <root>/.worklog comment list <id> --json
wl --worklog-dir <root>/.worklog audit-show <id> --json
wl --worklog-dir <root>/.worklog dep list <id> --json
```

plus the root's rolling `<root>/.worklog/downtime-dispatches.log` and the
durable `Auto-dispatched by the herdr downtime worker …` comments (the
attempt-budget evidence survives log rotation only in the comments). `--now`
was frozen at `2026-11-23T22:15:00Z`. Classification and grouping are produced
by `classifyProducerReviewProvenance` + `assembleProducerReviewProvenance` over
that evidence — the same rule this section documents.

| root | id | flag source | deciding evidence | flag age | open question | group |
|---|---|---|---|---|---|---|
| ContextHub | WL-0MWAJ3RPX000HQIG | `question-loop` | `comment:WL-C0MWHP2X210072E21` | 8d 11h | yes | needs-producer-input |
| ContextHub | WL-0MWQYC2ZQ002NGZP | `question-loop` | `comment:WL-C0MWQZ1GPM007357K` | 1d 23h | yes | needs-producer-input |
| ContextHub | WL-0MWQYC3MZ0013YLS | `question-loop` | `comment:WL-C0MWQZKYJ8008OAE9` | 1d 23h | yes | needs-producer-input |
| AI_Hell | AH-0MWEUSVJ1007EXJY | `question-loop` | `comment:AH-C0MWGX0EL7000ZLLB` | 9d 0h | yes | needs-producer-input |
| AI_Hell | AH-0MWFDQ9EY004NO4X | `question-loop` | `comment:AH-C0MWI5L6HD004KW3P` | 8d 4h | yes | needs-producer-input |
| AI_Hell | AH-0MWL7OWPF003E4TP | `question-loop` | `comment:AH-C0MWLANMGN004OL0L` | 5d 23h | yes | needs-producer-input |
| AI_Hell | AH-0MWL7P1AO003LKXT | `question-loop` | `comment:AH-C0MWLBFLER000V8GL` | 5d 22h | yes | needs-producer-input |
| AI_Hell | AH-0MWLLPA1Q0006U2P | `manual` | none (claimed dependency-held †) | unknown | no | can-clear-now † |
| SorraAgents | SA-0MSN9UXKJ002JK42 | `question-loop` | `comment:SA-C0MWMTG2ZX001R5A9` | 4d 21h | yes | needs-producer-input |
| SorraAgents | SA-0MU9VU8GB009P523 | `question-loop` | `comment:SA-C0MUJNHTF4007Q22T` | 57d 12h | yes | needs-producer-input |
| SorraAgents | SA-0MVNPSBEJ006Z59T | `question-loop` | `comment:SA-C0MWG935ZP003GX87` | 9d 11h | yes | needs-producer-input |
| SorraAgents | SA-0MVQKMGGN0091NAR | `question-loop` | `comment:SA-C0MWG8SP9K000Q2EW` | 9d 12h | yes | needs-producer-input |
| SorraAgents | SA-0MVSCS0M80007X23 | `manual` | none (no question/audit/budget evidence survives) | unknown | no | needs-producer-input |
| SorraAgents | SA-0MVXVC9FM003ZJKJ | `question-loop` | `comment:SA-C0MWINOVMJ0081RHI` | 7d 19h | yes | needs-producer-input |
| SorraAgents | SA-0MW5KKEHL005BR0L | `question-loop` | `comment:SA-C0MWL5PUW4007DAYU` | 6d 1h | yes | needs-producer-input |
| SorraAgents | SA-0MWAXZHOU000UBG1 | `question-loop` | `comment:SA-C0MWJ3PXQC008QPZY` | 7d 12h | yes | needs-producer-input |
| SorraAgents | SA-0MWROFAG800719G4 | `question-loop` | `comment:SA-C0MWROFKMI003FIDJ` | 1d 12h | yes | needs-producer-input |
| tce-the-rising | RISE-0MWMS0TAN008G2SY | `question-loop` | `comment:RISE-C0MWMSPLPT002T2L6` | 4d 22h | yes | needs-producer-input |

**Group counts** (18 flagged prep items; Tableau-Card-Engine and games_curator
had none): ContextHub 0 clear / 3 need input, AI_Hell 1 / 4, SorraAgents 0 / 9,
tce-the-rising 0 / 1 — **1 can clear now, 17 need producer input**. The single
clearable row is the dependency-held item; every other row has an unanswered
producer question on record.

**Snapshot caveat.** The two ContextHub `ruff DTZ007` items
(WL-0MWQYC2ZQ002NGZP, WL-0MWQYC3MZ0013YLS) were flagged when the audit
started (21:53Z read) and were cleared externally at `2026-11-23T22:00:04Z` /
`22:00:05Z` **without a comment and by no action of this audit**; they are
recorded above because they were in scope at the snapshot instant. Conversely
`SA-0MVSCS0M8` has no surviving evidence for its flag and is therefore
`needs-producer-input` (fail-closed) — a question for the producer, not a
silent clear.

**Correction (†) — 2026-11-23T23:37Z, WL-0MWTVPJAN003GLAV.** The
`AH-0MWLLPA1Q0006U2P` row's "dependency-held" deciding evidence was a
**direction misread**: its six unmet edges are inbound `depended-on-by` edges —
items that depend on it (AH-0MWLLPAQL003IEXE, AH-0MWSSU092006M4M8,
AH-0MWSTFHRK000IX0J, AH-0MWSTG4YA001PVW5, AH-0MWSTGHL20014OVQ,
AH-0MWSTGTSD0034HD1) — not outbound `depends-on` dependencies. Its only
outbound dependency, AH-0MWLLP9CS00994RD, is `completed`, so the dispatcher's
dependency gate does not hold it and the independent-hold exception does not
apply. The live re-run groups the row `needs-producer-input`; its flag was
**not** cleared.

### Stale-flag clearing run (2026-11-23T23:37Z, WL-0MWTVPJAN003GLAV)

Child 4a of WL-0MWTAD1KM0081UUD re-ran the rule above over the live prep-stage
`needsProducerReview` set on the six active roots, cleared only rows grouped
`can-clear-now`, and re-read the set afterwards. **Nothing was cleared: the
live `can-clear-now` set was empty.**

| root | before | can clear now | needs producer input | after |
|---|---|---|---|---|
| ContextHub | 1 | 0 | 1 | 1 |
| AI_Hell | 5 | 0 | 5 | 5 |
| SorraAgents | 9 | 0 | 9 | 9 |
| Tableau-Card-Engine | 0 | 0 | 0 | 0 |
| games_curator | 0 | 0 | 0 | 0 |
| tce-the-rising | 1 | 0 | 1 | 1 |
| **total** | **16** | **0** | **16** | **16** |

**Read.** The live flagged prep set is the recorded audit set minus the two
externally cleared ContextHub `ruff DTZ007` items, with `AH-0MWLLPA1Q0006U2P`
regraded `needs-producer-input` (correction above). The other 15 rows are
unchanged from the recorded audit: 14 remain `question-loop` with an unanswered
producer question on record (no later answer comment exists) and
`SA-0MVSCS0M80007X23` remains `manual` fail-closed (no surviving evidence).
Inputs were `wl list --needs-producer-review`, `wl comment list`, `wl
audit-show`, `wl dep list` and the root's rolling `downtime-dispatches.log`;
holds were derived from the dispatcher predicates (outbound `depends-on` edges
to non-terminal blockers, `assignee`, `startOn`). The run applied
`classifyProducerReviewProvenance` / `assembleProducerReviewProvenance` at
`--now 2026-11-23T23:37:23Z`.

**No mutation.** With an empty `can-clear-now` group, no `wl update
--needs-producer-review false` ran, no clear-evidence comment was needed and no
item was reassigned. The flagged set was byte-identical before and after (16
ids), the `needs-producer-input` set is unchanged and no dispatch marker was
written. `AH-0MWLLPA1Q0006U2P` joins the 4b producer-interview batch
(WL-0MWTVPK65009NTER) instead of being cleared.

**Runner gap (since closed).** Unlike the prep-supply read, the provenance rule
had no packaged read-only command when this run was made, so it used a one-off
script; the reproducible read that derives holds from the dispatcher predicates
rather than hand-collected edges now ships as *Provenance audit command* (above,
WL-0MWTWQSN8005FK5P).

**Sanity check against documented history** (parent AC: at least three items,
mismatches recorded as open questions):

- `AH-0MWEUSVJ1007EXJY` — intake dispatched 2026-11-14T21:19Z, Q1–Q3 posted
  `21:25Z` and marked `OPEN QUESTION` in the brief → rule says `question-loop`,
  needs producer input. **Matches.**
- `WL-0MWAJ3RPX000HQIG` — the intake agent recorded its own recommendation
  ("Intake decision recorded … Option (c)") and then asked "please confirm or
  reject option (c)". The recommendation is NOT an answer (pinned by a test) →
  `question-loop`, needs producer input. **Matches.**
- `AH-0MWFDQ9EY004NO4X` — intake auto-completed, then the producer-delegated
  re-ruling states "this ruling remains open for the producer and is not
  closed" → `question-loop`, needs producer input. **Matches.**
- `AH-0MWLLPA1Q0006U2P` — implementation aborted 2026-11-23T05:01Z with a new
  blocker item; no question is recorded and six unmet dependencies were
  recorded as holding it → `manual`/unknown age, recorded `can-clear-now` via
  the independent-hold exception. **Partially mismatched:** the six edges are
  inbound dependents, not unmet dependencies (see *Correction (†)* above), so
  the live re-run groups it `needs-producer-input`. The flag source (`manual`)
  still matches the history; the exception does not apply.
- `SA-0MVSCS0M80007X23` — a plan was recorded on 2026-11-17 with no question,
  no audit and no attempt-budget evidence. The rule cannot prove why it is
  flagged, so it is grouped `needs-producer-input` rather than cleared.
  **Deliberate fail-closed mismatch, recorded as an open question** (does this
  item still need producer attention?).

### Producer-interview snapshot (WL-0MWVMRVOV0026OWM, child 1 of WL-0MWTVPK65009NTER)

The 2026-11-23 provenance audit grouped 17 prep items `needs-producer-input`
from a **snapshot** of the flag set. By the time the batched interview is
written, rows can be cleared externally and new rows can appear, so inviting
the frozen list would interview the wrong items. The snapshot command re-reads
the **live** flagged prep set on every active root and classifies it through the
ONE provenance rule (`classifyProducerReviewProvenance` +
`assembleProducerReviewProvenance`, *Producer-review provenance* above) — never
a second, hand-rolled rule.

```bash
npx tsx scripts/producer-interview-snapshot.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/tce-the-rising \
  [--root …] [--now <iso>] [--json|--markdown]
```

`--now <iso>` freezes the evaluation instant; `--root` is repeatable and falls
back to the `downtimeWorklogRoots` registry when omitted, so no root is
hard-coded. JSON goes to stdout (the machine path for the next child) and the
markdown table to stderr by default; `--markdown` moves the table to stdout and
`--json` suppresses it.

**What it emits.** For every row grouped `needs-producer-input`: item id, root,
title, the open question text (or the fail-closed question *does it still need
producer attention?* when no question survives), the deciding evidence comment
id and the flag age (`formatProducerReviewAge`). Flagged items in a non-prep
stage are counted as `skippedNotPrep` so the exclusion is measured, never
silent.

**Read-only.** The only commands issued are the four documented evidence reads
(*Evidence commands (read-only)* below):

```bash
wl --worklog-dir <root>/.worklog list --json --needs-producer-review --include-not-started
wl --worklog-dir <root>/.worklog comment list <id> --json
wl --worklog-dir <root>/.worklog audit-show <id> --json
wl --worklog-dir <root>/.worklog dep list <id> --json
```

Every argument vector passes through a read-only guard that refuses `update`,
`comment add`, `reviewed`, `audit-set`, `create`, `close`, `delete` and `sync`.
No flag is cleared, no item is reassigned and no dispatch marker is written.

#### Recorded live run (2026-11-25T15:20:02Z)

Read-only snapshot at `2026-11-25T15:20:02.717Z`: **15** flagged prep items,
all grouped `needs-producer-input` (**0** `can-clear-now`); 165 flagged
non-prep items skipped. Tableau-Card-Engine and games_curator had no flagged
prep items.

| root | ids (grouped `needs-producer-input`) |
|---|---|
| AI_Hell | `AH-0MWEUSVJ1007EXJY` (10d 17h), `AH-0MWLLPA1Q0006U2P` (unknown), `AH-0MWW6PNA5008NC91` (unknown) |
| ContextHub | `WL-0MWAJ3RPX000HQIG` (10d 4h) |
| SorraAgents | `SA-0MSN9UXKJ002JK42` (6d 14h), `SA-0MU9VU8GB009P523` (59d 5h), `SA-0MVNPSBEJ006Z59T` (11d 5h), `SA-0MVQKMGGN0091NAR` (11d 5h), `SA-0MVSCS0M80007X23` (unknown), `SA-0MVXVC9FM003ZJKJ` (9d 12h), `SA-0MW5KKEHL005BR0L` (7d 18h), `SA-0MWAXZHOU000UBG1` (9d 5h), `SA-0MWROFAG800719G4` (3d 5h) |
| tce-the-rising | `RISE-0MWMS0TAN008G2SY` (6d 15h), `RISE-0MWTXTO86004BKXJ` (unknown) |

Compared with the 2026-11-23 seed (17 rows): **5 rows are now absent** —
`AH-0MWFDQ9EY004NO4X`, `AH-0MWL7OWPF003E4TP` and `AH-0MWL7P1AO003LKXT` are
`completed`/`in_review` with the flag cleared; `WL-0MWQYC2ZQ002NGZP` and
`WL-0MWQYC3MZ0013YLS` are `plan_complete` with the flag cleared (the two
`ruff DTZ007` rows cleared externally at `22:00Z` on 2026-11-23). **3 rows are
new since the seed** — `AH-0MWLLPA1Q0006U2P` (the audit's sole `can-clear-now`
row, regraded `needs-producer-input` by the *Correction (†)* above),
`AH-0MWW6PNA5008NC91` and `RISE-0MWTXTO86004BKXJ`. The other 12 seed rows are
unchanged.

`AH-0MWLLPA1Q0006U2P`, `AH-0MWW6PNA5008NC91`, `SA-0MVSCS0M80007X23` and
`RISE-0MWTXTO86004BKXJ` carry no surviving evidence: they are grouped
`needs-producer-input` fail-closed and their interview question is the
canonical *does it still need producer attention?*.

### Producer-interview batch document (WL-0MWVMRWEU005LDYP, child 2 of WL-0MWTVPK65009NTER)

The snapshot above is the machine input to the producer's **single-pass answer
sheet**. The renderer turns every `needs-producer-input` row into one numbered
row grouped by root, so the producer answers the whole batch once instead of
being asked one item at a time.

```bash
npx tsx scripts/producer-interview-snapshot.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/tce-the-rising \
  --json \
  | npx tsx scripts/producer-interview-batch-doc.ts [--out <path>] [--stdout|--json]
```

With no `--out`, the document is written to
`docs/dev/producer-interview-batch-<UTC date>.md`, where the date comes from the
snapshot's `generatedAt`. `--stdout` prints the markdown without writing;
`--json` writes the file and prints `{ documentPath, rows, roots }`.

**What the document contains.** The header carries the batch id (the snapshot
timestamp), the row count and the per-root counts, followed by *How to answer*:
reply once per row number, a row you do not answer **stays flagged**, and
answering a row **is the authorisation** for that row's flag clear. Every row
carries its id, root, title, deciding evidence reference (`comment:<id>`, a
`description:<id>:OPEN_QUESTION` appendix reference, or `none (no surviving
evidence)`), flag age, the question text verbatim, and exactly one
`**Recommended:** <option> — <one-line rationale>` line marked advisory only.
A row with no surviving evidence renders the fail-closed question *does it
still need producer attention?* rather than being dropped or silently cleared.

**Deterministic and pure.** `renderProducerInterviewBatchDoc` takes the
snapshot payload and returns a string — no I/O, no clock, no locale-dependent
collation. Root groups are ordered by codepoint and the snapshot order is
preserved within a root, so identical input yields byte-identical output. An
empty interview renders an explicit *No rows to interview* document, never an
empty file.

**Advisory recommendations.** A recommendation is derived from the row's own
evidence and never decides the row's fate:

| row evidence | recommended option (advisory) |
|---|---|
| a recorded independent `dependency` hold | clear the flag — an outbound dependency already gates dispatch |
| an unanswered question (comment or description appendix) | answer the question, then clear the flag |
| no surviving evidence (fail-closed) | confirm whether it still needs producer attention |

#### Recorded batch document (2026-11-25T16:37:25.000Z)

Rendered from the live snapshot at `2026-11-25T16:37:25.000Z` (refreshed from
the earlier `2026-11-25T16:01:53.100Z` render when the batch was delivered —
see *Producer-interview delivery* below; the invited row set is identical, 17
items):
[`docs/dev/producer-interview-batch-2026-11-25.md`](./producer-interview-batch-2026-11-25.md)
— **17** rows grouped by root (AI_Hell 5, ContextHub 1, SorraAgents 9,
tce-the-rising 2), **0** `can-clear-now`. Every row carries exactly one
advisory `**Recommended:**` line; four rows carry no surviving evidence and
render the fail-closed question.

### Producer-interview delivery (WL-0MWVMRX4X003DKCT, child 3 of WL-0MWTVPK65009NTER)

Delivery is the single moment the batch reaches the producer. The command
posts **one** comment on the originating remediation item (`WL-0MWTAD1KM0081UUD`)
and **one** on the batch item (`WL-0MWTVPK65009NTER`), both quoting the batch id
(the snapshot timestamp), the document path, the row count, the per-root counts
and every invited item id, plus how to answer:

```bash
npx tsx scripts/producer-interview-snapshot.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/tce-the-rising \
  --json > /tmp/producer-interview-snapshot.json

npx tsx scripts/producer-interview-batch-doc.ts \
  --snapshot /tmp/producer-interview-snapshot.json

npx tsx scripts/producer-interview-deliver.ts \
  --snapshot /tmp/producer-interview-snapshot.json \
  --root /home/rgardler/projects/ContextHub [--dry-run|--json]
```

`--dry-run` prints the composed comment and posts nothing (useful before a real
run); `--json` prints the machine result (`comments[].commentId`, counts). Both
recipients default to the two documented items and can be overridden with
`--remediation` / `--batch-item`; the default document path is the
`docs/dev/producer-interview-batch-<UTC date>.md` file for the batch id.

**Idempotent — nobody is asked twice.** Every delivery comment carries the
stable marker `[producer-interview-batch:<batchId>]`. Before posting to a
recipient the module reads that recipient's comments; when the marker is
already there it reuses the existing comment id instead of posting. A second run
for the same batch id therefore posts nothing and reports *already delivered*,
and a run interrupted between the two posts is completed by posting only the
missing comment. The marker is keyed on the batch id, so a marker for an earlier
snapshot never suppresses a later batch.

**Order.** The remediation item is posted first, then the batch item, so the
batch item's reference always finds the remediation reference already recorded.
Both comment ids are returned in the result and recorded on the batch item's
completion comment.

**The document must be this snapshot's artefact.** Delivery is refused — loudly,
before anything is posted — when the document is missing on disk, declares a
different batch id, declares a different row count than the snapshot payload, or
was written **before** the snapshot instant it claims (stale: the live flagged
set moved on after the render). A `wl` rejection is reported with the recipient
item and the comments already recorded, so a re-run completes idempotently.

**No lifecycle change.** Delivery adds two comments and nothing else: no status,
stage, flag or assignee is written, so the `completed` / `in_review` remediation
item keeps its state (verified live below). Unanswered rows stay flagged and
remain grouped `needs-producer-input`; answering a row is the authorisation for
that row's clear.

#### Recorded live delivery (2026-11-25T16:37:25.000Z)

- **Batch id:** `2026-11-25T16:37:25.000Z` · **Rows:** 17 · **Document:**
  [`docs/dev/producer-interview-batch-2026-11-25.md`](./producer-interview-batch-2026-11-25.md)
- **Per-root counts:** AI_Hell 5 · ContextHub 1 · SorraAgents 9 · tce-the-rising 2
- **Reference comment on `WL-0MWTAD1KM0081UUD`:** `WL-C0MWWCP6EV000EUKE`
  (posted first; the item stayed `completed` / `in_review` with
  `needsProducerReview=true` and no assignee)
- **Delivery comment on `WL-0MWTVPK65009NTER`:** `WL-C0MWWCP730009671T`
- **Re-run:** reported *already delivered* and posted nothing.

### Producer-interview answers (WL-0MWVMRXUZ0031P1S, child 4 of WL-0MWTVPK65009NTER)

The producer answers the batch once. That single reply is transcribed into a
**batch answer file** (row number → answer) and applied deterministically: each
answer is recorded in that row's own worklog Appendix, and an answered row's
hold is released with an audit comment that names the answer.

```bash
npx tsx scripts/producer-interview-snapshot.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/tce-the-rising \
  --json > /tmp/producer-interview-snapshot.json

npx tsx scripts/producer-interview-apply-answers.ts \
  --snapshot /tmp/producer-interview-snapshot.json \
  --answers /tmp/producer-answers.json [--dry-run|--json]
```

The batch answer file:

```json
{
  "batchId": "2026-11-25T16:37:25.000Z",
  "documentPath": "docs/dev/producer-interview-batch-2026-11-25.md",
  "answeringParty": "Map",
  "clearingAgent": "Map",
  "author": "implement",
  "answers": {
    "1": "clear it — option (a)",
    "3": "keep waiting because the design question is unresolved",
    "7": { "answer": "clear it", "answerCommentId": "AH-C0MW..." }
  }
}
```

Row numbers are the batch document's: roots in codepoint order and the snapshot
order within a root. An unanswered row number is simply absent and stays
flagged. An out-of-range row number is refused (exit 2) rather than silently
dropped, because it means the document is stale. `--dry-run` prints the
composed Appendix entry and the clear/left-flagged decision for every answered
row and writes nothing.

**No answer, no clear.** Clearing is refused — before any write — when the
answer entry is not on the row or is not this batch's recorded answer. A row
with no recorded answer is never cleared, and a test asserts the refusal posts
nothing and flips no flag.

**The answer entry** (marker `[producer-answer:<item>:<batch>]`) records the
question as asked, the answer verbatim, the answering party, the batch id, the
document path and the evidence link (the producer's answer comment id when the
reply arrived as a comment). Re-running for the same row and batch id **updates**
the existing entry — never a duplicate.

**The clear** runs answer-first, then `wl reviewed <id> false` on the row's own
root, then posts the audit comment (marker
`[producer-answer-clear:<item>:<batch>]`) naming the answer entry, the document
path and the clearing agent. It is reversible (`wl reviewed <id> true`). A
re-run never clears or posts twice; a clear comment already on the row is final,
so a producer who re-raises the hold later is respected.

**Keep waiting / do not proceed** is recorded as an answer and the row is
**left flagged**; the Appendix entry states the producer's reason and that the
hold was left in place. No clear comment is posted.

**Cross-root.** Every row write carries the row's own root
(`--worklog-dir <root>/.worklog`), so an answer lands only in the originating
root's store. Nothing about the row is re-created in ContextHub's worklog. The
applied-answers summary (below) is the one intentional write to the batch item's
own store.

**Applied-answers summary.** After applying, the command posts one idempotent
summary comment (marker `[producer-answer-summary:<batch>]`) on
`WL-0MWTVPK65009NTER` with one row per answered item: row id → answer comment
id → clear comment id, and the clear/left-flagged outcome. With **no answers on
record** it records that explicitly and clears nothing.

The Appendix-recording convention follows the routine-versus-genuine-handoff
rule in the SorraAgents skill tree
(`SorraAgents/docs/dev/routine-vs-producer-handoff.md`): only a genuine producer
decision raises the flag, and the answer is recorded where the flag is released.

### Producer-interview reconciliation and no-change assertion (WL-0MWVMRYL60019FD1, child 5 of WL-0MWTVPK65009NTER)

The batch must be **provable** after it runs: the operator sees exactly what
changed per root, and cannot mistake a silent clear for a reconciled row. This
child re-runs the snapshot command LIVE at the end of the batch and diffs the
two grouped sets, then asserts the batch's change set never touched dispatcher
gating, audit budget or dispatcher-selection code paths.

```bash
# The frozen BEFORE input (the batch document's snapshot).
npx tsx scripts/producer-interview-snapshot.ts \
  --root … --json > /tmp/producer-interview-snapshot-before.json

# … deliver the batch, collect answers, apply them (--json output kept) …
npx tsx scripts/producer-interview-apply-answers.ts \
  --snapshot /tmp/producer-interview-snapshot-before.json \
  --answers /tmp/producer-answers.json --json > /tmp/producer-applied-answers.json

# The reconciliation (re-runs the snapshot LIVE as the AFTER state).
npx tsx scripts/producer-interview-reconcile.ts \
  --before /tmp/producer-interview-snapshot-before.json \
  --applied /tmp/producer-applied-answers.json \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/tce-the-rising \
  --changed-range <before-batch>..HEAD [--post] [--json|--dry-run]
```

Omit `--applied` to assert a no-answer run (it legitimately reports **0
cleared, N still flagged**). `--post` records the table on
`WL-0MWTVPK65009NTER`; the comment carries the stable marker
`[producer-interview-reconciliation:<batch>]`, so a re-run updates the table
instead of posting a second one.

**What the table records — one row per root:** flagged before, cleared against
an answer, still flagged and the total invited. The "before" side is the frozen
batch snapshot; the "after" side is the fresh re-run of the same snapshot
command. Every cleared row links to its answer entry (`comment:<id>`) and its
clear comment (`comment:<id>`).

**Fail-closed rows.** A row that left `needs-producer-input` with no recorded
answer (`cleared_without_answer`), an answer with no clear-comment link
(`cleared_without_clear_comment`), a "keep waiting" row cleared anyway
(`deferral_row_cleared`), an answered row whose clear did not take
(`answer_clear_did_not_take`), or an unanswered/deferred row that is still
flagged but regrouped away from `needs-producer-input`
(`unanswered_row_regrouped` / `deferral_row_regrouped`) is a **failure**, never
a reconciliation. The failed table is still recorded (marked
`**Validity:** FAILED`) so the operator sees it, but the command exits 1.

**The unanswered-row assertion.** Every unanswered row is asserted — by the
check, not by eyeball — to still carry `needsProducerReview=true` and to still
group `needs-producer-input` in the fresh re-run; the rendered table shows both
columns. An unanswered row therefore never dispatches: the producer-review gate
refuses it.

**The no-change assertion.** The CLI runs `git diff --name-only <range>` over
the batch's diff range and asserts no changed path matches
`packages/herdr/src/downtime-worker.ts` (gating),
`packages/herdr/src/downtime-log-budget.ts` (audit budget) or
`packages/herdr/src/downtime-round-robin*.ts` (dispatcher selection). The
command and its output are recorded with the table.

#### Recorded live run (2026-11-25T17:46:29Z, batch `2026-11-25T16:37:25.000Z`)

BEFORE = the batch document's snapshot (17 invited rows). AFTER = the fresh
re-run at `17:46:29.294Z`. No producer answers had been applied: **0 cleared**,
**16 still flagged**.

| root | flagged before | cleared against an answer | still flagged | total invited |
|---|---|---|---|---|
| `/home/rgardler/projects/AI_Hell` | 5 | 0 | 4 | 5 |
| `/home/rgardler/projects/ContextHub` | 1 | 0 | 1 | 1 |
| `/home/rgardler/projects/SorraAgents` | 9 | 0 | 9 | 9 |
| `/home/rgardler/projects/tce-the-rising` | 2 | 0 | 2 | 2 |
| **all roots** | 17 | 0 | 16 | 17 |

The check did **not** silently reconcile a cleared row: `AH-0MWW5BI5C006WOI3`
left `needs-producer-input` with no recorded producer answer (its flag was
cleared when `/skill:plan` ran at `17:16Z` after an intake that had paused for a
producer decision). It is recorded as `cleared_without_answer` and the run is
marked FAILED — the operator sees exactly which row changed without an answer.
One row appeared after the batch (`AH-0MWW5FW4Y009GNBN`) and is reported as
newly flagged, not as a failure. The no-change assertion over the batch's diff
range found no protected dispatcher path change.

### Root cause: the 2026-11-22/23 empty prep bucket (WL-0MWTBJCIV006BEGE)

Child 5 of WL-0MWTAD1KM0081UUD states the AC3 root cause from the AC1
measurement (*Recorded prep-supply window*) and the AC2 provenance audit
(*Recorded producer-review provenance audit*). It corrects the intake evidence
where re-derivation disagrees, and labels every claim historical or current.

**Verdict: the bucket was empty at the OFFER layer, not the SUPPLY layer.**
Prep supply existed on every root at the snapshot instant — **397** prep-stage
items existed at `2026-11-23T10:15:00Z` and **123** of them were offerable by
re-derivation — yet **no prep item was the head offer on any of the 964
check-ins the surviving logs cover in that window** (0 of 22 distinct head
offers). On the two
roots that logged a gate classification on every tick, **100 % of the scanned
candidate window was gated on every tick** (ContextHub 4,165/4,165 candidate
slots; games_curator 768/768). The one bucket that could drain that gated queue
— audit — was itself refused by the machine-wide audit budget on **588 of 873**
refusal decisions. Producer review is a real but **minority** contributor:
**18 of 416** prep items carried the flag (4.3 %), and 17 of those 18 carry an
unanswered producer question.

#### Evidence commands (read-only)

```bash
# Refusal / no-dispatch decisions (per root, rolling 500-line logs)
python3 - <<'EOF'
import json,glob,collections
start,end='2026-11-22T18:00:00','2026-11-23T10:00:00'
c=collections.Counter()
for p in glob.glob('/home/rgardler/projects/*/.worklog/downtime-coordination.log*'):
    for line in open(p,errors='replace'):
        e=json.loads(line) if line.startswith('{') else None
        if not e or not (start<=e.get('at','')<=end): continue
        if e.get('kind')!='decision' or e.get('operation')!='no-dispatch': continue
        if e.get('reason')!='idle-age-qualified': c[e['reason']]+=1
print(sum(c.values()), c.most_common())
EOF

# Check-in head offers + gate classifications per root (same window)
python3 - <<'EOF'
import json,glob,collections
start,end='2026-11-22T18:00:00','2026-11-23T10:15:00'
b=collections.defaultdict(lambda: collections.Counter())
for p in glob.glob('/home/rgardler/projects/*/.worklog/downtime-coordination.log*'):
    root=p.split('/')[4]
    for line in open(p,errors='replace'):
        e=json.loads(line) if line.startswith('{') else None
        if not e or e.get('operation')!='checkin': continue
        if not (start<=e.get('at','')<=end): continue
        x=b[root]
        x['checkins']+=1
        x['head' if e.get('workItemId') else 'empty']+=1
        for k,v in (e.get('gateCounts') or {}).items(): x['gate:'+k]+=v
        x['window']=e.get('windowSize') or x['window']
for r,c in sorted(b.items()): print(r, dict(c))
EOF

# A cited source cannot answer refusal questions (see corrected evidence 1)
grep -c 'audit-budget-saturated' ~/.herdr/downtime/dispatch-budget.log*   # 0

# Prep-supply read (schema v1; live item state, 10:15Z clock)
npx tsx packages/herdr/src/prep-supply-report-cli.ts \
  --root /home/rgardler/projects/ContextHub --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents --root /home/rgardler/projects/Tableau-Card-Engine \
  --root /home/rgardler/projects/tce-the-rising --root /home/rgardler/projects/games_curator \
  --now 2026-11-23T10:15:00Z --json
```

#### Corrected evidence (was → now, because)

| # | Intake claim | Corrected evidence | Why |
|---|---|---|---|
| 1 | "`dispatch-budget.log` refusal counts: 873 refusals / 588 (67 %) `audit-budget-saturated`" | The totals stand, but the **source is wrong**: they come from `<root>/.worklog/downtime-coordination.log*` entries with `kind=decision, operation=no-dispatch`. `~/.herdr/downtime/dispatch-budget.log*` holds **1,029 reserve/confirm/sweep entries and no refusal record at all** (`grep -c audit-budget-saturated` = 0). | The budget log records ledger operations; the refusal verdict is recorded by the coordinator. |
| 2 | The 873 figure is reproducible from the logs | **It is not reproducible now**: re-running the intake command at `2026-11-23T22:36Z` returns **0** for its own window. The per-root coordination logs are rolling 500-line caps (4 files); the window's decision entries have rotated out (Tableau-Card-Engine rotates ~500 lines per 2 h). The number is the **recorded reading at 2026-11-23T10:12Z** (intake session log, tool call `call_314d4ffdeefe4c7488f70060`). | No durable refusal log exists. Durable refusal evidence is a gap (open question 2). |
| 3 | "Prep supply at 10:15Z: 3/4/1/0/0/0 items, 0 admissible on every root" | **397 prep items existed at 10:15Z** (`createdAt <= 10:15Z` filter) and **123 were offerable**: ContextHub 27/10, AI_Hell 78/13, SorraAgents 238/83, Tableau-Card-Engine 11/1, tce-the-rising 42/15, games_curator 1/1. | The snapshot was a *windowed* reading of the dispatch window, not the root's prep set (child 3's correction); the intake under-counted by ~10× on the large roots. |
| 4 | "The prep backlog is almost entirely producer-review flagged" | **18 of 416** prep items (4.3 %) were flagged. Dependency holds dominate the backlog (256, 61.5 %), then startOn 17, dispatch-marker 2, producer-review 18, offerable 123. Producer review **is** material in the *scanned window*: 22.7 % of ContextHub's and 75 % of games_curator's gated candidate slots. | The intake conflated the prep backlog with the bounded scan window; both readings are true of different populations. |
| 5 | "The leader therefore offered almost exclusively implement/audit candidates" | It offered **only** implement/audit heads: 0 of 22 distinct head offers were prep-stage; games_curator offered no head at all (192/192 empty), and Tableau-Card-Engine's window entries have rotated out (retention now starts `2026-11-23T12:01Z`). | "Almost exclusively" understates a 100 % observation on the roots whose logs survive. |

#### Per-root supply vs gating (window `2026-11-22T18:00Z`–`2026-11-23T10:15Z`)

Held-by-gate columns are the AC1 prep-supply buckets (live item state at the
10:15Z clock, per child 3's `--now` caveat), not a state replay.

| Root | Check-ins | Head offers | Empty offers (logged reason) | Distinct heads | Prep heads | Prep existed at 10:15Z | Offerable | producer-review | dependency | startOn | marker | Gate-classified ticks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| ContextHub | 194 | 109 | 85 (81 `review-queue-hold`, 4 `all-window-items-gated`) | 6 | 0 | 27 | 10 | 3 | 19 | 3 | 1 | 85/85, window 49, **100 % gated** |
| AI_Hell | 191 | 191 | 0 | 5 | 0 | 78 | 13 | 5 | 64 | 1 | 0 | none logged |
| SorraAgents | 195 | 195 | 0 | 7 | 0 | 238 | 83 | 9 | 147 | 1 | 1 | none logged |
| Tableau-Card-Engine | — | — | — | — | — | 11 | 1 | 0 | 0 | 11 | 0 | window not covered (log retention starts `12:01Z`) |
| tce-the-rising | 192 | 192 | 0 | 4 | 0 | 42 | 15 | 1 | 26 | 1 | 0 | none logged |
| games_curator | 192 | 0 | 192 (`all-window-items-gated`) | 0 | 0 | 1 | 1 | 0 | 0 | 0 | 0 | 192/192, window 4, **100 % gated** |
| **total** | **964** | **687** | **277** | **22** | **0** | **397** | **123** | **18** | **256** | **17** | **2** | — |

Reconciliation: head offers 687 + empty offers 277 = 964 check-ins **on the five
roots whose logs cover the window**; Tableau-Card-Engine's window entries have
rotated out and are therefore not claimed either way. Held
18 + 256 + 17 + 2 + offerable 123 = 416 = the prep total (single bucket per
item, no silent drops).

Gate-classification reconciliation (`gateCounts × windowSize` = candidate
slots, every slot accounted for):

| Root | Slots | review-queue-hold | audit-fresh | producer-review | code-freeze | dispatched-marker | other |
|---|---|---|---|---|---|---|---|
| ContextHub (85 × 49) | 4,165 | 1,782 (42.8 %) | 1,259 (30.2 %) | 944 (22.7 %) | 88 (2.1 %) | 86 (2.1 %) | 6 (0.1 %) |
| games_curator (192 × 4) | 768 | 0 | 192 (25 %) | 576 (75 %) | 0 | 0 | 0 |

Only 34 of the 964 check-ins carried `filledBeyondWindow` (AI_Hell 3,
ContextHub 4, tce-the-rising 27; games_curator 0), so the per-bucket widening
(WL-0MWFJ8R1P005G1H1) did not reach the prep items outside these windows.

#### The offer layer in detail

The 22 distinct head offers — every one a `plan_complete` (implement) or
`in_review`/`completed`/`done` (audit) candidate — are the log's evidence that
the head of each entry was never prep. ContextHub's 81 `review-queue-hold`
empties and games_curator's 192 `all-window-items-gated` empties are the
"prep bucket empty" the run reported: the *offer* was empty, not the *backlog*.
Tableau-Card-Engine's window is not covered by the surviving logs, so the claim
is scoped to the five roots whose entries survive.

#### The decision layer (refusal reasons)

| Window | `no-dispatch` decisions | Refusals (excl. `idle-age-qualified`) | `audit-budget-saturated` | Share | Both LLM slots free |
|---|---|---|---|---|---|
| Recorded intake window `2026-11-22T18:00Z`–`2026-11-23T10:00Z` (primary logs rotated since) | not recorded | 873 | 588 | 67 % | 738 (84.5 %) |
| Surviving window `2026-11-23T12:01Z`–`22:30Z` (re-runnable today) | 1,428 | 1,013 | 280 | 27.6 % | 637 (62.9 %) |

Recorded intake distribution (873): `audit-budget-saturated` 588 (67 %),
`idle-age-pending` 100, `capacity-saturated` 47, `prefill-cap` 45,
`slots-unavailable` 45, `cpu-saturated` 21, `reservation-refused` 12,
`prefill-eta` 7, `audit-tier-budget-skipped` 7, `host-budget-implement` 1.
`freeSlots` at refusal: `{2: 738, 1: 87, 0: 48}`.

#### Root-cause statement (named causes, with counts)

1. **No prep supply — refuted.** 397 prep items existed at the window instant,
   123 offerable, on all six roots (games_curator 1, Tableau-Card-Engine 11).
2. **Bounded, fully-gated offer window.** The leader scans a bounded ranked
   window (`browseItemCount`: 49 on ContextHub, 4 on games_curator). On the
   roots that logged a classification, **100 % of those slots were gated on
   every tick** (4,165/4,165; 768/768). Prep items beyond or behind the window
   were invisible to the offer; widening did not fire (34/964 check-ins).
3. **The gate that dominated was review-queue/audit-fresh, not producer
   review.** ContextHub: `review-queue-hold` 42.8 % + `audit-fresh` 30.2 % +
   `producer-review` 22.7 %. games_curator: `producer-review` 75 % +
   `audit-fresh` 25 %. It was a completed/in_review-queue hold, not a prep hold.
4. **The drain bucket was budget-capped.** `audit` was the bucket that could
   have drained that queue, and the machine-wide audit lease refused it:
   588/873 (67 %) of refusal decisions were `audit-budget-saturated`, 85 % of
   them with both LLM slots free. Per-offer attribution over the surviving
   decisions agrees: `audit-budget` is the largest `offerRejections` gate
   (1,473).
5. **Producer-review is real but minority.** 18/416 prep items flagged
   (4.3 %); 17 have an unanswered producer question (`needs-producer-input`),
   the single clearable row is independently held by six unmet dependencies,
   so clearing the flag could not dispatch it. Prep was **held by gates** in
   this narrow sense (18 items), but that cannot explain an empty bucket while
   123 prep items were offerable.

#### Time dependence (historical window vs current state)

- **Historical, cannot be replayed.** The 873 distribution and the per-root
  check-in offers were read from rolling logs at `2026-11-23T10:12Z`; the
  window's decision entries have since rotated out (evidence 2). `--now`
  freezes time-derived gates only — `wl` has no item-state history, so status,
  dependency, assignee and `needsProducerReview` are always live.
- **Current state is materially different.** At `2026-11-23T22:32Z` the same
  prep-supply read gives **413** prep items, **128 offerable**, 16
  producer-review-held. The recorded `--now 10:15Z` read (child 3) was 416 /
  123 / 18; the delta is explained: two ContextHub `ruff DTZ007` items were
  cleared externally at `22:00:04Z`/`22:00:05Z` (producer-review → offerable),
  and one Tableau-Card-Engine `startOn` matured. SorraAgents alone holds 238
  prep items at the window clock (93 `open`, 145 `blocked`) versus the `1` in
  the intake snapshot.
- **What the finding does and does not support.** It supports "the prep offer
  starved while prep supply existed" for this window. It does not support
  "the prep backlog is almost entirely producer-review flagged" (evidence 4)
  nor a claim that producer review was the dominant gate.

#### Open questions

1. **Head vs offers is not provable from the log.** A check-in logs only
   `workItemId`, which mirrors `offers[0]` under the v2 protocol; the per-entry
   `offers` payload is not persisted. No prep nominee is *excluded* by this
   evidence — only proven absent from the head. The v2 per-bucket nominees
   were live before the window (WL-0MWDDHQON0015T3P completed
   `2026-11-17T10:06Z`). Persisting `offers` on the check-in line would close
   this.
2. **No durable refusal log.** The AC's named source cannot answer refusal
   questions and the coordinator logs rotate within hours, so an overnight
   root-cause read cannot be re-derived after the fact. A durable (or longer
   retention) refusal log is needed before the next overnight post-mortem.

### Remediation plan and follow-up items (WL-0MWTBJEI2008UGUR, child of WL-0MWTAD1KM0081UUD)

The provenance audit (above) and the prep-supply window are the evidence base
for parent AC4. The remediation is **planned only** in this item: no
`needsProducerReview` flag was cleared, no skill file was edited and no
dispatcher behaviour changed. Four follow-up work items, one per bucket, were
created under WL-0MWTAD1KM0081UUD:

| Bucket | Follow-up | Owner / queue | Evidence rows | Depends on |
|---|---|---|---|---|
| 4a stale-flag clearing | WL-0MWTVPJAN003GLAV | dispatcher maintainer / operator | AC2 row 5 (`AH-0MWLLPA1Q0006U2P`, `can-clear-now`); group counts 1 / 17 | WL-0MWTBJAV7002ZZQI (`can-clear-now` grouping) |
| 4b producer interview batching | WL-0MWTVPK65009NTER | producer | AC2 rows 1–4, 6–18 (`needs-producer-input`, 17 rows) | WL-0MWTBJAV7002ZZQI (`needs-producer-input` grouping) |
| 4c skill changes | WL-0MWTVPL1A005KB4D | skill maintenance (SorraAgents `skill/`) | 16/18 flagged rows `question-loop`; `interview/SKILL.md` §4, `plan/SKILL.md`, `intake/SKILL.md` handoff text | none |
| 4d prep seeding | WL-0MWTVPM0D009FMG3 | dispatcher maintainer / operator | AC1 per-root table (all six roots >=1 offerable; 123/416); root cause item 1 ("no prep supply" refuted) | none |

**Why each bucket.** 4a clears only the single row the rule proves clearable
(`AH-0MWLLPA1Q0006U2P`, recorded as dependency-held, no recorded question); the
17 rows with an unanswered question are 4b's batch. **Execution outcome
(2026-11-23T23:37Z, WL-0MWTVPJAN003GLAV):** the dependency hold did not survive
re-read (see *Correction (†)* above), so 4a cleared **nothing** and that row
joined 4b's batch — live set 16 flagged prep rows, all
`needs-producer-input` (*Stale-flag clearing run* above). 4c prevents
recurrence: 16 of the 18 flagged rows are `question-loop` sourced, so routine
clarifying questions must
not set the persistent hold. 4d is a guard, not a correction: the six active
roots all had at least one offerable prep item at the recorded 10:15Z clock, so
it seeds only a root a live read finds empty.

**Dependency edges.** 4a and 4b depend on the provenance audit's two groupings
(WL-0MWTBJAV7002ZZQI); 4c and 4d have no blocking prerequisite. The edges are
satisfied because the audit is completed.

**Duplicate check.** Each follow-up records the `wl search` terms and results
it was checked against. No item duplicates the clearing run, the producer
interview batch, the routine-question skill rule or the prep-seeding run; the
nearest matches are the completed flag-mechanism items
(WL-0MV82CHGQ000HAZZ, WL-0MTIAL65N004T22F, WL-0MVAMS4RO000H3B0,
WL-0MUH765F1003FKRK, WL-0MUH7ACKJ0024VGF) and the offer-mechanism items
(WL-0MWDDHQON0015T3P, WL-0MWFJ8R1P005G1H1).

**No-behaviour-change evidence (planning-only gate).** Immediately before and
after creating the follow-ups and updating the parent description, the
`--needs-producer-review` set and the `status=in-progress` set were captured for
all six active roots (`wl --worklog-dir <root>/.worklog list --json …`). Both
sets were byte-identical before and after: no flag was cleared, no assignee was
written, no dispatch marker was created. The four new items are `open` /
`intake_complete` and do not enter either set.

### Verification and findings handoff (2026-11-24 00:32Z, WL-0MWTBJGBS0085DG1, child of WL-0MWTAD1KM0081UUD)

Child 7 records parent AC5 (the per-root prep nominee, or the classification
reason none exists) and parent AC6 (findings and follow-ups recorded, with no
dispatcher behaviour change). It is a **verification record only**: no gate,
cap, budget, selection or skill code was touched, so the dispatched-item set and
the offer computation are unchanged (evidence below).

**How the nominee is read.** A live leader check-in persists only the single
head offer (`workItemId`), not the v2 per-bucket `offers` payload, so a prep
nominee behind a non-prep head is invisible to it. The parent plan therefore
uses the AC-approved equivalent read — the prep-supply report command above —
and records its `offerable` set per root with the read timestamp. The nominee
quoted per root is the canonical **first** id of that root's `offerable`
bucket (the report emits bucket ids id-sorted), i.e. a measured "this root has
an admissible prep item", not a claim about which item the dispatcher would
head-offer.

**Read.**

```bash
npx tsx packages/herdr/src/prep-supply-report-cli.ts \
  --root /home/rgardler/projects/ContextHub \
  --root /home/rgardler/projects/AI_Hell \
  --root /home/rgardler/projects/SorraAgents \
  --root /home/rgardler/projects/Tableau-Card-Engine \
  --root /home/rgardler/projects/tce-the-rising \
  --root /home/rgardler/projects/games_curator \
  --now 2026-11-24T00:32:00Z --json
```

- **Evaluation instant:** `--now 2026-11-24T00:32:00Z`; payload captured
  `2026-11-24T00:32:20Z`. Item state is read live at that instant (`wl` has no
  historical snapshots), so the hash identifies the exact payload recorded
  here, not a replayable past window.
- **Payload:** schema v1, `sha256
  29454f6f8e590c94b60a822830a27e9a8923edde91dfefae80247c5cf69e0054`; a
  back-to-back re-run with the same `--now` was byte-identical.
- **Reconciliation:** prep total **409** + excluded **445** = merged **854**
  across the six roots, and the cross-root totals sum to the per-root counts
  (`409`).

**Per-root prep nominee and the AC5 target.** The target is "at least one
admissible prep item on every active root, or a documented, justified
exception".

| Root | Offerable | Prep nominee (first offerable id) | producer-review | dependency | other held | AC5 outcome | Follow-up needed |
|---|---|---|---|---|---|---|---|
| ContextHub | 15 | `WL-0MVRN37Y1000WP6Q` | 1 | 16 | dispatch-marker 1, other 1 | **met** — admissible prep exists | none needed |
| AI_Hell | 17 | `AH-0MVMH2OPY001X6M3` | 2 | 59 | other 1 | **met** — admissible prep exists | none needed |
| SorraAgents | 84 | `SA-0MVB70WW30070JUO` | 9 | 147 | dispatch-marker 1 | **met** — admissible prep exists | none needed |
| Tableau-Card-Engine | 2 | `CG-0MS98IBEC009GEO7` | 0 | 0 | startOn 10 | **met** — admissible prep exists | none needed |
| tce-the-rising | 15 | `RISE-0MWKP0W3I009TD02` | 2 | 25 | assignee-hold 1 | **met** — admissible prep exists | none needed |
| games_curator | 1 | `CUR-0MWJ4GDXQ002T2H5` | 0 | 0 | — | **met** — admissible prep exists | none needed |
| **total** | **134** | — | **14** | **247** | dispatch-marker 2, startOn 10, other 2 | — | — |

Every root satisfies the target at the read instant, so **no root needs an
exception and no root maps to a remediation follow-up** (4a WL-0MWTVPJAN003GLAV,
4b WL-0MWTVPK65009NTER, 4c WL-0MWTVPL1A005KB4D, 4d WL-0MWTVPM0D009FMG3 are "none
needed" for the AC5 target). This is the state at verification time only: the
producer-review and dependency buckets still hold the bulk of prep supply, so
the remediation follow-ups remain the mechanism that turns *supply* into
*offers*, but they are not needed to *create* a nominee on any root.

**Check-in evidence (where a live check-in exists).** The most recent check-in
lines at/around the read confirm the head offer is never a prep item — the
root-cause finding — and that the prefix `prep` nominee is not persisted:
ContextHub `2026-11-24T00:30:50Z` head `WL-0MVP7TT08006816Z`; games_curator
`2026-11-24T00:30:49Z` `all-window-items-gated` (window 4, producer-review 3,
audit-fresh 1); tce-the-rising `2026-11-24T00:26:22Z` head
`RISE-0MWRZNCMQ004V5C8`. This is exactly why the AC-approved prep-supply read,
not the check-in payload, is the AC5 evidence source.

**No-behaviour-change evidence (AC6).** This child performs no code change, so
the dispatched-item set and the offer computation are unchanged. Two independent
witnesses:

1. **Live, immediately before → after the report run.** For all six roots the
   full `wl worklist --json` payload (the consolidated read the dispatcher and
   Herdr worklist consume) was hashed at `2026-11-24T00:31:48Z`, the report was
   run, and it was hashed again at `2026-11-24T00:31:57Z`: all six hashes are
   byte-identical (no worklist, dispatch marker, flag or assignee changed).
2. **Regression tests pinning the invariant.**
   `packages/herdr/src/downtime-worker.prep-supply.test.ts` → *"leaves the
   dispatcher classification byte-identical"* asserts the dispatcher's
   `classifyItemForDispatchDetail` decisions are unchanged by the
   prep-supply read and that the report quotes the classifier's own gate;
   `packages/herdr/src/downtime-worker.prep-supply-report.test.ts` → *"leaves
   the dispatcher decision set byte-identical"* asserts the same for the report
   builder, with sibling tests pinning the import boundary (pure siblings only)
   and input immutability.

**Parent evidence pointer table.** Where each parent AC is evidenced:

| Parent AC | Evidence | Location |
|---|---|---|
| AC1 — per-root prep-supply table | WL-0MWTBJ9AM003MLLL (comment `WL-C0MWTQO4WW006YDIC`) | this section's command + *Recorded prep-supply window (2026-11-23 10:15Z)* |
| AC2 — producer-review provenance audit | WL-0MWTBJAV7002ZZQI (comment `WL-C0MWTTIOEN000M9LN`) | *Producer-review provenance* / *Recorded producer-review provenance audit (2026-11-23 22:15Z)* |
| AC3 — root-cause statement | WL-0MWTBJCIV006BEGE (comment `WL-C0MWTUHK5H004OL7E`) | *Root cause: the 2026-11-22/23 empty prep bucket* |
| AC4 — remediation plan + follow-ups | WL-0MWTBJEI2008UGUR (comments `WL-C0MWTVR7SQ004VR8C`, `WL-C0MWTWDXSC008898M`) | *Remediation plan and follow-up items* |
| AC5 — per-root prep nominee / exception | WL-0MWTBJGBS0085DG1 (**this child**) | this section: *Per-root prep nominee and the AC5 target* |
| AC6 — findings recorded, no behaviour change | WL-0MWTBJGBS0085DG1 (**this child**) | this section: *No-behaviour-change evidence (AC6)* + the two regression tests above |

### Leader: iterating an entry's offers (parent WL-0MWDDHQON0015T3P AC4–AC8)

The leader keeps ONE entry per instance and iterates the offers **inside** it:

- **The filter chain is unchanged, applied per offer.** `fetchItem` re-fetch →
  `classifyItemForDispatch` → attempt budget → non-terminal cooldown →
  per-root code freeze → host-CPU gate → audit slot minimum/pin →
  review-queue hold → in-flight (critical) → host-budget admission → CAS
  claim. No gate is duplicated, relaxed or reordered; a gate that refuses one
  offer never refuses its siblings (`classifyItemForDispatch` remains the
  single classifier — the offer's declared bucket is never a gate verdict).
  Rejection attribution (`offerRejections`) is per **offer**, not per
  instance.
- **Drain-aware tie-break among the admissible offers of one entry.**
  `audit` while that root's completed/in_review queue is at/over
  `browseItemCount` (drain it) → `prep` (plan/intake/risk-effort — keep
  implement fed) → `implement`. A fixed implement-first ladder is explicitly
  **not** implemented: it is the same starvation pattern
  (`WL-0MW9X7EJ6009EL6E`) the review-queue gate exists to prevent. The
  tie-break is a dispatch ORDER, never a gate, and it never crosses roots —
  `selectLeastRecentlyServed` still owns root order, so offering more buckets
  gains no root-level share.
- **Remove only what dispatched.** A successful dispatch removes just that
  offer (`removeOffer`): the entry keeps its remaining nominees and its
  `lastUpdated`, so the next tick can dispatch the next tier without waiting
  for the owner's check-in. An entry whose last offer dispatched is removed
  exactly as before. A v1 entry (no `offers` payload) is its single
  `workItemId` offer — dispatched unchanged, and dropped whole when it is
  stale or dispatched.
- **Rejections ride with the decision they explain.** A dispatched outcome
  carries the rejections of offers from THAT entry only; a peer entry's
  refusal never pollutes it (`WL-0MWDDHVF2004PTYX` AC7).

The motivating regression: with the machine-wide implement budget at 2/2 and
an implement head offered, the entry's `prep` nominee now dispatches on the
same tick, and the tick never ends `no-candidate`.

#### Audit-budget fall-through ordering (WL-0MX1UYSMT00946CS)

An audit offer refused on the proxy-derived `audit-budget` gate is a
**per-offer refusal, never a whole-tick stop**: the leader consumes the next
admissible offer of the ordering and only ends the tick on the audit rung when
none is left. The ordering is the unchanged drain-aware tie-break documented
above (`orderAdmissibleOffers` / `drainAwareRank` in
`downtime-worker.offer-selection.ts`):

- **Drain armed** — the entry's own review queue is at/over `browseItemCount`:
  `audit → prep → implement`. The audit is attempted first, so an
  `audit-budget` refusal is followed by the same entry's `prep` nominee, then
  its `implement` nominee.
- **Drain not armed** — `prep → implement → audit`. The audit is attempted
  last, so the fall-through after an audit refusal is the **outer loop's next
  entry**, not a sibling inside the same entry.

What does **not** change (parent constraints, pinned by
`coordination-dispatch.test.ts`):

- the dispatch window is never widened and the audit budget is never bypassed —
  only *which already-admissible offer* the tick consumes;
- `classifyItemForDispatch(Detail)` stays the single classifier and the
  per-offer filter-chain order is untouched;
- the leaf-audit pin still refuses every non-audit offer (`slots-unavailable`)
  and the review-queue depth hold still holds a non-critical implement — a
  fall-through never manufactures a dispatch past either gate;
- the audit refusal stays an attributable `offerRejections` entry with the
  `audit-budget` gate token, even when a sibling dispatches (a peer entry's
  refusal never rides on another entry's outcome).

**Terminal reason when nothing else is admissible.** The audit refusal is
recorded on its own rung (`auditBudgetHold`), and `resolveTerminalOutcome`
(`downtime-worker.terminal-reason.ts`) folds the holds in the fixed precedence
`code-freeze → CPU → review-queue → non-terminal cooldown → attempt budget →
in-flight → leaf-audit pin → **audit budget** → host budget → dependency
lookup → lease-capability-absent → no-candidate`. A tick whose only surviving
hold is
the audit refusal therefore reports **`audit-budget-saturated`** (or the
fail-closed `audit-budget-unknown`, with the failing exchange on `detail`) —
never `no-candidate`, never a strike, cooldown or attempt-budget charge.
`selectedRoot` / `dispatchingRoot` / `consecutiveRunLength` are unchanged: a
refused audit is not a consumed dispatch and never advances the round-robin
cursor; only the dispatch that actually consumes an offer charges its root.

**Which branch shipped (parent AC1 outcome).** The 2026-11-29 replay
(`WL-0MX1UYIXF0094FTA`, finding `WL-C0MX2ICYV30053IMU`) found the fall-through
itself already correct and shipped **branch 2 — decision-log clarity**, not
branch 1: no gate, ordering or attribution was relaxed. The replay could not,
however, answer *why* no non-audit offer dispatched, because an implement
nominee refused by the machine-wide implement cap is recorded only on
`hostBudgetHold` and writes **no** `offerRejections` token — so the line reads
`audit-budget-saturated` while the implement cap is the real reason nothing
else ran. The `auditBudgetClarity` evidence added to the audit rung closes that
gap; see [Audit-budget clarity evidence on the audit
rung](#audit-budget-clarity-evidence-on-the-audit-rung-wl-0mx1uypah006c0bu).

Tests: the `audit-budget fall-through (WL-0MX1UYM1G003J3M2, parent AC2/AC3/AC4)`
block in `coordination-dispatch.test.ts` pins the sibling dispatch, the
preserved `audit-budget` attribution, the `audit-budget-saturated`
no-fall-through terminal reason, the unchanged fairness accounting, and that
the leaf-audit pin and review-queue hold still refuse in isolation.

#### Cost of validating every offer (parent AC10)

The v2 protocol adds **one `fetchItem` per offered item per tick** — up to
**3× the pre-v2 single-offer cost** per instance (one per bucket, at most three
buckets). The fetch is the *only* added per-tick cost: refusals are cheap
(classify only) and no bucket adds a list spawn. The fetch walk is bounded by
the entry's offer count, so a tick validates at most `instances × 3` offers
rather than `instances × 1`.

**Measured at 7 instances** (`bench/leader-tick-cost.ts`, child
WL-0MWDVN3N1004MBA9): 21 `fetchItem` calls per tick (baseline 7 → **3.0×**),
with the per-fetch latency taken from a live `wl show` median (190–275 ms on
the reference host, depending on load):

| Scenario | `fetchItem` calls | Tick duration |
|---|---|---|
| Baseline (1 offer/instance) | 7 | ≈ 1.3–1.9 s |
| Full v2 (3 offers/instance), simulated fetch latency | 21 | ≈ 4.0–5.8 s |
| Full v2, logic only (0 ms fetch) | 21 | ≈ 4–5 ms |

The tick scales linearly with the per-fetch latency, so the dispatcher
poll-interval **floor of 10 s** (`DOWNTIME_POLL_INTERVAL_FLOOR_MS`) is reached at
≈ **476 ms per `fetchItem`** (10 s / 21). The measured per-fetch median
(190–275 ms) is **1.7–2.5× below that break-even**, leaving ≈ 4–6 s (40–60 %)
of headroom. The tick therefore stays **within the poll interval** at 7
instances, and no revision of the bucket count or validation order is needed
**at this fleet size**. AC10's merge gate (a tick that exceeds the poll
interval forces a bucket/order revision before merge) is not triggered; re-run
the benchmark on a larger fleet or a slower host before raising the bucket
bound. Re-run with:

```bash
npm run benchmark:leader-tick-cost -- --instances 7 --offers 3 --json
```

The benchmark drives the production `dispatchFromCoordination` entry point
with a stub `fetchItem` (so it never touches a live coordination file or
ledger), pins latency from a measured `wl show`, and reports `fetchCalls`,
`fetchMultiplier`, `logicOnly.tickMs`, `full.tickMs`, `headroomMs`,
`breakEvenFetchLatencyMs` and `withinPollInterval` as JSON for the AC10 record.

### Whole-backlog dispatch window (WL-0MW9XS0XR007K1TH)

> **Supersedes the sprint-view-only restriction of WL-0MUNS8X97007C9H9.** That
> item bounded the whole dispatch candidate universe to the rendered view. This
> contract restores WL-0MU6UL3GQ0015AA5's whole-backlog reach **without**
> reintroducing its unbounded-read cost: every ranked work item is a dispatch
> candidate, in the canonical prioritisation order, still bounded by every
> budget and safety gate.

**Any work item is dispatchable.** Both selection paths pass the live per-root
`browseItemCount` setting — clamped to `1`–`50` by `resolveSprintViewWindow`
(`packages/herdr/src/browse-window.ts`), the same clamp the TUI applies — as
the **initial** `getHerdrListHead` window, then walk the rest of the ranked
backlog:

- `dispatchDowntimeWork` (direct dispatch), and
- `computeMostImportantItem` (the coordination check-in offer).

When the initial window yields no candidate, `fetchExtendedHerdrItems` re-reads
the **same ranking path** with a larger window — a window extension, never a
second ranking — and returns the newly visible items. The window grows
**geometrically** (`max(current.length + DOWNTIME_DISPATCH_EXTEND_MAX,
current.length * 2)`), so a deep item costs O(log n) reads rather than one read
per 30 items. The walk stops as soon as a candidate dispatches, so the extra
reads are paid only when the visible window yields nothing, and it is bounded
by `DOWNTIME_DISPATCH_EXTEND_MAX_ROUNDS` (20) as a defensive stop against a
pathological provider.

**Both critical and non-critical items are eligible** — there is no
critical-only filter on the extension. The leader-side paths (own-backlog
fallback, audit-batch continuation, registered-root sweep) use
`fetchWholeBacklogTail`, which loops the same primitive until the backlog is
exhausted.

**The TUI worklist is unchanged**: it keeps rendering exactly
`browseItemCount` items (plus the mandatory set). The window bounds only
*rendering*; it no longer bounds *dispatch*.

**Prioritisation is unchanged.** Ordering remains
`fetchNextItems` → `selectWorkItems` → `regroupWorkItems`: priority
(high → medium → low), then the established stage sub-order, then id. The
annexed extension is the same ranking with more items included.

**Every budget and safety gate still applies** to out-of-window candidates,
unchanged and as sequential filters: the host dispatch budget (the
proxy-owned audit budget / `GET {proxyUrl}/llama/local/audit/availability` for the
audit tier; the per-kind `budget.json` cap (`implement`, `plan`, `intake`,
`risk-effort`; legacy `maxImplement` / `maxAudit` aliases still read) for the
implement/legacy
paths), the per-item/per-kind attempt budget, free-slot minimums, the
code-freeze split-by-skill, the host-CPU gate, the review-queue depth hold,
active-audit single-flight and host saturation, freshness/recency, the
producer-review flag, the `assignee` hold, soft-delete, dispatched-marker
exclusion, the non-terminal pane-close cooldown and the CAS claim.

**Fail-open preserved.** A failed head lookup still resolves `{ok:false}` (the
caller keeps its entry / reports `wl-error`); a failed or empty extended read
stops the walk and degrades to the original terminal reason, so the walk can
never convert a defined outcome into a new failure.

**Relationship to the own-backlog fallback.** Because an instance now offers its
whole ranked backlog at check-in, out-of-view work arrives as a normal
fleet-visible *offer*; the own-backlog fallback below is reached only when no
offer is dispatchable. It remains wired, and its leadership step-down still
fires when it is the path that dispatches.

### Own-backlog fallback & leadership hand-off (WL-0MUU4XFU90008E24)

With the whole-backlog window above, an instance offers its **entire ranked
backlog** at check-in, so out-of-view work normally arrives as a fleet-visible
offer and dispatch needs no special case. The own-backlog fallback below
remains wired for the case where the offer scan yields nothing dispatchable —
with a fairness guard so no instance can monopolise leadership.

**Trigger (AC1).** The fallback is evaluated in `dispatchFromCoordination`
**only after** the coordination offer scan yields no dispatchable candidate —
i.e. the same terminal-reason set the view can produce (`no-candidate`,
`review-queue-hold`, `code-freeze`, `fresh-audit-skip`, `audit-in-flight`,
`host-budget-audit`, `in-flight-hold`, or a genuinely empty view). It never
runs when a normal in-view/coordination offer dispatched. Blocked audit-batch
continuations reuse these tokens unchanged and add the batch metadata — see
*Decision-log entries: audit-batch tokens & metadata* under *Log schema*.

**Own root only (AC2).** The fallback reads the leader's **own** worklog root
(`opts.cwd`) only — never another instance's or another worklog root's hidden
backlog. A `{ok:false}` lookup, a thrown error, or an empty extended tail is
fail-open: the original terminal reason is reported unchanged and nothing
panics (AC9).

**Bounded window, canonical ranking, gates are filters (AC3/AC7/AC9).** The
fallback is a **window extension**, never a second ranking: it re-reads the
SAME canonical ranking path (`getHerdrListHead` → `fetchNextItems` →
`selectWorkItems` → `regroupWorkItems`) with a larger, bounded window
(`current.length + DOWNTIME_DISPATCH_EXTEND_MAX`, `= 30` additional items) and
returns only the newly visible tail. The critical-only filter of the defensive
escape hatch above is lifted for the fallback (any ranked item in the extended
tail is eligible), but every existing safety gate still applies as a
**sequential filter** — classify/producer-review/freshness/caps,
dispatched-marker exclusion, attempt budget, non-terminal cooldown,
code-freeze, audit slot minimum, in-flight (critical) guard, and the
review-queue hold. A gated own-backlog item is skipped exactly like an in-view
one; a lost CAS race tries the next ranked candidate.

**Leadership hand-off (AC4/AC5/AC6, assumption A3).** A successful dispatch
sourced from the own backlog is flagged machine-readably on the outcome
(`ownBacklogDispatch: true`). After the claim, dispatch marker and pane spawn
have completed, the worker loop calls the existing
`LeaderElectionManager.releaseLeadership()` **exactly once** and sets
`leaderState = false`, so another instance can win the next election. The
step-down never rolls back the pending dispatch and never orphans the spawned
pane. It is **not** called after a normal in-view dispatch. **Exception — audit
batching:** while an audit batch is armed a continuation audit sourced from the
leader's own head does **not** step down mid-batch; the hand-off is deferred to
batch end and fires once, on the batch-ending dispatch (see *Depth-aware audit
batching* above; parent WL-0MVEDM8OT007WDRS AC4). Because there is no
reliable peer-eligibility predicate (coordination entries are removed on
dispatch), the step-down is unconditional after a successful fallback dispatch;
with no peer the same instance simply re-wins the normal election on a later
tick, bounded by the existing election backoff.

**Empty-leader step-down (WL-0MVP7QHUB003ZA2A AC1).** Leadership is a
*transient* role granted to the instance with work to do — never a permanent
perk of the instance that happened to win first. So the step-down fires on a
**genuinely empty cycle** as well: when a dispatch cycle yields no in-view
item, no coordination offer and no own-backlog dispatch, **and** the own-root
probe confirms the leader's own head/backlog is empty, the worker loop calls
the same `releaseLeadership()` and sets `leaderState = false` — exactly once
per cycle (a repeat call in the same tick is a no-op because `leaderState` is
already `false`, and `releaseLeadership()` itself is an idempotent stateless
lock/lease file delete). A peer whose sprint view *does* hold dispatchable
work can then win the next election and dispatch it. Contract details:

- **Fail-safe.** The call is guarded by `leaderManager !== null &&
  leaderState`; `releaseLeadership()` never throws, so nothing can escape the
  dispatch attempt and no double-release is possible.
- **Never on a dispatched cycle.** The trigger sits only in the
  `no-candidate` arm, after the genuine-empty probe; a cycle that dispatched an
  in-view or offer item never reaches it, and the `ownBacklogDispatch`
  hand-off above is untouched (including the audit-batch deferral).
- **Never on an unknown backlog.** A probe *failure* is a fail-closed
  three-strike event, not an empty backlog, so it retains leadership.
- **Never on a hold/gate.** `review-queue-hold`, `in-flight-pane`,
  `non-terminal-cooldown`, `attempt-budget-exhausted`, `code-freeze` and
  CPU-saturation each return their own neutral reason before this arm — the
  backlog is *not* empty, so the leader keeps its role and keeps polling.
- **No peer needed.** The step-down fires whether or not a peer has an offer:
  with no peer the same instance simply re-wins the next election (the leader
  block re-elects it on the following tick), which is cheap and keeps the
  invariant "leadership follows work" simple. The no-candidate pause still
  arms on that cycle unless a peer offer is live (see *No-candidate cooldown &
  the empty offer file* below).

**Scope: coordination/leader mode only.** The fallback lives on the
coordination leader path (`dispatchFromCoordination`) and both step-downs are
guarded by a non-null `leaderManager`. **Legacy mode** (no `coordinationDir`;
`leaderManager === null`, `leaderState` hard-coded `true`) has no manager and
no peer to hand off to; its direct path dispatches the whole ranked backlog
(see *Whole-backlog dispatch window*). The TUI worklist is unchanged.

**Relationship to WL-0MUNS8X97007C9H9 (superseded).** That item's
sprint-view-only contract is gone: the dispatcher now considers the whole
ranked backlog on every path, so non-critical out-of-view work is dispatched
directly rather than only through this fallback. Because that work is offered
fleet-wide (not read from a privileged view of a *hidden* backlog), the
step-down guard's original monopolisation premise no longer applies to it —
cross-root fairness is owned by the `selectLeastRecentlyServed` round-robin
cursor. The fallback and both of its step-downs stay wired and tested for the
no-dispatchable-offer case.

**Coordination leader (F3, WL-0MTK1ILM2009QYB2; per-offer iteration by F3+,
WL-0MWDVN2HN004CQ1O):** the shared coordination file holds ONE entry per
instance — each entry advertises that instance's own Herdr list head at its
check-in (`computeMostImportantItem`, which walks the same Herdr sequence with
the same filters) as up to one nominee per dispatch bucket. The leader
orders ENTRIES by **least-recently-dispatched root**
(`selectLeastRecentlyServed`, a pure read that writes nothing), iterating the
offers inside each entry
(see *Leader: iterating an entry's offers* above), and re-validates each offer
at dispatch time (`fetchItem` + `classifyItemForDispatch` as sequential
filters, no wall-clock prune). The cross-root **tier priority** (audit → critical → implement → plan → intake) and the
**global critical override** are
**retired** from the leader dispatch path — they were a second ranking and are removed by
WL-0MTK1ILM2009QYB2 AC1–2; the per-`worklogRoot` **round-robin cursor ordering** is LIVE
(see *Fair scheduling* below — the ``selectLeastRecentlyServed`` selection and the
dispatch-driven charge are not part of that retirement). Per-root "critical first" is preserved *by construction*: the
Herdr list (smart-selection) orders critical items first, so a root's critical head is what
its check-in offers. The retired per-tier ranking helpers
(`COORDINATION_TIER_ORDER`, `coordinationTierRank`) remain exported only for
module tests; the dead per-tier cursor sort `sortEntriesByRoundRobin` is
deleted (WL-0MWFIZ8H5005FVNN). The root-level round-robin cursor ordering is
LIVE: `selectLeastRecentlyServed` picks the least-recently-dispatched root
(pure read) and a consumed offer charges its root via `advanceRoundRobinCursor`
(see *Fair scheduling: global cross-project round-robin*).

**This is a deliberate, scoped reversal of WL-0MTK1ILM2009QYB2's single-offer
contract (parent WL-0MWDDHQON0015T3P).** The tier-aware offers change **what**
an entry advertises (up to one nominee per bucket instead of one head) and
**how** the leader walks it (per-offer instead of per-entry). They do **not**
reintroduce the retired cross-root tier priority: the
`COORDINATION_TIER_ORDER` retirement stands, the bucket of an offer is a
*labelling* of the canonical first item of that bucket (never a new ranking),
and every gate is still the unmodified sequential filter chain applied per
offer. The drain-aware tie-break among one entry's *admissible* offers (see
*Leader: iterating an entry's offers*) is a dispatch **order inside an entry**,
not a re-ranking of roots — `selectLeastRecentlyServed` still owns root order.

**Agreement sampling (F2):** `npm run sample:downtime-agreement [<worklog-root>]`
(`scripts/downtime-agreement-sample.ts`) proves the contract on a live worklog root: it
computes the downtime pick from the production `fetchNextItems` sequence + dispatcher
filters and asserts the pick is the Herdr head whenever the head is dispatchable (and
reports explicitly when a filter moves the pick deeper in the SAME sequence).

### Registered-root discovery — sweeping roots with no running instance (parent WL-0MVR8GDJ3008WY3Y, option O1)

**Problem (parent AC1).** The candidate universe above is
`offers ∪ ownBacklog(opts.cwd)`. A worklog root that holds dispatchable work
but has **no running herdr instance** never writes a coordination entry, so the
leader has no path to it: its work is never dispatched even when the leader has
idle capacity and every safety gate would admit the item. The empty-leader
hand-off does not help — there is no peer in that root to hand off to.

**Candidate universe (AC1/AC3).**

```
candidates = offers ∪ sweep(downtimeWorklogRoots) ∪ ownBacklog(opts.cwd)
```

The sweep is **strictly additive and ordered**: it runs only when the offer
list yielded nothing dispatchable, and it runs **before** the leader's own
out-of-view backlog, so a busy leader root can never starve a registered root
(AC4). Since the leader-tick registration reconciliation (WL-0MXH1A2BP002OBCX)
the sweep rung's root universe is the **union of the configured
`downtimeWorklogRoots` and the reconciled live worklist-pane roots** — see
[Project-workspace registration reconciliation](#project-workspace-registration-reconciliation-wl-0mxh1a2bp002obcocx-child-of-wl-0mxeyruik0005xo43). It lives on the **coordination leader path** (`dispatchFromCoordination`)
only — legacy mode (no coordination directory) is unchanged. When no registry
is configured nothing changes (AC6, below).

**The registry (`downtimeWorklogRoots`, AC6).** An explicit, operator-managed
list of worklog **roots** — the parent of `.worklog/`, matching the
`worklogRoot`/`opts.cwd` semantics, *not* the `.worklog` directory itself.
`loadSettings` clamps then validates it every tick
(`clampDowntimeWorklogRoots` → `resolveDowntimeWorklogRoots`,
`packages/herdr/src/settings.ts`, bound `MAX_DOWNTIME_WORKLOG_ROOTS = 32`):

- a non-array value (including a single-string shorthand) → `[]`;
- non-string entries are dropped, entries are trimmed, blank entries dropped;
- duplicates collapse (first-seen order preserved) and the list is bounded
  **after** filtering, so junk never consumes a slot;
- an entry survives only when it is an **absolute** path that realpath-resolves
  to a directory containing `.worklog/worklog.db`; the stored value is that
  **realpath**, so a symlinked root can never dispatch into an unexpected
  workspace;
- validation is **per entry**: an invalid/unreadable root is dropped on its
  own and never invalidates a good neighbour, and never crashes settings load.

**Fail-safe (AC6).** An absent, empty, or wholly unresolvable registry is a
no-op: `dispatchFromRegisteredRoots` returns immediately on a normalised-empty
list, with no cursor read/write and no extra `wl` spawn. The candidate
universe stays `offers ∪ ownBacklog(opts.cwd)` **byte-for-byte** — today's
behaviour is unchanged for every deployment that does not opt in.

**Canonical ranking, not a second ranking (AC3).** Each registered root is
read through `readOwnHeadWindow` — the same
`getHerdrListHead(root, browseItemCount)` path and the same bounded extension
(`DOWNTIME_DISPATCH_EXTEND_MAX`, 30 items) the own-backlog fallback uses — and
the first eligible item in that canonical order wins. A registered root has no
owner offering its head, so the sweep scans the **whole** window (head plus
extension); the own-backlog fallback still scans only the extension, because
in-view items belong to the offer path.

**Round-robin fairness (AC4).** The sweep starts at the least-recently-
DISPATCHED registry root, selected with the existing `selectLeastRecentlyServed`
cursor from `downtime-round-robin-by-root.ts` (WL-0MTJDX4M4007YH5U) — the same
cursor the offer path uses for cross-root ordering. Selection is a **pure
read**: it advances nothing (WL-0MWFIZ8H5005FVNN). A root is charged ONLY when
the sweep consumes one of its items (`dispatched` / `spawn-failed` /
`marker-write-failed`, via the shared `isConsumedDispatchOutcome` predicate); a
visit that dispatches nothing charges no root. The remaining roots follow in
**registry order** (the cursor is a tie break, never a re-ranking). A root with
nothing dispatchable does not end the sweep: the next root is tried, and a
dispatch anywhere in the sweep ends the tick.

**No gate bypass (AC2).** Every swept candidate passes the **full sequential
filter chain** in `dispatchFromOwnHead`, evaluated against **its own root's**
state: classify → dispatched-marker exclusion (id/stage guard) → attempt
budget → non-terminal cooldown → per-root code freeze → host-CPU gate →
leaf-aware audit slot minimum/pin → critical in-flight guard → review-queue
hold → CAS claim. No gate was added, removed or reordered for the sweep, and
the claim/comment/dispatch target resolves to the swept root's own
`--worklog-dir`, so a swept item is claimed and dispatched in its own database.
A gate that holds the only swept candidate surfaces its **neutral** terminal
reason (`code-freeze`, `review-queue-hold`, `in-flight-pane`,
`attempt-budget-exhausted`, `non-terminal-cooldown`, `cpu-saturated`, …) —
never `no-candidate` — so the no-candidate cooldown does not arm on a held
sweep.

**Freeze is per root.** The leader's own tick-level freeze read is reused for
`opts.cwd`; every other registered root gets a fresh
`readCodeFreezeStatus(root)` so its freeze cannot be bypassed (and the
leader's freeze cannot wrongly block it).

**Fail-open (AC5).** A root whose head read throws or resolves `{ok:false}`
(missing/unreadable/not-a-worklog) is skipped without a strike and never
crashes the tick; when every registered root fails, the caller's original
terminal reason is unchanged.

**No leadership hand-off on a sweep.** A swept dispatch is recorded with
`selectionPath: 'registered-root-sweep'` and
`selectionReason: 'registered-root-sweep'`, and deliberately leaves
`ownBacklogDispatch` unset — the leader is serving a *registered* root, not
its own backlog, so it must not step down (stepping down on every sweep would
flap the machine-wide election). The own-backlog hand-off and the empty-leader
step-down are unchanged.

**Composition.** The full candidate-universe order and the per-rung scope are
stated once, in the canonical composition block under
[*Which cross-root mechanism applies when*](#which-cross-root-mechanism-applies-when-offers-passive-instances-or-downtimeworklogroots)
— this section owns the sweep rung only. What matters for the registry: the
sweep runs only when the offer list yielded nothing dispatchable, it runs
*before* the leader's own out-of-view backlog (AC4), and the v2 offer change
never moves it (the offer-list rung is the only changed rung — still between
scheduled prompts and the sweep, still walking entries in least-recently-
dispatched root order via the pure `selectLeastRecentlyServed` read (the
charge moved to a consumed offer — WL-0MWFIZ8H5005FVNN), with the
change *within* an entry).

**Liveness-aware peer predicate (AC7).** Independent of the registry, the
`no-candidate` pause-arm/cancel predicate `hasPeerOffer`
(`packages/herdr/src/coordination.ts`) ignores entries whose `lastUpdated` is
older than `DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS` (24 h) — a crashed
instance can no longer masquerade as a live peer. Treating a stale entry as an
**absent** peer makes the leader *more* willing to sweep/arm the probe, never
less, so the worst case is one extra idle tick polling the offer list. Entry
expiry remains a deliberate no-op (`pruneStaleEntries` returns `0` and never
mutates the file, WL-0MTMPIQBE001J41P); liveness lives only in the read
predicate. See *No-candidate cooldown & the empty offer file* for the full
pause contract.

**Constraints preserved.** The sweep remains a **bounded window over an
explicit registry** (the `downtimeWorklogRoots` setting), not an unbounded scan
of the filesystem, and it never requires a running pane or instance per root —
that is precisely the bug it fixes. Note that the whole-backlog window
(WL-0MW9XS0XR007K1TH) now lets any path reach deep work; the sweep's distinctive
job is *cross-root reach* into roots that have no running instance to offer
work.

### Project-workspace registration reconciliation (WL-0MXH1A2BP002OBCX, child of WL-0MXEYUIK0005XO43)

**The registration file.** The dispatcher learns each root's `Work Items`
plugin pane through the machine-wide registration map
`~/.herdr/downtime/downtime-project-workspaces.json` (`byRoot[normalisedRoot]`
→ `{ workspaceId, paneId?, tabId?, updatedAt? }`). It is **not** write-once at
pane creation: entries are learned write-through from live plugin-pane matches
during placement ([*Pane placement: project workspace first*](#pane-placement-project-workspace-first-dispatcher-fallback-wl-0mur5fuwd00024xn)),
**and** they are continuously reconciled against the live pane list by the
elected leader, below. A stale `paneId` (a recreated/reopened worklist pane)
is therefore a transient state, not a permanent dark root.

**Where it runs.** On the **coordination leader tick only**, inside
`dispatchFromCoordination` (`packages/herdr/src/downtime-worker.registration-reconcile.ts`),
**before** the registered-root sweep — so the sweep's root universe is already
refreshed when it composes candidates. The tick wiring is pure: the pure
planner/applier live in `packages/herdr/src/project-workspaces.reconcile.ts`
(frozen contract: `project-workspaces.reconcile.test.ts`,
`coordination-registration-reconcile.test.ts`).

**Cadence.** Default **10 minutes**
(`DEFAULT_DOWNTIME_REGISTRATION_RECONCILE_MINUTES`), overridable per plugin
setting `downtimeRegistrationReconcileMinutes` (re-read live each tick,
clamped to `[0, 1440]` — `0` disables reconciliation; non-finite falls back to
default, `clampDowntimeRegistrationReconcileMinutes` in `settings.ts`). The
last pass is recorded in the coordination dir as
`downtime-registration-reconcile-state.json` (`lastReconcileAt`); a pass
inside the cadence window is skipped **without** touching the registration
file. The cadence is **bounded** because each pass enumerates the machine-wide
`herdr pane list` and reads every candidate pane's process environment — an
unbounded (per-tick, 10 s) cadence would put that scan on every idle tick of
every leader.

**Semantics — refresh / prune / register.** The planner compares the durable
map against the live `Work Items` panes and emits a deterministic action plan
(one action per normalised root, in **descending normalised-root order** so the
plan is identical regardless of iteration order):

- **refresh** — the root is registered but the registered `paneId` is not
  among the live candidates → the registration is re-pointed at the chosen
  candidate (`upsertProjectWorkspace`, stamping `updatedAt`).
- **prune** — the root is registered but has **no** live `Work Items` pane →
  the record is removed (`removeProjectWorkspace`), reason
  `no-live-worklist-pane`.
- **register** — a live `Work Items` pane exists for an unregistered root → a
  record is created for it.
- **no action** — the registration already points at a live pane for the root.

**Deterministic candidate rule.** When several live panes serve one normalised
root, the **focused pane wins, then the highest pane id** (ties broken by
workspace/tab id, descending, so the result is total and stable). This is
deliberately the **inverse** of the placement resolver's lowest-id ambiguity
rule: placement wants determinism for anchoring, while reconciliation wants
the **newest** live pane (pane ids increase with creation).

**Decision-log warning shape.** Every plan action emits one coordination-log
entry with `operation: 'registration-reconcile'` and the root in
`worklogRoot`: `refresh` → `outcome: 'applied'`,
`reason: 'registration-refresh'`, carrying the `previousPaneId` /
`previousWorkspaceId` / `previousTabId` **and** the new `paneId` /
`workspaceId` / `tabId`; `register` → `outcome: 'applied'`,
`reason: 'registration-register'` (no previous fields); `prune` →
`outcome: 'warning'`, `reason: 'registration-prune'`, `warning:
'no-live-worklist-pane'`, carrying the removed record's previous ids. After
the plan, a configured root from `downtimeWorklogRoots` whose registered pane
is no longer live **and** was not covered by a plan action emits
`outcome: 'warning'`, `reason: 'registration-stale'` (with `previousPaneId`
when known) — the operator-visible signal that a registry root's pane needs
attention. Logging is fail-safe: a logging failure never crashes the tick.

**Fail-safe behaviour.** The planner is pure and never throws: a `null` or
unreadable registration map yields an empty plan with
`skipReason: 'registration-unreadable'`; a `null`/unreadable live pane list (a
failed or throwing `herdr pane list`) yields
`skipReason: 'live-panes-unreadable'`. In both cases the tick **skips
reconciliation without writing the registration file**, still stamps the
cadence bookkeeping (so a failing read is not retried every tick), and moves
on. The applier writes nothing for an empty plan; any write failure is reported
as `failed: true` on the result and **never thrown** across the module
boundary. A missing coordination directory, an unwired `listWorklistPanes`
seam, or a cadence of `0` are all silent no-ops.

**`updatedAt` vs `reconciledAt` — not a stuck-root signal.** A record's
`updatedAt` keeps its documented meaning: *the last successful live
plugin-pane match* (written by placement write-through **and** by refresh /
register). A map-level `reconciledAt` is stamped separately whenever a
reconciliation pass writes the map. A `updatedAt` that lags `reconciledAt` is
**normal** — the root simply had no refresh action — and must not be read as a
stuck root; the dark-root signals are a root **missing** from the map, a
`registration-prune`/`registration-stale` warning, or a frozen `updatedAt`
alongside a pane that is verifiably dead.

**Sweep root universe union.** The tick result feeds the registered-root sweep
as the **union of the configured `downtimeWorklogRoots` and the roots of the
reconciled live worklist panes** (configured roots first, trimmed,
duplicates collapsed). A root with a live `Work Items` pane is therefore
reachable by the sweep even when the operator never registered it — the sweep
rung of the candidate universe is no longer strictly the explicit registry.
See [*Registered-root discovery*](#registered-root-discovery--sweeping-roots-with-no-running-instance-parent-wl-0mvr8gdj3008wy3y-option-o1)
for the sweep contract itself.

## Which cross-root mechanism applies when: offers, passive instances, or downtimeWorklogRoots

Three mechanisms make work in another worklog root reachable to the fleet
leader, and their boundaries are easy to blur: per-tier **offers** written by
participating instances, **passive (offer-only)** instances that check in but
never dispatch, and the operator-maintained **`downtimeWorklogRoots`
registry**. This section is the operator's single entry point: which mechanism
fits which situation, what each one costs, and what each one **cannot** do.

### The candidate universe (canonical composition order)

> **Single canonical block.** The composition order below is stated **exactly
> once**, here. *Whole-backlog dispatch window*, *Registered-root discovery*,
> *Leader-only dispatch* (step 3) and the herdr README link here instead of
> restating it. The feature subsections above still own the per-rung
> mechanics — this block only fixes the order and the boundaries between rungs.

Every dispatch tick walks one candidate universe, in this order, and stops at
the first candidate that dispatches:

| Order | Source | Scope |
|---|---|---|
| 1 | Scheduled prompts | a due prompt dispatches immediately |
| 2 | Offer list (`downtime-coordination.json`) | live peer entries in file order, **offers iterated inside each entry** (v2: up to one nominee per bucket, drain-aware tie-break among admissible offers, remove only the dispatched offer) |
| 3 | **Registered roots (`downtimeWorklogRoots`)** | **round-robin sweep, per-root gates** — only when the offer list yielded nothing dispatchable |
| 4 | Own backlog (`opts.cwd`) | bounded extension, own root only, then hand off |

The offer-list rung is the only changed rung under v2: it still runs after
scheduled prompts and before the registered-root sweep, and it still walks
entries in file order — the change is *within* an entry (per-offer validation
and dispatch instead of one offer per entry), so the outer composition order,
the root-level round-robin and every downstream gate are untouched. The sweep
runs only when the offer rung yielded nothing dispatchable, and it runs
*before* the leader's own out-of-view backlog, so a busy leader root can never
starve a registered root (parent WL-0MVR8GDJ3008WY3Y AC4).

### Choosing a mechanism: the three-situation decision table

| Your situation | Recommended | Why |
|---|---|---|
| The root has an **active dispatching instance** | **Offer — do nothing** | The instance already advertises its own whole ranked backlog at every check-in (up to one nominee per bucket under v2). Registering it in `downtimeWorklogRoots` would be a redundant second path into the same root, and `downtimeOfferOnly` is meaningless for an instance whose dispatch is enabled. |
| The root has an instance with **dispatch disabled** (`downtimeEnabled: false` or a live `d` disable marker) | **Enable `downtimeOfferOnly`** (recommended), or register the root | A dispatch-disabled instance offers **nothing** unless `downtimeOfferOnly` is on — the enabled/disable gate returns before the check-in, so its backlog is invisible to the fleet. `downtimeOfferOnly` lets the instance publish that backlog by doing the check-in only, at zero registry maintenance cost. The registry is the fallback when the instance's settings cannot be changed (see [Offer-only mode](#offer-only-mode-downtimeofferonly---wl-0mwddhok6009gjcc)). |
| The root has **no herdr instance at all** | **Register it in `downtimeWorklogRoots`** — the only option | A root with no running instance writes no coordination entry, so only the leader's sweep can reach it. Neither offers nor `downtimeOfferOnly` can help — there is no instance to check in. |

### What each mechanism cannot do

- **A passive instance still cannot dispatch, claim, reserve or lead.**
  `downtimeOfferOnly` routes the tick through the check-in only
  (`runOfferOnlyCheckIn`); the instance never polls the llama proxy, takes the
  leader lease, runs a CAS claim, writes a dispatch marker, reserves capacity
  or spawns a pane — the gate routes these ticks before the election/poll/
  dispatch phases are reachable (fail closed in code, WL-0MWDDHOK6009GJCC
  AC3). It also never renews the lease it may already hold — the transient
  quiescence after a mode switch is inherent to "must not lead".
- **A registry entry does not make a root's instance participate or lead.**
  The sweep is leader-side only: registering a root makes the *leader* read
  that root's ranked head through `dispatchFromOwnHead`; it never starts an
  instance in the root, never lets that root's (absent) instance offer, claim,
  reserve or lead, and a swept dispatch deliberately never hands off
  leadership.
- **Neither can admit work past a host budget, code freeze or review-queue
  hold.** Offers, offer-only check-ins and swept candidates all pass the same
  full sequential filter chain (classify → dispatched marker → attempt budget
  → non-terminal cooldown → per-root code freeze → host-CPU gate → audit slot
  minimum → in-flight guard → review-queue hold → CAS claim), evaluated
  against the candidate's **own root's** state. A mechanism only changes *how a
  root enters the candidate universe* — never what happens to a candidate
  once it is there.

### How each path fails

- **Offers — stale peer.** An entry whose owner stopped checking in is no
  longer treated as a live peer after **24 h** (`hasPeerOffer`, with
  `DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS` in `packages/herdr/src/coordination.ts`).
  The entry file is never pruned (expiry is a deliberate no-op), but the
  no-candidate pause/arm predicate ignores stale entries, making the leader
  *more* willing to sweep/probe, never less.
- **Offers — undispatchable or refused.** A v2 offer that fails dispatch-time
  re-validation is **removed eagerly without a pane or dispatched marker** and
  the walk continues to the next offer (v1 entries were dropped whole). A
  refused per-tier nominee no longer hides the rest of that root's backlog:
  the entry keeps its remaining nominees and its `lastUpdated`, so the next
  tick can dispatch the next tier without waiting for the owner's check-in
  (parent WL-0MWDDHQON0015T3P AC4–AC8).
- **Registry — bad entry.** An invalid/unreadable registry entry is dropped
  **on its own** — it never invalidates a good neighbour, never crashes
  settings load, and never ends the sweep (the next root is tried).
- **Registry — empty.** An absent, empty or wholly unresolvable registry is a
  **byte-for-byte no-op**: the candidate universe stays `offers ∪
  ownBacklog(opts.cwd)` and `dispatchFromRegisteredRoots` returns immediately
  with no cursor read/write and no extra `wl` spawn.

### Registry operations (`downtimeWorklogRoots`)

- **Value shape.** Each entry is a worklog **root** — the parent of
  `.worklog/`, matching `worklogRoot`/`opts.cwd` semantics — and must be an
  **absolute path** that realpath-resolves to a directory containing
  `.worklog/worklog.db`; the stored value is that realpath, so a symlinked
  root can never dispatch into an unexpected workspace
  (`resolveDowntimeWorklogRoots`). A relative, non-string, blank or duplicated
  entry is dropped; duplicates collapse first-seen.
- **Cap.** The list is bounded by `MAX_DOWNTIME_WORKLOG_ROOTS = 32`
  (`packages/herdr/src/downtime-worker.clamps.ts`), applied **after**
  filtering so junk never consumes a slot.
- **Refresh.** The registry is re-read **every tick** (`loadSettings`),
  so edits apply without a plugin restart.
- **Per-entry fail-open.** Validation is per entry: an invalid/unreadable
  root is dropped on its own and never invalidates a good neighbour, and never
  crashes settings load.
- **Empty registry is a no-op.** See *How each path fails* above.

The validator (`resolveDowntimeWorklogRoots`) and the sweep
(`dispatchFromRegisteredRoots`) are the two reference points for this contract.

### Why this exists: the 2026-11-12 head-of-line blocking

The dispatcher gained this section because *which* mechanism applies to a root
was not just a documentation question — choosing wrong had a concrete failure
signature. On 2026-11-12, ContextHub offered its implement head from a v1
single-offer entry while the machine-wide implement budget was at its **2/2
cap**: the offered head was budget-refused, and because a v1 entry carried
only ONE item, the rest of that root's backlog stayed invisible — **9
prep-tier (`idea`/`intake_complete`) and 5 `plan_complete` candidates were
unreachable** to any leader, across multiple ticks. A refused offer head
hid the rest of a root's backlog. The v2 per-bucket nominees
(WL-0MWDDHQON0015T3P) fix exactly that: one nominee per bucket, so a
budget-refused implement head no longer hides the root's prep-tier candidates.
If a future change ever reintroduces head-of-line blocking — a single refused
offer hiding a whole root — this is the regression signature to recognise.

## Architecture

```
                ┌─────────────────────────── single machine ───────────────────────────┐
                │                                                                      │
  herdr A ──▶   ~/.herdr/downtime/downtime-leader.lock    (single machine lock)        │
                ~/.herdr/downtime/downtime-leader-lease.json  (5-min TTL, per poll)     │
                ~/.herdr/downtime/downtime-coordination.json  (one entry per instance)  │
                │                                                                      │
  herdr B ──▶   checks in every 5 min (WL-0MTMPSCL8000O45H): offers its own most-important item  │
                │                                                                      │
  leader ⊇ A     polls llama-proxy → idle gate → dispatch tiers → removes entry         │
                └──────────────────────────────────────────────────────────────────────┘
```

### Leader election (file lock + lease)

- The first instance to atomically create
  `~/.herdr/downtime/downtime-leader.lock` (or `HERDR_COORDINATION_DIR` override,
  see `machine-coordination.ts`) (`O_CREAT|O_EXCL`) becomes the single
  machine-wide leader (one election, one lease — `leader-election.ts`,
  WL-0MTF0KLO10043YAN F3 + F6 migration authoritative). Per-worklog
  `<worklog-root>/.worklog/downtime-leader.lock` is retired — stale files
  are ignored (no double-election; a stable instanceId keeps at most one
  `entries` offer in the machine file).
- The leader holds a **5-minute lease**
  (`DEFAULT_LEASE_TTL_SECONDS = 300`) written to
  `~/.herdr/downtime/downtime-leader-lease.json` (same machine dir), refreshed on every proxy-poll cycle
  **and during the no-candidate cooldown pause** — an owned-but-EXPIRED
  lease is still renewed (`refreshLease()` is ownership-based, not
  validity-based: a lease with `leaderId === instanceId` is rewritten with a
  fresh `acquiredAt` regardless of remaining TTL).
- Leadership is **re-derived every tick** (a single cheap lease-file read):
  a lease that expires mid-pause (tick loop stalled in the cooldown) routes
  the worker out of zombie dispatch — it never polls or dispatches with
  stale cached leadership, and if another instance won the lease during the
  pause the re-derived worker yields silently (no fight, no double
  dispatch).
- If the lease expires (leader crashed or idle), a non-leader detects the
  staleness, clears the stale lock/lease, and runs a new election (with
  exponential backoff).
- **Fail-safe:** a missing/unreadable lock or lease file is treated as "no
  leader" — the instance never dispatches without a valid leased lock.

### Shared coordination file (machine-wide)

`~/.herdr/downtime/downtime-coordination.json` (or `HERDR_COORDINATION_DIR`,
WL-0MTF0KLO10043YAN) stores one entry per herdr instance — `directory` +
`worklogRoot` (the worklog root the items belong to, so the single leader
dispatches across roots) plus a bounded `offers` array — and no entry at all for
an instance whose window is empty. Since **schema v2** (parent
WL-0MWDDHQON0015T3P AC1) each entry advertises at most one nominee per dispatch
bucket (`implement` / `audit` / `prep`), so at most three offers per entry;
`workItemId` mirrors the FIRST offer for backward compatibility:

```json
{"version":2,"entries":[
  {"instanceId":"<uuid>","workItemId":"<wl-id>","directory":"<worklog-root>","worklogRoot":"<worklog-root>",
   "assignedAt":"<iso>","lastUpdated":"<iso>",
   "capabilities":["audit-lease"],
   "offers":[
     {"kind":"implement","workItemId":"<wl-id>"},
     {"kind":"audit",     "workItemId":"<wl-id>"},
     {"kind":"prep",      "workItemId":"<wl-id>"}
   ]}
],
 "leader":{"instanceId":"<uuid>","worklogRoot":"<worklog-root>",
           "lastDecisionReason":"slots-unavailable","lastDecisionAt":"<iso>","lastUpdated":"<iso>"}}
```

- **Bounded by bucket, not by count.** At most one nominee per bucket and at
  most three total; a duplicate `(kind, workItemId)` pair collapses. `prep`
  is the union of the classifier's `plan`, `intake` and `risk-effort` kinds —
  the bucket of a nominee never changes which gate applies (the classifier
  remains the single gate verdict).
- **Migration note (v1 → v2).** A v1 file (single top-level `workItemId`, no
  `offers`) is **read** as a one-offer entry, with its kind derived by the
  classifier at dispatch time, and is **rewritten as v2 on the next
  check-in**. No v1 file is ever dropped by the upgrade; an old leader reading
  a v2 entry sees the first `workItemId` offer and ignores the rest (parent
  AC9, both directions compatible).
- **No schema-level change elsewhere.** The file still holds ONE entry per
  instance, one lock and one atomic tmp+rename write (the v2 payload is
  nested, so `instanceId`-keyed lease/liveness logic is untouched).
- **Held-demand retention (WL-0MXPE7FAE006263S, R2).** A root whose demand
  exists but is held at check-in by a gate (`review-queue-hold`,
  `non-terminal-cooldown`, `attempt-budget-exhausted`, `in-flight-hold`) is
  **retained** instead of having its entry removed: it carries
  `offers: []`, `workItemId: ""`, the stable `heldReason`, the dispatch
  `windowSize` and an absolute `heldUntil` TTL (24 h from first becoming
  held). While retained it is a **fairness-denominator member**, never an
  offer — the leader skips it for dispatch, reports the gate hold as the
  terminal reason (never `no-candidate`) and lists it in the decision row's
  `heldRoots` / `heldReason` evidence. Its owner refreshes `lastUpdated` on
  each check-in; once `heldUntil` passes the next check-in (or leader
  `pruneDeadEntries`) reverts to the pre-feature removal. Genuine no-demand
  (`empty-window`/`noCandidate`) still removes the entry.
- **Capability advertisement (fleet version skew, WL-0MWJE9MIR005SBQK).** Each
  check-in also advertises an additive `capabilities` array; a modern pane
  advertises `["audit-lease"]` so the leader knows it can acquire the proxy
  audit lease (WL-0MWFJH3NW006F5GN). The field is OPTIONAL: a legacy entry (or
  an old writer) omits it and an old reader ignores it, so both directions
  interoperate. The leader **refuses audit dispatch to a peer that does not
  advertise `audit-lease`** (fail-closed): such a pane predates the lease
  wiring and would run availability-only admission — the cross-host race the
  lease gate removes. The refusal is a neutral hold — the offer is kept (the
  peer advertises the capability on its next check-in once upgraded), no
  strike or no-candidate cooldown is armed, the peer's implement/prep offers
  flow unchanged, and the tick reports the distinct
  `lease-capability-absent` token (also the per-offer rejection gate token).
  The gate's rationale, the lease-acquire/`retryAfterS` wiring and the release
  discipline are described in *Audit-lease acquisition and release discipline*
  (below).

**The leader block (WL-0MW1VINII003IL7R).** The `entries` array is an OFFER list,
and a check-in removes the instance's own entry whenever its window is empty
("no dead offers"). That left the one instance permitted to dispatch — the
elected leader — absent from the file entirely, so a machine-wide stop was
invisible: during the 2026-11-04 overnight outage the file listed five healthy
offers while nothing dispatched anywhere for eight hours, and the refusals
existed only in one project's per-root `downtime-coordination.log`.

The top-level `leader` block fixes that. It is written by the lease holder on
election, on every leader check-in (4-minute heartbeat) and whenever a decision
token changes, and it records:

| Field | Meaning |
|---|---|
| `instanceId` | the instance holding the lease — the only one that may dispatch |
| `worklogRoot` | the root the leader dispatches for (its own cwd) |
| `lastDecisionReason` | its most recent recorded no-dispatch reason (`slots-unavailable`, `capacity-saturated`, `no-candidate`, …), or `null` |
| `lastDecisionAt` | when that reason was first recorded, or `null` |
| `lastUpdated` | heartbeat, refreshed on every leader check-in |

Read rule: `getLeader()` returns `null` for an absent, malformed or **stale**
block — older than `DEFAULT_LEADER_BLOCK_STALE_MS` (600 s, two lease
generations, tolerating one missed 240 s check-in). A crashed leader therefore
never reads as live.

**It is evidence, never an offer.** No dispatch path reads the block:
`hasPeerOffer`, offer selection, the own-backlog fallback and every gate
consume `entries` only, and writing the block never creates or resurrects an
entry. It is additive and cross-version safe — a pre-feature instance ignores
the key, a new instance reads a legacy file (no `leader`) exactly as before, and
a malformed block is dropped rather than costing the reader its offer list.

Legacy per-worklog `<worklog-root>/.worklog/downtime-coordination.json` is retired
(F6 WL-0MTII4CWT00452HU): once the machine dir is authoritative, stale per-worklog
files are orphaned and ignored, so the leader never double-dispatches from legacy
data and a stale legacy file can never resurrect an offer.

The machine file does **not** carry "exactly one entry per instance": `entries`
is an OFFER list, so an `instanceId` holds **at most one entry** (upsert, never a
duplicate) — and that entry carries a bounded `offers` array (at most one
nominee per bucket, at most three) — or **no** entry at all while its window is
empty. Since v2 a dispatched offer no longer drops the whole entry: the entry
keeps its remaining nominees until every offer is consumed, and only then is it
removed, so the top-level `leader` block, not an entry, is what records the lease
holder's liveness. Unreadable/missing machine files degrade to "no dispatch this
cycle" (fail-safe).

Lifecycle (`packages/herdr/src/coordination.ts`, WL-0MTMPIQBE001J41P non-expiring contract):

1. **Check-in** — every instance reads the file on startup; leaders re-offer every ~4 minutes
   (`DEFAULT_LEADER_CHECK_IN_MS = 4 min`) and followers every 5 minutes
   (`DEFAULT_COORDINATION_CHECK_IN_MS`, WL-0MTMPSCL8000O45H — was 30 min, clamped ≥ 60 s),
   recomputing their worklog's **most-important item** and its **per-bucket nominees**
   (see *Per-bucket nominees from one head read*) and upserting the v2 `offers` payload
   (or removing their own entry via `removeEntry` on a genuinely empty backlog / `wl` error fail-open — entry retained). A **dispatch-disabled** instance with `downtimeOfferOnly: true`
   also checks in on the follower cadence (WL-0MWDDHOK6009GJCC — see *Offer-only mode*
   below), so a passive root still contributes an offer to the leader. When the leader removes an entry's last offer on dispatch, the owning instance re-offers **immediately** on its next tick (observed missing-own-entry, no extra poll loop; fail-open on unreadable file degrades to next interval — WL-0MTMPSCL8000O45H AC2). The leader also renews the lease inside its 5-min TTL (`DEFAULT_LEASE_TTL_SECONDS = 300`) on the same cadence. Leadership is re-derived every tick from the lease file; a missing/unreadable coordination or lease file is fail-safe (no dispatch that cycle, never a crash, check-in cadence does not spin-loop on errors).
2. **Dispatch** — the leader validates eligibility **at dispatch time** (`fetchItem(workItemId, worklogRoot)` → `classifyItemForDispatch` / `isAuditFresh` / stage+status) as the **sole gate**, for **each offer** of an entry. A non-dispatchable offer (closed/in_progress/done, audit-now-fresh, `needsProducerReview === true`, above-caps plan_complete, or otherwise `classifyItemForDispatch(...) === null`) is removed eagerly via **`removeOffer`** — only that offer, never its entry's siblings — **without** charging the round-robin cursor (the cursor advances only when an
offer is CONSUMED — `dispatched`, `spawn-failed` or `marker-write-failed`, via
the shared `isConsumedDispatchOutcome` predicate — never at selection and
never on a filter-chain drop; WL-0MWFIZ8H5005FVNN), without spawning a pane or
writing a dispatched marker, and the offer loop **continues to the next
offer**. An entry whose last offer is removed is dropped whole, exactly as before. Entries do **not** expire by wall-clock age.
3. **Pruning — retired (WL-0MTMPIQBE001J41P)** — wall-clock TTL pruning on `lastUpdated` is removed (`pruneStaleEntries` is a no-op returning `0`, no age-based removal on the machine `downtime-coordination.json` or legacy per-worklog file). Coordination operations (check-ins, elections/takeovers, eligibility drops) are recorded in `.worklog/downtime-coordination.log`; coordination log records are separate from the dispatch log.

### Leader-only dispatch

1. Only the leader polls the llama-proxy status and observes the **idle
   gate** (continuous idle for the configured threshold — see timings
   below).
2. When a **scheduled prompt** is due, it dispatches immediately
   (WL-0MSS1Q5ER007QDKX).
3. Otherwise the leader reads the coordination OFFER list, orders the entries
   by **least-recently-dispatched root** (`selectLeastRecentlyServed` — pure
   read) and dispatches the first offer that passes the dispatch-time filters
   (`fetchItem(workItemId, worklogRoot)` → `classifyItemForDispatch` +
   producer-review gate + code-freeze split-by-skill + free-slot minimums;
   see *Ranking contract* above — the cross-root tier priority / critical
   override are retired by WL-0MTK1ILM2009QYB2).
   Each entry is eligibility re-checked at dispatch time; stale entries are
   dropped (removed) without a pane or marker (see Lifecycle §2). When a slot
   opens the first passing offer dispatches in the entry's `worklogRoot`. If
   **no** offer passes, the leader continues down the remaining rungs of the
   canonical candidate universe in the single order stated in
   [*Which cross-root mechanism applies when*](#which-cross-root-mechanism-applies-when-offers-passive-instances-or-downtimeworklogroots).
   The sweep runs in round-robin order through the same ranking and the same
   sequential gates (see *Registered-root discovery* above); a successful
   own-backlog fallback dispatches against the leader's **own** root
   (`opts.cwd`) and voluntarily steps down via `releaseLeadership()` so
   another instance can take over (WL-0MUU4XFU90008E24; see *Own-backlog
   fallback & leadership hand-off* above).
4. The dispatched **offer** is **removed** from the coordination file
   (`removeOffer`); its entry stays while it still has nominees, and is removed
   once the last offer has dispatched. The
   existing dispatched-marker exclusion and CAS claim mechanisms are
   preserved unchanged.
5. **Non-leaders** skip proxy polling and dispatch entirely — they only
   refresh their lease check (a cheap local file read) and their
   coordination entry. Dispatch-disabled instances with `downtimeOfferOnly`
   contribute an entry exactly like a follower (never pooling, never
   leading) — see *Offer-only mode* above.

### Scheduled prompts: versioned schedule vs ignored run data (WL-0MYA3QORU00430W0)

The scheduled-prompts tier splits its two concerns so a dispatch never dirties
the tracked checkout:

- **Schedule (versioned)** — `<worklog root>/.worklog/scheduled-prompts.json`
  holds only `id`, `prompt`, `intervalDays`, `time`, `priority`. The dispatcher
  never writes it. `wl init`'s worklog `.gitignore` section allow-lists it
  (`!.worklog/scheduled-prompts.json`), and `templates/scheduled-prompts.json`
  no longer carries `lastTriggeredAt`.
- **Run data (ignored)** — `<worklog root>/.worklog/scheduled-prompts.state.json`
  holds `{ "version": 1, "entries": { "<id>": { "lastTriggeredAt": "<iso>" } } }`.
  `updateScheduledPromptLastTriggered` is the only writer (atomic tmp+rename,
  re-read before write, fail-closed); `recordScheduledPromptTrigger` aborts the
  spawn when it fails. The loader resolves an entry's last run as state entry →
  legacy schedule `lastTriggeredAt` → null.
- **First-run migration** — before selection, `getDueScheduledPrompt` calls
  `migrateScheduledPromptState`: when the state file lacks an id and the
  schedule still carries a legacy `lastTriggeredAt`, the value is seeded into
  the state file (writing only the ignored state file — never the tracked
  schedule). Run data is fail-closed in both directions: an **absent** state
  file (with nothing to migrate) and a **malformed** state file both resolve
  no dispatch, and the dispatch aborts before spawning. `wl init` provisions
  the empty state file (`{ "version": 1, "entries": {} }`, create-if-absent)
  for a fresh repo — re-running it recovers a repo whose state file went
  missing.

### Truthful local-slot capacity (schema v2, LP-0MVGDUVGE0024YAI)

The llama-proxy publishes `status_schema_version: 2` with additive
per-slot and top-level capacity fields. When the dispatcher sees version
`>= 2` with a `lease_state` on every reported slot, **lease state is
authoritative**:

| Field | Meaning for dispatch |
|---|---|
| `slots[].lease_state: "generating"` | busy — never eligible |
| `slots[].lease_state: "idle_leased"` | reserved-but-idle — **counts as dispatchable capacity** (removes the false-busy denial behind 2,633 of 2,641 measured `local_dispatch_denied` events) |
| `slots[].lease_state: "free"` | available |
| `capacity_hint: "saturated"` | defensive no-dispatch (reason `capacity-saturated`, header `saturated`), even if the per-slot detail looks inconsistent |
| `capacity_hint: "idle"` / `"prefill_bound"` | not by themselves a stop; the per-slot free budget still applies |
| `slots[].phase`, `slots[].context_tokens` | advisory evidence only — recorded in the decision log, never a gate |
| `slots_detail_stale`, `slot_counts_stale`, `local_abandoned_slots` | **evidence only** — see *Attributing a stale slot snapshot* below |
| `slots[].prefill_eta_seconds`, `prefill_budget_seconds` | not availability gates; they feed the calibration-gated, occupancy-only prefill-ETA deferral (`prefill-eta`, see *Prefill serialisation pacing* below) |

With truthful lease state, the coarse global `local_lease_active` flag no
longer blocks dispatch (`idle_leased` leases are exactly the case it
over-reports). Per-slot fail-closed rules are unchanged: `slots: []`,
`slots_stale: true` or unusable detail still yields `slots-unavailable` /
`no-slots`. On a pre-v2 payload (fields absent — typically a proxy from
before the upstream change) the legacy rule applies unchanged: any live
`owner_session_id` lease makes the slot busy. Malformed
availability-affecting fields (`lease_state`, `capacity_hint`) reject the
poll (treated as busy); malformed advisory fields are ignored.

Every no-dispatch decision entry records the observed `capacityHint`,
`statusSchemaVersion`, `idleLeasedSlots`, `generatingSlots`, `slotPhases`
and `slotPrefillEtaSeconds` so an operator can see *why* a tick refused.

#### Attributing a stale slot snapshot (WL-0MW1VITA8009RLHQ)

The proxy serves **three independent** staleness flags, and `slots_stale`
alone cannot say *which* part of the payload is untrustworthy:

| Flag | Meaning |
|---|---|
| `slots_stale` | the per-slot detail cannot be paired with the counts (the **availability** flag) |
| `slots_detail_stale` | the per-slot `slots` detail is a last-known snapshot |
| `slot_counts_stale` | the served counts (`available_slots`/`total_slots`) are last-known |

All three (plus `local_abandoned_slots`) are parsed with the same optional
contract as `slots_stale`: absent on a pre-feature proxy (behaviour and log
shape unchanged); a malformed value rejects the poll (fail-closed); present →
recorded on the decision entry as `slotsStale`, `slotsDetailStale`,
`slotCountsStale` and `localAbandonedSlots`.

They are **evidence, never a budget.** `slots_stale` remains the availability
flag and `available_slots` is still never used as a dispatch budget
(WL-0MUXVPXAZ005RESW), so "counts fresh, detail stale" is still a
`slots-unavailable` stop — reading it as usable capacity is precisely what
starved dispatch through the 2026-11-04 night, when the proxy served an
8-hour-old detail snapshot with fresh counts while both cached slots were
frozen `is_processing: true`. Before this change that whole distinction
collapsed into one opaque refusal; now the decision entry names the stale
signal (and `localAbandonedSlots` exposes the self-contradictory snapshot), so
"the proxy's `/slots` query is failing" is distinguishable from "only the
counts are cached" using the decision log alone.

#### Why the header keeps a single `no-slots` token (WL-0MW2F2B5W004V57W)

**Decision: the header blocking token is NOT split.**
`decisionHeaderToken('slots-unavailable')` returns `no-slots` for a
stale-detail snapshot and for a plainly unusable payload alike
(WL-0MW1VITA8009RLHQ AC4). This is deliberate, for three reasons:

1. **The header answers one question.** `no-slots` is displayed as
   `[downtime held: no-slots]` in the herdr worklist and answers only *can this
   worker dispatch right now?* The answer is `no` in both cases, and so is the
   operator's action (fix or wait out the proxy's `/slots` path).
2. **The *why* is multi-valued and per-tick.** Three independent staleness
   flags plus the proxy's abandoned-slot count would each need a header
   segment, overflowing a short, stable blocking label and drifting the header
   away from the decision log's vocabulary of record.
3. **The distinction is already recorded elsewhere, on the same entry.** The
   `slots-unavailable` decision entry carries `slotsStale`,
   `slotsDetailStale`, `slotCountsStale` and `localAbandonedSlots` (table
   above), so "frozen detail / fresh counts" is attributable from the decision
   log alone. Splitting the header token would duplicate that evidence and
   change the worklist's blocking display for no diagnostic gain.

The retained-single-token decision is pinned by a test in
`packages/herdr/src/downtime-worker.stale-detail.test.ts` ("keeps one
`no-slots` header token"): a frozen-detail payload and a plain unusable
payload both report `blockReason === 'no-slots'`, while only the stale one
records `slotsDetailStale` / `slotCountsStale` on its decision entry.

### Prefill serialisation pacing (LP-0MVGDUUV3001XFRJ, WL-0MVHSZRZQ00482QX)

> **Superseded decision seam (WL-0MXAH6G4V004B6GN).** The dispatcher no longer
> re-derives a prefill-ETA / capacity verdict from the advisory
> `/llama/local/status` fields below. The proxy OWNS the local-capacity
> verdict, so the dispatcher asks it directly with a **dry-run admission
> probe** and NEVER compares a status number against a ContextHub-side budget.
>
> - **Probe module:** `downtime-worker.admission-probe.ts`
>   (`createLocalAdmissionProbe`, `buildAdmissionProbeRequest`,
>   `parseAdmissionProbeResponse`). One call = one
>   `POST {proxyUrl}/llama/local/reserve` with `dry_run: true`; the proxy
>   answers `200 {admit:true, dry_run:true, reason, …}` (no ticket) or
>   `429 {admit:false, reason, retry_after_s, …}`. The probe body reuses the
>   reserve sizing (the proxy-published reference size, the pane's actual
>   priority, unknown cache, and the documented `estimated_tokens`) and adds no
>   budget field.
> - **Where it runs:** in the claim seam (`dispatchClaimedTier`), AFTER
>   candidate eligibility (`classifyItemForDispatch`) and BEFORE the CAS
>   claim. A refusal therefore costs no claim/rollback churn, and an
>   eligibility-only refusal (assignee hold, `needsProducerReview`) makes
>   **no** proxy call at all. A `remote-ok` dispatch never probes (it cannot
>   consume local capacity).
> - **Pre-filter, not authority:** the existing reserve ticket remains the
>   authority at spawn time. The probe answers for NOW, while the pane's first
>   request lands 20–60 s later, so it can never replace the ticket.
> - **Reason vocabulary is preserved:** the probe's refusal reason is the
>   proxy's own (`prefill-budget`/`eta`/`queue-full`/…). It is mapped onto the
>   decision-log token of record (`prefill-gate` / `prefill-cap` /
>   `prefill-eta` / `capacity-saturated`) by
>   `downtime-worker.proxy-refusal-tokens.ts`, with the proxy reason preserved
>   verbatim in `proxyReason`, so operator tooling keeps the same tokens.
> - **Fail-open:** `timeout`, `network`, a non-2xx status, an unparseable body
>   or a **legacy** proxy without dry-run support (a `2xx` that does not echo
>   `dry_run: true`) all dispatch exactly as today, with a non-blocking
>   `capacity-probe-unavailable` observation naming the failing exchange
>   (`capacityProbeReason`: `timeout` / `network` / `bad-body` /
>   `http-<status>` / `legacy`). A legacy proxy that minted a real ticket for
>   the probe request has it best-effort cancelled (it is TTL-bound anyway).
> - **Shadow evidence was a ONE-OFF migration step, not a standing
>   requirement** (WL-0MXANPQKI002I9EY option 2'a, producer answer Q2=A;
>   retired by WL-0MXARIGRV009VZBV). To validate the flip, the dry-run probe's
>   ADMITTED verdict was briefly recorded as ordinary decision evidence (a
>   non-blocking `capacity-probe-admitted` observation carrying the proxy's
>   `projected_wait_s` / `budget_s` / `busy_slots` verbatim), so both verdicts
>   could be compared side by side over a documented window. That comparison
>   existed to **validate the flip**, not to run forever: the shipped dry-run
>   probe already answers both verdicts, so once the window's count was
>   recorded the instrument was removed. **Steady state records NO admitted
>   verdict** — an ordinary admission carries no `capacityProbe` field and no
>   `capacity-probe-admitted` observation.
>
>   The documented window and its observed count (evidence for the flip):
>   `2026-12-06T01:09:48Z` → `2026-12-06T13:52:33Z` (12.71 h continuous) on
>   build `d30d33ab5`, **85 comparable decisions, 52 agreements, 33
>   disagreements** (10 *dispatcher-refused-but-proxy-admitted*, 23
>   *dispatcher-admitted-but-proxy-refused*). Full accounting and method:
>   WL-0MXARIFVC008BVDF. The epic AC3 record is on WL-0MXAH6CKM009F96K.
>
>   **Final evidence contract:** refusal evidence
>   (`capacityProbe.verdict: 'refused'` + `proxyReason` + `projectedWaitS`) and
>   fail-open evidence (`capacity-probe-unavailable` + `capacityProbeReason`)
>   are recorded permanently; an admitted verdict is **not**.
>
>   **Re-running a one-off window next time.** A future migration can repeat
>   the measurement without re-deriving it: `scripts/downtime-shadow-window.ts`
>   replays the legacy prefill-pacing gate over the retained
>   `.worklog/downtime-coordination.log*` files and classifies every decision
>   carrying a `capacityProbeVerdict`, asserting
>   `agreements + disagreements == comparable`. Run
>   `npx tsx scripts/downtime-shadow-window.ts <worklog-root>`. Re-enable the
>   admitted-verdict evidence only for the duration of such a window, then
>   retire it again.
> - **No numeric budget introduced:** an absent proxy field is simply absent
>   evidence — the probe never substitutes a ContextHub default. A refusal's
>   `projected_wait_s` is carried as evidence only; no admitted-side number is
>   recorded or compared.
> - **Deleted modules/functions:** `evaluatePrefillPacing`, `queueEtaTerm`,
>   `hasOccupancyEvidence` and `isSlotBusyWithPrefill` (and the `PrefillPacing`
>   type) are gone; the `prefill_budget_seconds` / `queue_eta*` status fields
>   remain WIRE-SHAPE PARSING only (`parseLlamaStatus`) with no comparison
>   against a budget anywhere in ContextHub.
> - **Tier minimums stay local (eligibility, not capacity):** the audit
>   tier's ≥ 2 slot rule and the single-pane ≥ 1 rule are SLOT-COUNT
>   requirements evaluated against the trusted `countFreeUnownedSlots` budget
>   — they are not a capacity verdict and are never delegated to the proxy.
>   `downtime-worker.audit-tier.test.ts` pins that choice.

_The historical prefill-pacing rationale below is retained for context; its
arithmetic is no longer executed._

**Problem:** the proxy serialises local prefills (`local_max_concurrent_prefills`,
default `1`), but the dispatcher used the free-slot count as its only
concurrency budget. With two free slots it could launch two downtime panes;
the second prefill queued behind the first and could fall back to a remote
provider while the GPU was only ever prefilling one request. Prefill dominates
hold time (measured p50 61.8 s, p90 269.8 s), so launching during an in-flight
prefill is the worst moment to start — measured per-request first-byte p50 was
85.0 s with one overlap vs 23.4 s alone, while aggregate prefill throughput
stayed flat (concurrency added latency, not capacity).

The proxy publishes the gate state on `GET /llama/local/status`:

| Field | Meaning |
|---|---|
| `local_prefills_in_flight` | prefills currently in flight |
| `local_max_concurrent_prefills` | effective cap; `1` = serialised (default), `0` = gate disabled |
| `prefill_gate_waiters` | requests waiting for the prefill gate (the live gate queue depth) |
| `queue_eta_seconds` / `prefill_budget_seconds` | the proxy's projected wait (own prefill + occupancy) and admission budget (LP-0MVGDUV5E005UWBQ); advisory evidence — the ETA alone is never a deferral trigger (see the calibration/occupancy rules below) |
| `queue_eta_occupancy_seconds` / `queue_eta_busy_slots` | the wait behind OTHER in-flight prefills and the slots they occupy (LP-0MVGDUV5E005UWBQ); advisory — the only ETA term that can pace dispatch |
| `prefill_eta_calibrated` | enough samples for the estimate to be actionable (`false` below the proxy's `MIN_CALIBRATION_SAMPLES`); advisory — `false` disables ETA deferral (fail open, see below) |
| `slots[].phase` / `slots[].prefill_eta_seconds` | per-slot prefill phase and calibrated prefill cost (only busy slots count for pacing) |

**Concurrency-budget contract.** On every poll the dispatcher computes an
**effective local dispatch budget** and passes it to the tier chain (and to
`dispatchFromCoordination`):

```
effectiveBudget      = min(freeSlotBudget, prefillCapacityBudget)   # single-pane tiers only
freeSlotBudget       = countFreeUnownedSlots(slots)      # downtimeRequiredFreeSlots gate
prefillCapacityBudget = 0                                 when cap > 0 and inFlight >= cap
                      = cap - inFlight                    otherwise (at least 1)
                      = unbounded (freeSlotBudget)        when cap is absent or 0
```

- `prefillCapacityBudget = 0` → **no dispatch** that tick (reason
  `prefill-cap`, header token `prefill-cap`); the budget recovers on the first
  poll where `local_prefills_in_flight < local_max_concurrent_prefills`.
- `prefill_gate_waiters > 0` → contention evidence, equivalent to a non-empty
  `contention_queue_depth`: no dispatch, reason `prefill-gate`, header token
  `prefill-gate` (deliberately distinct from `contention`).
- **ETA deferral is calibration-gated and paces on occupancy only.**
  `prefill_eta_calibrated === false` → **no ETA deferral** (fail open): an
  estimate below the proxy's calibration floor (`MIN_CALIBRATION_SAMPLES`)
  mirrors the proxy's own admission guard, which is inert
  (`insufficient_samples`) until then — deferring on an uncalibrated idle
  pool would livelock it (never dispatch ⇒ never calibrate ⇒ stay
  pessimistic). The paced queue term is the **occupancy wait**
  (`queue_eta_occupancy_seconds` — the wait behind OTHER in-flight prefills),
  never the newcomer's own prefill; a per-slot `prefill_eta_seconds` counts
  only for slots that are actually busy (an idle pool has no in-flight slot
  ETA to respect). When the occupancy term (or a busy slot's ETA) exceeds
  `prefill_budget_seconds` → defer, reason `prefill-eta`, header token
  `prefill-eta`. Both values must be present and finite; a missing ETA **or**
  budget never blocks dispatch. Fallbacks (parent AC4): a legacy proxy (no
  calibration signal) keeps today's total-`queue_eta_seconds` behaviour; a
  calibration-aware proxy that did not serve the split uses the total only
  when occupancy evidence exists (`local_prefills_in_flight > 0` or a busy
  slot); any other shape is zero occupancy — an absent occupancy ETA never
  means "unknown ⇒ defer".

**The effective budget paces only the single-pane tiers**
(WL-0MVR8FI4Q0007CGR): `effectiveFreeSlots` is passed alongside the raw
`freeSlots` slot budget, and the two are never conflated again.

- The **audit tier's ≥ 2 slot minimum** is a *slot-count* requirement
  (parent pane + Phase 2 child at `AUDIT_PHASE2_PARALLELISM=1`) and is
  evaluated against `freeSlotBudget` (the raw free-slot count) — **never**
  against `effectiveFreeSlots`. A serialised prefill gate (`cap 1`) reduces
  prefill concurrency, not slot count: two panes can still run, their
  prefills simply queue serially on the proxy's gate. Capping a slot-count
  requirement with a prefill-concurrency number made the audit tier
  permanently unreachable at the documented default (`freeSlots 2`, `cap 1`,
  `inFlight 0` → `effectiveFreeSlots 1 < 2` → audit always skipped).
  **Reversed:** with a prefill headroom of `1` and two genuinely free slots
  the **audit tier dispatches** and the implement tier is not consulted.
- The **single-pane tier minimums** (≥ 1 slot) keep `effectiveFreeSlots` as
  their input, so the reduced headroom still reduces single-pane concurrency
  exactly as before.
- When the audit tier is skipped because its slot minimum is unmet, the tick
  emits a distinct **`audit-tier-budget-skipped`** observation token carrying
  `freeSlots`, `capacityBudget`, `effectiveFreeSlots` and `skippedTier:
  'audit'` — the skip is never collapsed into a bare `no-candidate`
  (WL-0MVR8FI4Q0007CGR AC5). The token is emitted for **both** the direct and
  the coordination dispatch path (the leader evaluates the same raw slot
  budget the tick admitted), see [Empty-offer & skipped-tier
  attribution](#empty-offer--skipped-tier-attribution-wl-0mvr8f-kmu009xted).

**Pacing only reduces concurrency.** It never raises the free-slot budget,
never bypasses `slots_stale` / `slots: []` (`slots-unavailable`) or
`capacity_hint: "saturated"` (`capacity-saturated`), and never bypasses the
per-slot `lease_state` availability rule. All prefill fields are absent on a
pre-v2/pre-feature proxy → `capacityBudget` is unbounded and the tick behaves
exactly as before (no new configuration knob: pacing follows the proxy's own
cap and budget, avoiding a second source of truth). Malformed gate counters
(`local_prefills_in_flight`, `local_max_concurrent_prefills`,
`prefill_gate_waiters`) fail closed (poll treated as busy, like
`contention_queue_depth`); malformed ETA values are advisory and ignored.

**Observability.** Every polled decision entry records `prefillsInFlight`,
`maxConcurrentPrefills`, `prefillGateWaiters`, `prefillBudgetSeconds`,
`queueEtaSeconds`, the occupancy/calibration evidence
`queueEtaOccupancySeconds`, `queueEtaBusySlots` and `prefillEtaCalibrated`
(and the per-slot `slotPrefillEtaSeconds`) alongside the existing
`capacityHint` / `contentionDepth` evidence, and the paced refusal carries
its own `reason` (`prefill-gate` / `prefill-cap` / `prefill-eta`) — so an
operator can tell *waiting behind other prefills* from *waiting on my own
cold prefill* straight from the coordination log.

**Tests.** `downtime-worker.parse.test.ts` pins the parser (gate counters
fail-closed, ETA advisory, absent fields unchanged) and the new
occupancy/calibration advisories (present / absent / malformed →
`undefined`, a malformed advisory never rejects the poll and never masks a
fail-closed gate counter); `downtime-worker.idle.test.ts` pins
`evaluatePrefillPacing` (budget 0 at the cap, headroom recovery, gate
waiters, ETA deferral, missing budget/ETA non-blocking, cap absent/0
unbounded) plus the calibration/occupancy contract (the idle-uncalibrated
and idle-zero-occupancy fixtures never defer, an idle slot's stale per-slot
ETA never defers, gate waiters and a saturated cap still defer while
uncalibrated, and a real occupancy ETA above the budget still defers with
`prefill-eta`); `downtime-worker.test.ts` pins the tick reason/token,
decision-log evidence including the occupancy/calibration record fields,
ETA deferral, the slot-budget audit contract (the audit tier's ≥ 2 minimum
is evaluated against the raw `freeSlots` slot budget, not the prefill-paced
`effectiveFreeSlots` — pinned at cap 1 and at cap 0, with the
`audit-tier-budget-skipped` observation token) and the tick-level dispatch
proof (an idle-uncalibrated poll now selects and dispatches a candidate,
with the busy-occupancy twin still pacing).

### Local capacity reservation (LP-0MVIKPCSG002B0NL, parent WL-0MVIKRFP0005JDL8, slice C2)

**Problem (pre-reservation behaviour, now replaced by the handshake below):**
polling `GET /llama/local/status` and then launching was racy — two herdr
instances could observe the same idle window and both launch. With the prefill
gate serialised (`local_max_concurrent_prefills: 1`) only one start was
admissible, so the loser queued behind the winner's prefill and could fall back
to a remote provider after a long wait. An idle window can be *observed* by N
instances but *owned* by one.

The proxy adds an atomic reservation handshake:

```
POST {proxyUrl}/llama/local/reserve
     { "estimated_tokens": <n>, "priority": "low" | "medium" | "high",
       "cache_state": "warm" | "cold" | "unknown" }

200  -> { "reservation_id": "<id>", "ttl_s": <seconds> }      # granted
429  -> { "reason": "<open vocabulary>", "retry_after_s": <seconds> }  # refused
```

**Sizing (WL-0MXAH6HKX003DBQP).** The request is priced from the prompt
size the PROXY itself publishes, not a dispatcher-private constant. Every
`/llama/local/status` poll carries `prefill_eta_reference_tokens` — the median
of the proxy's recent observed dispatch prompts, and the size its published
cold `prefill_eta_seconds` bound is computed from — and the dispatcher sends
that value as `estimated_tokens` (via the poller's `lastStatus()` snapshot, so
no second status request is made). The value is clamped into the band measured
from 868 logged downtime-dispatched sessions (2026-09-05 → 2026-12-05):
p10 5,431 / p90 9,625 tokens, rounded to **5,400–9,600**. The clamp keeps a
reference drawn from interactive traffic (the live proxy published 19,330 on
2026-12-05) or a fresh proxy's 32k configured default from over-pricing every
dispatched pane, while the per-kind medians all sit inside the band. A legacy
proxy that serves no reference field falls back to the documented
`DEFAULT_LOCAL_RESERVATION_ESTIMATED_TOKENS` (8,192, also inside the band);
the same sizing drives the dry-run admission probe, so the probe and the
ticket price the identical request.

**Priority (WL-0MXAH6HKX003DBQP).** `priority` is the pane's ACTUAL request
priority (`mapDowntimeRequestPriority` of the work item's priority — the same
mapping that feeds `HERDR_REQUEST_PRIORITY`), i.e. the proxy's `low|medium|high`
alphabet. The old fixed `"background"` was not a proxy priority at all:
`parse_priority` silently treated it as `medium`, so the handshake never priced
the priority it claimed.

**Dispatch gate.** After winning the CAS claim, passing host-budget admission
and placement, and **immediately before** the success marker and the pane
spawn (the order WL-0MXSIH134009QTG6 fixed: a dispatch that an earlier gate
refuses never mints a ticket at all), `dispatchClaimedTier` asks for ONE
ticket:

| Reserve outcome | Dispatcher behaviour |
|---|---|
| `200` granted | The ticket id is forwarded to the pane (`--reservation-ticket` / `PI_LOCAL_RESERVATION_TICKET`) and the spawn proceeds. The marker records `reservationTicketId` + `reservationGrantedAt`. |
| `429` refused | **No launch.** The tick defers by the proxy's `retry_after_s`, the CAS claim is rolled back (the item is re-selectable next idle period), the provisioned placeholder root pane is closed, and the decision entry records `reason` = the proxy's reason (`reserved-fallback` / `prefill-gate` / `queue-full` / …), `admit: false`, `retryAfterS` and `projectedWaitS`. |
| absent (404) / 500 / timeout / malformed | **Fail open** — the dispatch behaves exactly as before this feature: no ticket, no header, no behaviour change. Once per poll, no retry loop (a failed reserve is simply asked again on the next poll cadence). |

**No new polling loop.** The reserve call rides the existing single-flight
status-poll cadence: `dispatchClaimedTier` is reached at most once per tick
with a won claim, so a poll issues **at most one** `POST /llama/local/reserve`.
It never raises the free-slot budget and never bypasses the fail-closed
`slots-unavailable` / `capacity-saturated` / prefill-gate checks, which all run
earlier in the tick.

**Per-turn admission is not a reservation.** The handshake above covers only a
pane's FIRST provider request; every later turn is judged by the proxy's own
admission guard, and the Worklog pi extension absorbs a refusal per turn
(429 body, `retry_after_s` / `queue_eta_s`, non-healable send-anyway, the
`ADMISSION_MIN_PROBE_INTERVAL_MS` floor, the `session_id` probe body, the
`/llama/local/status` route pre-check and the `phase` / `nonHealable`
evidence fields). That contract is documented in
[`packages/tui/extensions/README.md`](../../packages/tui/extensions/README.md)
(*Per-turn admission deferral*) and pinned by
`packages/tui/extensions/local-preference/local-preference.test.ts`; this
document describes only the dispatch-time reservation.

**Ticket forwarding.** The pane's first request must carry
`X-Local-Reservation: <ticket_id>`, but an env var set on the launching script
does not reach the herdr pane process. The dispatcher therefore forwards the id
as `--reservation-ticket <id>` (and sets `PI_LOCAL_RESERVATION_TICKET` on the
spawn's env); `send-to-pi.sh` injects it into the pane process
(`exec env PI_LOCAL_RESERVATION_TICKET=… bash run-pi-agent.sh …`), where the
Worklog pi extension turns it into the request header on the pane's FIRST
provider request only — `before_provider_headers` sets `X-Local-Reservation`
from `PI_LOCAL_RESERVATION_TICKET` once and consumes the in-process ticket so
later turns never reuse it (WL-0MXSIH134009QTG6; never overrides an explicitly
set header, fail-open). Ticket ids are validated token-safe
(`[A-Za-z0-9._:-]`); an invalid or absent id is ignored (fail-open, the pane
still launches).

**Ticket lifetime and the pending-ticket guard.** A ticket is single-use. When
it cannot be forwarded (the marker or spawn fails) the outcome records
`reservationReleased: true` with the ticket evidence, and the ticket stays in a
per-candidate pending ledger for its TTL: the next tick for the SAME candidate
within that window **reuses the outstanding ticket instead of minting a fresh
one** (WL-0MXSIH134009QTG6 AC2 — the old claim → reserve → rollback cycle
minted a fresh 10 s ticket on every retry tick, hundreds of `admit=true`
grants per hour with zero `local_admission_reserve_claimed` lines on the
proxy). A successful spawn consumes the ledger entry; once the TTL elapses the
next idle period asks afresh. Tickets are never reused after a spawn or
leaked.

**Observability.** Decision entries carry `reservationTicket` (`{ id,
grantedAt }`), `admit`, `projectedWaitS` and `retryAfterS` alongside the
existing capacity evidence (see [Decision-log
entries](#decision-log-entries-audit-batch-tokens--metadata-parent-wl-0mvedm8ot007wdrs-ac5)).

**Tests.** `downtime-worker.reserve.test.ts` pins the client (POST shape,
grant, 429 refusal, 404/500/timeout/garbage fail-open), the dispatch gate
(grant → launch with the ticket; refusal → defer, roll back and never spawn;
fail-open per failure mode; at most one reserve per poll; prefill pacing
unchanged) and the pane-arg/env forwarding, plus the WL-0MXSIH134009QTG6
ordering and pending-ticket guard (no ticket on a host-budget refusal or
placement failure; a repeated tick reuses an outstanding ticket instead of
re-reserving); `tests/herdr/send-to-pi.test.ts`
pins `--reservation-ticket` → `PI_LOCAL_RESERVATION_TICKET` in the pane
process; `packages/tui/extensions/local-preference/local-preference.test.ts`
pins `PI_LOCAL_RESERVATION_TICKET` → `X-Local-Reservation` on the first
request only (single-use, never overriding an explicit header).

### Proxy audit availability (shipped wire contract, parent WL-0MW95GBEG005ERHS, child WL-0MWAMS1PW000O3OS)

**Why.** The audit tier used to assert a **per-host** `budget.json` cap
(`maxAudit`, default `1`). The resource an audit actually contends for is the
single local `llama-server` GPU, which every ContextHub host shares — so two
hosts each enforcing "one audit" produced two concurrent audits on one GPU (the
2026-11-03 incident). The fix is to let the **proxy** own the audit budget and
have herdr **query** it (parent AC1), which makes the audit tier
**cross-machine** rather than per-host. This section pins the client-side wire
contract, exactly as the reserve-handshake slice C1 pinned its shape
(`downtime-worker.local-reservation.ts`); the admission mapping built on it is
in *Proxy-derived audit admission* below.

**The proxy side is sibling llm item `LP-0MW95FYMH006XYNK` and has
SHIPPED.** Validated **2026-11-13** against the live proxy
(`http://192.168.0.199:8000`): `/openapi.json` lists exactly
`/llama/local/audit/availability`, `/llama/local/audit/lease`,
`/llama/local/audit/lease/renew` and `/llama/local/audit/lease/{session_id}`.
`GET /llama/local/audit/availability` answers `200`; there is **no**
`/llama/local/audit/status` (it answers `404`). The path is one constant
(`AUDIT_AVAILABILITY_PATH`, default `/llama/local/audit/availability`) with a
documented `HERDR_AUDIT_AVAILABILITY_PATH` override, and a field rename on
either side is a one-line change because the parser reads documented aliases.
**Availability-only admission is a pre-check, not a reservation** — see the
lease-scope note below.

**Shipped wire contract** (`packages/herdr/src/downtime-worker.audit-availability.contract.ts`):

```
GET {proxyUrl}/llama/local/audit/availability

200 -> { "cap": <n>, "live": <n>, "available": <0|1>,
         "leases": [ { "id": "<id>", "expires_at": <epoch ms> } ],
         "reclaimed": <n>, "reason": "<open vocabulary>",
         "max_audits": <n> }   // additive, ignored
```

The captured shipped payload (2026-11-13) is
`{"cap":1,"live":0,"available":1,"leases":[],"max_audits":1}`: the
`available` verdict is the NUMBER `0`/`1`, not a boolean.

| Field | Aliases read | Rule |
|---|---|---|
| audit cap | `cap`, `max`, `max_audit` | finite, `>= 0` |
| live leases | `live`, `in_flight`, `live_leases` | finite, `>= 0` |
| availability verdict | `available`, `can_admit` | a real boolean OR the shipped numeric `0`/`1` (coerced to a boolean); any other value fails closed — **never derived** from cap/live |
| lease expiry | `expires_at`, `expires_at_ms`, `expiry`, `expiresAt` | positive epoch-ms number or a `Date.parse`-able ISO-8601 string |
| lease identity | `id`, `lease_id`, `ticket_id`, `owner` | optional non-empty string |
| reclaimed leases | `reclaimed` | finite, `>= 0` |
| refusal reason | `reason`, `refusal_reason` | open vocabulary; the canonical saturated token is `AUDIT_BUDGET_SATURATED_REASON` (`audit-budget-saturated`, parent AC2) |

**Fail-closed parse.** `parseAuditAvailabilityResponse(raw, httpStatus)` returns
`null` for **every** unusable payload — a non-2xx status, a non-object body, a
missing/non-finite/negative `cap` or `live`, a missing/invalid availability
verdict, a `leases` value that is not an array, a malformed lease entry, or a
malformed `reclaimed` count. The verdict is accepted only as a real boolean or
the proxy's shipped numeric `0`/`1`; `2`, `-1`, `"true"`, `"1"`, `null`, an
object or an array all resolve `null`. A garbage payload can therefore never be
read as "available". `available` is copied from the proxy's own field and never
derived locally: two sides reading the same verdict is what keeps a dispatcher
admission and a proxy refusal from disagreeing (parent AC2). Additive proxy
fields (such as `max_audits`) are ignored, so the contract can evolve without
breaking this reader.

**Behaviour now consumed.** The contract was pinned before the proxy existed;
the client (`WL-0MWAMSCOP003R837`) was its first consumer and the audit gate
(`WL-0MWAMSDNW000SL0E`) is the client's — see *Proxy-derived audit admission*.
The contract test still pins the allowed reader set, so widening the
dispatch-path consumers is a deliberate, reviewed change.
`AUDIT_AVAILABILITY_PATH` lives in `downtime-worker.constants.ts` (resolved per
call via `resolveAuditAvailabilityPath()`, so `HERDR_AUDIT_AVAILABILITY_PATH`
overrides it without a rebuild); the contract module, the client and their key
symbols are re-exported from the `downtime-worker.ts` barrel.

**Availability-only admission is a pre-check, not a reservation.**
`GET /llama/local/audit/availability` is a point-in-time observation of
`{ cap, live, available, leases }` — its own OpenAPI description calls it "the
dispatcher's lease-derived availability signal". It **observes** leases; it
neither creates nor reserves one, so two hosts that both read
`live: 0, available: 1` in the same window can both dispatch (the 2026-11-03
two-audits-on-one-GPU failure). The atomic cross-host arbiter is the proxy's
lease protocol — `POST /llama/local/audit/lease` (`200` acquired/ renewed,
`429 audit-budget-saturated` with a bounded `retry_after_s` when a *different
session* holds the budget, `503 audit-budget-unavailable` on registry failure),
plus `POST /llama/local/audit/lease/renew` and
`DELETE /llama/local/audit/lease/{session_id}`. Herdr **calls it**
(WL-0MWFJH3NW006F5GN): the availability read gates *candidate selection* and
the atomic lease acquisition is the admission decision — see *Audit-lease
acquisition and release discipline* below. Single-machine concurrency is also
serialised by the machine-wide downtime leader plus the host-budget ledger, but
the audit budget is **cross-machine**, so only the proxy can arbitrate it
atomically.

**The client** (`packages/herdr/src/downtime-worker.audit-availability.ts`,
child `WL-0MWAMSCOP003R837`) is the counterpart of `createLocalReserver` and
`createDowntimePoller`:

```
createAuditAvailabilityClient(proxyUrl, fetcher = globalThis.fetch, timeoutMs = DEFAULT_DOWNTIME_POLL_TIMEOUT_MS)
  -> () => Promise<AuditAvailabilityOutcome>
```

One call = one `GET {proxyUrl}{resolveAuditAvailabilityPath()}` (default
`/llama/local/audit/availability`, overridable via
`HERDR_AUDIT_AVAILABILITY_PATH`; URL normalised with the reserve client's
trailing-slash convention, `accept: application/json`), bounded by the
poller's timeout. It **never throws** and resolves exactly one
typed outcome:

| Outcome | Cause |
|---|---|
| `{ status: 'ok', availability }` | 2xx **and** the pinned parser accepts the body |
| `{ status: 'endpoint-absent', reason: 'http-404' }` | the proxy predates the endpoint (the sibling proxy item has not shipped) |
| `{ status: 'unreachable', reason: 'timeout' }` | the timeout expired — the request is **aborted**, not merely ignored |
| `{ status: 'unreachable', reason: 'network' }` | connection refused / DNS failure / the fetcher threw |
| `{ status: 'unreachable', reason: 'http-<status>' }` | any other non-2xx status (a contract-break `400` is distinct from `404`) |
| `{ status: 'unparsable', reason: 'bad-body' }` | 2xx with a non-JSON body or a body the parser rejects (never `ok` with partial data) |

The `404` check precedes the general non-2xx case, so a rollout gap can never
be mistaken for an outage or a contract break. The abort timer is cleared on
every path (no open handle after a call). The audit gate maps `endpoint-absent`,
`unreachable` and `unparsable` to the fail-closed `audit-budget-unknown` reason
(parent AC3).

### Proxy-derived audit admission — gate, vocabulary and the one-release flag
### (WL-0MWAMSDNW000SL0E, WL-0MWAMSK9H005BOHD, parent WL-0MW95GBEG005ERHS)

**The contract.** For the **audit tier only**, the capacity decision is the
**proxy's** audit-availability verdict — not the per-host `budget.json`
`maxAudit` cap. The proxy owns the audit budget and the live audit-lease
registry (sibling llm item `LP-0MW95FYMH006XYNK`), and every ContextHub host
already talks to the proxy for model traffic, so
`GET {proxyUrl}/llama/local/audit/availability` is the single **cross-machine**
serialisation of the resource an audit actually contends for (the one local
`llama-server` GPU). Two hosts can no longer independently believe they are
under their own cap while contending for the same GPU — the 2026-11-03
incident. The **implement tier is untouched** and keeps its per-host
`budget.json` cap + local ledger.

**The decision mapping.** Both the dispatcher's pre-check (`getActiveAudit`)
and `admitHostDispatch` map one availability read through the SAME helper
(`decideAuditAvailability`), so a refusal before selection and a refusal at
admission agree and quote the SAME token. The proxy always wins:

| Availability read | Audit decision | Decision-log reason | Header token |
|---|---|---|---|
| proxy `available: true` | admit (reserve locally for observability only) | — | — |
| proxy `available: false` | skip that audit candidate and keep scanning (neutral — no claim, no pane, no `no-candidate` cooldown) | `audit-budget-saturated` (the proxy's own token) + `retryAfterS` derived from the held lease's `leases[].expiresAt` (epoch ms → seconds, earliest expiry, rounded up, clamped `>= 0`) | `budget-audit` |
| `endpoint-absent` (`404`, the proxy predates the endpoint) | **fail closed** — skip that audit candidate and keep scanning | `audit-budget-unknown` + `detail: 'http-404'` | `budget-unknown` |
| `unreachable` (`timeout` / `network` / `http-<status>`) | **fail closed** — skip that audit candidate and keep scanning | `audit-budget-unknown` + the failing exchange as `detail` | `budget-unknown` |
| `unparsable` (`bad-body`) | **fail closed** — skip that audit candidate and keep scanning | `audit-budget-unknown` + `detail: 'bad-body'` | `budget-unknown` |
| seam absent (no availability client wired) | **fail closed** — skip that audit candidate and keep scanning | `audit-budget-unknown` + `detail: 'seam-absent'` | `budget-unknown` |

The two fail-closed tokens are the proxy's own vocabulary, so a dispatcher
admission and a proxy refusal cannot disagree about *why* an audit was
refused (AC2). A `saturated` refusal names its cooldown WITHOUT a second
proxy call: `deriveAuditRetryAfterS` reads the availability payload's held
lease(s), so the pre-check refusal carries the same `retryAfterS` the
admission `429` arm does (WL-0MWJE9N7L001V6XI). The derivation is
`available:false`-only (a refused read never churns a lease — the acquire is
still attempted only when the pre-check admits), and a proxy that serves
`leases: []` while saturated degrades to "no cooldown named" rather than an
invented value. Every non-`ok` outcome stops audit dispatch with a named
reason (AC3) rather than silently reverting to the per-host cap; a missing
seam fails closed too, never open, because the audit tier cannot prove
availability without it.

**Divergence log (AC2).** The local `dispatch-budget.json` ledger keeps
recording the audit entry, but it is **observability only** for admission. When
the proxy and the local ledger disagree about audit capacity (the proxy admits
while the local audit count is at/over `maxAudit`, or the proxy refuses while
the local count is below it) ONE decision entry with reason
`audit-budget-divergence` is written, carrying both sides' evidence
(`{ proxy: { live, cap, available }, local: { live, maxAudit, source } }`). An
agreeing state emits nothing (no log noise), and the entry never changes the
admission answer — the proxy always wins. The pre-check logs the "proxy
refuses / local not at cap" half (admission never runs, because the tier is
skipped before selection), and admission logs the "proxy admits / local at
cap" half.

**Pane-aware local evidence (WL-0MXMH6G3N008JNCU, WL-0MXMH6RVU003YZY6 AC5).**
The local `live` figure is counted by PANE liveness when a trusted
machine-wide pane list is available: such a list is threaded into the
pre-check from the SAME `hostBudgetLivePanes(...)` projection admission counts
against (one pane-list read per pre-check evaluation, lazily — the admitting
tick pays none). A confirmed audit entry whose pane is live counts however old
its heartbeat is, so a multi-hour audit is never reported as `live: 0` (and
each successful lease renewal also refreshes `heartbeatAt`, so the 2 h stale
reap cannot drop it from the ledger); a confirmed entry whose pane is gone does
not count; an entry in the reserve→spawn window (no pane id yet) counts while
fresh, and the 2 h stale window still releases everything with no live pane.
When the pane list is UNKNOWN (a failed `herdr pane list`), the read falls back
to the freshness-only rule — its tri-state contract, never "no panes"; the
admission-path leak detector deliberately keeps that `freshness` rule too.
`local.source` is the provenance field (`pane-aware` | `freshness`) recording
which rule produced the figure, so the `audit-budget-divergence` entry is
self-describing for a reader that already parses `proxy`/`local`; it is
additive and optional.

**Leaked-slot evidence (WL-0MX1V0KT00086GWB, parent AC1).** A proxy that keeps
reporting `live > 0` while the local ledger holds `0` fresh audits may be
serving a LEAKED lease rather than being genuinely busy. The detector
(`host-dispatch-budget.audit-leak.ts`) compares the two on every audit
admission and, once that disagreement has PERSISTED for the documented grace
window — `DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS`, 10 minutes, longer than
any dispatch/release race and shorter than the 2 h local stale window,
overridable with `HERDR_AUDIT_LEAK_GRACE_WINDOW_MS` — adds an additive `leak`
field to the divergence entry: `{ proxyLive, localObservedAt, leaseIds,
itemIds, persistedMs, graceWindowMs }`. `localObservedAt` is the admission
observation time (the local ledger exposes no sweep timestamp); `itemIds` are
derived from the `herdr-audit-<itemId>` lease-session discipline. The
first-seen timestamp (and the "already announced" bit) persist in
`~/.herdr/downtime/audit-leak.json`, so a pane/plugin restart cannot re-arm the
window forever; the marker is cleared on recovery and a missing/corrupt marker
is simply a fresh observation. The enriched entry is written **once per
episode**, and the evidence is never a gate: the proxy stays authoritative, so
a genuinely live lease (served `expiresAt` in the future) is never leaked and
no audit dispatch is admitted or released on the strength of the window (AC4).

**Bounded idempotent self-heal and escalation (WL-0MX1V0QWV001ZOMY, parent
AC2/AC3).** Once a leak has been confirmed past the grace window and no
heal/escalation has been attempted for the episode, the dispatcher runs ONE
bounded, idempotent self-heal (`host-dispatch-budget.audit-leak-heal.ts`,
`performAuditLeakHeal`). It re-queries the proxy audit count (reusing the
tick's own pre-check availability read, so no second `GET` is paid) and, only
when the SAME stale lease identity the episode observed is still served with
no expiry in the future, issues the shared
`DELETE /llama/local/audit/lease/{session_id}` for it — the session id comes
from the item via `auditLeaseSessionId` (`herdr-audit-<itemId>`). It releases
at most that stale lease: a served lease whose `expiresAt` is in the future is
skipped, never released, so a genuinely live audit is untouched (AC4). The
shared release verb is idempotent, so `200` (released) and `404` (already
gone) both count as healed.

The heal **fails closed** and never admits a dispatch — the proxy refusal stays
in force throughout. A failed/unavailable re-query
(`detail: 're-query-unavailable'`), no releasable identity because the proxy
serves a foreign id, no id or a different lease
(`detail: 'identity-unsupported'`), or a failed release
(`detail: 'release-failed'`) writes the distinct
`audit-budget-leak-escalated` token instead, so an operator can tell "herdr
could not clear a leaked slot" from the shared `audit-budget-saturated`
refusal a genuinely busy proxy also produces. A successful heal writes the
recovery token `audit-budget-leak-healed`. Both entries carry the derived
`itemIds` (and, on an escalation, the `detail` reason) as additive evidence
and are emitted **at most once per episode**: the marker's `healAttempted` bit
is persisted *before* the entry is written, so a repeated tick neither
releases again nor re-escalates, and it is cleared only with the whole marker
once the proxy stops reporting a live audit. The shared refusal vocabulary is
unchanged — these tokens are additive evidence, not a replacement for
`audit-budget-divergence` or `audit-budget-saturated`.

**Local ledger is observability-only for the audit tier.** Audit entries are
still reserved (and confirmed/released on the existing paths — pane close,
dispatch/spawn failure, claim rollback, the 2 h stale window) so the worklist
header, the interactive over-quota dialog, the dead-pane sweep and every
release path keep working unchanged. But a local entry can never cause an
audit refusal, and a reservation failure never turns a proxy admission into a
refusal. The header/dialog still read the pane-aware display count
(`auditDisplayCount`), which is unaffected.

**One-release legacy flag (AC3).** `HERDR_AUDIT_LOCAL_BUDGET=1` restores the
pre-change **pre-proxy** decision for the audit tier — `budget.json`
`maxAudit` + the local `dispatch-budget.json` ledger, with the tokens
`host-budget-audit` (at every cap, including the `maxAudit: 1` default) /
`host-budget-unknown` (lock/I-O failure) — and never consults the proxy. It is
read per tick, and the legacy path writes an `audit-budget-legacy` decision
entry so a host still running the escape hatch is visible in the log. It is an
environment variable (not a persisted setting) so it can be reverted without
editing a file, matching the `HERDR_HOST_MAX_*` precedent.

> **Removal release.** `HERDR_AUDIT_LOCAL_BUDGET`, the legacy audit branch it
> selects and the `audit-budget-legacy` token are removed in the release
> **after** the proxy side (`LP-0MW95FYMH006XYNK`) is deployed everywhere.
> Until then a host whose proxy predates the endpoint must either run with the
> flag or accept `audit-budget-unknown` (the fail-closed default).

**Tests.** `downtime-worker.audit-tier.test.ts` pins the pre-check mapping;
`host-dispatch-budget.machine.test.ts` and
`host-dispatch-budget.acceptance.test.ts` pin the admission mapping, the
divergence entry, the legacy flag and the observability-only reservation;
`host-dispatch-budget.audit-leak.test.ts` pins the leak detector, the grace
window boundary, the persisted marker and the once-per-episode enriched entry;
`host-dispatch-budget.audit-leak-heal.test.ts` and `index.audit-leak-heal.test.ts`
pin the bounded self-heal decision (genuinely live lease skipped, stale lease
released once, escalation on failed re-query / unsupported identity / failed
release) and the `healAttempted` idempotence guard; `audit-availability.cross-host.test.ts`
proves two hosts against one stub proxy admit exactly one audit.

**Tests.** `downtime-worker.audit-availability.contract.test.ts` is table-driven
and pins grant / saturated / alias spellings / absent and empty lease arrays /
additive extra fields / non-derived `available` / every malformed shape
(non-object, missing or non-finite or negative numbers, non-boolean verdict,
non-array `leases`, malformed lease entries) / non-2xx statuses, plus the
barrel re-export and the allowed-reader-set guard.
`downtime-worker.audit-availability.test.ts` drives the client through an
injected fetcher: the GET URL/method/header, the trailing-slash normalisation,
the typed success (including `leases`/`reclaimed`/`reason`), `404` →
`endpoint-absent`, `400`/`5xx` → `unreachable`/`http-<status>`, a network
rejection and a synchronous throw → `unreachable`/`network`, an expired timeout
→ `unreachable`/`timeout` with the signal **asserted aborted**, non-JSON and
parser-rejected bodies → `unparsable`/`bad-body`, and the abort timer cleared
(`vi.getTimerCount() === 0`) on both the success and failure paths.

### Audit-lease acquisition and release discipline (WL-0MWFJH3NW006F5GN;
### single read, close-path ownership, cooldown and capability from WL-0MWJ7QYX0001KAQX AC2–AC4)

**The gate in one sentence.** The audit tier's pre-check (`getActiveAudit`) is
a *candidate filter*; the admission decision is the proxy's atomic
`POST /llama/local/audit/lease`, so two hosts reading the same
`available: 1` can never both be admitted.

**Acquisition.** `admitHostDispatch` attempts the lease **only when the
pre-check admits** (it gates on `decideAuditAvailability` — the SAME helper
the pre-check maps its observation through, so the caller and admission can
never disagree). A refused availability therefore never acquires, churns or
leaks a lease; the acquire is skipped when the seam is unwired or the
one-release legacy flag (`HERDR_AUDIT_LOCAL_BUDGET=1`) is set. The session id
is derived from the item (`auditLeaseSessionId(itemId)`), so a re-dispatch of
the same item renews rather than competes:

| `POST /llama/local/audit/lease` outcome | Decision |
|---|---|
| `200` (acquired or renewed) | admit — the host-budget and local-ledger bookkeeping then run as observability only |
| `429` `audit-budget-saturated` | refuse that audit candidate (neutral, keep scanning); the decision carries the proxy's bounded `retry_after_s` |
| `503` `audit-budget-unavailable` | fail closed — refuse that audit candidate |
| `unreachable` / `unparsable` | fail closed — refuse that audit candidate |

**One availability read per attempt (parent AC2).** The typed observation the
pre-check already made is threaded into the dispatch attempt
(`auditAvailability` on the dispatch options → `DowntimeHostBudgetAdmissionInput`),
so admission answers from the SAME observation instead of issuing a second
`GET` that could race the first, and it never re-maps the same candidate. Only
a path that has no pre-check keeps admission's single fail-closed fallback
read. `downtime-worker.audit-availability-single-read.test.ts` pins exactly
one read per audit candidate dispatch attempt.

**The pre-check refusal names its cooldown (parent AC3).** A saturated
pre-check refuses *before* admission's `429` arm can run, so
`deriveAuditRetryAfterS` reads the held lease(s) out of the same availability
payload: the earliest `leases[].expiresAt` (epoch ms) minus now, rounded **up**
to seconds and clamped `>= 0`. Rules: `available:false`-only (a granted read
names no cooldown); an already-past expiry reports `0` ("re-check now"); a
missing/empty `leases` array — the shipped proxy serves `leases: []` while
idle — degrades to *no cooldown named* rather than an invented deferral; the
pre-check never throws. The cooldown rides the decision and the terminal
reason as `retryAfterS`, exactly like the admission arm.

**Release discipline — every terminal path releases.** An audit admitted with
a held lease releases it at every terminal outcome, and the release is
idempotent and best-effort (an unwired client, an unheld session or a throwing
release is a non-event). While the audit runs, the pane sweep renews its lease
for the audit's whole lifetime (below), so the 1 h proxy TTL no longer bounds
a live audit: expiry bounds only a crashed/aborted dispatch whose release
could not run (one TTL after the last renewal). The real backstops for an
unreleased lease are the pane-close reaper's release, the tick reconciliation
pass, and the bounded leak self-heal/escalation (WL-0MXMH6LZG0060SFY):

- **dispatch abort paths** — claim rollback, host-budget refusal, local
  reservation refusal, marker-write failure and spawn failure
  (`releaseAuditLease` next to `releaseHostDispatch` in
  `downtime-worker.dispatch-claims.ts`);
- **pane close — the REAPER owns it (parent AC1).** The scheduled
  pane-closure reaper is the only ACTIVE close path, so its single per-pane
  close block performs all three side effects together: the host-budget
  release (`ReaperDeps.releasePaneBudget`), the proxy audit-lease release
  (`ReaperDeps.releaseAuditLease`) and the rolling-log
  `entryType:'pane-close'` record (`ReaperDeps.recordPaneCloseEntry`) that
  `isNonTerminalCooldownActive` and the recent-dispatch view read. The
  disabled pane-lifecycle monitor's `recordPaneClose` writer never runs in
  production; it is retained only for a future monitor redesign, which must
  fold onto the reaper instead. The per-run `pane-close-ledger.jsonl` is
  retained as the *diagnostic* snapshot (it also records failed closes and dry
  runs, which deliberately write no close record), and `alreadyClosedPaneIds`
  is fed by the reaper's own record — so the one rolling-log record is both
  the cooldown/recent-dispatch input and the cross-run idempotency key. The
  reaper records an `unknown`-kind pane in the ledger only (it belongs to no
  dispatch tier); a marker close of a terminal-capable tier records its
  terminal outcome, `audit` records `requires-attention` (the reaper must not
  invent an audit verdict), and an idle-threshold reap is an abandonment.

**Lease lifetime — renewal by the pane sweep (WL-0MXMH5WB10025E19,
WL-0MXMH6LZG0060SFY, docs WL-0MXMH6RVU003YZY6; parent WL-0MXM21EC800532WG
AC8).** The lease lifecycle is acquire-on-admission, renew-for-the-lifetime,
release-on-terminal-path. A dispatched audit acquires its lease at admission
(session id `herdr-audit-<itemId>`) and holds it for the audit's WHOLE
lifetime, not the proxy's 1 h TTL. Every dispatcher tick's `runPaneMaintenance`
calls `maybeRunAuditLeaseRenewPass` (fire-and-forget, cadence-gated, never on
the pre-dispatch await path): `runAuditLeaseRenewPass` re-reads the
host-budget ledger's `kind: "audit"` entries and the trusted live-pane
projection (an UNKNOWN pane read skips the pass rather than renewing against
an untrusted projection), decides per entry with `decideAuditLeaseRenewal`,
renews `herdr-audit-<itemId>` through
`POST /llama/local/audit/lease/renew`, and refreshes the ledger entry's
`heartbeatAt` so the 2 h stale reap cannot drop a live multi-hour audit.
Renewal stops when the pane stops being live: liveness is re-derived every
pass using the same `finishedSessionPaneIds` predicate as the reconcile pass,
so a closed or marker-finished pane is `pane-not-live` and its lease is left
to the terminal release path (the sweep never releases it either). A
marker-finished pane is one whose final assistant message carries the
`</end_session>` marker line in its accepted placement (last content, or
immediately followed by the documented closing `<work-item-id>: <one-line
summary>` line — the same tolerance as the partner contract
`SA-0MXP880D20051J6J`). A ledger entry removed by a release path is never
renewed again.

**Cadence.** The default cadence is ten minutes
(`DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS = 10 * 60_000`), floored at 60 s
(`AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS = 60_000`) so a misconfigured interval
can never hammer the proxy; no operator knob ships — see `CONFIG.md` (the
internal `auditLeaseRenewIntervalMs` config field is wiring, not a setting or
env var). At the shipped 1 h proxy TTL the default is six renewals per hour
per live audit, negligible against the audit's own model traffic; the 1 h
proxy TTL is no longer a dispatch cadence because a live audit's lease is kept
fresh for as long as its pane is live. The served-`expiresAt` rule overrides
the fixed cadence when the proxy served an expiry and TTL: renewal is due in
the last third of the served TTL (`leaseExpiresAt - ttl / 3`) and the next
check is predicted two thirds of the TTL out; a served expiry without a TTL is
due at expiry, and an entry with neither expiry nor renewal history is
`no-lease` (nothing to renew). `DEFAULT_AUDIT_LEASE_RENEWAL_BOUND = 144`
renewals per audit episode (24 h at the default ten-minute cadence) is the
episode ceiling: crossing it emits `audit-lease-renewal-bounded` once
(evidence only) and renewal continues — a wedged-but-alive pane stays
operator-visible while its lease is still never released.

**Failure modes.** A failed renew is evidence, never a release, never a pane
action and never a dispatch-outcome change: renewal never releases a lease and
a failed renew never stops a running audit. The pass emits
`audit-lease-renew-failed` with the classified `detail`; `unreachable` and
`timeout` (or another `http-<status>`) simply retry on a later due pass,
`bad-body` (`unparsable`) likewise, and a `404` (`not-found`) is a lost lease
— `audit-lease-lapse-observed` is emitted and the next pass re-acquires the
same item-derived session (the proxy still arbitrates: a refused re-acquire
leaves the state lost and retries one attempt per later pass).

| Renew outcome | Evidence `detail` | Action |
|---|---|---|
| `ok` (200) | — | lease extended, heartbeat refreshed, `audit-lease-renewed` emitted (`nextDueAt`, `renewCount`) |
| `unreachable` / network | `unreachable` | `audit-lease-renew-failed`; audit keeps running; retries on a later due pass |
| `unreachable` / timeout | `timeout` | `audit-lease-renew-failed`; audit keeps running; retries on a later due pass |
| other `http-<status>` | `http-<status>` verbatim | `audit-lease-renew-failed`; audit keeps running; retries on a later due pass |
| `unparsable` | `bad-body` | `audit-lease-renew-failed`; audit keeps running; retries on a later due pass |
| `not-found` (404) — lost lease | `http-404` | `audit-lease-renew-failed` + `audit-lease-lapse-observed`; next pass re-acquires `herdr-audit-<itemId>` (proxy arbitrates; refusal retries on a later pass) |
| renewal count crosses the bound | — | `audit-lease-renewal-bounded` once per episode; keeps renewing |
| any outcome | — | never releases a lease, closes a pane or changes a dispatch outcome |

**Evidence tokens.** The four audit-lease lifecycle tokens sit beside
`audit-budget-divergence` in the gate table above: `audit-lease-renewed`
proves the dispatcher kept an already-held lease alive; `audit-lease-renew-failed`
proves a renew attempt failed (with `detail` `unreachable` / `timeout` /
`http-404` / `bad-body`); `audit-lease-renewal-bounded` proves one episode
exceeded its renewal bound (escalation, not release); `audit-lease-lapse-observed`
proves the lease is lost (a `404`), so the next pass re-acquires.

**Coordination capability gate (parent AC4).** A modern check-in advertises
`capabilities: ["audit-lease"]` (see *Shared coordination file* above); the
leader refuses an **audit** offer from a peer that does not advertise it
(fail-closed — such a pane predates the lease wiring and would run
availability-only admission, the cross-host race the lease removes). The
refusal is a neutral hold: the offer is kept (the peer advertises on its next
check-in once upgraded), no strike or `no-candidate` cooldown is armed, the
peer's implement/prep offers flow unchanged, and the tick reports the distinct
`lease-capability-absent` token. A missing `capabilities` array and a
malformed value both resolve *not capable*; unknown values are dropped on
read and write.

**Tests.** `coordination.test.ts` and `coordination-dispatch.test.ts` pin the
capability advertisement/parse/bounding and the fail-closed audit-offer
refusal (offer kept, no strike, unchanged implement/prep offers, the
`lease-capability-absent` token);
`downtime-worker.audit-availability-single-read.test.ts` pins the one-read
rule; `downtime-worker.audit-precheck-cooldown.test.ts` pins the derived
cooldown; `pane-close-reaper.test.ts` drives the reaper (not
`recordPaneClose`) and asserts the rolling-log record it writes matches the
monitor's field set; `downtime-worker.audit-lease-renewal.test.ts` pins the
renewal lifetime (renews across TTLs, stops with the pane, re-acquires after a
`404`, bounded escalation, and the failure-mode evidence).

### Host-budget relief while a pane waits for a model (WL-0MWTAD9NV000IVK5)

A pane parked in a machine-wide **model cooldown** is not using the model: it
is waiting for a throttled provider to return. The host-budget dispatcher used
to count it as productive capacity and refuse new work at the configured cap,
which idled the local LLM during the 2026-11-22/23 overnight run.

**Detection.** A pane is *model-blocked* when the machine-wide cooldown signal
(`~/.herdr/downtime/model-cooldowns.json`, contract
`packages/shared/src/model-cooldown.ts`) has an entry that matches its
`paneId` (first) or `sessionId`, is still active (`cooldownUntil > now`), and
resolves to the `implement` or `audit` kind (entry kind when present, else the
pane label). The predicate is pure and unit-tested in
`packages/herdr/src/host-budget-relief.ts`; no proxy
`disabled`/`loading`/`switching` signal is consumed.

**Relief rule.** While at least one model-blocked pane of a capped kind exists,
that kind's admission cap is **exactly 2x** its configured cap
(`min(baseCap * 2, 2 * baseCap)`). Relief is per kind, is a *total live* cap
(the blocked panes stay counted), never revives a disabled tier
(`baseCap === 0`), and never relaxes any other gate (free slots, prefill
pacing, CPU, review-queue hold, producer review, attempt budget, code-freeze,
audit freshness). It ends the instant the last matching cooldown expires or is
cleared — the next admission read recomputes the base cap with no restart.

**Fail closed.** `readModelCooldowns` returns `null` for an
unreadable/corrupt file; relief grants **no** relief in that case and records
`budgetRelief.reason = 'model-cooldown-unreadable'`. This is deliberately the
opposite of the reader's own "assume active" convention: a corrupt file must
never inflate the host budget.

**Kill switch.** `downtimeBudgetReliefEnabled` (default `true`) restores the
configured cap. The multiplier is a fixed module constant and **cannot** be
raised by a setting or env var.

**Audit arm.** The proxy audit lease remains authoritative. Relief is scoped
to the one-release legacy local-budget path (`HERDR_AUDIT_LOCAL_BUDGET=1`)
for the audit tier; with the proxy still granting `cap: 1`, an audit relief
dispatch remains `audit-budget-saturated` because herdr never invents a second
lease. The implement arm is not blocked on this dependency. (AUDIT RELIEF SCOPING — the code marker lives in `admitAuditDispatch`; a future proxy contract that grants a relief cap is the only thing that may lift it.)

**Surfaces.** The decision entry carries
`budgetRelief: { kind, baseCap, effectiveCap, blockedPaneIds, reason, until }`
and the worklist counter renders `n/effectiveCap` while relief is active
(`budget-relief` is the header/decision vocabulary token).

### One launch per idle window (parent WL-0MVIKRFP0005JDL8 AC3, slice C3)

**Problem (the residual half of the race).** The reservation handshake above is
the *cross-instance* arbiter — two instances observing the same idle window ask
for a ticket and exactly one is granted. But a `200` grant was not yet enough
to guarantee *one pane per window*, because a freshly launched pane takes
seconds to boot pi and start its prefill: for the next few polls the proxy's
`local_prefills_in_flight` still reports the **pre-launch** value, so the same
(or a permissive) dispatcher sees headroom that the launch has already spent
and can be granted a second ticket against it. Observed impact: an idle window
*observed* by N instances but *owned* by one.

**The rule.** An idle window produces **at most one** launch for this instance,
and a further launch is admitted only when BOTH hold:

1. a **fresh status tick** whose `local_prefills_in_flight` has advanced past
   the admission value — i.e. the proxy has REGISTERED the launch, so the
   headroom it reports is demonstrably post-launch (with the serialised default
   `local_max_concurrent_prefills: 1` this also means the pacing gate itself
   refuses until the launched prefill finishes); and
2. a **new reservation ticket granted for that specific launch** (the launch
   carries its own ticket; nothing is reused).

With a headroom-permitting proxy (`cap > 1`) the rule permits at most `cap`
concurrent launches per window, matching the prefill headroom — it never
raises the budget.

**Implementation.** A per-instance fence (`createIdleWindowLaunchFence`) is fed
by every usable poll (`idle`, `local_prefills_in_flight`,
`local_max_concurrent_prefills`) and records each successful launch. It is
consulted at the single machine-wide gate the worker runs **before BOTH dispatch
paths** (coordination-leader and own-backlog), so the rule is identical on each:

| Situation | Behaviour |
|---|---|
| No launch yet in this window | admit (subject to every existing gate) |
| Launched, proxy still reports the pre-launch in-flight count | **refuse** — reason `idle-window-spent`, token `window-spent`: no reserve request, no spawn, no strike, no cooldown, claim never taken |
| Launched, proxy now counts the launched prefill | admit (the pacing gate then decides on the real headroom) |
| Window ended (busy poll), counters absent / `cap: 0`, or no registration within the 5-minute grace | admit (fail-open — an older proxy and a dead pane can never wedge the dispatcher) |

**Evidence.** A refusal on the `dispatchClaimedTier` reserve gate is recorded
under the grouped reason `reservation-refused` with header token
`reservation-lost`, and the proxy's own vocabulary is preserved in
`reservationReason` (`prefill-gate` / `queue-full` / `reserved-fallback` / …)
alongside `admit: false`, `retryAfterS` and `projectedWaitS`. The token is
deliberately distinct from herdr's OWN paced stops (`prefill-gate` /
`prefill-cap` / `prefill-eta`) and from the fence hold (`window-spent`), so an
operator can tell a lost reservation race from a paced stop from the herdr
header alone. The coordination-leader path returns that refusal directly
instead of falling through to the registered-root sweep or the own-backlog
fallback (which would retry other
items and replace the evidence with a generic terminal reason).

**Composition with the coordination leader.** The fence holds no distributed
lock and never claims capacity: the proxy remains the arbiter (an atomic
grant), the coordination leader remains the only dispatcher, and the fence only
ever *adds* refusals on top of the per-slot / saturated / prefill gates — it
never admits a dispatch they would refuse.

**Tests.** `downtime-worker.launch-window.test.ts` pins the fence state machine
(registration releases it, a busy poll ends the window, absent counters and
`cap: 0` are inert, the bounded grace self-releases, `cap > 1` still requires
registration first), the same-tick two-instance race (one spawn total from one
shared mock-proxy ledger; the loser records `reservation-refused` with
`admit: false` / `retryAfterS` / `reservationReason` under the
`reservation-lost` token), later-tick suppression against a stale status,
the positive path (registered headroom + its own ticket), and
coordination-leader parity (evidence returned, not masked; the leader window
fenced like the own-backlog window).

### Idle-age authority (`local_idle_seconds`, WL-0MVHSZR9C0012NQY)

The proxy publishes the authoritative monotonic local idle age
(`local_idle_seconds`, LP-0MVGD9Z8Z0055Y5J — updated on dispatch start, every
forwarded SSE chunk and request finish; baseline is proxy process start).
When it is present and finite it **owns the idle-duration qualification** in
the worker's per-tick gate:

| Idle age vs `downtimeIdleThresholdMs` | Effect |
|---|---|
| `>=` threshold | the duration requirement is met **on this poll** — a worker that starts polling while the GPU has been idle for hours (plugin/pane restart, resumed session) dispatches on its first poll, no local accumulation needed |
| `<` threshold | **not qualified** — no dispatch, even when the worker's own tracker already holds an older idle run (the proxy is authoritative) |
| absent / non-finite / negative | fall back to the local tracker exactly as a pre-feature proxy would (regression-pinned) |

The signal qualifies **duration only** — it never relaxes capacity or
availability:

- `requiredFreeSlots` / per-slot free-slot budget unchanged; in per-slot mode
  an elapsed idle age still requires the *current* free-unowned count to meet
  the budget.
- The fail-closed contract is unchanged: `slots_stale: true`, `slots: []` or
  unusable per-slot detail still yields `slots-unavailable` / `no-slots` even
  when the idle age is large.
- A poll that reports **live activity** — a slot not available for dispatch, a
  coarse live lease on a pre-v2 payload, or a live contention/gate waiter —
  outranks the idle age: the age is ignored (local tracker decides) and a
  live contention waiter additionally **resets the idle run immediately**, so
  no idle credit survives onto the next poll. Contradictory payloads are
  fail-closed, never dispatched.
- Proxy restart resets the signal to a small value; the worker then waits one
  threshold via the local tracker (documented trade-off, fail open to today's
  behaviour).

Observability: every polled decision entry records `localIdleSeconds` and
`localLastActivitySource` (and `local_last_activity_at` where served) so an
operator can see *why* a tick was admitted or deferred; a deferred tick with a
usable idle age logs a rate-limited, non-blocking `idle-age-pending`
observation, and a tick admitted by the proxy's elapsed idle age logs
`idle-age-qualified` (both `blocking: false` — the header blocking token still
reflects refusals only). Pre-feature proxies (`local_idle_seconds` absent)
log nothing on the deferral path — byte-for-byte today's behaviour.

### Retired-stage recovery (WL-0MTYL7DX9000MZOH)

The `in_progress` **stage** was removed from the valid stage set
(WL-0MTOHS5B4001Y9FX) but legacy rows still carry it. Such an **open** row is
dispatchable via the `risk-effort` recovery tier
(`classifyItemForDispatch` maps `stage === 'in_progress'` → `risk-effort`,
WL-0MTTSWCJR003OMN7). The recovery claim is race-safe and self-migrating:

- `claimItem` (→ `claimWorkItem`) CASes on the item's **actual** retired
  stage (`--if-status open --if-stage in_progress`) and atomically advances
  the stored stage to the tier's target (`--stage plan_complete`).
- `wl update` validates **only the fields the update writes**: an unchanged
  legacy stage no longer aborts a status-only update (`Invalid stage
  \"in_progress\"`), so the claim can never be mistaken for a hard
  `wl-error` strike.
- Recovery is **contained**: a retired-stage offer that dispatches (or loses
  its CAS race → neutral `claim-failed`) never blocks the offers behind it —
  the leader continues to the next entry (never a 60-min pause for one bad
  row).
- `wl doctor --fix` migrates leftover retired-stage rows to `plan_complete`
  automatically when `plan_complete` is compatible with the row's status
  (open / in-progress / blocked / deleted). A status that does not admit
  `plan_complete` (e.g. `completed`) is left for manual review rather than
  migrated into another invalid combination.

### Failed-dispatch claim recovery (WL-0MT32F908002YFFA)

The dispatch pipeline is CAS claim → marker write → spawn. Two failure
points can leave the claim stranded with no agent working the item; both
are now recovered automatically:

- **`marker-write-failed`** (the marker write failed AFTER the successful
  claim): `dispatchClaimedTier` calls `rollbackClaim` (→
  `rollbackClaimWorkItem`) to reverse the CAS transition. The plan/intake/
  implement/risk-effort tiers keep the legacy status restore —
  `--status <pre-claim status> --if-status in_progress [--if-stage
  <pre-claim stage> --stage <pre-claim stage>]`, rolling back to `open` at
  the original stage. The AUDIT tier claim is STATUS-NEUTRAL
  (WL-0MV85WCJJ0087VMP): it never flips status/stage, so its rollback
  clears only the claiming agent's assignee, guarded by
  `--assignee "" --if-assignee <agent>` — the item stays at
  `completed`/`in_review` (never a hybrid write) and only THIS claim's
  state is reverted. A successful rollback reports the neutral outcome
  `claim-rolled-back`; a stale/failed rollback (a concurrent human/agent
  already moved the item) reports `marker-write-failed` and leaves the item
  untouched (fail-closed).
- **`spawn-failed`** (the pane never appeared after the marker was written):
  the failure trace (`outcome: 'spawn-failed'`) is appended to the rolling
  log, the claim is rolled back the same way, and the spawn-failed entry is
  **excluded from every dispatched-marker reader** (`dispatchedItemIds`,
  `dispatchedItemMarkers`, `dispatchedItemStages`, `recentDispatchedItemIds`) — a failed spawn is not
  a success, so it never permanently excludes the item. The outcome remains
  `spawn-failed` (not success); the item is re-selectable on the next idle
  period (immediate re-dispatch — the CAS claim still serializes concurrent
  panes).

A STANDING success marker (no `outcome`) excludes the item for its tier **for a bounded lifetime**, so a dispatched item is never double-dispatched while its pane may still be running — and never stranded forever if it is not (see below).

**Probe window (how `spawn-failed` is observed).** `spawnDowntimePane` waits
for a spawn `error` (ENOENT/EACCES) or a non-zero child `exit` for
`DOWNTIME_SPAWN_PROBE_MS` (default 500 ms) before assuming the pane started.
The window is a caller-side fallback deadline, not a timing guarantee, and is
overridable per call via `probeMs` (stripped before the opts reach the spawn
boundary). A caller that spawns a real interpreter on a loaded host must widen
it: real `node` startup has been observed at ~0.56 s under load average ~28,
which would otherwise resolve `{ok: true}` before the exit event and hide a
non-zero script exit (WL-0MVOTIJ2U000JI44).

### Status-neutral audit-tier claim (WL-0MV85WCJJ0087VMP)

The AUDIT tier claim is deliberately STATUS-NEUTRAL: an audited
`completed`/`in_review` item must never enter the `in_progress`/`in_review`
hybrid that stranding autocracies were built on. `claimItem` (→
`claimWorkItem`) writes ONLY the assignee for the audit tier:

```
wl update <id> --assignee <agent> --if-status completed --if-stage in_review --if-assignee ""
```

- No `--status`/`--stage` — the item reads back `completed`/`in_review`
  throughout the claim (AC: no hybrid state).
- `--if-assignee ""` is the exclusive claim token: only an UNASSIGNED item
  may be claimed, so assigning an item (e.g. to the producer) makes the
  claim fail stale at every re-claim.
- A failed audit Phase 2 restores via the status-neutral rollback
  (`--assignee "" --if-assignee <agent>`), so the item can never be stranded
  off the review queue.
- Assignee-based scheduling hold: `classifyItemForDispatch` and every tier's
  `select*` helper exclude items with a non-empty assignee **other than a
  member of the dispatcher claim family** — `Audit (D)`, `Implement (D)`,
  `Plan (D)`, `Intake (D)`, `Risk-effort (D)` or the legacy `dispatcher` (see
  [Dispatcher claim
  identity](#dispatcher-claim-identity-wl-0mw51ob1y0073tlg)), and the parse
  helpers (`parseShowItemOutput`, `parseAuditCandidatesOutput`,
  `parseNextCandidatesOutput`, `parseImplementCandidatesOutput`,
  `parseCriticalCandidatesOutput`) carry the field so the exclusion holds at
  every selection path.

Every OTHER tier keeps the legacy status-flip claim
(`--status in_progress` + the tier's status/stage CAS), and its rollback
keeps the legacy status restore guarded by `--if-status in_progress`.

**Rollback carries the claim the tier actually WROTE, and the audit claim
self-heals a leftover dispatcher-family claim (WL-0MXRJ6TI3007W4YV).**
`TIER_EXPECTED[kind].assignee` is `dispatcherClaimFor(kind)` (`Audit (D)`,
`Implement (D)`, …), so every rollback expectation carries the exact claim
identity the dispatch stored. The guarded clear (`--if-assignee <claimed>`)
then matches the assignee and the claim is released on every terminal
outcome — including the audit `spawn-failed` path that skips the failure
trace because a fresh audit was recorded during the interim. A rollback
carrying the legacy `dispatcher` literal instead is stale and strands the
claim. As the backstop for a claim already orphaned (a pane that died before
the skill session claimed, or an older release), the audit claim path
self-heals: when its `--if-assignee ""` CAS is refused `stale`, it reads the
item (`wl show <id>`) and, ONLY if the item is still `completed`/`in_review`
and carries a dispatcher-FAMILY assignee, releases that orphan (CAS on the
observed value) and retries the claim. Any other assignee (`Map`, a human, an
agent identity) is a genuine hold and is never touched; a state change means
the item moved on and the claim still reports `stale`.

### Dispatcher claim identity (WL-0MW51OB1Y0073TLG)

*(Claim family: WL-0MXL32NYG009SOTL.)* The downtime dispatcher claims every item
it auto-dispatches — at every tier (audit, implement, plan, intake,
risk-effort) — with **the skill it started**, never with the producer sentinel
`Map` (`AGENT_ASSIGNEE`):

| Dispatched tier (`DowntimeSkillKind`) | Claim written |
|---|---|
| `audit` | `Audit (D)` |
| `implement` | `Implement (D)` |
| `plan` | `Plan (D)` |
| `intake` | `Intake (D)` |
| `risk-effort` | `Risk-effort (D)` |
| *(legacy only — read, never written)* | `dispatcher` |

The values are quoted verbatim from `dispatcherClaimAssignees` (written by
`dispatcherClaimFor(kind)`), which is the **source of truth**: the whole family
is defined once in `packages/herdr/src/assignee-identities.ts` alongside
`AGENT_ASSIGNEE`, the legacy `DISPATCHER_ASSIGNEE`, and the one predicate
`isDispatcherAssignee`. The Python side mirrors that predicate as
`is_dispatcher_assignee` (`skill/shared/claim_release.py`); no surface may
re-derive the family or compare against a claim literal. The interactive
agent-command claim (`claimItemForAgentCommand`) keeps claiming `Map`.

**`(D)` records *who set the claim* — the dispatcher.** A skill claims itself
with its bare skill name once its session starts (`intake.py start --assignee
Intake`, …), which deliberately replaces `Intake (D)` with `Intake`: by then
the claim is the session's, not the dispatcher's, so the marker is **not**
re-applied mid-flight.

**The legacy `dispatcher` value is still read but no longer written.**
`DISPATCHER_ASSIGNEE` stays a member of the family because items already
carrying it are in flight in live databases — release, reap and rollback keep
treating it as a dispatcher claim until it ages out — but it is **deprecated
for new writes** and no code path may stamp it again.

Why the family and `Map` must differ:

- `Map` is the producer's **scheduling hold**: sessions preserve it at exit,
  `wl next` skips it, and the shared Python release predicate
  (`skill/shared/claim_release.py` → `should_release_assignee`) never releases
  it. A dispatcher claim parked on `Map` is therefore indistinguishable from a
  deliberate producer hold, so an auto-dispatched item whose session ends
  without completing it is stranded forever (observed on WL-0MVR8GDJ3008WY3Y).
- Every member of the family — `Audit (D)`, `Implement (D)`, `Plan (D)`,
  `Intake (D)`, `Risk-effort (D)` and the legacy `dispatcher` — is an **agent
  claim**: it means "an agent is on it". It is released on every terminal
  outcome, the TTL stale-claim reaper (`reap_stale_claims`) reaps it when the
  session dies, and it is **not** a scheduling hold.

`isDispatcherAssignee` is the single hold predicate over the whole family: trim
the ends, collapse internal whitespace runs to one space (so a hand-typed
`implement (d)` still matches), case-insensitive, then exact membership.
`dispatch-window-hold.ts` and `producer-interview-snapshot.ts` route their hold
reads through it rather than re-deriving "non-empty assignee = hold".

Consequences (each covered by a test):

| Surface | Behaviour for a dispatcher claim (`Audit (D)` … `Risk-effort (D)`, legacy `dispatcher`) |
|---|---|
| `isAssigneeHeld` (`downtime-worker.selection.ts`) | `false` — the item stays a dispatch candidate |
| `classifyItemForDispatch` (`downtime-worker.gates.ts`) | no `assignee-hold` gate |
| `classifyWindowHold` / `heldAssigneesOf` | never counted, never named |
| all-held banner / coordination `all-window-items-held` | not triggered by a dispatcher claim |
| `[<assignee>]` title prefix | still shown (a fact about the item, not a hold) |

Double dispatch is still impossible: the claim flips the item to
`in_progress` (or, on the audit tier, is CAS-guarded on `--if-assignee ""`) and
the tier's dispatched marker excludes it for the marker lifetime.

### Running-code freshness — which commit is the dispatcher actually running? (WL-0MWWMPDVM009LTQR)

The plugin runs from the live checkout (`npx tsx src/start.ts`), so a
long-lived worklist pane keeps executing the module graph it loaded at process
start. Checkout advances (commits, `git pull`, a rebased `dev`) are invisible
to the running dispatcher until the pane is restarted — the 2026-11-25
dependency-blocked dispatch investigation could not tell "the fix is wrong"
from "the fix is not loaded".

At dispatcher start (`main()` in `packages/herdr/src/index.ts`) the plugin
resolves:

- the checkout `HEAD` commit hash and its committer timestamp
  (`git log -1 --format=%H%n%cI`), and
- the process start time derived from `process.uptime()`.

It then writes ONE `kind: 'dispatcher-start'` record to
`<worklog-root>/.worklog/downtime-coordination.log`:

```json
{"kind":"dispatcher-start","operation":"start","instanceId":"…",
 "sourceCommit":"a1b2c3d4e5f6…","sourceStartedAt":"2026-11-24T12:00:00.000Z",
 "sourceStale":false,"at":"2026-11-24T13:00:00.000Z"}
```

While the identity is configured, **every** coordination-log entry — every
`kind: 'decision'` dispatch or refusal record included — carries the same
`sourceCommit` / `sourceStartedAt` / `sourceStale` fields, so a dispatch can be
tied to the commit that produced it without `ps` archaeology. To check whether
a record's runtime is still current, compare its `sourceCommit` with
`git rev-parse HEAD`; a mismatch means the pane must be restarted.

**Staleness warning.** When the process started BEFORE the checkout `HEAD`
commit was committed (the checkout advanced after this process loaded its
modules), the plugin emits exactly ONE actionable stderr warning:

```
[worklog-plugin] Downtime dispatcher is running stale code: this process started
<startedAt>, before checkout HEAD <shortCommit> was committed (<committedAt>).
Restart the Worklog plugin pane to load the current checkout.
```

A runtime that is current at start emits no warning. The signal is deliberately
observability-only: it never gates, delays or refuses a dispatch.

Fail-open: an unavailable/foreign git checkout, a malformed `git log` payload
or a git timeout resolves no identity — the start record is still written
(without source fields) and no warning is emitted. A log-write failure is
swallowed, so freshness observability can never crash the dispatcher.

### Host identity — which machine produced this decision? (WL-0MX3LR5JE002Z4PS)

The cross-host fairness measurement (WL-0MWNYIL3Y0093GY0) could not attribute
**39 sessions** to a host: the proxy's general local `local_dispatch_outcome` /
lease events carry `session` but not `client_ip`, and the dispatcher's own
decision log carried no host identity at all. The dispatcher now resolves ONE
stable `hostId` per machine and writes it on its own records, so per-host local
slot-seconds can be computed **without a proxy change** (the proxy half remains
`LP-0MX3LR5JE002Z4PS`'s sibling items).

**Derivation (reproducible).** `packages/herdr/src/host-identity.ts` resolves, in
order:

1. a persisted UUID at `~/.herdr/downtime/host-id` (one token, read and
   validated at startup; created once with an exclusive `O_EXCL` write so racing
   dispatcher instances agree on the same value). This is what makes the id
   **stable across process and pane restarts**;
2. a hostname fallback `host:<normalised os.hostname()>` when the file cannot be
   read or created (read-only home, corrupt file);
3. **absent** when neither resolves — never the string `unknown`, because a
   fabricated identity would corrupt per-host attribution.

An operator can reproduce the value with `cat ~/.herdr/downtime/host-id` (or the
`hostId` on any record). The OS hostname is recorded alongside as `hostName` (when
it resolves) so an auditor can map a `hostId` to the proxy's `client_ip`.

**Fail-open, once per process.** Resolution runs exactly once in `main()` in
`packages/herdr/src/index.ts`, beside the source identity; a resolution failure
leaves the fields absent and never delays, blocks or refuses a dispatch. Every
log write only projects the cached ambient identity, so the hot path pays no
filesystem, subprocess or network cost.

**Decision log** (`.worklog/downtime-coordination.log`) — every `kind: 'decision'`
entry (`outcome: 'dispatched'` and `'no-dispatch'` alike) carries the fields,
both through the central `appendCoordinationLogEntry` and through a wired
`deps.recordDecision` seam:

| Field | Type | Meaning |
|---|---|---|
| `hostId` | string (optional) | Stable machine id (UUID, or `host:<hostname>`); absent when unresolved. |
| `hostName` | string (optional) | Normalised OS hostname for auditor mapping to `client_ip`; absent when unresolved. |

**Dispatch log** (`.worklog/downtime-dispatches.log`) — the dispatch **marker**
and its post-spawn **enrichment** (the local dispatch record naming the
pane/session that holds a local slot), plus the spawn-failure trace and the
scheduled-prompt marker, carry the same `hostId` / `hostName`. The record is
still written when the host is unresolved; the fields are simply absent. The
`route-outcome` entry written at pane close carries the `sessionId`, so the pair
(`paneId` on the marker, `sessionId` on the route outcome) joins the proxy's
session-keyed evidence to the dispatcher's `hostId`.

**Reading a window per host.** The documented join query lives in
[cross-host-slot-fairness.md → Attributing local slot-seconds per host](cross-host-slot-fairness.md#23-attributing-local-slot-seconds-per-host-wl-0mx3lr5je002z4ps):
`scripts/cross-host-slot-fairness-report.ts --file <proxy.log> --dispatch-log
<root>/.worklog/downtime-dispatches.log` prints a per-`hostId` slot-seconds
column and counts unattributed sessions explicitly.

### Producer-hold sentinel (WL-0MV85WDOM007BKF8)

The **scheduling-hold convention**: a non-empty `assignee` means the item is
intentionally held from auto-dispatch — `classifyItemForDispatch` and every
tier's `select*` helper exclude it, and the audit claim's `--if-assignee ""`
CAS fails stale on it. Assigning an item therefore *pauses its automatic
scheduling*, with no magic DB flag involved.

The one non-empty assignee family that is **not** a hold is the downtime
dispatcher's own claim family — `Audit (D)`, `Implement (D)`, `Plan (D)`,
`Intake (D)`, `Risk-effort (D)`, plus the legacy `dispatcher` still carried by
in-flight items (see below).

The per-item **producer pause switch** is assigning the item to the
producer's wl identity. The reserved sentinel is `AGENT_ASSIGNEE` (`'Map'`,
the producer's wl identity, defined once next to `DISPATCHER_ASSIGNEE` in
`packages/herdr/src/assignee-identities.ts`). Because the value is
self-describing, the ship release gate can key on it: an item assigned to the
producer means "the producer owns it" and is not shippable until it has a
passing audit (epic WL-0MV82CHGQ000HAZZ Q2; re-homed ship gate — SA-tracked).

Rules:

- Assigning to the producer (`wl update <id> --assignee Map`) holds the item
  at every tier — claims fail stale and selectors skip it.
- Clearing the assignee (`wl update <id> --assignee ""`) **releases** the
  hold and makes the item dispatchable again.
- The sentinel never collides with an automated agent identity
  (`pi`, `implement`, `@github-copilot`, …); comparison is exact
  (whitespace-tolerant), not case-insensitive.
- **Clearing discipline:** every assignee writer clears the assignee on
  session end so a finished/aborted claim never silently suppresses future
  auto-dispatch. `status_lifecycle`'s failure-exit already clears; the
  dispatch claim/rollback paths clear it on every terminal outcome
  (WL-0MV85WD400091OZ6).
- **Surfaced to the operator (WL-0MVR8FN1D002SCIR).** An all-held dispatch
  window used to be indistinguishable from an empty or broken backlog: the
  refusal is silent by design, so a root whose whole window was parked
  produced a bare `no-candidate` for hours. The Herdr worklist now reports it:
  the header names how many window items are held and by which sentinel(s)
  (`[held: 30 by Map]`), and a banner warns when **zero** items in the window
  are dispatchable *solely* because of assignee holds —
  `Assignee hold — all 30 of 30 dispatch-window item(s) held by Map; no
  downtime dispatch possible`. The surface is **strictly read-only**: it never
  clears, demotes or mutates an `assignee`, and it cannot change a dispatch
  decision (the dispatched-item set is byte-identical with and without it).
  The window classification is the SHARED helper
  (`classifyWindowHold` / `summariseDispatchWindowHold`) that also produces the
  coordination log's `all-window-items-held` token, so the TUI and the log can
  never diverge — see
  [Empty-offer & skipped-tier
  attribution](#empty-offer--skipped-tier-attribution-wl-0mvr8f-kmu009xted).

### Scheduling: `startOn` and the not-started marker (WL-0MWMGEWH7004VUFI)

Every work item carries a `startOn` scheduling field; the **effective start
instant** is `startOn ?? createdAt` (WL-0MWMGEPY2004EDZ8). The Herdr plugin is
parity-complete with the CLI's default filter (WL-0MWMGET8N009KG33):

- **Never dispatched or claimed.** `classifyItemForDispatchDetail` refuses an
  item whose effective start instant is still in the future with the stable
  gate token `startOnNotReached`, at **every** tier (`intake`, `plan`,
  `risk-effort`, `implement`, `audit`). The list-head pipeline
  (`downtime-worker.dispatch-filter.ts`) therefore drops a future item from
  its candidate set. The gate takes `now` as an explicit parameter, so it is
  deterministic under a frozen clock; an unreadable instant fails **open**
  (reads as started). The dispatcher's head read does **not** opt in to
  not-yet-started items, so the CLI default filter and the gate agree.
- **Visible read-only in the future view.** The DEFAULT worklist hides
  not-yet-started items — its fetch omits `--include-not-started`
  (WL-0MX1T2Q3B008070E) — so scheduled work never competes with dispatchable
  work. The dedicated future view (`f-f` → `/wl --future`) opts in with
  `wl list --status open,in-progress,blocked --include-not-started --root-only`
  and shows ONLY not-yet-started items, so a scheduled item is still surfaced
  rather than silently hidden. Every future-view row carries the per-row
  marker `[not started until <date>]` and the header count
  `[Future items: N]`; the all-not-started banner is suppressed there (it
  describes an all-scheduled dispatch window, which that view is by definition).
  The surface mirrors the assignee-hold convention (`dispatch-window-start.ts`):
  derived from the already-fetched window, no extra `wl` subprocess, no second
  ranking path, and **strictly read-only** — it never claims an item, writes a
  status/stage, or changes a `startOn`.

#### Composition with the other holds and gates

The `startOn` gate is one entry in the classifier's ordered refusal chain
(`classifyItemForDispatchDetail`, `packages/herdr/src/downtime-worker.gates.ts`),
never a replacement for the others. The order is fixed and each gate is
sufficient on its own:

1. `soft-deleted` — a non-empty `deletedBy` excludes the item;
2. `producer-review` — `needsProducerReview === true` (the only persistent hold);
3. `assignee-hold` — any non-empty `assignee` (the scheduling hold), except a
   member of the dispatcher claim family (`isAssigneeHeld`);
4. `startOnNotReached` — effective `startOn` still in the future;
5. the tier classification (`audit`, `implement`, `plan`, `intake`, or
   `not-dispatchable`).

Consequences:

- **With the `assignee` hold:** orthogonal. An item can be both held and
  scheduled; the earlier gate reports the hold (`assignee-hold`) and the later
  one never runs, so any surface explaining the refusal names the *first*
  reason. Clearing one never clears the other: `wl update <id> --assignee ""`
  releases only the hold, while `--start-on` (or the passage of time) releases
  only the schedule.
- **With dependency readiness:** also orthogonal, and deliberately outside this
  classifier. Readiness is enforced upstream by the candidate feeds — `wl
  next`'s shared `filterCandidates` excludes dependency-blocked items unless
  `--include-blocked` is passed, and the implement-tier candidate lookup keeps
  that default exclusion — while the Herdr default display reads
  `--include-blocked` and the future view adds `--include-not-started`, so a
  blocked item is still *shown* and a scheduled item is *shown* in the future
  view. The `startOn` gate can only additionally refuse an item; it
  never makes a dependency-blocked item eligible. Both markers on the worklist
  are read-only.
- **With `needsProducerReview`:** the flag is the only persistent refusal, and
  the `startOn` gate can never clear it. An item that is both flagged for
  producer review and scheduled stays undispatchable until the flag is cleared
  **and** its `startOn` has passed; one release never implies the other.
- **With the CLI claim guard:** `wl update --force-start-on "<reason>"`
  overrides only the `startOn` refusal (and records the actor, reason and
  overridden instant as a comment). It bypasses neither the assignee CAS
  (`--if-assignee`), the producer-review hold, nor dependency readiness — a
  forced claim is a normal claim in every other respect.

### Success-marker lifetime (WL-0MU6UL0RJ008IHGT)

A marker is written **before** the pane spawns to prevent duplicate dispatch, and its readers exclude the item **while the item remains at the marker's dispatched-at stage**. That is correct for a healthy run (the agent advances the item and the stage change releases the marker), but a pane that spawns successfully and never advances the item — a crash, a manual close, a silent failure, or an agent that exits without progressing — left the marker standing **forever**. The item became permanently invisible to the tier that would retry it and could only leave the stage by completing the very step that would never be scheduled: a deadlock.

`markerStillExcludes` (`packages/herdr/src/downtime-log.ts`) now applies a **staleness window** in addition to the stage change-guard. A success marker excludes its item only while BOTH hold:

1. the item is **still at the marker's dispatched-at stage** (`itemStage === marker.stage`), and
2. the marker is **fresh** — its age (`now − dispatchedAt`) is **≤** `downtimeMarkerStaleWindowMs`.

Otherwise the marker is released and the item becomes re-selectable:

- **Stage advanced** → released exactly as before (no behaviour change for healthy flow).
- **Stage unchanged, marker stale** (age **exceeds** the window) → released, so a stranded item is re-dispatched within one idle cycle with no manual intervention.
- **`dispatchedAt` missing or unparseable** → **fail-closed** (keeps excluding): freshness cannot be proven, so duplicate-dispatch protection is never weakened.

| Tier(s) | Reader / mode | Missing-stage (legacy) marker |
|---|---|---|
| plan / intake / risk-effort | `dispatchedItemMarkers` + `stage-guard` | Released (historical change-guard semantics) |
| audit / implement | `dispatchedItemMarkers` + `id-guard` | Keeps excluding while fresh, released by the age TTL |

**Configuration.** `downtimeMarkerStaleWindowMs` is a plugin setting (default **24 h**, `DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS`), clamped by `clampDowntimeMarkerStaleWindowMs` to **[1 h, 7 days]**: the floor prevents the release firing while a freshly dispatched pane is plausibly still running; the ceiling bounds how long a stranded item can be excluded. It is re-read from settings every tick (live), wired through `DowntimeWorkerConfig.config().markerStaleWindowMs` into `dispatchDowntimeWork`, `computeMostImportantItem` and the coordination check-in.

Spawn-failed entries (`outcome: 'spawn-failed'`) remain **non-excluding unconditionally** (a failed spawn is not a success), as before.

**Scope note.** The staleness release is implemented in the marker reader
(`dispatchedItemMarkers` / `markerStillExcludes`) and applied on the live
production dispatch paths — `dispatchFromHerdrList` (direct Herdr-head
dispatch), `computeMostImportantItem` (coordination offers) and the
coordination check-in. The legacy per-tier lookup chain in
`dispatchDowntimeWork` (retained for test compatibility, reached only when
the Herdr head is genuinely empty — production-unreachable, see
downtime-worker.ts) keeps the historical change-guard semantics unchanged.

### Non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5)

A dispatched session can end **without reaching a terminal stage** — the
agent exits, the pane is closed by the reaper, or the audit ends with no
recorded result. Those closes are recorded in the rolling dispatch log as
`entryType: 'pane-close'` entries carrying a `reasonCode`
(`agent-ended-no-terminal`, `audit-ended-no-result`, `producer-review`,
`risk-effort-incomplete`, …). The scheduled pane-closure reaper is the ONLY
production writer of that record (WL-0MWJ7QYX0001KAQX AC1): it writes it in
the same close block as its budget/lease releases, and its own
decision codes (`marker`, `idle-threshold`) follow the same terminal/non-
terminal rule. Previously the record came from the now-DISABLED pane-lifecycle
monitor, so in production the cooldown had no input at all. Without this
control, such an item became re-eligible as soon as the dispatched
success-marker was released, so a repeatedly failing session could be
re-selected on the very next idle cycle and burn local-LLM slots in a tight
loop.

`isNonTerminalCooldownActive` (`packages/herdr/src/downtime-log.ts`) is a
**neutral, sequential filter** that excludes an item from re-dispatch of the
**same kind** for a minimum cooldown after its most recent pane closed
non-terminally. It is applied at the same point as the other non-safety
filters — after the dispatched-marker exclusion and before the code-freeze
gate — on every dispatch path:

- `dispatchFromHerdrList` (direct Herdr-head dispatch),
- `computeMostImportantItem` (coordination offer computation),
- `dispatchFromCoordination` (leader dispatch of a remote offer).

The filter consults the **most recent** `pane-close` entry for the
`(itemId, kind)` pair and holds the item only while **all** of the following
hold:

1. the close was **non-terminal** — its `reasonCode` is not in the terminal
   set `{none, reached-in-review}` (`none` covers
   `closed-as-intake-complete` / `closed-as-plan-complete` / `audit-passed` /
   `audit-failed`; `reached-in-review` is the implement-pane success close).
   Any other/absent code is treated as non-terminal (fail-closed);
2. the item has **not advanced past the close's dispatched-at stage** — the
   `stage` recorded on the close entry (written from the dispatched-at
   marker). A genuinely progressed item is released immediately (parent AC4);
3. the close is **younger than the cooldown** — `now − closeTimestamp <
   cooldownMs`.

A later terminal close supersedes an earlier failure (most-recent wins), and
a later failure re-arms the cooldown. A missing or unparseable close
timestamp **fails closed** (skip), bounded by the stage-advancement release.

**Neutral semantics.** A cooldown skip is **not** a strike and **not** a
`no-candidate`: it never counts towards the three-strike CLI-error rule and
never enters the no-candidate cooldown. The dispatch outcome carries the
distinct reason `non-terminal-cooldown` (`MostImportantItemResult` gains a
`{ok:true, nonTerminalCooldownHold:true}` variant), so a cooldown-held
backlog keeps polling rather than pausing.

**Configuration.** `downtimeNonTerminalCooldownMs` is a plugin setting
(default **30 min**, `DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS`), clamped by
`clampDowntimeNonTerminalCooldownMs` to **[1 min, 24 h]**
(`DOWNTIME_NON_TERMINAL_COOLDOWN_FLOOR_MS` / `..._MAX_MS`): the floor
prevents immediate retry, the ceiling prevents indefinite stranding. It is
re-read from settings every tick (live) and wired through
`DowntimeWorkerConfig.config().nonTerminalCooldownMs` into
`dispatchDowntimeWork`, `computeMostImportantItem`, `runCoordinationCheckIn`
and `dispatchFromCoordination`.

### Per-item, per-kind dispatch-attempt cap (WL-0MUKYEXMK0033MFK)

The dispatcher enforces a **per-`(item, kind)` attempt budget** derived from
the rolling dispatch log (`countAttempts`), so an item that repeatedly closes
non-terminally (`agent-ended-no-terminal`, `audit-ended-no-result`) cannot
consume local-LLM slots across many idle cycles without escalation.

- **Attempt count (AC1).** An attempt is a dispatch marker for the kind
  (the same predicate the success-marker readers use). Non-terminal pane
  closes count once, via the marker that opened their pane; `spawn-failed`
  traces and post-spawn `enrichment` entries are excluded (they never opened
  a pane). No new persistent store is introduced — the count is derived from
  the existing bounded log and is **fail-open**: a missing/unreadable/corrupt
  log yields 0.
- **Cap enforced (AC2).** Once the count reaches `maxAttempts`, the item is
  excluded as a sequential filter on both paths — the Herdr-list-head scan
  (`dispatchFromHerdrList`, including the critical-first scan) and the
  coordination offer/leader path (`computeMostImportantItem`,
  `dispatchFromCoordination`). The cap is evaluated after the
  duplicate-dispatch marker guard and the in-flight guard, so it never
  bypasses either.
- **Escalation (AC3).** Reaching the cap flags the item
  `needsProducerReview = true` (`markNeedsProducerReview`, backed by
  `wl reviewed <id> true`) so it surfaces for human triage. The flag is set
  at most once per dispatch cycle, and once set the existing global
  producer-review exclusion stops all further automatic dispatch.
- **Stage advancement resets (AC4).** Only markers whose dispatched-at
  `stage` equals the item's current stage count. A stage advancement leaves
  the earlier markers at the old stage, so the item gets a fresh budget at
  its new stage.
- **Neutral skip (AC5).** The skip reason is `attempt-budget-exhausted` —
  distinct from `no-candidate` and never a CLI-error strike (the worker's
  three-strike rule is unaffected; the offer computation reports the distinct
  `{ok:true, attemptBudgetHold:true}` variant so a budget-held backlog keeps
  polling).

**Configuration.** `downtimeMaxAttempts` is a plugin setting
(default **3**, `DEFAULT_DOWNTIME_MAX_ATTEMPTS`), clamped by
`clampDowntimeMaxAttempts` to **[1, 10]**
(`DOWNTIME_MAX_ATTEMPTS_MIN` / `..._MAX`). It is re-read from settings every
tick (live) and wired through `DowntimeWorkerConfig.config().maxAttempts`
into `dispatchDowntimeWork`, `computeMostImportantItem`,
`runCoordinationCheckIn` and `dispatchFromCoordination`.

### Stalled-work scan and resume (WL-0MUYMBSA90092QV2; parent WL-0MUMA5OMH0024PN1)

Before this feature the dispatcher always took the next item from the Herdr
head and spawned a **new** pane when local-LLM capacity was idle. An existing
pane holding a non-terminal item whose agent had stopped working (its pi agent
went `idle`, or exited as `done`, without the item reaching a terminal stage)
was ignored, so half-finished work accumulated in workspaces while fresh
capacity was spent on new work. The dispatcher now performs a **machine-wide
stalled-work scan and in-place resume** on every idle dispatch cycle, **before**
selecting a new work item.

The decision half (`classifyStalledPane`, `scanStalledPanes`) and the resume
half (`resumeStalledPane`, `resumeStalledWorkIfAble`) live in
`packages/herdr/src/stalled-work.ts`; production I/O seams are wired in
`createDowntimeDeps` (`packages/herdr/src/index.ts`).

#### Ordering relative to new-item dispatch (parent AC3)

The scan is consulted **once per idle cycle, immediately before new-item
selection**, on every dispatch entry point:

- `dispatchDowntimeWork` (direct leader dispatch) — after the idle / free-slot
  gate and before the Herdr-head filters (`dispatchFromHerdrList`);
- `computeMostImportantItem` (the instance check-in offer) — before reading the
  Herdr head, so a resumed pane makes the instance offer **nothing** that cycle
  rather than pausing;
- `dispatchFromCoordination` (leader dispatch of a remote offer) — before the
  offer's review-queue / in-flight / cooldown filters.

When the scan yields a resumable candidate and a resume succeeds, the cycle
**short-circuits** with the neutral reason `stalled-resume`
(`{dispatched:false, reason:'stalled-resume'}`; `computeMostImportantItem`
returns `{ok:true, stalledResume:true}`) — **no new item is dispatched in that
cycle**. When no candidate is resumable the existing dispatch path proceeds
unchanged. The LLM idle / free-slot check remains the sole concurrency
limiter; the scan introduces no client-side pane cap.

#### Stall conditions (parent AC1)

A pane is **stalled** only when **all** hold:

1. it hosts a live pi agent — the parsed `herdr pane list` record has an
   `agent` value;
2. its label is a **downtime dispatched** pane (`Downtime triggered …`): an
   operator's `Manually triggered …` pane is never hijacked
   (`operator-pane`, WL-0MXKTZHWN003SW8X);
3. its label suffix parses to a non-terminal item — status not
   `completed`/`deleted`, stage not `in_review`/`done` (reuses the canonical
   `isActiveBlocker` predicate);
4. its `agent_status` is neither actively working (active set
   `work`/`working`/`busy`/`running`) nor `blocked`;
5. its own session log shows a turn that was **cut short** — see *Turn-end
   evidence* below (WL-0MXKTZHWN003SW8X); and
6. its not-`working` state has persisted at least the stall threshold
   (`downtimeStallThresholdMs`).

**Turn-end evidence (WL-0MXKTZHWN003SW8X).** "Not working for five minutes" is
not evidence of a stall. The pi↔herdr bridge can report `working`, `idle` and
`blocked`, but `blocked` is only reported on a `herdr:blocked` event and pi
never emits one — so a session that ends its turn to ask the producer a
question reports **`idle`**, exactly like a genuinely stuck one, and herdr's
documented "`blocked` means an approval/question UI" never happens for pi.

The generic path therefore also requires the pane's own pi session log
(`agent_session.value`, read through the bounded tail reader in
`pane-close-herdr.ts`, injected as the `readLastTurn` seam) to show a **cut
short** turn:

| Last `stopReason` | Verdict |
|---|---|
| `error`, `length` | `resumable` — the turn never completed. |
| `stop` | `awaiting-operator` — the turn completed; control is with the producer (this is the case a producer question/approval request produces). |
| `aborted` | `awaiting-operator` — the operator cancelled the turn. |
| `toolUse`, anything unfamiliar | `last-turn-unknown` — ambiguous, so no injection. |
| absent / unreadable / no session path | `last-turn-unknown` — fail safe. |

The read is bounded (`SESSION_TAIL_BYTES`) and re-done by the resume itself, so
the decision always uses the CURRENT turn end. A **due model-cooldown marker**
skips this gate: the in-pane recovery loop writes it only on provider
exhaustion, so it is authoritative evidence on its own (below).

#### Exclusion rules and machine-readable reasons (parent AC4)

Every skip is **neutral** — never a CLI-error strike, never a `no-candidate`
cooldown, never a duplicate. `classifyStalledPane` returns a single
machine-readable reason:

| Reason | Meaning |
|---|---|
| `no-agent` | The pane hosts no live pi agent. |
| `operator-pane` | The label is not a downtime dispatched pane (`Manually triggered …` / free-form) — never hijacked (WL-0MXKTZHWN003SW8X). |
| `no-item-id` | The label has no parseable work-item id. |
| `kind-unknown` | The label carries no recognisable dispatch kind. |
| `item-terminal` | The item is completed/deleted or `in_review`/`done`. |
| `needs-producer-review` | The item is flagged `needsProducerReview === true` (hard exclusion). |
| `agent-working` | The agent is actively working. |
| `agent-blocked` | The agent status is `blocked` (never hijacked). |
| `kind-stale` | The item has already advanced past the pane's dispatched kind. |
| `cooldown-active` | The non-terminal pane-close cooldown holds the `(item, kind)`. |
| `model-cooldown-active` | A machine-wide model cooldown is still active (`cooldownUntil` in the future); the pane is never woken early. |
| `attempt-cap-exhausted` | The per-item/per-kind dispatch-attempt cap is reached. |
| `last-activity-unknown` | No parseable activity timestamp to measure a stall. |
| `awaiting-operator` | The last turn ended cleanly (`stop`) or was cancelled (`aborted`): the producer has the session (WL-0MXKTZHWN003SW8X). |
| `last-turn-unknown` | No readable turn-end evidence, so a stall cannot be proven (WL-0MXKTZHWN003SW8X). |
| `stall-threshold-not-elapsed` | Not-`working` for less than the threshold. |

The dispatched kind is derived from the pane label convention
`<Downtime|Manually> triggered <kind> …` (the kind token immediately follows
`triggered`), recognising `implement`, `risk-effort`, `intake`, `audit` and
`plan`. Other labels — including a free-form `Manually triggered prompt …`
pane — have no kind and are skipped. The `Manually` alternative is kept for
reporting consumers (`long-running-panes.ts`); the **resume** path never acts
on it (`operator-pane`).

**Kind vs stage progression (`kind-stale`).** Stage ranks are `idea` 0,
`intake_complete` 1, `plan_complete`/`in_progress` 2, `in_review` 3, `done` 4;
kind ranks are `intake` 0, `plan` 1, `risk-effort`/`implement` 2, `audit` 3. A
pane whose item rank exceeds its kind rank (an `intake` pane on an
`intake_complete` item, an `implement` pane on an `in_review` item) is stale
and skipped. An unknown stage cannot prove advancement, so it fails open (not
stale).

**Stall anchor.** The not-working duration is measured from the **later** of
the item's `updatedAt` and its most recent non-`spawn-failed`,
non-`enrichment` dispatch marker for that kind, so a pane freshly dispatched
for an old item is not mistaken for a stall. No parseable anchor → skip
(`last-activity-unknown`).

#### Resume in place (parent AC2)

Each candidate is resumed **in place** — a new pane is never spawned for the
item; the resume always targets the candidate's `paneId`:

- a **live agent** receives the literal continuation prompt `continue`
  (`herdr agent prompt <paneId> continue`, `STALLED_RESUME_PROMPT`);
- a pane whose agent has **exited** (`agent_status` `done`/`exited`) has pi
  relaunched in the **same** pane continuing its session
  (`herdr agent start pi --kind pi --pane <paneId> -- --session <path>`), after
  which the literal `continue` prompt is submitted. The session path is also
  the evidence source, so a pane that records none is never resumed
  (`last-turn-unknown`) and the `-- --continue` fallback in
  `buildStalledResumeStartArgs` is not reachable through the scan.

A successful resume records a dispatch attempt for `(item, kind)` in the item
root's rolling dispatch log, so the existing per-item/per-kind attempt cap
applies to resumes too; the cap is enforced up front and escalates via
`needsProducerReview` when exhausted. The marker also carries
`lastTurnStopReason` — the evidence that justified the injection — so a misfire
can be audited from the log alone (WL-0MXKTZHWN003SW8X AC6). Concurrent resumes
of the same `(paneId, itemId)` are prevented by an in-process in-flight guard (a
second attempt is the neutral `concurrent-resume` skip).

#### Model-cooldown wake (WL-0MV5639GG00085Q7; parent WL-0MV54ZP3Y00514Y9)

A pane whose in-pane recovery loop hit provider exhaustion writes a durable
machine-wide model-cooldown marker (`model-cooldowns.json` in the coordination
dir; `@worklog/shared/model-cooldown`). The scan reads **every** stored entry
once per cycle — active *and* expired/due — and matches it to a listed pane by
`paneId` (the recovery loop writes `HERDR_PANE_ID` when available; a
session-only entry cannot be mapped to a pane record and is ignored):

- **Active** (`cooldownUntil > now`) — the pane is known to be waiting on a
  throttled provider: it is **never** woken, and the active cooldown overrides
  even an elapsed generic stall threshold (reason `model-cooldown-active`).
  This is the strictness guarantee.
- **Due** (`cooldownUntil <= now`) — the marker is the WAKE TRIGGER: the pane
  becomes a candidate **without** waiting for the generic stall threshold (the
  `last-activity`/`stall-threshold` checks are bypassed). Every other safety
  gate still applies — the non-terminal pane-close cooldown, the
  per-item/per-kind attempt cap, the `needsProducerReview` flag and the
  kind-vs-stage (`kind-stale`) check. The due marker also **skips the turn-end
  evidence read** (WL-0MXKTZHWN003SW8X): it is written only by the in-pane
  recovery loop on provider exhaustion, which means a turn was already cut
  short, so it is authoritative evidence on its own and a pane with no readable
  session log can still be woken.

A due cooldown candidate is ordered **before** generic stall candidates and is
resumed through the **unchanged** stalled-resume path (the literal `continue`
to a live pane, or a pi `--continue` relaunch in an exited pane) with the same
attempt accounting. The resume loop still resumes **at most one** candidate per
cycle, so at most one cooled-down job is woken per dispatcher cycle, and a
resumed pane makes the cycle short-circuit with `stalled-resume` rather than
opening a new pane.

A **successful** resume consumes the pane's marker (`clearModelCooldown`) so the
same pane is not re-woken on the next cycle; a **failed** resume does not clear
the marker and records no attempt, so it stays bounded by `cooldownUntil` and
the attempt cap. An unreadable/absent cooldown signal is fail-safe — the scan
simply has no cooldown candidates and the generic path is unchanged.

> **Must not regress — no client drain (WL-0MUWIHUL2000JEFR).** This wake is
> **not** a client-side drain design: there is **no** slot-count completion
> gate, **no** `drainPaused` dispatch pause and **no** unbounded latch. The
> scan is bounded by `cooldownUntil`, resumes at most one pane per cycle, and
> the proxy's own server-side bounded drain remains authoritative.

#### Neutral outcome vocabulary and fail-safety (parent AC2/AC6)

Every not-resumed outcome is neutral — never a strike, never a crash, never a
duplicate. The resume adds these reasons on top of the classifier reasons
above:

| Reason | Meaning |
|---|---|
| `concurrent-resume` | A resume of the same `(paneId, itemId)` is already in flight. |
| `agent-blocked` | `herdr agent prompt` refused because the agent is `blocked`. |
| `agent-prompt-stalled` | The submission was accepted but the agent did not reach `working`/`blocked` within the CLI's documented 5 s window (`agent_prompt_stalled`). |
| `pane-vanished` | The pane/agent disappeared (e.g. the pane-closure reaper closed it) between scan and resume. |
| `cli-error` | Any other herdr/CLI failure. |

Fail-safe degradation: an unreadable/unparseable `herdr pane list` yields no
candidates; a per-pane failure (unresolvable root, failed `wl show`, thrown log
read) skips that pane without aborting the scan; an unwired `readLastTurn` seam
yields no candidates at all (no evidence → no injection); unwired
`scanStalledPanes` / `resumeStalledPane` deps and a disabled scan both fall
through to normal dispatch; a thrown resume is neutral and the scan tries the
next candidate. A code-frozen/ambiguous cycle skips `audit` and `implement`
panes (freeze
split-by-skill), so a resume can never bypass the freeze.

#### Cross-root resume contract (parent AC5)

Each candidate carries the **item's own worklog root**, resolved from the
pane's `cwd` first and then from the pi session-log path in `agent_session`
(`defaultStalledPaneRootResolver`). The resume reads the item and its rolling
log, records the attempt and flags producer review against **that** root —
never the leader's ambient root. When neither `cwd` nor `agent_session`
resolves to a valid worklog root the pane is **skipped** (fail closed) rather
than resumed against the wrong database.

#### Settings

Both settings are re-read from the plugin settings on **every idle tick**
(never cached), so a change applies live:

| Setting | Default | Clamp |
|---|---|---|
| `downtimeStallScanEnabled` | `true` (`DEFAULT_DOWNTIME_STALL_SCAN_ENABLED`) | boolean; `false` disables the scan entirely and falls through to normal dispatch |
| `downtimeStallThresholdMs` | 5 min / `300000` ms (`DEFAULT_DOWNTIME_STALL_THRESHOLD_MS`) | `[60 s, 60 min]` / `[60000, 3600000]` ms (`clampDowntimeStallThresholdMs`); invalid/missing falls back to the default |
| `downtimeCapacityStarvationAlertMs` | **2 h** / `7200000` ms (`DEFAULT_DOWNTIME_CAPACITY_STARVATION_ALERT_MS`) | `[5 min, 24 h]` (`clampDowntimeCapacityStarvationAlertMs`); invalid/missing falls back to the default |
| `downtimeLongRunningThresholdMs` | **3 h** / `10800000` ms (`DEFAULT_DOWNTIME_LONG_RUNNING_THRESHOLD_MS`) | `[1 h, 48 h]` (`clampDowntimeLongRunningThresholdMs`); invalid/missing falls back to the default |

### Capacity-starvation signal &amp; long-running pane detection (WL-0MVKNC2N50025HXE)

A saturated local model NOPs the dispatcher **silently by design**: every capacity
refusal (`slots-unavailable`, `capacity-saturated`, `slot-owned`,
`proxy-contention`, `prefill-gate`/`prefill-cap`/`prefill-eta`) is a non-terminal
decision. When it lasts hours (the 2026-10-22/23 incident: four
`working` panes held every slot for 9.5–17.5 h, one dispatch in nine hours) the
fleet simply stops dispatching with no visible trace after the ~1 h rotating
decision log.

Two new pieces of observability make such a night diagnosable **while it is
happening**, with no change to dispatch behaviour:

- **Capacity-starvation signal (`capacity-starvation.ts`).** The worker's
decision-log path feeds a pure `CapacityStarvationTracker` with every blocking
refusal (including rate-limited repeats). Any **non-capacity** outcome
(`no-candidate`, `review-queue-hold`, `code-freeze`, `wl-error`, …) and any
successful dispatch **ends the episode**. Once a continuous refusal run has
outlasted `downtimeCapacityStarvationAlertMs` (default **2 h**), the tick writes
one extra `capacity-starved` **observation** to the coordination decision log
(`blocking: false` — the header blocking token and the underlying refusal
reason are unchanged), carrying `starvedSince`, `starvedMs`,
`consecutiveCapacityRefusals` and `lastCapacityReason`. It re-arms at most
once per window, so an all-night outage keeps producing evidence every window.
- **Long-running pane detector (`long-running-panes.ts`).** A pre-existing
recovery gap: the stalled-work scan, the non-terminal cooldown and the pane
reaper all key on a pane being NOT `working`, so a pane that stays `working`
for 12+ hours while its item never advances is invisible to all of them yet
monopolises every local slot. `classifyLongRunningPane` / `scanLongRunningPanes`
flag a live-agent pane whose **non-terminal** item has had **no observable
progress** (`updatedAt` bump or fresh dispatch marker) for at least
`downtimeLongRunningThresholdMs` (default **3 h**) — **including while the agent
is `working`**. It is **observation only**: nothing in this path may resume,
prompt, hijack or close a pane, and a code-freeze never applies (no dispatch
involved). When the starvation signal fires and the `scanLongRunningPanes` dep
is wired, the `capacity-starved` entry names the offending panes
(`longRunningPanes[]`: `paneId`, `itemId`, `cwd`, `kind`, `stalledForMs`,
`agentStatus`, `stage`, `title`), so an operator sees **who is holding the
model** without reading pane-by-pane.

**Prefill-serialisation interaction (LP-0MVGDUUV3001XFRJ):** with
`local_max_concurrent_prefills: 1` a single in-flight prefill collapses the
dispatcher's effective budget to `0` (`prefill-cap`); combined with multi-slot
long-running sessions the scheduler can hold zero dispatchable capacity for
hours even when one slot is technically free. Operational levers: raise prefill
concurrency, close/reap the long sessions, and/or enable the `pane-close`
reaper (`paneCloseEnabled`) so abandoned sessions are eventually settled.

### Host-CPU dispatch gate (WL-0MVK0UO3Q002TXW6)

The dispatcher gates on local-LLM slot capacity, prefill pacing, the code freeze
and pane state, but until this change it had **no host-CPU signal at all**: it
would happily launch *more* implement/audit panes while the machine was already
at or above 75 % CPU utilisation, slowing every agent (including the operator's
own session). The gate adds one host-local reading per dispatch tick.

**Metric (`packages/herdr/src/host-cpu.ts`).** Utilisation is a
`/proc/stat` delta between two samples:

- `parseProcStatCpu(text)` reads the aggregate `cpu` line
  (`user nice system idle iowait irq softirq steal`); `guest*` counters are
  excluded because they are already contained in `user`/`nice`. `busy` is
  `total − (idle + iowait)`; per-CPU lines (`cpu0`, …) are ignored — the gate
  measures the whole host.
- `cpuPercentFromSamples(prev, next)` = `busyΔ / totalΔ × 100`, clamped to
  `0–100`, `null` when the total counter did not advance.
- `createHostCpuSampler()` holds the **previous sample in memory only** (no disk
  state, no machine-wide marker, no cross-host coordination — the downtime
  leader is the single dispatcher per host). Degradation order:
  1. `/proc/stat` delta, when a previous sample exists **and** the window is at
     least `1 s` (`HOST_CPU_MIN_SAMPLE_WINDOW_MS`; two dispatches inside one
     tick would otherwise measure a misleading 0 %);
  2. `1-min load average ÷ core count × 100` (capped at 100) from
     `/proc/loadavg` — load is an upper-bound proxy, and the conservative
     direction is the intended one for a *dispatch* gate;
  3. `{ ok: false }` — **fail open**, dispatch unchanged.
  The whole module never throws: unreadable/unparseable input, thrown readers,
  `NaN`/non-finite values and an absent `/proc` all degrade to the next step.
  The production seam in `index.ts` reads only the whitelisted absolute paths
  `/proc/stat` and `/proc/loadavg` via `node:fs` and `os.cpus().length`.

**Gate.** `isCpuGateActive(percent, threshold)` is
`threshold > 0 && percent >= threshold` (equal blocks). While active it is
applied like the code-freeze **split-by-skill safety gate**, not like the
non-safety filters a critical item may bypass:

- **refused**: `audit` and `implement` dispatch — including a CRITICAL
  implement — on every path: the direct Herdr head (critical-first scan and
  normal scan), the coordination leader's offer dispatch, the own-backlog
  fallback and the audit-batch continuation;
- **allowed**: `intake`, `plan` and `risk-effort` dispatch, and every
  operator-initiated/manual dispatch;
- **stalled resume skipped**: a gated tick does not resume a stalled pane in
  place (that would wake an agent and add load). Once CPU falls below the
  threshold the next idle tick resumes normally, unchanged.
- **offers are NOT gated**: `computeMostImportantItem` still returns
  candidates (only its stalled-resume step is skipped). Suppressing offers
  would strip the leader's candidate list and, when everything is held, drive
  the 60-minute `no-candidate` cooldown — dispatch would then not resume
  promptly after CPU recovers.

**Neutral token.** A gated tick reports the distinct reason
**`cpu-saturated`** (header token of the same name) and records it in the
decision log with `hostCpuPercent`, `hostCpuSource` (`proc-stat` / `loadavg`)
and `cpuGatePercent`. It is never a CLI-error strike, never enters the
`no-candidate` cooldown, never removes a coordination entry, and never rolls
back or writes a dispatch marker. It is deliberately **NOT** counted as a
capacity refusal in `CAPACITY_REFUSAL_REASONS` (`capacity-starvation.ts`): the
local model may be perfectly idle while the host is busy, so a CPU-gated night
must never be reported as local-model capacity starvation. If the code freeze
and the CPU gate are both active, `code-freeze` keeps precedence.

**Configuration.** `downtimeCpuGatePercent` (default **75**, clamped to
`[0, 100]`, `0` disables) is re-read live on every dispatch tick and threaded
through `DowntimeWorkerConfig.config()` into both dispatch entry points.
`packages/herdr/README.md` documents the setting. No new dependency (`node:fs`
+ `node:os` only) and no persistent state: a worker restart simply re-seeds via
the load-average fallback on the first tick.

### Pane placement: project workspace first, `Dispatcher` fallback (WL-0MUR5FUWD00024XN)

Automated downtime panes spawn **inside the owning project's herdr
workspace**, in a **tab labelled with the exact work-item id** (primary
path). The machine-wide `Dispatcher` workspace is only the fail-closed
**fallback** when no project plugin pane resolves for the item's root.

`dispatchClaimedTier` evaluates placement in this precedence order
(WL-0MUR5FUWD00024XN AC1):

> **Placement runs late in the pipeline (WL-0MW5JE0SZ0057K30).** The order is
> CAS claim → local-capacity reservation gate → host-budget admission →
> **placement resolution / item-ID tab provisioning** → marker write → spawn.
> Provisioning a tab is what creates herdr's empty placeholder root pane, so
> it must happen only once the dispatch is admitted: a refused tick (claim
> lost, reservation refusal, host-budget refusal) must leave **no** pane on
> screen. The F3 contract is unchanged — host-budget admission still happens
> once, after the CAS claim and before the marker/spawn.

1. **Project workspace + item-ID tab** — `resolveProjectWorkspace` resolves
   the herdr plugin pane whose logical root equals the item's worklog root
   `R`, then `getItemTabAnchor` ensures/reuses the tab labelled with the exact
   work-item id. On success the `Dispatcher` workspace is NOT used (AC2).
2. **Per-prefix tab in the `Dispatcher` workspace** — only when
   `resolveProjectWorkspace` returns `null` (no plugin pane for `R`) and
   `getDispatcherTabAnchor` is wired (AC3, AC5).
3. **Legacy single `Dispatcher` anchor** — only when neither project
   workspace nor per-prefix resolver produces an anchor (pre-C1/test callers).

A `null`/failed project-workspace resolution does **not** abort when a
fallback is wired; a project workspace that resolves but whose item-ID tab
cannot be provisioned aborts with `anchor-unavailable` (never a wrong
placement). An empty/unparseable per-prefix likewise fails closed. Because
placement now runs after the CAS claim, an `anchor-unavailable` abort also
**rolls the claim back** and releases the host-budget entry/ticket (see
[no orphaned pane](#no-orphaned-placeholder-pane-wl-0mw5je0sz0057k30)) — the
item is never left stranded `in_progress`. The
resolved anchor is forwarded as `--anchor <rootPaneId>` to `send-to-pi.sh`
(`herdr pane split --pane <anchor>`), `--no-focus` preserved; the new pane's
`workspace_id` is the project workspace (or `Dispatcher` fallback) and its
`tab_id` equals the item-ID (or prefix) tab.

#### Project workspace + item-ID tab (primary path, WL-0MU321YK70035AYT)

Invariant: for a `dispatchClaimedTier` spawn of `<PREFIX>-<hash>` whose
worklog root is `R` (steps 1–2 run after the CAS claim, the reservation gate
and the host-budget admission, immediately before the marker write —
WL-0MW5JE0SZ0057K30):

1. **Project-workspace resolution** — `resolveProjectWorkspace(cwd, deps, R)`
   enumerates the machine-wide `herdr pane list`, keeps only plugin panes
   (`label == "Work Items"`), and reads each candidate's logical project root
   from `HERDR_RESOLVED_CWD` (via `herdr pane process-info --pane <id>` →
   `shell_pid` → `/proc/<pid>/environ`). Matching is on the logical root
   ONLY — never the pane's reported `cwd`, never the workspace label.
   Ambiguity (≥2 matching panes) is deterministic: the focused pane wins, else
   the lowest pane id. Fail-closed `null` on any unreadable boundary
   (`pane list`/`process-info` failure, missing `shell_pid`, unreadable
   `/proc`, missing `HERDR_RESOLVED_CWD`, no match).
2. **Item-ID tab resolution** — `getItemTabAnchor(cwd, deps, workspaceId,
   itemId)` fast-paths an existing tab labelled exactly the work-item id
   whose root pane is alive, else creates it under the coordination lock with
   a double-check (`herdr tab create --workspace <id> --label <itemId>
   --no-focus`). No persistence file: the tab label IS the key, discovered
   via `herdr tab list`, so a second dispatch for the same item reuses the
   same tab (never a duplicate).
3. **Spawn** — `--anchor <itemTabRootPaneId>`, `--no-focus` preserved.
4. **Root-pane cleanup** — after the dispatch pane has spawned, the item
   tab's initial root pane (herdr's automatically-provisioned empty bash
   pane, used only as the split anchor) is closed, so the tab shows only the
   productive dispatch pane (WL-0MU2EOHK900425VU). Only the ROOT pane is ever
   closed: the anchor is closed unless liveness POSITIVELY confirms it is a
   live downtime dispatch pane. Liveness uses the running **downtime** pane
   ids (`paneIds`); the full machine-wide `records` set must never be used
   directly for this check because it always contains the anchor itself and
   would suppress every close. A `records`-only payload is filtered through
   `countRunningDowntimePanes`. When liveness cannot be confirmed
   (query failed/absent) the anchor is left open (fail-safe) so a running
   agent pane is never closed. On a later dispatch for the same item the
   surviving dispatch pane is the anchor and is correctly spared. The
   retained `Dispatcher` fallback anchor is deliberately exempt from THIS
   tab-root cleanup (`anchorIsTabRoot = false`): closing it would trigger the
   stale-detection re-provision loop. Its own initial terminal is retired by
   the separate repoint-then-close path described under
   [`Dispatcher` workspace lifecycle](#dispatcher-workspace-lifecycle-wl-0mxhfebnt007upfw).

When the workspace resolves but the item-ID tab cannot be provisioned, the
dispatch fails closed with `anchor-unavailable` — it never places the pane in
the `Dispatcher` workspace (WL-0MU321YK70035AYT).

#### No orphaned placeholder pane (WL-0MW5JE0SZ0057K30)

**Guarantee:** a dispatch that never runs a command leaves no pane behind.
The defect this closes: the item-ID tab (and herdr's empty placeholder root
pane) used to be provisioned *before* the host-budget admission, while the
root-pane cleanup only ran *after* a confirmed spawn — so a refused tick left
an empty pane in a fresh item tab (the 2026-11-06 evidence `w3G:p1BK` in tab
`MS-0MW3LTMHT001PRDT` and `w57:pCV` in tab `SA-0MVXUGXS5006M3HF`, both
completed/in_review audit candidates refused by the audit cap).

Two mechanisms, in this order of preference:

1. **Never provision before admission.** `resolveDispatchPlacement` (in
   `downtime-worker.dispatch-placement.ts`) runs after the CAS claim, the
   reservation gate and the host-budget admission, and immediately before the
   marker write. A claim loss, a reservation refusal or a host-budget refusal
   therefore returns **before any tab is created** — there is no pane to leak.
   A TTL-below-bound reservation is the one gate that does *not* abort: it
   fails open (no ticket forwarded, recorded `reservationUnavailable:
   'ttl-below-bound'`) and the pipeline continues to provision, so the tab
   that is created is the one the dispatch pane lands in — never an orphan.
   This covers the automated dispatcher's `implement` and `audit` tiers alike.
2. **Defence in depth on the aborts that DID provision.** Once the item tab
   exists, every remaining pre-spawn abort closes the placeholder root pane via
   `closePlaceholderRootPaneBestEffort`: marker-write failure
   (`marker-write-failed` / `claim-rolled-back`), spawn failure
   (`spawn-failed`), and the `anchor-unavailable` rollback path. The same
   cleanup also runs after a successful spawn (the original
   WL-0MU2EOHK900425VU behaviour).

The cleanup is **fail-safe** and **fail-open**:

- the anchor is closed only when liveness POSITIVELY confirms it is not a live
  **downtime** pane (`paneIds`, or `records` filtered through
  `countRunningDowntimePanes`) — a reused tab's live dispatch pane is never
  closed, and unavailable liveness (query failed/absent) leaves the anchor
  open;
- a failed liveness query or a throwing `closePane` is swallowed: cleanup never
  changes the dispatch outcome, never throws, and never turns a neutral refusal
  into a strike;
- the retained single `Dispatcher` anchor is deliberately exempt from the
  tab-root cleanup (`anchorIsTabRoot = false`): closing it would trigger the
  stale-detection re-provision loop. The scheduled-dispatch success path
  retires only the workspace's captured *initial terminal*, after repointing
  the anchor (see
  [`Dispatcher` workspace lifecycle](#dispatcher-workspace-lifecycle-wl-0mxhfebnt007upfw)).

Because placement now happens on an already-claimed item, an
`anchor-unavailable` failure rolls the claim back to its pre-claim
status+stage, releases the host-budget entry and records a granted
reservation ticket as released/expired (`abortForAnchorUnavailable`) — the same
invariants as the marker/spawn abort paths.

#### Per-prefix tabs in the Dispatcher workspace (fallback, C1, WL-0MTRQT482001SNXC)

Retained as the AC3 fallback for roots with no resolvable project workspace
(and the path used by pre-project-workspace/test callers). For such a
`<PREFIX>-<hash>` item:

1. **Prefix extraction** — `prefix = candidate.id.split('-', 1)[0]` (the raw
   substring before the first `-`, case-preserved; `WL-…` → `WL`,
   `TCE-…` → `TCE`, `CG-…` → `CG`).
2. **Per-prefix tab resolution** — `getDispatcherTabAnchor(cwd, deps, prefix)`
   ensures the single `Dispatcher` workspace exists, finds-or-creates a tab
   labelled exactly `prefix` there, and returns its root (anchor) pane.
3. **Spawn** — the pane's `workspace_id` is the `Dispatcher` workspace and its
   `tab_id` equals the prefix tab.

**Fail-safe (no fallback):** when the per-prefix resolver is reached and
returns `null`/throws, the dispatch degrades to the neutral
`{ dispatched: false, reason: 'anchor-unavailable' }` — **no pane and no
marker, never the leader's current pane, never the legacy single anchor, and
never a wrong tab**. An empty/unparseable prefix likewise fails closed.

**Idempotency & concurrency.** The persisted per-prefix map
(`~/.herdr/downtime/downtime-dispatch-tab-anchors.json`, atomic tmp+rename) is
the authority for reuse and has the shape:

```json
{
  "workspaceId": "w13",
  "byPrefix": {
    "WL":  { "tabId": "w13:t5", "paneId": "w13:p23" },
    "TCE": { "tabId": "w13:t6", "paneId": "w13:p31" }
  }
}
```

- **Fast path:** a persisted entry whose pane is alive is reused directly —
  no `herdr tab list` round-trip.
- **Stale entry:** a persisted entry whose pane is dead is ignored and
  re-provisioned on the next dispatch for that prefix.
- **Create-or-reuse:** on a cache miss the resolver lists tabs in the
  `Dispatcher` workspace and adopts a tab labelled exactly `prefix` whose root
  pane is alive.
- **Concurrent first-dispatch:** tab creation runs under the coordination
  lock (`tryAcquireCoordLock` in `~/.herdr/downtime`) with a **double-check
  inside the lock**, so two leaders racing on a previously unseen prefix
  produce exactly one tab. A holder that cannot acquire the lock re-checks
  once and otherwise fails closed (never a duplicate tab).
- **CLI drift:** `tab list`/`tab create`/`pane list` parsers tolerate the
  `tab_id`/`tabId`/`id` and `pane_id`/`paneId`/`id` key variants and a nested
  `result` envelope; an unparseable response is **fail-closed** (`null`) and
  logs the raw output (never silently treated as "no tab" → duplicate).

Lifecycle (project workspace and item-ID tab:
`packages/herdr/src/dispatcher-anchor.placement.ts`; per-prefix tab and
fallback anchor: `packages/herdr/src/dispatcher-anchor.tab-anchors.ts`):

- **Project workspace + item-ID tab (primary):** `resolveProjectWorkspace`
  resolves the plugin pane for the item's root; `getItemTabAnchor` returns the
  anchor pane for the exact item-ID tab, creating it on first use under the
  coordination lock. After the first dispatch the tab's initial root pane is
  closed (see invariant step 4) so the tab is never left with an empty bash
  pane; a later dispatch for the same item reuses the surviving dispatch pane
  as the split anchor (WL-0MU2EOHK900425VU). The cleanup is fail-safe: it
  closes the anchor only when the running-downtime-pane liveness query
  succeeds and the anchor is absent from it — never using the full pane list,
  which would include the anchor and suppress the close. `dispatchClaimedTier`
  consults this path first whenever both deps are wired.
- **Per-prefix tab (fallback):** `getDispatcherTabAnchor(cwd, deps, prefix)`
  ensures the `Dispatcher` workspace, fast-paths the persisted live anchor,
  else lists tabs (`herdr tab list --workspace <id>`), else under the
  coordination lock (with a double-check) runs `herdr tab create --workspace
  <id> --label <prefix> --no-focus` and returns the new `tab_id` +
  `root_pane.pane_id`. Consulted only when no project workspace resolves. Its
  initial root pane is cleaned up after the first dispatch by the same
  fail-safe rule as the project item tab (step 4). The fallback anchor is not
  a tab root, so it is not closed by that cleanup; a scheduled dispatch
  instead retires the fallback workspace's captured *initial terminal* after
  repointing the anchor at its spawned pane (see
  [`Dispatcher` workspace lifecycle](#dispatcher-workspace-lifecycle-wl-0mxhfebnt007upfw)).
- **Fallback anchor:** `getDispatcherAnchor(cwd, deps)` provisions one
  `Dispatcher` workspace + persisted anchor pane in the machine coordination
  dir (`~/.herdr/downtime/downtime-dispatch-anchor.json`, atomic tmp+rename,
  under the coordination lock). It is used **only** for scheduled prompts
  (which have no work-item id) and as the final fallback when neither the
  project workspace nor the per-prefix resolver yields an anchor. The
  freshly-provisioned root pane is adopted into a `Downtime` tab (`herdr pane
  move <id> --new-tab --tab-label Downtime --no-focus`, best-effort) so the
  workspace never shows a blank pane (WL-0MU2EOHK900425VU). The provisioned
  (or, when adopting a dormant workspace, freshly tab-created) root pane is
  captured on the anchor as `initialTerminalPaneId`, so the scheduled-dispatch
  success path can retire it without guessing a tab label
  (WL-0MXHFEBNT007UPFW; see
  [`Dispatcher` workspace lifecycle](#dispatcher-workspace-lifecycle-wl-0mxhfebnt007upfw)).
  `isPaneAlive` (`herdr pane get <id>`) detects a closed anchor and
  re-provisions. Before provisioning, the shared recovery path prefers
  adopting an existing dormant `Dispatcher` workspace (see *Dispatcher
  workspace adoption and backlog cleanup*) so a restart stops adding a husk.
- **Wiring:** `createDowntimeDeps` wires `defaultProjectWorkspaceResolver` /
  `defaultItemTabAnchorResolver` (primary), `defaultDispatcherTabAnchorResolver`
  (per-prefix fallback), and `defaultDispatcherAnchorResolver` (final fallback
  + scheduled prompts).

#### `Dispatcher` workspace lifecycle (WL-0MXHFEBNT007UPFW)

`herdr workspace create` always auto-provisions a root pane with the
workspace. Provisioning adopts that root pane into the `Downtime` tab and
records it on the persisted anchor as the optional `initialTerminalPaneId`
(`{ paneId, workspaceId, initialTerminalPaneId? }` in
`~/.herdr/downtime/downtime-dispatch-anchor.json`). A dormant-workspace
adoption captures the same way, using the freshly created `Downtime` tab's
root pane. A pre-change anchor file has no capture and is left alone.

**Success path — repoint FIRST, then close.** A scheduled-prompt dispatch
(no work-item id) is the only path that uses the fallback anchor. Once its Pi
session pane exists, the worker:

1. **Resolves the spawned pane** — the spawn result's `paneId` when the seam
   supplies one, else the single pane that appeared in the `Dispatcher`
   workspace's pane list (`herdr pane list --workspace <id>`, via
   `workspacePaneIdsBestEffort` / `listWorkspacePanes`) between the snapshot
   taken immediately before the spawn and the post-spawn read. The read is
   deliberately workspace-scoped and agent-independent: herdr attaches the Pi
   agent to the new pane only ~500 ms after `send-to-pi.sh` renames it and
   exits, so the live-agent read (`getRunningDowntimePanes`, which counts only
   panes with a live agent) cannot see the new pane at that moment and the
   initial terminal was left behind (WL-0MXBWWW9K007ROBM). A failed workspace
   pane read, or an ambiguous diff (0 or >1 new panes), resolves nothing and
   the lifecycle stops there.
2. **Repoints the anchor first** — atomically rewrites the anchor to
   `{ paneId: <spawned>, workspaceId }`, dropping `initialTerminalPaneId`.
   Repointing first is the ordering invariant: a removed root pane can never
   make the next dispatch re-provision a fresh `Dispatcher` workspace (the
   WL-0MWH50EN4007C6YH wedge), and the dropped field means a later dispatch
   performs no second close.
3. **Closes the captured initial terminal once** — behind the same
   **positive-confirmation** liveness rule as the tab-root cleanup: the close
   is issued only when the running-downtime-pane read succeeds AND does not
   contain the captured pane. When that read is unavailable (failed/absent)
   the terminal is left in place — a live agent pane is never closed. The pane
   the anchor now points at is never closed.

**Confinement.** The dispatch acts only on the capture it resolved: before
writing it re-reads the persisted anchor and returns when
`initialTerminalPaneId` no longer equals the captured value, so a racing
dispatch that already repointed (and cleared) the anchor is never
overwritten.

**Fail-open.** An absent anchor, a terminal a previous dispatch already
retired, an unresolved spawned pane, an unwritable anchor or a throwing close
is a **non-event**: the terminal simply stays and the dispatch outcome is
unchanged (no refusal, no strike, no extra log entry).

**Scope.** Removal happens on the scheduled-dispatch **success path only**.
The pre-spawn abort paths (marker-write failure, spawn failure) leave the
initial terminal in place. Project-workspace item-ID tabs and per-prefix
`Dispatcher` tabs are untouched — their placeholder root panes follow the
tab-root cleanup above (`anchorIsTabRoot = true`), not this path.

**Anchor lifecycle invariants** (fallback anchor file):

- After a successful scheduled dispatch the persisted anchor names a **live**
  pane: the adopted initial root before retirement, the spawned Pi session
  pane after it.
- `initialTerminalPaneId` is **set on provisioning/adoption** and dropped by
  the first successful retirement; a re-provision (dead anchor) captures the
  next workspace's root pane afresh.
- The anchor's **`paneId` remains the aliveness test** (`isPaneAlive`); the
  capture never becomes one, so retiring the initial terminal cannot make the
  workspace look dead.

#### Troubleshooting: pane landed in the wrong tab/workspace

1. **Confirm the item's root resolves a project plugin pane** — `herdr pane
   list` must include a pane labelled `Work Items` whose process environ has
   `HERDR_RESOLVED_CWD` equal to the item's worklog root (`herdr pane
   process-info --pane <id>` → `shell_pid` → `grep HERDR_RESOLVED_CWD
   /proc/<pid>/environ`). If it does not, the dispatch intentionally falls
   back to the `Dispatcher` workspace (per-prefix tab) — run the plugin from
   the project root so the plugin pane reports the right `HERDR_RESOLVED_CWD`.
2. **Project path** — `herdr tab list --workspace <project-workspace-id>` must
   show a tab labelled exactly the work-item id, and the `Downtime triggered …`
   pane's `tab_id` must equal that tab's `tab_id` (`herdr pane list --workspace
   <id>`). A missing/wrong tab means the item-ID tab provision failed (check
   the worker log for `[worklog-plugin] Dispatcher tab create …`).
3. **Dispatcher fallback path** — when the project workspace did not resolve,
   `herdr tab list --workspace <Dispatcher-workspace-id>` must show a tab
   labelled with the item's prefix, and the pane's `tab_id` must equal it.
   Inspect `~/.herdr/downtime/downtime-dispatch-tab-anchors.json` — a stale
   `paneId` (dead) is re-provisioned on the next dispatch; a malformed file is
   treated as "no anchors yet" (tabs are rediscovered via `herdr tab list`).
4. If a dispatch reports `anchor-unavailable`, the resolved path's anchor
   could not be provisioned this cycle — the resolver deliberately does **not**
   fall back to the leader pane or (for the project path) a wrong tab; fix the
   herdr CLI/parse failure and the next idle window retries.

The `open-worklist` / `open-pi-agent` flows are unaffected by the
**automated** placement above (they carry no work-item ID). The following
sub-section documents the **interactive** counterpart, which does place
worklist-dispatched, ID-carrying panes into an item-ID tab.

#### Dispatcher workspace adoption and backlog cleanup (WL-0MWHD0V41007ESWR)

**Decision (producer, 2026-11-15): adopt on recovery + document backlog
cleanup.** Recovery now prefers an existing dormant `Dispatcher` workspace
instead of provisioning a fresh one, and the already-accumulated orphans are
cleared by the documented operator procedure below. Adoption stops future
growth at the source; the procedure handles the existing backlog.

**Why.** Every herdr restart invalidated the persisted Dispatcher workspace
id, so recovery provisioned a fresh `Dispatcher` workspace while the previous
one was left behind with its `WL` tab and (often) its panes. Measured live on
2026-11-15: 35 workspaces, 30 labelled `Dispatcher` (w6C–w76), almost all
2-pane husks (tab `1` dead root pane + tab `WL` done dispatch pane). The growth
was unbounded; the persisted anchor file was never the problem.

**Adoption rule (AC2).** On the recovery / fresh-provision path (persisted
workspace positively `missing`, or the persisted anchor pane dead), the
resolver reads the workspace list once and considers workspaces labelled
exactly `Dispatcher`:

1. A candidate is **dormant** only when its pane list reads cleanly and no pane
   is a live downtime dispatch pane (no `Downtime …`-labelled pane whose agent
   session is live — `done`/`exited` panes do not disqualify). A candidate
   that hosts a live `Downtime triggered …` pane is never adoptable.
2. Among dormant candidates the pick is deterministic: the **lowest workspace
   id**. "Unambiguous" cannot mean "exactly one candidate" once a backlog
   exists, so the rule is a pure function of the candidate set.
3. The adopted workspace gets a **fresh `Downtime` root tab as its live anchor
   pane** (an orphan husk's own root pane is usually dead; persisting a dead
   pane would re-trigger recovery every cycle). The husk's existing dead root
   pane and done dispatch panes are left inert — nothing is auto-closed.
4. **Fresh provisioning only when no dormant candidate exists.** An unreadable
   `workspace list`, or a candidate whose pane probe cannot be read, fails
   closed (provision nothing) rather than guessing; an excluded unverifiable
   candidate blocks fresh provisioning when it is the only remaining option.

This is **on-read validation, not a reaper** (WL-0MWH50EN4007C6YH non-goal): a
workspace is reused because the thing it points at is dead, never because it
is old, and no workspace is ever closed automatically. There is no age
threshold and no automatic workspace deletion (AC4).

**Backlog cleanup (AC3).** Close the existing orphans by hand, one at a time,
never touching a live dispatch:

1. List the workspaces and pick the `Dispatcher`-labelled ones:
   `herdr workspace list` (the records carry `workspace_id`, `label`,
   `pane_count` and `tab_count`; a healthy Dispatcher workspace has a live
   `Downtime` root tab and its per-prefix tabs).
2. Inspect a candidate before closing it:
   `herdr pane list --workspace <workspace-id>`. **Skip** the workspace if any
   pane is a `Downtime triggered …` pane whose agent session is live
   (`agent_status` not `done`/`exited`, e.g. `working`/`idle`/`unknown`) — that
   is an in-flight dispatch and closing it would kill work.
3. Close the confirmed-dormant workspace: `herdr workspace close
   <workspace-id>`. Do this one workspace at a time — never loop over a list —
   and re-check the anchor files afterwards
   (`~/.herdr/downtime/downtime-dispatch-anchor.json` and
   `~/.herdr/downtime/downtime-dispatch-tab-anchors.json`): if they pointed at
   the workspace you closed, the next dispatch self-heals by adopting another
   dormant workspace or provisioning a fresh one.
4. Repeat until only the active `Dispatcher` workspace remains.

The pre-adoption note that "duplicate `Dispatcher` workspaces are harmless"
is **superseded**: recovery no longer produces duplicates, and the surplus
backlog should be cleared with the procedure above.

### Interactive dispatch pane placement (WL-0MUYI3JAO002BTNL)

The sections above describe the **automated downtime** dispatcher. An
operator-driven **interactive** dispatch (a worklist chord resolving to an
ID-carrying command) also routes its pane into a tab labelled with the exact
work-item ID, but it is a deliberately different path: it uses the invoking
pane's **current** workspace and is **fail-open**. It is the manual
counterpart of the automated placement (parent work item
WL-0MUKZGEQ2007FECS).

|  | Automated downtime (above) | Interactive dispatch (this sub-section) |
|---|---|---|
| Trigger | idle dispatcher, `dispatchClaimedTier` | operator chord / worklist command (`onCommand`) |
| Workspace | **project** workspace resolved via `resolveProjectWorkspace` (logical-root match) | **invoking pane's current** workspace (`HERDR_WORKSPACE_ID`) |
| Channels | agent panes (`send-to-pi.sh`) | agent panes (`send-to-pi.sh`) **and** shell/command-output panes (`run-in-pane.sh`) |
| No work-item id | scheduled prompts → `Dispatcher` anchor | current-pane split (legacy behaviour, unchanged) |
| Failure | **fail-closed** — `anchor-unavailable`, no pane | **fail-open** — falls back to the current-pane split, never dropped |

Lifecycle (`packages/herdr/src/index.ts`; shared anchor helper in
`packages/herdr/src/dispatcher-anchor.placement.ts`):

1. **Workspace resolution** — `resolveInteractiveWorkspaceId(env)` reads
   `HERDR_WORKSPACE_ID` (present in the plugin pane environment); when it is
   absent/blank it derives the workspace from the invoking pane id
   `HERDR_PANE_ID` (`<workspace>:<pane>`), else returns `null` (→ fail-open).
   There is **no** `/proc`-based project resolution on this path (Q2a), and
   the pane is never placed in another project's workspace.
2. **Item-ID tab resolution** — `resolveInteractiveItemAnchor(cwd,
   workspaceId, itemId, deps?, onCreate?)` wraps the shared
   `getItemTabAnchor`, so the tab labelled exactly `<itemId>` is created on
   first use and reused thereafter under the coordination lock with the same
   double-check and CLI-shape tolerance as the automated path (the tab label
   is the key; no persistence file, no duplicate tab). `onCreate` fires only
   when this call actually provisioned the tab — the create-vs-reuse signal
   consumed by step 4. **Any** resolution/creation error returns `null`
   (fail-open).
   **Ordering (WL-0MW5JE0SZ0057K30):** on the **agent** route the anchor is
   resolved only after `prepareInteractiveAgentDispatch` has decided (via
   `resolveInteractiveItemAnchorAfterAdmission`, which is a hard no-op when the
   dispatch was refused/cancelled), so cancelling the host-budget dialog can
   never leave an empty item tab behind; the shell/command-output routes have
   no admission gate and resolve the anchor directly in their branch.
3. **Anchor forwarding** — the item-tab anchor is resolved once per dispatch
   and forwarded to both channels by the arg builders:
   `buildSendToPiArgs(..., anchor)` and `buildRunInPaneArgs(..., anchor)`
   append `--anchor <paneId>` when it is a non-empty string.
   `send-to-pi.sh` already supported `--anchor`; `run-in-pane.sh` gained it —
   with `--anchor` it runs `herdr pane split --pane <paneId> --direction right
   --no-focus --cwd <cwd>` instead of the legacy `--current`, tolerating the
   `pane_id` / `paneId` / `id` split-output variants (raw output logged on
   parse failure, mirroring `send-to-pi.sh`). `--no-focus` is preserved by
   default, so the item tab never steals focus — **except** for shortcuts
   that opt in with `focus: true` (currently `r i`, the producer interview,
   WL-0MURJ0LFH002O95I): their dispatch passes `--focus`, and
   `run-in-pane.sh` focuses the new pane's item tab (`herdr pane get <pane>`
   → `herdr tab focus <tabId>`) **before** zooming the pane. Tab focus is
   required because the pane lives in a tab other than the caller's and
   `pane zoom` alone cannot switch tabs; it is best-effort/fail-open (an
   unresolvable tab id falls back to the zoom-only behaviour).
4. **Root-pane cleanup** — when this dispatch **created** the tab, the
   placeholder root pane (herdr's initial empty pane, used only as the first
   split anchor) is closed after the split is **confirmed**: the spawning
   script writes its new pane id via `--pane-id-file`, and only then does
   `closeInteractiveTabRootPane(anchorPaneId, { cwd }, deps)` run. Cleanup is
   **fail-safe** — the anchor is closed only when liveness POSITIVELY
   confirms it is not a live tracked pi/shell pane
   (`defaultInteractiveLiveTrackedPanesResolver` → `herdr pane list`; live =
   a non-terminal pi agent or a `Shell: …` label). Unknown liveness (probe
   absent, failed, or unparseable) leaves the anchor open, so a reused tab's
   live pane is never closed. Cleanup is also **fail-open** — any error is
   swallowed and the dispatch outcome never changes. A later dispatch for the
   same item reuses the surviving pane as the split anchor.

`getItemTabAnchor` is therefore the single shared create-or-reuse mechanism
for both placements; only the workspace choice, failure semantics and
root-pane liveness source differ. The automated path checks the running
**downtime** pane ids for its cleanup liveness; the interactive path checks
the live **tracked pi/shell** panes (step 4).

**No orphaned pane on a refused dispatch (WL-0MW5JE0SZ0057K30).** Because the
item tab is provisioned only after the host-budget gate admits an agent
dispatch, a dialog **cancel** (or an over-quota refusal) leaves **no** pane:
`resolveInteractiveItemAnchorAfterAdmission(false, …)` returns before touching
`herdr tab list`/`herdr tab create`. The cancel return still calls the
fail-safe root-pane cleanup as defence in depth — a harmless no-op while no
anchor was created. Background (`open_pane: false`) dispatches never provision
a tab either: they carry no pane to place.

**Tab placement — left of the Worklog/extensions tab
(WL-0MVZ88G51004IYHW).** herdr's `tab create` always appends a new tab at the
**right end** of the workspace tab row, so a freshly provisioned interactive
item tab would otherwise appear far from the Worklog/extensions tab it
belongs beside. After a **fresh** interactive tab is created (the
create-vs-reuse `onCreate` signal), the plugin repositions it immediately to
the **left of the extensions/Worklog tab**:

- **Extensions-tab resolution** (`resolveExtensionsTab`) is deterministic and
  fail-open: it first looks for a tab hosting a pane labelled `Work Items`
  (`PLUGIN_PANE_LABEL`, read from the machine-wide `herdr pane list`, which
  is the only output carrying pane labels), then falls back to a tab labelled
  exactly `Worklog`. A single match wins; **none** or **multiple** ambiguous
  matches resolve to `null`.
- **Repositioning** uses the herdr **socket API** `tab.move`
  (`{ tab_id, insert_index }`) — herdr 0.9.5 exposes no `tab move` CLI
  subcommand — with `insert_index` = the extensions tab's index
  (`moveTabInWorkspace` → `sendHerdrSocketRequest`). The newline-delimited
  JSON-RPC Unix socket is `HERDR_SOCKET_PATH` (default
  `~/.config/herdr/herdr.sock`).
- **Fail-open at every boundary** (`applyPlacementMode`): unresolved or
  ambiguous extensions tab, an absent transport, a socket error, a JSON-RPC
  `error` payload or a timeout all leave the tab at its default right-side
  position. The dispatch is never blocked, dropped or placed in a wrong
  workspace.
- **Only fresh tabs move.** Adopted/reused tabs are never repositioned —
  their position is the operator's own arrangement.
- **The automated downtime dispatcher is unchanged** — its tabs (project
  item-ID tabs and the per-prefix `Dispatcher` workspace tabs) keep today's
  right-side placement; the `placement` mode defaults to `right` and only the
  interactive call sites (`index.ts` → `resolveInteractiveItemAnchor*`) pass
  `'left-of-extensions'`.

**Ship release tab (WL-0MW6FIZYI0003QEU).** The Ship It shortcut dispatches
`/skill:ship release`, a **global** command carrying no work-item ID, so the
item-ID anchor path would return `null` and split the current tab. On this
path only, `index.ts::onCommand` calls `interactiveTabLabel(extractedItemId,
ShipIt)` (in `index.interactive.ts`) to substitute the literal label
**`Ship`** for the missing item ID and then reuses the SAME
`resolveInteractiveItemAnchorAfterAdmission` / `getItemTabAnchor` machinery —
the `Ship` tab is created on first use and reused thereafter, and a fresh tab
is placed left of the extensions tab. The release pane is opened with
`--focus` (the ship dialog passes `focus: true`; `index.ts` also forces it on
the ship route). The freshly created `Ship` tab's placeholder root pane is
closed after the release pane spawns, using the same create-vs-reuse signal
and fail-safe liveness check as item tabs (the ship dispatch has no work-item
ID, so an explicit pane-id-capture path exists for cleanup only).

**Second Ship rejection.** The Ship Guard query
(`createProductionShipGuardQuery`) additionally resolves the invoking
workspace's `Ship` tab id (`herdr tab list --workspace <ws>`, matched by the
exact label) and passes it to `runShipGuard`. `findActiveShipPanes` treats a
**live** agent pane whose `tab_id` matches that tab as blocking, so a second
`S` → confirm while the first release is still running shows the existing
`⛔ SHIP MODE BLOCKED` notice and never opens the confirmation dialog or
spawns a second pane. A dead/exited pane or the bare placeholder root pane
does not block. Tab-id resolution is fail-open: an absent workspace, a CLI
error or an unparseable tab list yields `shipTabId: null` and the guard simply
cannot detect an active release (placement still works).


### Request priority (`X-Priority`) on dispatched panes

The llama-proxy retired its global fast/cheap operating mode. Cost and
urgency are expressed **per request** via the `X-Priority` request header
(`low` | `medium` | `high`; absent → the proxy applies its own `medium`
default, reported back in `X-Priority-Applied`). Herdr conveys the dispatched
item's priority to the launched pi session as the pane-launch environment
variable `HERDR_REQUEST_PRIORITY`; the Worklog pi extension turns it into the
header on every provider request (fail-open — unset/invalid leaves headers
untouched).

Two mapping tables (`packages/herdr/src/request-priority.ts`) are fixed by
the parent contract (WL-0MVE1NZ4J000H5NH):

| Work-item priority | Interactive | Downtime |
|---|---|---|
| `low` | `medium` | `low` |
| `medium` | `high` | `medium` |
| `high` | `high` | `high` |
| `critical` | `high` | `high` |
| absent / unknown | `high` | `medium` |

- **Downtime** — `dispatchClaimedTier` forwards the selected
  `DowntimeCandidate.priority` through `spawnAgentPane` to
  `buildDowntimeSpawnOptions`, which maps it with the downtime table and sets
  `HERDR_REQUEST_PRIORITY` beside `HERDR_RESOLVED_CWD`. Unattended work is
  therefore polite (`low` stays `low`) while `critical` work is served as
  `high`. Scheduled prompts have no work item, so they carry their own
  per-entry `priority` field instead (WL-0MVIDWJ090090J3Q AC3):
  `dispatchScheduledPrompt` forwards `prompt.priority` (normalized by
  `parseScheduledPrompt`, `resolveScheduledPromptPriority`) through the same
  `spawnAgentPane` → `buildDowntimeSpawnOptions` chain. **An absent
  `priority` defaults to `high` for scheduled prompts** — deliberately
  different from the downtime default (`medium`): the canonical daily
  maintenance routines (`/skill:test` 07:00, `/skill:standup` 08:00,
  `/skill/refactor` 09:00) must be served even during peak periods. An entry
  that should be polite declares `low`/`medium` explicitly; `critical` is
  mapped to `high` by the downtime table. An invalid value skips the whole
  entry (fail-closed, logged warning), like an invalid `time`. The
  `/skill:maintenance-routines` skill
  ([SKILL.md](../../skill/maintenance-routines/SKILL.md)) creates and
  reconciles those three entries (ids, `intervalDays`, `time` and `priority`)
  in each project's `.worklog/scheduled-prompts.json` (the versioned schedule;
  `lastTriggeredAt` run data lives in the ignored
  `.worklog/scheduled-prompts.state.json` — WL-0MYA3QORU00430W0).
- **Interactive** — the agent route resolves the dispatched item's priority
  with a bounded `wl show --json` lookup (2 s budget), maps it with the
  interactive table and passes it to `buildSendToPiArgs(...,
  requestPriority)` (`--request-priority <value>`) and to headless
  `spawnBackgroundPi` runs (direct spawn env). Resolution is fail-open: no
  id (`/prompt:`), a lookup failure or a timeout yields `high` and never
  blocks the dispatch.
- **Transport** — `send-to-pi.sh` accepts `--request-priority
  low|medium|high` and injects it into the pane process with `exec env
  HERDR_REQUEST_PRIORITY=<value> bash run-pi-agent.sh …` (a `pane run`
  environment set on the script itself does not reach pi). Nothing is
  forwarded when the flag is absent, so the proxy's `medium` default applies.
  Shell-command panes (`run-in-pane.sh`) intentionally carry no priority:
  they do not schedule agent work.
- **Audit Phase 2 is always serial** (`AUDIT_PHASE2_PARALLELISM=1`); the
  former mode-aware `'2'` selection and its `DowntimeSpawnConfig`
  (`mode`/`slotBudget`/`freeSlots`/`concurrentDispatchCap`) plumbing are
  gone. Free-slot dispatch gating is unchanged.

### Per-turn local preference and route log (WL-0MVLJTV03000KIQZ, parent WL-0MVIKRFP0005JDL8 AC4, slice C4)

**Problem.** A dispatched pane's turns were previously sent with no locality
claim: when the local slot was contended the proxy silently waited (up to
120 s) and only then fell back, so a turn could look stuck with no evidence of
which route it took. The reservation handshake (C2) claims capacity for a
pane's *first* request; this slice records the *per-turn* decision for every
request the pane makes.

**Wire contract** (pinned by C1, shared with the proxy change
`LP-0MVIKPCSG002B0NL`):

| Direction | Header | Meaning |
|---|---|---|
| request | `X-Local-Preference: local-preferred` | Work the operator marks local-first: the prompt stays local while it fits and is deferred with a retryable 429 (`Retry-After`) when the local slot is contended, instead of being silently sent remote |
| request | `X-Local-Preference: remote-ok` | Background work: may go remote without queuing local capacity |
| response | `X-Local-Route` | Route the proxy took (e.g. `local`, `remote:<provider>`) |
| response | `X-Local-Fallback-Reason` | Why the request left the local route |

**Policy knob.** `downtimeLocalPreference` (herdr setting, clamped to the two
values, default `local-preferred` since WL-0MXNWTM1O000V03P — it was `remote-ok`
after WL-0MVNUHWH500196K1; `remote-ok` is now the explicit per-deployment
opt-out) is read live on every tick and threaded
through `DowntimeWorkerConfig.config()` → both dispatch paths →
`dispatchClaimedTier` → `spawnAgentPane` → `buildDowntimePaneArgs` /
`buildDowntimeSpawnOptions`:

- **Downtime backlog panes** carry the resolved value (see the priority rule
  below); with no persisted key a `medium`/`high`/`critical` item and a
  `low`-priority item both resolve `local-preferred` — the deployment default.
  Persist `remote-ok` to let unattended backlog go remote instead.
- **Scheduled-prompt panes** and **headless background dispatches**
  (`spawnBackgroundPi`) default to `remote-ok`: unattended work never queues
  local capacity the operator may need. They also *inherit the knob when it
  is explicit* — `index.ts` forwards `downtimeLocalPreference` only when the
  operator persisted it, so an explicit `local-preferred` deployment also makes
  scheduled work local-preferred while an unconfigured deployment leaves the
  scheduled pane on the `BACKGROUND_LOCAL_PREFERENCE` (`remote-ok`) fallback.
- **Interactive panes** carry no preference unless the operator exports
  `HERDR_LOCAL_PREFERENCE` — requests stay byte-identical to today.

> **This deployment's decision (WL-0MX5MQQ9P00220TS).** The host settings file
> `~/.config/herdr/worklog-plugin.json` persists
> `"downtimeLocalPreference": "local-preferred"`. When that decision was taken
> the shipped default was still `remote-ok` and the priority rule above was
> unchanged in code; WL-0MXNWTM1O000V03P has since flipped the shipped default
> to `local-preferred`, so an unconfigured deployment now resolves the same
> value (with `localPreferenceReason: default`/`priority-low` instead of
> `operator-setting`). The persisted key remains valid and hot-read every tick
> — no restart. The reason:
> unattended downtime backlog should use this box's local capacity
> deliberately rather than occupy remote capacity by default. Two consequences
> are accepted with the choice. First, a contended local slot now **defers**
> the pane's turns (a retryable 429 + `Retry-After`) instead of silently going
> remote, so dispatch can stall behind interactive work — revert the key to
> `remote-ok` (or remove it) if deferrals dominate. Second, an explicit setting
> bypasses the priority rule, so **every** dispatch on this host now resolves
> `local-preferred` and its marker records
> `localPreferenceReason: operator-setting` (never `priority-low`/`default`).

> **Per-turn deferral closes the second consequence
> (WL-0MX6O1BP6005LK8K).** The launch reservation is TTL-bound and
> **single-use**: it covers only the pane's FIRST provider request, so turns
> 2..N arrive unreserved and are judged by the proxy's admission guard. With
> the `local-preferred` opt-in that gap was visible — measured 2026-12-02,
> 38 refusals in 7.5 h, every one from a `herdr-*` dispatch pane and none from
> `remote-ok` interactive traffic — and it is not a dispatch failure: the
> dispatcher gated on `evaluateIdle` and reserved before launching each of
> those panes; they were refused minutes later, mid-session. The Worklog pi
> extension now asks `POST /llama/local/reserve` with `dry_run: true` before
> each request from a `local-preferred` pane and waits `retry_after_s` and
> re-asks (bounded by `HERDR_LOCAL_ADMISSION_MAX_WAIT_S`, default 300 s), so
> contention **defers** the turn instead of failing it. Do not read
> `live_local_leases` as a capacity signal — it is a reporting leak tracked as
> LP-0MX6NKOX0009YKU8 and admission never consults it; `available_slots`,
> `total_slots`, `capacity_hint` and `GET /llama/local/audit/availability`
> are the supported signals.

Downtime-spawned panes take both pane-launch knobs (`HERDR_LOCAL_PREFERENCE`,
`PI_LOCAL_RESERVATION_TICKET`) from the **resolved dispatch decision only**:
`buildDowntimeSpawnOptions` strips them from the inherited environment before
re-adding an explicit value (WL-0MVP643Q4007BZJ8). A worker that itself runs
inside a `local-preferred` pane therefore cannot leak its own preference into
every child — that would bypass the priority rule and violate the fail-open
contract that an absent value omits the env var.

**Priority rule and precedence (WL-0MVNUIW77000VYAX).** The preference is
resolved **once** at the dispatch boundary (`dispatchClaimedTier`, from the
already-resolved candidate priority), so every dispatch path — coordination
offer, registered-root sweep, own-backlog fallback, audit-batch continuation,
critical-first/normal scan and the legacy tier chain — inherits the same
decision. Precedence,
highest first:

1. **Explicit operator setting wins.** When `downtimeLocalPreference` is
   *persisted* with a valid value (`local-preferred` or `remote-ok`), that value
   is forwarded for every pane regardless of priority. Remove the key to opt
   into the priority rule.
2. **Priority rule.** With no persisted key, a `low`-priority candidate is
   dispatched `local-preferred` (cheap work absorbs contention on the local slot
   instead of consuming remote capacity); `medium`, `high`, `critical` and an
   absent/unknown priority resolve to the deployment default
   `DOWNTIME_LOCAL_PREFERENCE` (`local-preferred`).
3. **Deployment default.** `local-preferred` (WL-0MXNWTM1O000V03P), also used
   when no priority exists (a scheduled prompt has no work item — but the
   scheduled path resolves against `BACKGROUND_LOCAL_PREFERENCE` `remote-ok`
   when no explicit setting is persisted).

Explicitness is a **derived, never-persisted** signal: `loadSettings` reports
`downtimeLocalPreferenceExplicit` `true` only when the settings file holds a
valid two-value preference (an absent key, a missing file and out-of-alphabet
values are not explicit). The persisted alphabet is
`local-preferred | remote-ok`, the setting's default is `local-preferred`, and
the `X-Local-Preference` wire contract emits the same two values — the rule
only chooses between them.

> **`local-only` removed (WL-0MVSI1RX2005O9NE).** The retired value is not a
> deprecated alias: it is rejected on every input surface. A settings file
> still holding `local-only` loads as the clamped default
> (`downtimeLocalPreference: 'local-preferred'`) with
> `downtimeLocalPreferenceExplicit: false` (the dispatch rule applies again)
> and a save round-trip drops the key; `send-to-pi.sh` warns and drops
> `--local-preference local-only` while still exiting successfully (fail-open).
> Migration: rewrite the setting to `local-preferred`.

**Marker evidence.** The success marker in
`.worklog/downtime-dispatches.log` records the resolved `localPreference` and a
machine-readable `localPreferenceReason`:

| reason | meaning |
|---|---|
| `operator-setting` | a persisted `downtimeLocalPreference` decided the value |
| `priority-low` | the low-priority rule chose `local-preferred` |
| `default` | the deployment default was kept (non-low or absent priority) |

Scheduled-prompt markers record the same two fields (`default`, or
`operator-setting` when the operator persisted the knob). Legacy callers that
pass a preference without the new dispatch mode add no marker fields, and
marker readers ignore unknown/absent fields, so existing logs stay valid. The
route log's `preference` field therefore shows `local-preferred` for a low-priority
dispatch and the deployment default for a high-priority one.

> **Default flips.** The C4-AC1 downtime default of `local-only`
> (WL-0MVLJTV03000KIQZ) was superseded by `remote-ok` (WL-0MVNUHWH500196K1),
> and `remote-ok` is in turn superseded by `local-preferred`
> (WL-0MXNWTM1O000V03P). Contended downtime work now defers (a retryable 429 +
> `Retry-After`) rather than silently leaving the box for a remote (possibly
> metered) provider; persist `remote-ok` where deferral is unwanted.
> Background/scheduled work keeps its `remote-ok` fallback: `index.ts` forwards
> the knob only when the operator persisted it, so the backlog default flip
> does not drag scheduled panes onto `local-preferred`. The route log makes the
> actual route visible either way.

**Transport.** `send-to-pi.sh --local-preference <local-preferred|remote-ok>`
injects the value into the pane process (`exec env
HERDR_LOCAL_PREFERENCE=<value> bash run-pi-agent.sh …`); anything else —
including the removed `local-only` — is ignored with a warning and the launch
proceeds unchanged (fail-open). An absent flag omits the env var entirely.

**Header injection + route capture.** The Worklog pi extension
(`packages/tui/extensions/local-preference/`, loaded through the extension
package's `pi.extensions` list) reads `HERDR_LOCAL_PREFERENCE` on every
provider request (never cached) and sets `X-Local-Preference` via
`before_provider_headers`. On `after_provider_response` it parses
`X-Local-Route` / `X-Local-Fallback-Reason` and appends one JSONL line per
response to `<cwd>/.worklog/local-route.log` (bounded rolling log, capped at
`2000` entries, atomic temp+rename write): `{ at, sessionId, preference,
route, fallbackReason, model, ticket? }`.

**Dispatch correlation (AC4).** Each line carries the pi session id (the same
`herdr-<ts>-<pid>-<rand>` id `run-pi-agent.sh` passes as `--session-id`) and,
when one was forwarded, the reservation ticket (`PI_LOCAL_RESERVATION_TICKET`).
The dispatch marker in `.worklog/downtime-dispatches.log` records
`reservationTicketId` / `reservationGrantedAt`, so an operator can join the
decision to the turns it produced. No secrets/PII are recorded.

**Fail-open (AC3).** No knob → no header and no log; an older proxy with no
route headers → no entry; a capture/write failure (unwritable log, stale ctx,
malformed headers) never throws into the turn. There is no new polling loop —
logging is per response.

**Observing a deferral (operator reproduction, WL-0MVSNHCSM004JYEY).** A
*deferred* pane and a *stalled* pane both look idle, so confirm the former from
the proxy's deferral records rather than the pane's appearance. Two proxy gates
produce the same client-visible refusal class, `429 "Local admission refused"`:

- the **dispatch/lease gate** — `local_dispatch_denied … owner=<session>` while
  another session holds the slot. The request queues for up to 60 s and then
  `contention_queue_fallback_after_queue … queued_duration=… preference=…
  reason=local_lease_active` plus
  `local_preference_resolved … outcome=deferred reason=local_lease_active`;
- the **prefill-ETA admission guard** —
  `local_admission_guard decision=reject … projected_wait_s=… budget_s=…`
  (`eta_prefill_s` / `eta_occupancy_s` are its inputs), or the pre-coalesced
  `local_only_refused … verdict=deferrable`. This one is calibration-gated:
  while `prefill_eta_calibrated: false` (`insufficient_samples`, below the
  proxy's `MIN_CALIBRATION_SAMPLES: 5`) the guard admits rather than defers, so
  a young proxy shows no ETA deferrals.

A direct request that meets the lease gate **without** queueing gets
`503 no_slots_available` (`local_lease_active`) instead; the queued path is
what surfaces the `429` class to the pane. To reproduce a deferral:

1. **Send a prompt that only the local route can serve**, sized to fit the
   local token budget but large enough to be a real prefill (≈ 18 k tokens on
   the reference pool), and keep other local traffic running so the slot is
   contended — a dispatched audit pane or a concurrent local generation is
   enough. Prefills are serialised by default
   (`local_max_concurrent_prefills: 1`).
2. **Read the proxy.** `GET /llama/local/status` carries the inputs
   (`prefill_eta_seconds`, `queue_eta_seconds`, `prefill_budget_seconds`,
   `prefill_gate_waiters`, `prefill_eta_calibrated`, `slots[].owner_session_id`).
   The proxy log path is deployment-specific — do not assume
   `/var/log/llama-proxy/proxy.log`; the `llama-proxy` exposes
   `GET /logs/tail?lines=N` (SSE, `data: {"initial": …}`, optionally
   `&session=<pi-session-id>`).
3. **Read the pane.** Every refused attempt prints
   `Error: 429 "Local admission refused"` followed by
   `Retry attempt N (backoff <d>s — server-requested)`; it must **never** print
   `Non-retryable error: 429 "Local admission refused"`. The hinted delay is
   honoured (upward jitter ≤ 25 %, ceiling 6 h), so consecutive attempts are
   spaced by the advertised wait. The admitted turn then logs
   `local_preference_resolved … outcome=local` and
   `Stream finished: … provider=local model=<local model>`, and writes a
   `<cwd>/.worklog/local-route.log` line carrying
   `"preference":"local-preferred"` and `"route":"local"` with no
   `fallbackReason`.

A refused attempt **does** write a route-log line — `after_provider_response`
fires for every HTTP response, including 4xx/5xx — **when the response carries**
`X-Local-Route` / `X-Local-Fallback-Reason`. The proxy emits `X-Local-Route:
refused` (with `X-Local-Fallback-Reason` such as
`prefill_eta_exceeds_deadline`) on a 429 refusal, so the hook parses the
headers and appends a `route:"refused"` line to the log. The observed 2026-12-02
capture confirms this, recording
`{"route":"refused","fallbackReason":"prefill_eta_exceeds_deadline"}`.
A refused line **is not part of the local/remote split**: `isLocalRoute` and
`isRemoteRoute` both ignore `route:"refused"`, so it does not affect the
computed split.

> **Headless is not exempt.** The route log is written from the extension's
> `after_provider_response` hook in whichever pi mode is running: a headless
> `pi -p` turn whose provider response is admitted writes exactly the same line
> as an interactive pane (verified 2026-10-31 with a mock provider in text
> mode, in `--mode json` — the `spawnBackgroundPi` shape — and with a
> `.worklog/worktrees/…` session cwd; WL-0MVTN5M3E007DU9Z). Two absences are
> expected and must **not** be read as a headless limitation: a run whose
> responses carry no route headers writes no line (the hook writes only when
> `X-Local-Route` or `X-Local-Fallback-Reason` is present — pi reports empty
> headers for some providers/transports), and a run terminated during its
> deferral wait writes none for the abandoned turn. When a dispatched
> (headless) turn shows no line, check its session JSONL: a last message with
> `stopReason: "error"` / `429` means the turn never completed, rather than
> the route log having failed to record an admitted turn.

**Tests.** `packages/tui/extensions/local-preference/local-preference.test.ts`
(pure module and hooks: both values, the unset case, absent/malformed headers,
bounded log, session/ticket correlation, never-throw);
`packages/herdr/src/local-preference.test.ts` (defaults + clamp);
`packages/herdr/src/downtime-worker.reserve.test.ts` (pane args/env
forwarding and the dispatch → spawn thread);
`tests/herdr/send-to-pi.test.ts` (`--local-preference` passthrough and
fail-open) and `tests/herdr/settings.test.ts` (setting default + clamp).

### No-candidate cooldown & the empty offer file

The no-candidate cooldown (WL-0MSI7DQL10016QYX) pauses the worker entirely
(no poll, no idle tracking, no dispatch) for `downtimeNoCandidateCooldownMs`
(default 60 min) after a genuinely empty backlog, resetting the idle
tracker so a fresh full idle period is required after the pause. A
`no-candidate` outcome means the **whole ranked backlog** held nothing
dispatchable: the dispatcher walks every ranked work item beyond the initial
`browseItemCount` window (see *Whole-backlog dispatch window* above), so this
reason now implies a genuinely empty-or-fully-gated backlog rather than a
narrow view (WL-0MW9XS0XR007K1TH supersedes WL-0MUNS8X97007C9H9's
sprint-view-only reading). In
coordination mode (WL-0MTEZ4XZJ006Y9U7) the shared runtime file
(`.worklog/downtime-coordination.json`) is an **offer list, not the
backlog**: the leader removes each entry after dispatching (see step 4
above), so an empty file right after a dispatch is a *transient gap* while
the worklog still holds dispatchable work. Its top-level `leader` block
(WL-0MW1VINII003IL7R) is a separate, non-offer record — "no peer offer" and
"the leader block names a leader" are independent facts, and nothing here
reads the block as work. Therefore:

- **Probe before pause:** a coordination-mode `no-candidate` outcome probes
  the worklog (`computeMostImportantItem`) before any cooldown. A
  genuinely empty backlog pauses exactly as in legacy mode; a probe that
  finds a candidate does NOT pause — the next check-in re-offers the work;
  a probe CLI error is a three-strike event (fail-closed — a broken
  lookup can never masquerade as an empty backlog, `deps.recordError` is
  called before any pause).
- **Peer offer suppresses the pause (WL-0MVP7QHUB003ZA2A AC2).** The probe
  answers only "is the **leader's own** root empty?". A peer entry in the
  offer list with a non-empty `workItemId` means the backlog is not empty —
  it is somebody else's root — so the pause must not arm: the pause is a full
  stop that does not poll the offer list at all, and arming it would starve
  that offer for up to the whole cooldown (the live 2026-10-26 incident: an
  idle leader paused for 60 min while ContextHub's offer sat undispatched).
  The arming check (`hasPeerOffer`, `coordination.ts`) is a cheap in-memory
  scan of the coordination entries **already read for that dispatch** — never
  a second worklog CLI probe. It is deliberately conservative/fail-open (a
  stale peer entry only costs an idle tick); an instance's own entry never
  counts, and neither does an entry with an empty `workItemId`.
- **Liveness-aware peer predicate (WL-0MVR8GDJ3008WY3Y AC7).** `hasPeerOffer`
  rejects entries whose `lastUpdated` is older than
  `DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS` (24 h) — a crashed instance whose
  entry lingers can no longer masquerade as a live peer. The rationale is
  deliberately conservative: treating a stale entry as an **absent** peer
  makes the leader *more* willing to sweep/arm the cooldown probe, never less,
  so the worst case is one extra idle tick polling the offer list — never a
  starved offer. Both orchestrator call sites (the tick-time pause-cancel and
  the dispatch-time pause-arm) pass an explicit `nowMs`, and the default
  window applies to callers that omit the options object. Entry expiry remains
  a deliberate no-op (`pruneStaleEntries` still returns 0 and never mutates
  the file, WL-0MTMPIQBE001J41P); liveness lives only in the read predicate.
  The cooldown
  duration (`downtimeNoCandidateCooldownMs`, 60 min) is unchanged and still
  arms when there is genuinely nothing anywhere. The empty-leader step-down
  still fires on that cycle (see *Own-backlog fallback & leadership hand-off*
  above) — the peer offer then dispatches after the hand-off instead of being
  starved.
- **Check-in is never suppressed:** the cooldown gate runs AFTER the
  leader-election/check-in block, so the coordination check-in
  (the only re-offer mechanism) still lands during a pause and the leader
  lease keeps refreshing (self-healing `refreshLease()` renews an
  owned-but-expired lease — the zombie can never lose its renewal path).
  A successful re-offer
  (`checkIn.updated && offered !== null`) cancels the pause immediately.
- **Coordination check-in cancels, peer presence cancels
  (WL-0MVP7QHUB003ZA2A AC3):** the same check-in tick also cancels an armed
  pause when the offer list holds a **peer** entry with a non-empty
  `workItemId` (`hasPeerOffer`). An offer that appears *during* a pause is
  therefore dispatchable on that very tick instead of waiting out the full
  cooldown — the pause is cleared before the cooldown gate below reads it.
  Fail-safe: an unreadable/corrupt coordination file resolves to an empty
  entry list, so no peer is detected and the pause is left exactly as it is
  today.
- **Cooldown-exit renewal + re-derivation:** the first tick after the pause
  expires re-runs the leader block (self-heal refresh + per-tick leadership
  re-derivation) BEFORE reaching the cooldown gate, so every dispatch
  decision on the resume path uses lease-fresh leadership — even when the
  tick loop stalled mid-pause, the resume tick can never double-dispatch a
  foreign instance's coordination entry (zombie regression).
- **Bound achieved:** dispatch occurs at least once per `min(noCandidateCooldownMs,
  2 × checkInIntervalMs)` (60 min) whenever the worklog holds dispatchable
  work — never once per full cooldown.

### Host-wide dispatch budget — gate table, defaults and scope
### (F6 WL-0MVXY10QH0020V7S, parent WL-0MVXWQFGV000D2AB)

This section is the consolidated reference for the machine-scoped dispatch
budget that F1–F5 built. The per-feature contracts stay with their feature
sections below (*Host-wide audit admission*, *Interactive over-quota
confirmation*, *Unified budget observability*); this one records the gate
table, the fail-direction rationale, the default figures and what v1
deliberately does not cover.

**Any dispatch kind can be capped (WL-0MW50EHZ6007QBPB).** The budget is
**kind-general**, not implement/audit-specific: `budget.json` accepts a cap for
every `DowntimeSkillKind` (`implement`, `audit`, `plan`, `intake`,
`risk-effort`) and one generic admission path enforces it. Two rules carry the
generalisation:

- **Absent = unlimited.** A kind the operator has not configured is never
  refused on budget grounds, is never counted against any cap and is not
  recorded in the ledger (no reserve/release bookkeeping). No default cap is
  invented for it.
- **Audit-only over-hold.** Only `audit` keeps the marker-era over-hold
  counting rule (fresh ledger entries with **no** live-pane requirement, held
  from reservation until a release point or the 2 h stale window). Every other
  kind — including `implement` — counts only fresh entries whose pane is in the
  machine-wide live pane list (`liveCount`), so its slot frees as soon as the
  pane leaves the live list.
- **Remote-model sessions do not consume local capacity
  (WL-0MY7IEXX50099YJB).** A live dispatch session of **any** capped kind whose
  route log shows a **currently remote** route (`.worklog/local-route.log`: the
  tail of its classifiable responses — `local` or `remote:<provider>` via
  `isRemoteRoute`; `refused` and route-less deferred attempts ignored — ends in
  at least 2 consecutive remote responses, the hysteresis that stops a single
  transient fallback releasing the slot) stops counting toward its kind's cap
  on every counting surface: admission (`admitHostDispatch`), the interactive
  over-quota gate and the worklist/status header counter
  (`readHostBudgetStatus`). A session whose latest classifiable response is
  `local` counts as active, even after earlier remote responses (a remote
  fallback at 07:59 followed by a local response at 10:32 counts as local); the
  classification is re-derived from the route log on every read, so returning
  to `local` re-counts on the next read. The marker file
  `~/.herdr/downtime/dispatch-budget-remote-sessions.json` records the current
  remote sessions for diagnostics and as a candidate index when pane liveness
  is unknown; it is re-validated against the route log on every read and is
  never authoritative on its own (pruned on pane close / normal release paths).
  Fail-open at every boundary: no classifiable response, an unreadable route
  log, a corrupt/unreadable marker file or an unknown pane list keeps the
  session counted, and uncapped kinds stay uncapped. Only the local ledger/pane
  count excludes remote sessions — the audit admission proxy verdict is
  unchanged.

Refusal tokens are unified as `host-budget-<kind>` for every capped kind (the
retired compat token is gone). The retired `active-audit`
marker readers are deleted, not kept behind a compat shim: the ledger (and,
for audit admission, the proxy) is the only authority.

**Why machine-scoped.** The budget is one record per **host**, not per herdr
instance and not per project: `~/.herdr/downtime/dispatch-budget.json` (or
`HERDR_COORDINATION_DIR`). One elected leader already dispatches for every
root, so a machine file is both cheap and authoritative — and adding
instances or projects can never multiply the recorded in-flight work. A
per-instance `settings.json` key (the shape `downtimeRequiredFreeSlots` has)
was rejected deliberately: a "host" cap that each instance stores itself
drifts by construction, which is exactly why the existing free-slot setting
cannot express this ask. See *Configuration* in F1's module contract
(`host-dispatch-budget.ts`) and the machine-dir file table under *Files &
runtime artifacts*.

**Gate table (every capped kind, one reader).** Admission is consulted exactly
once per dispatch, in the claim→marker→spawn choke point, so both dispatcher
paths (`dispatchDowntimeWork` and `dispatchFromCoordination`) and every kind
share the same decision. All budget refusals are **neutral skips** — never a
CLI error strike, never `no-candidate`, so the no-candidate cooldown is not
entered and the next idle tick re-checks (as with `audit-budget-saturated`).

| Kind | Condition (evaluated at admission) | Decision | Decision-log reason | Header token |
|---|---|---|---|---|
| any kind absent from `budget.json` | — (uncapped) | admit, no reservation and no ledger entry | — | — |
| any capped kind except `audit` (`implement`, `plan`, `intake`, `risk-effort`) | entries whose pane is in the live pane list **<** the kind's cap (a confirmed dispatch with a live pane counts regardless of heartbeat age — pane-derived freshness, WL-0MW9VQ08W000SN63) | admit + reserve | — | — |
| any capped kind except `audit` | pane list UNKNOWN (failed/unparseable `hostBudgetLivePanes` read, WL-0MW9VQX5T001GCUP) | count fresh entries by the **freshness rule** (no pane requirement) — never reaps, never deletes, still decides (fail-open: a broken herdr read does not refuse a tick on its own) | — | — |
| any capped kind except `audit` | at/over the kind's cap (including a `0` kill switch) | skip that candidate and keep scanning — no claim, no pane | `host-budget-<kind>` | `budget-<kind>` |
| any capped kind | a live dispatch session is **currently remote** (the tail of its classifiable route-log responses is ≥2 consecutive `remote:<provider>` responses via `isRemoteRoute`; `refused`/deferred route-less lines ignored; a latest `local` response counts active, even after earlier remote fallbacks) | the session is excluded from the kind's count on admission, the interactive gate and the header counter (its slot is free; the remote pane is untouched); classification is re-derived per read and fail-open on an unknown/missing route, unreadable route log or corrupt marker file | — | counter drops by one |
| implement / audit (relief, WL-0MWTAD9NV000IVK5) | at least one pane of that kind is **model-blocked** (an active `model-cooldowns.json` entry matched by `paneId`/`sessionId`) and `downtimeBudgetReliefEnabled` is on (default) | the kind's cap is **doubled** (`min(2 × cap, 2 × cap)`); admission compares the **total live** count (blocked panes included) with the effective cap — admits below it, refuses at/above it with the normal `host-budget-<kind>` token; an unreadable cooldown file grants no relief (fail closed) | `budget-relief` evidence (`budgetRelief`) rides the decision entry; a refusal above the effective cap keeps `host-budget-<kind>` | worklist counter shows `n/effectiveCap (budget-relief)` |
| audit | proxy availability read `available: true` | admit + reserve (the local entry is observability only) | — | — |
| audit | proxy availability read `available: false` | skip that audit candidate and keep scanning (neutral) | `audit-budget-saturated` | `budget-audit` |
| audit | proxy read not `ok` — `endpoint-absent` / `unreachable` / `unparsable`, or the seam is absent | **fail closed** — skip that audit candidate and keep scanning, recording the failing exchange as `detail` | `audit-budget-unknown` | `budget-unknown` |
| audit (one-release legacy path, `HERDR_AUDIT_LOCAL_BUDGET=1`) | fresh entries (no live-pane requirement) **<** `maxAudit` / `audit` cap | admit + reserve (pre-proxy behaviour) | `audit-budget-legacy` (warning entry, once per tick) | — |
| audit (legacy path) | at cap at ANY `audit` cap (including the `1` default and `0`) | skip that candidate and keep scanning | `host-budget-audit` | `budget-audit` |
| audit (either path) | the proxy verdict and the local (observability-only) ledger disagree about capacity | decision unchanged — the proxy wins; ONE evidence entry with both sides' figures | `audit-budget-divergence` | — |
| audit (lease renewal) | a live audit's proxy lease was renewed this pass | decision unchanged (evidence only) | `audit-lease-renewed` (kept an already-held lease alive — `itemId`, `paneId`, `nextDueAt`, `renewCount`) | — |
| audit (lease renewal) | a renew attempt failed (any failure arm) | decision unchanged; the audit keeps running | `audit-lease-renew-failed` (a renew attempt failed — `itemId`, `paneId`, `detail`: `unreachable` / `timeout` / `http-<status>` / `bad-body`) | — |
| audit (lease renewal) | one audit episode exceeded its renewal bound | no release — keeps renewing; escalation evidence once per episode | `audit-lease-renewal-bounded` (exceeded its renewal bound — `itemId`, `paneId`, `renewCount`, `renewBound`) | — |
| audit (lease renewal) | a renew answered `404` | next pass re-acquires the same item-derived session (proxy arbitrates); the lease is not released | `audit-lease-lapse-observed` (the lease is lost — `itemId`, `paneId`, `observedAt`) | — |
| audit (proxy path, confirmed leak past the grace window) | the proxy keeps serving a lease the local ledger shows finished after the `DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS` window | decision unchanged — refuse; ONE bounded self-heal releases the SAME still-served stale lease via the shared `DELETE` verb (or escalates, fail closed) | `audit-budget-leak-healed` / `audit-budget-leak-escalated` (once per episode) | — |
| any capped kind | ledger exists but cannot be read as a valid document (corrupt/unreadable bytes) | **fail closed** — skip that candidate and keep scanning; the ledger stays **byte-identical**, because an admission read never repairs it (WL-0MWFJD8ZO000J1R8; recovery is the explicit operator repair below) | `host-budget-corrupt` | `budget-unknown` |
| any capped kind | the reservation lock or an I/O read fails — the ledger's state is unknown rather than corrupt | **fail closed** — skip that candidate and keep scanning | `host-budget-unknown` | `budget-unknown` |
| audit (proxy path) | local ledger unreadable | **no effect on admission** — the proxy is authoritative, the local entry is observability only; the local ledger is never read to refuse an audit | — | — |
| any kind | coordination dir unresolvable | admit — no ledger, no new failure mode; the audit tier still consults the proxy (degrades exactly as before the budget existed) | — | — |

Beneath the table, existing capacity gates remain the inner limiter: free-slot
minimums, the local reservation/prefill pacing, contention and the host-CPU
gate all still apply, in their existing order.

**Release identity (WL-0MWFJD5T4003OM91).** An entry is keyed by
`(itemId, kind)` and released only by **full identity**: `itemId` + `kind` plus
either the `attemptId` that `reserve` minted (returned by admission as
`attemptId`) or the confirmed `paneId`. `release` removes at most that one
entry and reports:

| Request | Result | Why |
|---|---|---|
| identity matches the stored entry | `removed: true` | the caller owns it |
| the item's entry exists but belongs to another attempt/kind/pane | `removed: false, refused: true, reason: 'identity-mismatch'` | another dispatch still holds the slot |
| neither `attemptId` nor `paneId` supplied | `removed: false, refused: true, reason: 'incomplete-identity'` | the item-id-keyed primitive that deleted live entries is gone |
| nothing stored for that item (and kind) | `removed: false, refused: false` | idempotent no-op, every release path may call it unconditionally |

The four claim-pipeline aborts (`admission-refused`, `marker-write-failed`,
`spawn-failed`, `anchor-unavailable`) and the pane-close paths
(`recordPaneClose`, the pane-close reaper) all pass that identity; the
`reason` and `actor` land in the ledger's audit trail, so a deletion names the
operation that performed it. Every `kind` shares the same release point, so an
implement abort can never remove an audit entry for the same item, and closing
an item's finished `intake`/`plan`/`audit` pane can never remove its running
`implement` entry.

**A damaged ledger is never repaired by a read (WL-0MWFJD8ZO000J1R8).** An
admission read (implement tier or the audit pre-check) never rewrites
`dispatch-budget.json`. When the ledger exists but cannot be trusted the tick
fails closed with **`host-budget-corrupt`**, the ledger stays **byte-identical**
and the reason lands in the decision log, so the operator can act instead of
silently losing slots. The previous behaviour — rewriting the whole document
from the live pane list — reconstructed entries only from panes whose title
started with `Downtime`, dropping herdr's `⚠️`/`🚫`-decorated panes and
`Manually triggered` panes (6 of the 10 running implements on 2026-11-13).

Repair is an **explicit operator action**:

```bash
node packages/herdr/dist/pane-close-cli.js --repair-budget-ledger
```

It decodes every dispatcher label form — `Downtime triggered …`,
`Downtime <kind> …` and `Manually triggered …`, with leading emoji/status
decoration and whitespace stripped first — and derives the tier from the token
after the prefix. An unrecognised tier is counted against `implement`
(over-counting refuses a dispatch; under-counting would admit work the operator
capped). It then:

| Situation | Behaviour |
|---|---|
| every live dispatcher pane yields a work-item id | rewrites the ledger from the live panes and prints `{ repaired: true, count, entries, accountedPaneIds }` |
| a live dispatcher pane has no work-item id in its label | **refuses** (`repaired: false, reason: "incomplete"`), prints the blocking panes with their per-pane decode, and leaves the ledger untouched |
| the pane list cannot be read or parsed | refuses — an unknown pane list must never be repaired as empty |

A plan/intake/risk-effort/prompt pane is not dispatch evidence and is ignored
by both the plan and the refusal check.

#### The ledger's audit trail (WL-0MWFJDGXQ001OXP8)

The ledger keeps current state only, so "the in-flight count is wrong" used to
be undiagnosable: nothing recorded *which* operation removed an entry, for
which item or pane, or why. Every mutation now writes one JSONL line to
`~/.herdr/downtime/dispatch-budget.log` (`host-dispatch-budget.audit.ts`):

```json
{"at":"2026-11-13T19:40:02.114Z","op":"release","kind":"implement",
 "itemId":"AH-0MW0KSCU20096B02","paneId":"w50:p64",
 "instanceId":"herdr:2711","reason":"anchor-unavailable",
 "actor":"herdr:2711","liveBefore":5,"liveAfter":4}
```

- `op` — `reserve` | `confirm` | `release` | `reap` | `sweep` | `repair`.
  `reap`/`sweep` emit **one line per removed entry**, so each deletion is
  attributable (the RCA question). `repair` is one line with `kind: "all"`
  and `itemId: ""`.
- `reason` — the abort path that caused it (`anchor-unavailable`,
  `admission-refused`, `marker-write-failed`, `spawn-failed`, `pane-close`) or
  the operation default (`reap-stale`, `sweep-closed-pane`,
  `dispatch-reserve`, `dispatch-confirm`, `dispatch-release`,
  `repair-from-live-panes`).
- `actor` — who performed the mutation (`herdr:<pid>` by default).
- `liveBefore` / `liveAfter` — entries of that `kind` before and after the
  mutation; `-1` means unknowable (a repair over unreadable bytes).

**Timestamps are wall-clock only (WL-0MXPECNEM001ZNG8).** `at` is written
from a plausibility-checked clock: an explicit `now` is honoured only when it
is a plausible wall-clock epoch-ms value, otherwise `Date.now()` is used, and
when no plausible wall clock exists at all the line is dropped (the trail is
fail-open, a row with a fictional timestamp is worse than no row). A
non-wall-clock `now` (zero, negative, NaN, or a small monotonic/faked figure
such as `10_000_000` ms) can therefore never emit an epoch-1970 row.

*Historical artefacts:* `~/.herdr/downtime/dispatch-budget.log` (and its
rotated `.1`…`.3` siblings) contains `sweep` rows dated
`1970-01-01T02:46:40.000Z` (= 10 000 000 ms) and
`1970-01-01T00:16:40.000Z` (= 1 000 000 ms) with `reason: "reconcile-sweep"`.
They are pre-fix history, not live rows: vitest fake-timer harnesses
(`vi.setSystemTime(10_000_000)` / `1_000_000`) drove a worker tick whose
reconcile pass resolved the real machine ledger (the harness placeholder cwd
`/repo` is not tmp) and the audit writer faithfully serialised the faked
clock. The reconcile pass now targets the worker's own `coordinationDir` (and
never resolves a non-existent legacy placeholder cwd to the machine ledger),
and the audit writer refuses implausible clocks. The old rows are **not**
rewritten in place — they are retained as documented pre-fix artefacts;
discard any such row when reading the trail as evidence about wall-clock
timing.

Retention reuses the coordination-log policy (500 lines per file, 3 numbered
siblings ⇒ 1 501–2 000 retained lines) through the shared rolling-write plan in
`downtime-log-storage.ts`, so the trail cannot grow without bound. The write is
**fail-open**: a read-only, full or malformed trail never throws, never blocks a
dispatch and never changes an admission decision. The over-quota dialog names
the trail path.

**RCA procedure when the counter disagrees with reality.**

1. `herdr pane list | jq -r '.result.panes[] | select(.label) | .label'` — the
   panes actually running.
2. `cat ~/.herdr/downtime/dispatch-budget.json` — the entries the counter
   believes in.
3. `grep -h . ~/.herdr/downtime/dispatch-budget.log* | jq -s` (the current file
   **and** its `.1`…`.3` siblings) and filter by the item or pane in question:
   every `release`/`reap`/`sweep`/`repair` line names the operation, the
   reason, the actor and the count before/after, so the operation that removed
   a live entry is identified by name.
4. Compare `liveBefore`/`liveAfter` per line against the header figure to see
   which tick moved the number.

#### Continuable vs terminal outcomes (WL-0MWBT76WY00298AY)

A head scan (`dispatchFromOwnHead`, and both loops of `dispatchFromHerdrList`)
never treats "not dispatched" as sufficient reason to keep scanning. It steps
to the next candidate ONLY for an allow-listed **continuable hold**:

- **lost claim** — `claim-failed`, `claim-rolled-back`: the CAS race was lost
  or a marker write was rolled back; the candidate is neutral, so the scan
  steps on (the audit-batch continuation ends instead — see below).
- **neutral budget refusal** — `host-budget-implement`, `host-budget-audit`,
  `host-budget-unknown`, `audit-budget-saturated`, `audit-budget-unknown`:
  the candidate is budgeted, but a prep candidate
  ranked behind it (`plan` / `intake` / `risk-effort`) is not, so the scan
  records the hold (reason + `{live, max}`) and keeps scanning. The hold is
  recorded on TWO rungs (WL-0MWDDHVF2004PTYX): an **audit** refusal
  (`audit-budget-*`, or `host-budget-audit`) lands on
  `HeadScanHolds.auditBudget` (carrying the
  failing exchange as `detail` when the proxy read failed closed), an
  **implement/host** refusal on `HeadScanHolds.hostBudget` — so the leader's
  terminal chain can rank an audit refusal ABOVE an implement one: a tick
  whose audit budget refused (`audit-budget-unknown` + `detail: 'http-404'`)
  must say so, never `host-budget-implement` (a broken proxy contract is not
  an ambient implement-cap statement).
- **failed dependency read** — `dependency-lookup-failed`
  (WL-0MXFE9MVF002AX4Y): the one candidate whose outbound `depends-on`
  edges could not be READ (`wl dep list` threw or answered unparseably) is
  still refused — fail closed, it is never dispatched on an untrustworthy
  read — but the failure is scoped to that item, so the scan records the hold
  on `HeadScanHolds.dependencyLookup` (and the leader records it as a
  per-offer `offerRejections` token) and steps to the next candidate/root. A
  failed read for one item must never abort the tick (the motivating
  regression: one foreign blocker starved the whole schedule).
- **live dependency-blocked offer (leader offer loop only)** —
  `dependency-blocked` (WL-0MXYKKJGH000TMMS): a live outbound dependency is a
  fact about the ITEM, not a whole-tick abort. The leader's offer loop records
  the hold, attributes the offer (`offerRejections` token
  `dependency-blocked` with the offer's `workItemId`) and steps on to the
  entry's remaining offers, the remaining entries and the fallbacks, so a
  blocked root can never pin the fair-share cursor and starve every other
  project. The blocked offer is then **quarantined** for `15 min`
  (`downtime-worker.dependency-blocked.ts`, machine-scoped
  `downtime-dependency-quarantine.json`): later ticks inside the TTL step over
  it (attributed, no dispatch attempt) instead of re-running the dependency
  read every tick, and it is re-attempted once after the TTL lifts. When
  nothing dispatches the terminal reason is `dependency-blocked` naming the
  blocked item's `workItemId` (never `no-candidate`). Head scans still skip
  blocked candidates at selection and treat the claim-boundary refusal as
  terminal (`isContinuableHoldOutcome` is unchanged).

Everything else is **terminal/strike-worthy** and returns immediately, ending
the tick exactly as before: `wl-error`, `spawn-failed`, `marker-write-failed`,
`anchor-unavailable`, … The rule lives in ONE allow-list
predicate (`isContinuableHoldOutcome`,
`downtime-worker.dispatch-contract.ts`) used identically by
`dispatchFromOwnHead` and both `dispatchFromHerdrList` loops. It is
deliberately an allow-list, not a deny-list, so a new refusal class must be
added explicitly and can never be swallowed into a silent retry loop. (The
leader offer loop handles the live `dependency-blocked` hold explicitly — see
above.) When nothing else dispatches, each recorded hold keeps its own neutral terminal
reason — a failed dependency read reports `dependency-lookup-failed`, never
`no-candidate`, so no empty-backlog cooldown is armed for a broken read.

The audit-batch continuation is the one exception to "keep scanning": while a
batch is armed, a budget refusal records the hold and **ends the batch** — it
does not hop to another audit target — so the "a batch never hops to another
target" contract holds while the batch's terminal reason stays the neutral
refusal.

**Fail directions are deliberately different per path.** This is a design
decision, not an inconsistency:

| Path | Unreadable/corrupt ledger | Rationale |
|---|---|---|
| Dispatcher (admission) | **fail closed** — reason `host-budget-corrupt` (a corrupt/unreadable document) or `host-budget-unknown` (lock/I-O failure); the ledger is **never** rewritten by the read | nobody is watching an automated tick; a dropped/ignored unknown read would under-count and admit work the operator capped, and over-admitting is unbounded |
| Interactive (`/skill:implement` / `/skill:audit` fired by a human) | **fail open with a visible notice** — `Host dispatch budget ledger unreadable — proceeding without the quota check.` (the corrupt bytes are never rewritten here) | a human is present and owns the decision; a corrupt ledger must not block their shortcut |

The fail-closed arm is deliberately not sticky, but it is **not self-healing
either**: an admission read never rewrites the document (WL-0MWFJD8ZO000J1R8).
A corrupt ledger stays byte-identical — and every budgeted tier stays refused —
until the operator runs the explicit repair
(`node packages/herdr/dist/pane-close-cli.js --repair-budget-ledger`, see
*A damaged ledger is never repaired by a read* above). The retired automatic
rewrite reconstructed entries only from panes whose title started with
`Downtime`, so it silently dropped the decorated and manually-triggered panes
(6 of the 10 running implements on 2026-11-13), and an UNKNOWN pane read would
have replaced a corrupt ledger with an empty one (WL-0MW9VQX5T001GCUP).

**Empty vs unknown pane list (WL-0MW9VQX5T001GCUP).** The machine-wide pane
read (`hostBudgetLivePanes`) is **tri-state**, mirroring the `InFlightPanes`
precedent: `{ok:true, panes}` carries an **authoritative** list (an empty
list genuinely means "no downtime panes"), while `{ok:false}` means pane
liveness is **UNKNOWN** (a failed, unparseable or unwired read). The two must
never be conflated — they fail in opposite directions:

| State | Counting rule | Reap | Repair (on read) |
|---|---|---|---|
| pane list **known** (successful read) | fresh AND pane in list (implement) / pane-aware display (audit) | stale, pane-less entries reaped | never — no read repairs the ledger (WL-0MWFJD8ZO000J1R8; the operator repair decides, not the pane list) |
| pane list **empty but known** (successful read, no panes) | zero in-flight | stale entries reaped (existing behaviour, pinned by AC2) | — |
| pane list **UNKNOWN** (failed read) | fresh entries, no pane requirement (the freshness rule) | **never** — reaping on unknown would delete live entries (heartbeats are only written at reserve/confirm, so a reaped live entry never comes back) | never — a corrupt ledger stays corrupt until the operator runs `--repair-budget-ledger` |

This is why the same value cannot serve both directions: admission is
**fail-open** on unknown (a herdr hiccup never silently wedges dispatch — the
existing rationale is preserved), while reap is **fail-safe** (never delete
on unknown). When unknown, a non-audit kind's admission read is a **pure
read** — no write at all — and the count is deliberately conservative
(fresh entries count without the pane requirement, so a broken herdr
over-counts rather than under-counts and cannot over-admit).

**Audit tier fail direction (proxy-derived).** For the audit tier the
fail-closed decision is the **proxy read**, not the ledger: any non-`ok`
availability outcome (`endpoint-absent` / `unreachable` / `unparsable`, or a
missing seam) stops audit dispatch as `audit-budget-unknown`. An unreadable
local ledger has **no effect** on audit admission — it is observability only.
The one-release `HERDR_AUDIT_LOCAL_BUDGET=1` flag restores the ledger
fail-direction table above for the audit tier.

**Defaults — `implement: 2`, `audit: 1`, everything else uncapped.**
`budget.json` is a kind map (`{ "implement": 2, "audit": 1, "plan": 3 }`); the
legacy `maxImplement` / `maxAudit` keys are still honoured as aliases (a
kind-named key wins when both are present), so an existing operator file keeps
its meaning. The `implement` default of 2 is **conservative** and it bounds
**host work-in-flight**, not LLM capacity: it is a statement of operator
intent ("at most this much agent work on this box at once"), which is a
different question from "how many proxy slots are free". Two concurrent
implements leave a slot for the operator's own interactive session and for
one audit. `audit: 1` is retained as the **one-release legacy default** and
as the local observability figure; the authoritative audit cap is the
**proxy's** (see *Proxy-derived audit admission* above). A kind that is not
named in the file (and has no default) is **uncapped** — the generalisation
never invents a cap for it. Env overrides follow the same per-kind map:
`HERDR_HOST_MAX_<KIND>` (see `HOST_BUDGET_ENV_KEYS`), values clamped to
`0..32`, `0` being the per-kind kill switch.

**Boundary statement (WL-0MU2EP6JL006A1U3).** That item removed the
client-side *running-pane* cap in favour of LLM-idle gating, and this budget
deliberately reintroduces a host-scoped, **operator-owned** limit — a
different thing. It must never resurrect the "7 panes queued on 1 slot"
behaviour: the free-slot/reservation and prefill gates remain the inner
limiter, and the budget can only ever *reduce* concurrency below what those
gates would admit. A budget refusal is also not capacity starvation
(`capacity-starvation.ts` stays untouched), because an operator-imposed stop
is not a saturated model.

**Release points and the dead-pane sweep (WL-0MW5KC8J300942EA).** A
ledger entry is released (removed) at every point the dispatch it represents
ends:

- **dispatch abort paths** — claim rollback, local-capacity reservation
  refusal, host-budget refusal itself, marker-write failure and spawn failure
  all release the entry immediately (`releaseHostDispatch` in
  `downtime-worker.dispatch-claims.ts`);
- **pane close** — the reaper releases the item's entry right after it closes
  that pane (`ReaperDeps.releasePaneBudget`), for both `implement` and
  `audit`. The same per-pane close block also releases the proxy audit lease
  (`ReaperDeps.releaseAuditLease`) and writes the rolling-log
  `entryType:'pane-close'` record (`ReaperDeps.recordPaneCloseEntry`): the
  only ACTIVE close path owns all three side effects, so a release and the
  record it explains cannot drift apart (WL-0MWJ7QYX0001KAQX AC1 — see
  *Audit-lease acquisition and release discipline*);
- **session finished (WL-0MWJVY6NR001E0FS, WL-0MX7TX1VN003O3OM, WL-0MX7YDJUT006W9YI)** — a
  finished session's entry is released **independently of any close** and
  **independently of `paneCloseEnabled`**. There are two callers, both
  applying the same shared `finishedSessionPaneIds` predicate: the final
  assistant message carries the `</end_session>` marker line **or** the herdr
  agent status is **`exited`** (the process is genuinely gone). The marker's
  accepted placement is tolerant of the documented closing line: it appears as
  a line in the final assistant message — either as its last content (after
  trailing whitespace is stripped) or immediately followed by the documented
  closing `<work-item-id>: <one-line summary>` line. A marker quoted
  mid-sentence or mid-line, or followed by any other text, is not accepted.
  The partner skill-side contract repair is `SA-0MXP880D20051J6J` in
  `../SorraAgents`, and ContextHub stays compatible with both placements
  (WL-0MXP8W67C002WS2P, WL-0MXP8W8HK003DF4M). `done` is deliberately
  NOT treated as finished — herdr documents `done` as "ready for input" (a
  completed turn; the session may continue), and a freshly-spawned dispatch
  pane transiently reports `done` before pi registers `working`, so treating it
  as finished wrongly freed a just-confirmed entry and dropped a running audit
  to `0/1` (the WL-0MX7YDJUT006W9YI defect):
  - the **tick budget reconciliation pass** (`downtime-worker.budget-reconcile.ts`,
    60 s cadence — see *Tick budget reconciliation pass* below) is the
    authoritative trigger. It runs regardless of the pane-close setting, so
    an operator who keeps `paneCloseEnabled: false` (no auto-close) still gets
    finished sessions' slots freed. It detects finished panes from the raw
    `herdr pane list` records (`finishedSessionPaneIds`, marker via the pane's
    session file + `exited` status) and releases each matching confirmed entry
    (`WL-0MX7TX1VN003O3OM`);
  - the **pane-close reaper** (`ReaperDeps.releaseFinishedSessionBudget`) is an
    additional, idempotent caller that fires only when the reaper runs
    (`paneCloseEnabled: true`). Keeping it means re-enabling auto-close does
    not stop the release and, because `release` is idempotent, never
    double-releases.

  This is the earlier trigger for the panes the close policy deliberately
  leaves **open** — an `implement` pane (never auto-closed) and a
  terminal-status `audit` pane caught by the dead-agent guard — which
  previously held their tier slot for the whole 2 h staleness window after the
  session had ended. It covers **both** the implement and audit tiers. The
  release is **identity-safe and kind-generic**: it removes only the entry
  owned by the finished **pane id** (a sibling dispatch for the same item
  keeps its entry, WL-0MWFJD5T4003OM91) and omits `kind`, so `release` keys
  off the ledger entry's OWN kind and a future capped skill kind is covered
  with no change. A still-working session (a `work`-class status or an
  active-agent signal with no marker) and an unknown/empty status never
  release, and an unreadable/UNKNOWN pane read releases nothing (no pane is
  classified). The pane itself is **not** closed: only the budget is freed;
- **staleness** — the ledger's own 2 h heartbeat-staleness reap remains the
  final backstop. Since WL-0MW9VQ08W000SN63 this reap is **pane-derived** for
  the implement tier: a stale heartbeat alone never releases a confirmed
  implement entry whose pane is still in the trusted live list (the pane is
  conclusive evidence of in-flight work, and `heartbeatAt` is only written at
  reserve/confirm — there is no refresh path). The entry is released by
  staleness only once its pane is also gone.

The finished-session release is additive — the pane-close release, the
dead-pane sweep and the 2 h staleness reap all remain in place. The tick
reconcile pass releases on its 60 s cadence (`HOST_BUDGET_RECONCILE_INTERVAL_MS`);
the reaper's own call uses the reaper cadence (`PANE_CLOSE_REAPER_INTERVAL_MS`,
60 s). Both are fail-open: a release error never crashes the pass/reaper or
blocks a dispatch, and a missed release is bounded by the staleness window. A
dry run mutates nothing.

**Releasing the entry is not, by itself, enough (WL-0MWJVY6NR001E0FS,
WL-0MX7YDJUT006W9YI).**
The in-flight figure is the union rule — *ledger entries + live dispatcher
panes that no entry accounts for* — so a released entry whose pane is still
listed would simply be re-counted as an *unreserved* live pane, and the tier
would stay at its cap with idle, finished panes sitting open. The budget's
pane feed therefore projects the full `herdr pane list` record set onto the
**LIVE** subset (`liveBudgetPanesFromRecords`) in both the admission and
header path (`hostBudgetLivePanes`) and the tick reconciliation pass. The
projection excludes two things:

- **terminal agent status** (`done`/`exited`, the shared `isPaneAgentLive`
definition); and
- **marker-finished panes** — a pane id in the `finishedSessionPaneIds` set
(the final assistant message carries the `</end_session>` marker line in its
accepted placement — last content or immediately before the documented
closing summary line, matching the partner contract `SA-0MXP880D20051J6J` —
or the status is `exited`). This is what stops a finished `implement` pane that settled to
herdr **`idle`** (pi alive at the prompt) from being re-counted as an
unreserved live pane after its entry was released (`WL-0MX7YDJUT006W9YI`).

A session whose agent has ended stops counting in the same cadence, and its
confirmed entry is swept (or reaped by the reaper's own release). The full
record set is still what the in-flight guard and the pane-close paths read —
only the *budget* projection trims terminal/marker-finished panes, so a
finished pane can be logged and inspected while no longer holding a slot.
Unknown/blank statuses stay counted unless marker-finished (fail-open: a herdr
quirk can never over-admit).

A pane can still be closed *outside* those paths (the operator closes it in
herdr, a session crashes, the window is torn down). Because the audit tier
counts fresh entries **without** a live-pane requirement, such a dead entry
would otherwise hold `maxAudit` until the 2 h window expired — the 2026-11-06
incident. The reaper therefore runs one **dead-pane sweep** per pass
(`sweepClosedPanes`) with the pane list it already read: any **confirmed**
entry (non-empty `paneId`) whose pane is absent from that trusted list is
reaped regardless of heartbeat freshness (and, since WL-0MW9VQ08W000SN63, an
IMPLEMENT entry whose pane IS in the trusted list is never swept by staleness
alone — the sweep applies the same pane-derived freshness as the count).
Entries with no `paneId` (the reserve→spawn window) are retained, and a
failed/unparseable pane read never sweeps (a synthetic empty list would
over-reap and over-admit).

**"Closed" is pane-id ABSENCE, not agent status (WL-0MX7YDJUT006W9YI).** The
tick reconcile sweep keys the "closed" test off the **raw** `herdr pane list`
id set (every listed pane, any status), never the status-filtered live feed. A
freshly-spawned dispatch pane transiently reports `done`/`exited` before pi
registers `working`; a sweep fed the status-filtered feed treated that as
"pane gone" and reaped the just-confirmed entry within a minute (confirm→sweep
deltas of 11 s / 28 s / 56 s were common), which dropped a running audit to
`0/1`. The raw-presence sweep keeps the entry alive; only the finished-session
release (identity-safe) frees a present-but-finished pane's entry.

**The header's audit count is pane-aware (WL-0MW8D4UQH002TWJV, WL-0MX7YDJUT006W9YI).**
Admission keeps the marker's liveness-free rule on purpose (a slot is held from
dispatch until a release point or staleness). The **display** does not: the
worklist header's `audit n/max` uses `countAuditDisplayWork` (through the
single read-only `readHostBudgetStatus` reader), which is the entry half
(`reduceAuditDisplayCounts` — excludes a fresh **confirmed** entry whose
`paneId` is absent from the trusted live pane list) PLUS the **live-audit-pane
union** — a live, non-finished audit-labelled pane that no retained entry
accounts for counts once, mirroring the implement tier. So a pane closed
outside the release paths stops being reported immediately (`audit 0/1` as
soon as the audit pane is gone, instead of a phantom slot for the remainder of
the 2 h window), AND a running audit whose ledger entry was wrongly swept is
still reported as in flight (`1/1`) rather than dropping to `0/1`.

- Unconfirmed entries (no `paneId`, the reserve→spawn window) still count while
  fresh, so a just-reserved audit is not hidden; and a live audit pane with no
  entry still counts (the union half), so a wrongly-swept running audit is not
  lost.
- An absent live-pane list falls back to the marker-compatible freshness rule
  (the display cannot distinguish "gone" from "unknown", and it never invents
  a zero). Since WL-0MW9VQX5T001GCUP **both** figures — the implement count
  and the audit count — fall back to the freshness rule on an unknown pane
  read, so a broken herdr read no longer reports zero implements either.
  An **authoritative empty** list still reads as zero in-flight for both
  tiers (empty ≠ unknown).
- The display path remains strictly read-only: it never reaps or rewrites the
  ledger (the sweep/staleness release owns cleanup).
- This deliberately diverges from **admission**, which continues to count a
  dead entry until it is released or reaped; the divergence is display-only and
  cannot admit work.

**The interactive over-quota dialog follows the same display rule
(WL-0MW8IQNY7003JIOL).** When an operator fires `/skill:audit` by hand and the
audit tier is at its cap, the confirmation dialog quotes the **pane-aware
display count** the header shows — not the admission count — so the two
operator-facing surfaces never disagree. Both go through the same shared
helper (`auditDisplayCount`, used by `readHostBudgetStatus` and
`prepareInteractiveAgentDispatch`):

- A dead (confirmed, pane-gone) audit entry neither triggers the dialog nor
  appears in its `live` figure.
- An unconfirmed audit entry (no `paneId`) and a confirmed entry whose pane is
  live still count, and stale entries stay excluded.
- With no trusted live-pane list the dialog falls back to the freshness rule —
  the same fallback the header uses — rather than inventing a zero.
- Admission is untouched: the dispatcher still counts marker-compatibly
  (`freshCount` / `readAuditBudgetState`, fail-closed). The consequence is
  deliberate and documented: after the fix the dialog may not prompt when only
  dead-pane entries exist, so the operator can hand-fire an audit that
  admission would refuse — they are choosing from the count they just saw in
  the header.
- The dialog read stays read-only: it never reaps or rewrites the ledger.

**Audit-cap unification (the choice, recorded).** The hard-coded host-wide
audit cap of 1 — the `active-audit` marker in `machine-coordination.ts` — is
**retired in favour of the ledger** with `maxAudit` as its cap. The marker was
single-flight by construction; the ledger is count-aware, so one mechanism now
serves `maxAudit: 1` (identical behaviour) and `maxAudit: 2…N`.

- **Retired surface deleted (WL-0MWF34IEP00221NU).** The read-compatibility
  window is over: the marker readers, the synthetic audit entry and the
  marker types are deleted, not kept behind a compat shim. A leftover
  `active-audit` file on a mixed-version host is ignored entirely — the
  machine-scoped ledger (and, for admission, the proxy) is the only authority,
  so no code path can resurrect the marker or mask a ledger bug.

**Superseded for the audit tier: the proxy owns the audit budget
(WL-0MW95GBEG005ERHS).** The ledger unification above superseded the marker,
but the ledger's `maxAudit` is **not** the current audit-admission authority
either. Once admission became proxy-derived, the per-host `budget.json`
`maxAudit` cap and the local ledger's audit entries were demoted to
**observability only** for admission (the header, dialog and dead-pane sweep
still read them), and the proxy's verdict decides. `maxAudit` is now the
one-release legacy cap (`HERDR_AUDIT_LOCAL_BUDGET=1`) and the local evidence
the divergence log compares against. `budget.json` `maxAudit` must therefore
never be documented — or defaulted — as the audit-admission authority; see
*Proxy-derived audit admission — gate, vocabulary and the one-release flag*.

**Out of scope for v1 — the future `window` field, and nothing else about
kinds.** A total cap over a
rolling window ("≤ 20 dispatches per 24 h") is explicitly **not** implemented.
The ledger shape was chosen to make it additive: every entry already carries
`startedAt`/`heartbeatAt`, so a future `window` field would slot into the same
`{ version: 1, entries: [...] }` document (a config-side `window` alongside
the per-kind caps, plus a time-filtered reduction beside
`reduceLedgerCounts`) without a new file, a new lock or a second counting
path. **Capping any dispatch kind is no longer out of scope** — the host budget
covers every `DowntimeSkillKind` (see *Host-wide dispatch budget — gate table,
defaults and scope*); the only remaining carve-outs are that `scheduled`
prompts are not a work-item kind and stay outside the budget, and that there
is no `window`/rate-limit field. **Multi-machine
coordination is no longer out of scope for the audit budget:** the local
ledger remains single-machine, and the **proxy-owned audit budget queried over
HTTP** (`GET {proxyUrl}/llama/local/audit/availability`) is the cross-machine
serialisation that supersedes the old `machine-coordination.ts` note. See
*Proxy-derived audit admission* above.

**Release window interaction — code-freeze, not a budget slot
(WL-0MW7YIBG70021YI3).** The budget ledger counts **dispatched agent panes**;
neither the release process's subprocesses (`audit_runner.py`, `run_tests.py`,
`git`/`gh`) nor the `/skill:ship` command itself pass through
`admitHostDispatch`, so a release **bypasses the ledger entirely** — it neither
consumes nor is limited by the per-kind host caps. While a release runs, the
**per-root code-freeze gate** (evaluated *before* budget admission) skips all
new implement and audit dispatch for the releasing root, still allows
plan/intake prep (including critical prep), and lets in-progress panes finish.
A dedicated "release budget" slot is **not recommended**: it would reserve
ledger capacity as a declaration rather than measure the release's actual
subprocess load. The real residual gap is scope — the freeze is per root while
the ledger is host-wide, so a release in one project does not pause another
project's implement/audit dispatch; that is tracked separately
(WL-0MWAM5N75004ROSW). Full rationale, the tier table and the subprocess
inventory: [release-dispatch-budget-evaluation.md](release-dispatch-budget-evaluation.md).

### Tick budget reconciliation pass — isolation contract for tick harnesses
(WL-0MWUON2T9003Q0MU)

The worker tick runs the host-budget reconciliation pass (sweep → reap →
finished-session release → adopt) at a bounded cadence — 60 s
(`HOST_BUDGET_RECONCILE_INTERVAL_MS`), so it always fires on a worker's
**first** tick. It is deliberately **fire-and-forget** (a pre-dispatch
`await` would let a second tick win the single-flight dispatch race), it
never gates a dispatch, and every failure is surfaced as a NON-BLOCKING
`host-budget-reconcile-failed` observation recorded through the same
`deps.recordDecision` sink the refusal paths use.

The **finished-session release** step (`WL-0MX7TX1VN003O3OM`) runs here — not
only in the reaper — so a finished `implement`/`audit` session's slot is
freed with `paneCloseEnabled: false` (an operator's deliberate "no
auto-close" must not also disable budget management). It reads the pane list
once and, for every confirmed entry whose pane's Pi session is authoritatively
finished (`finishedSessionPaneIds`: the `</end_session>` marker in the pane's
session file in its accepted placement — the marker line as the final content
or immediately followed by the documented closing `<work-item-id>: <one-line
summary>` line, matching the partner contract `SA-0MXP880D20051J6J` — or an
`exited` status — NOT `done`, see above), calls the
identity-safe `release` with reason `session-finished`. It runs **before**
adoption so a finished pane's entry is never re-confirmed onto it; it is a
no-op on an UNKNOWN pane read, and it never closes a pane. The sweep step is
fed the **raw pane-id presence set** (every listed pane, any status): a
transiently-terminal fresh pane is therefore never treated as closed, so its
just-confirmed entry survives the pass (`WL-0MX7YDJUT006W9YI`).

Two consequences are load-bearing for tests:

- **The ledger dir comes from `cfg.cwd`** (`resolveEffectiveDir`): a tmp-root
  cwd reconciles its own root ledger, while any other path resolves to the
  live machine dir `~/.herdr/downtime`. Every harness that calls
  `worker.tick()` therefore MUST use a tmp-root cwd — never a literal
  `'/repo'`. Otherwise a unit test reads/writes the live ledger, and because
  the coordination lock is a single non-blocking attempt
  (`withCoordLock` → `lock-contention`), a concurrent real dispatcher or a
  corrupt live ledger makes the pass fail and inject an unrelated
  `host-budget-reconcile-failed` decision into that tick. A decision
  assertion must therefore name the decision it requires
  (`toHaveBeenCalledWith(expect.objectContaining({ reason: … }))`), not index
  `mock.calls[0]`.
- **Teardown races the pass.** Because the pass is not awaited, it can still
  be creating its `<root>/downtime-coordination.lock` / `dispatch-budget.json`
  while a test's `afterEach` removes the root. Shared temp-dir trackers
  (`createTempDirTracker` in `downtime-worker.fixtures.ts`) retry `rmSync`
  (`maxRetries`/`retryDelay`) and concede after that, so a transient
  `ENOTEMPTY`/`EBUSY` is debris rather than a failing test.

### Unified budget observability (F5 WL-0MVXY0ZYW009NEJD)

The budget's numbers are surfaced through the existing observability tools —
no new log sink, no poller, and **one reader** so the surfaces cannot
disagree:

| Surface | What it shows | Source |
|---|---|---|
| Decision log (`.worklog/downtime-coordination.log`) | the refusal token (`host-budget-<kind>` for every capped kind — `host-budget-implement`, `audit-budget-saturated` / `audit-budget-unknown` for the proxy-derived audit tier, `host-budget-audit` / `host-budget-unknown` under `HERDR_AUDIT_LOCAL_BUDGET=1`, `host-budget-corrupt` for an unreadable ledger document, and `host-budget-plan` / `host-budget-intake` / `host-budget-risk-effort` when those kinds are capped) plus a `budget` evidence figure (`live`/`max` for the kind) and, on a fail-closed audit read, the failing exchange as `detail` (`http-404` / `timeout` / `network` / `bad-body` / `seam-absent`) — the decision entry names the broken proxy contract without reading code (WL-0MWDDHVF2004PTYX AC3); plus the `audit-budget-divergence` / `audit-budget-legacy` evidence entries and the audit-lease lifecycle evidence tokens (`audit-lease-renewed`, `audit-lease-renew-failed`, `audit-lease-renewal-bounded`, `audit-lease-lapse-observed`); plus `budgetRelief` evidence (`kind`, `baseCap`, `effectiveCap`, `blockedPaneIds`, `reason`, `until`) on any admission or refusal that touched a model-blocked pane (WL-0MWTAD9NV000IVK5 AC9) | `downtime-log.ts` + `downtime-log-budget.ts` vocabulary, written by the tick |
| Herdr header token | `budget-<kind>` per capped kind (`budget-implement`, `budget-audit`, `budget-plan`, `budget-intake`, `budget-risk-effort`) plus `budget-unknown`, from the shared `decisionHeaderToken` mapping, so the header says *why* the tick stopped — consistent with `contention` / `slot-owner` / `saturated` | `downtime-worker.constants.ts` |
| stderr skip line | `[worklog-plugin] Downtime <kind> tier skipped: <reason> (live=n, max=m)` (`kind` is `budget` for `audit-budget-unknown` / `host-budget-unknown`); an uncapped kind can never produce this line | `hostBudgetSkipLine` (`host-budget-status.ts`) |
| Worklist header counter | read-only `[budget: implement n/max · audit n/max]`, extended with one segment per further configured kind (`[budget: implement 1/2 · audit 0/1 · plan 0/3]`, canonical `HOST_BUDGET_KINDS` order); rendered from already-available state, it never spawns `wl`, never mutates and never changes a dispatch decision, lists **no segment for an uncapped kind**, and renders nothing when the budget is unavailable (no chrome in the common case). While a model-blocked pane raises a kind's cap (WL-0MWTAD9NV000IVK5 AC9) the segment shows the **effective** cap with the `budget-relief` token — `[budget: implement 1/4 (budget-relief) · audit 0/1]` — so a doubled cap cannot be mistaken for a configured one | `readHostBudgetStatus` (`host-budget-status.ts`) |

`readHostBudgetStatus` counts with the **same pure reductions admission
uses** (`countLiveWork`/`reduceLedgerCounts` for every non-audit kind's
pane-derived live-pane rule, `reduceFreshCounts` /
`reduceAuditDisplayCounts` for the audit rule), one figure per **configured**
kind, so the counter, the header token, the stderr line and the decision
entry quote the same ledger and the same caps. Every one of those surfaces
applies the same **remote-session exclusion** (WL-0MY7IEXX50099YJB): a live
session currently on a remote route (the tail of its classifiable route-log
responses — `local` or `remote:<provider>` via `isRemoteRoute`, `refused` and
deferred lines ignored — is ≥2 consecutive remote responses, so a single
transient fallback never releases the slot, while a latest `local` response
counts active again) is excluded from both the ledger and pane halves of the
count; the classification is re-derived from the route log on every read, the
marker file is only a re-validated hint (pruned when the pane closes or the
entry is released), and an unknown route, unreadable route log, corrupt marker
file or unknown pane list never frees a slot (fail-open). A disabled kind (`0`) quotes the
documented `0/0` evidence on both the counter and the dialog. The display read
is deliberately non-mutating for the ledger (it excludes stale entries without
reaping them — a TUI render must never rewrite the ledger; the only file it may
persist is the remote-session mark file). A budget refusal is an
**operator-imposed** stop, so it never starts or extends a
capacity-starvation episode (`capacity-starvation.ts` is untouched).

A refusal token is a **hold on one candidate**, not a whole-tick stop: the
tick records it (with `{live, max}` evidence) and keeps scanning, so prep work
ranked behind the refused candidate still dispatches. The neutral reason is
reported only when nothing else dispatches, and no cooldown/strike is
recorded.

### Host-wide audit admission — budget ledger, `active-audit` marker retired
### (WL-0MUIVE0YG000UVIA → WL-0MVXY0XPF006YUHA F2)

> **Current state (WL-0MW95GBEG005ERHS).** The per-host ledger cap described
> below is **no longer the audit-admission authority**. Audit admission is
> proxy-derived: `getActiveAudit` and `admitHostDispatch` read the proxy's
> `GET {proxyUrl}/llama/local/audit/availability` verdict and fail closed as
> `audit-budget-unknown` when it cannot answer. The ledger's audit entries and
> `budget.json` `maxAudit` are **observability only** for admission
> (header/dialog/sweep) and the **one-release legacy path**
> (`HERDR_AUDIT_LOCAL_BUDGET=1`). Everything in this section remains true only
> under that flag; see *Proxy-derived audit admission — gate, vocabulary and
> the one-release flag* for the current contract.

**Problem.** On 2026-09-26 four downtime audits ran concurrently on a single host —
dispatched by *different projects' dispatchers*. The existing per-instance
active-audit single-flight (WL-0MT3PHW4I002SNOV) only reads the per-worklog
`<cwd>/.worklog/downtime-dispatches.log`, so it cannot see an audit dispatched
by another project on the same host. Both the shared Local Proxy slots and the
audit runner's host-wide slot (`AUDIT_MAX_CONCURRENCY=1` in cheap-proxy mode)
were saturated; the audit for `SA-0MUG0WFP8008WN63` failed on every Pi call
after 90 s and was aborted with no usable verdict.

**Contract (pre-proxy; now the one-release legacy path).** Under
`HERDR_AUDIT_LOCAL_BUDGET=1`, at most **`maxAudit` audit-tier `/skill:audit`
runs (default 1) are actively executing per host**, across herdr instances and
projects, tracked in the machine-scoped dispatch-budget ledger
(`~/.herdr/downtime/dispatch-budget.json`, entries with `kind: "audit"`) with
the cap in `~/.herdr/downtime/budget.json` (`{"maxAudit": 2}`; `0` is the
kill switch). The retired `active-audit` marker file is replaced by the ledger
(WL-0MVXY0XPF006YUHA F2):

- **Reserved** in `dispatchClaimedTier` immediately before the dispatch marker
is written, so BOTH dispatcher paths (`dispatchDowntimeWork` and
`dispatchFromCoordination`) funnel through one admission read.
- **Released** on every abort path and outcome — audit pane close, dispatch/
spawn failure, marker-write/claim rollback — and by the 2 h stale window; the
same release points the marker had.
- **Read first** by `getActiveAudit` before the per-worklog check. It counts
fresh `kind: "audit"` entries (no live-pane requirement — the marker's
semantics, so `maxAudit: 1` behaves exactly as before) against `maxAudit` and
returns `{ ok: true, active: true, source: 'host-wide', reason, budget }`
without any `wl` call, so the audit tier is skipped host-wide. The reported
reason token is:
  - **`host-budget-audit`** at EVERY cap, including `maxAudit: 1` (default)
    and `maxAudit: 0` (live/max `0/0`);
  - **`host-budget-corrupt`** when the audit ledger could not be read
    as a valid document (corrupt/unreadable bytes — the ledger is left
    byte-identical; recovery is `--repair-budget-ledger`), or
    **`host-budget-unknown`** when the reservation lock or an I/O read fails
    (fail-closed; the next tick can decide again).
  All of these are neutral **holds on one candidate** — never `no-candidate`, so
  the no-candidate cooldown is not entered and the next idle tick re-checks.
  The head scan records the hold and keeps scanning, so a `plan`/`intake`
  candidate behind the refused audit can still dispatch this tick.
- **Legacy marker removed (WL-0MWF34IEP00221NU).** The one-release
read-compatibility window is closed: a non-stale `active-audit` file written
by an OLDER herdr instance is no longer counted as a synthetic audit entry,
and no reader, writer or remover of the file remains. The consolidated gate
table, machine-dir file table, default rationale and fail directions live in
*Host-wide dispatch budget — gate table, defaults and scope* above (**F6**,
WL-0MVXY10QH0020V7S).
- **Staleness:** an entry whose `heartbeatAt` is at/older than the 2 h
`HOST_BUDGET_STALE_WINDOW_MS` (`host-dispatch-budget.ts`) is reaped on read,
so a crashed audit pane can never block the host indefinitely.

**Relationship to the existing guards** (defence in depth — the host-wide
gate is the *outermost* audit-concurrency guard, never a replacement):

| Guard | Scope | Sees | Action |
|---|---|---|---|
| **Proxy-owned audit budget** (default, WL-0MW95GBEG005ERHS) | cross-machine, every ContextHub host sharing the one local GPU | the proxy's audit cap and live audit leases (`GET {proxyUrl}/llama/local/audit/availability`) | skip that audit candidate and keep scanning; reason `audit-budget-saturated`; a non-`ok` read fails closed as `audit-budget-unknown` |
| **Host-wide ledger** (one-release legacy path) | machine-wide, all projects/instances | `maxAudit` fresh audit reservations from ANY project on this host | skip that audit candidate and keep scanning; reason `host-budget-audit` / `host-budget-unknown` |
| **Per-worklog single-flight** (WL-0MT3PHW4I002SNOV) | one project's dispatch log | a non-stale `kind=audit` marker mapping to an `in_progress` item in THIS worklog | skip audit tier; reason `audit-in-flight` |
| **Proxy-slot gating** (per-slot availability / `contention_queue_depth` / per-slot `lease_state` / prefill gate) | the Local Proxy | live slot availability, queue depth, lease state (v2 distinguishes `generating` from `idle_leased`), `capacity_hint`, prefill in-flight/cap/waiters and prefill ETAs | ineligible/skip audit dispatch (per-tier minimum 2 free slots), `proxy-contention`, `capacity-saturated`, `prefill-gate` / `prefill-cap` / `prefill-eta`; unusable per-slot detail → `slots-unavailable` |
| **`AUDIT_PHASE2_PARALLELISM=1`** (always) | the audit skill's child fan-out | Phase 2 deep-analysis children | parent + one child = exactly 2 local slots (fully serial Phase 2) |

**Observability.** The skip is logged to stderr as
`Downtime audit tier skipped: <reason> (concurrentAudits=<live>,
[maxAudit=<cap>,] freeSlots=…, contentionQueueDepth=…)`. For the default
proxy path the reason is `audit-budget-saturated` (or `audit-budget-unknown`)
and `concurrentAudits` is the **proxy's** live-lease count against its cap; for
the one-release legacy path it is `host-budget-audit` /
`host-budget-unknown` and the count is the ledger's observed live audit
count. The skip is recorded (rate-limited) in
`.worklog/downtime-coordination.log` via the shared no-dispatch decision log
under the reported reason token, with the poll's `freeSlots`/`totalSlots`/
`contentionDepth`; a proxy/local disagreement adds the
`audit-budget-divergence` evidence entry (above). The free-slot and contention
figures distinguish infrastructure saturation from a content problem.

**Scope.** The **local ledger** is single-machine v1 (the dir resolves
per-user; ledger writes run under the existing coordination lock with an
atomic tmp+rename, so the audit tier adds no read-modify-write contention on
the shared `downtime-coordination.json`). **Cross-machine serialisation** of
the audit resource is the **proxy-owned audit budget queried over HTTP** —
`GET {proxyUrl}/llama/local/audit/availability` — not flock/NFS. This supersedes the
old single-machine note in `machine-coordination.ts`; see *Proxy-derived audit
admission* above.

**Tests.** `host-dispatch-budget.machine.test.ts` pins the audit matrix
(`maxAudit` 0/1/2), the release points and the fail-closed behaviour on an
untrustworthy ledger (bytes untouched, `host-budget-corrupt`; the repair is the
explicit operator action);
`host-dispatch-budget.test.ts` pins the freshness-only counting
(`freshCount`, `reduceFreshCounts`); `index.test.ts`
exercises the real `createDowntimeDeps` wiring (`getActiveAudit` reads the
ledger cap, `recordDispatch` no longer writes the marker, `recordPaneClose`
releases the audit reservation); `downtime-worker.dispatch.test.ts` pins the
claim-pipeline admission and its release paths; `machine-coordination.test.ts`
pins the coordination-dir resolver (the retired marker surface is gone).

### Interactive over-quota confirmation — user-fired dispatches
### (WL-0MVXY0Z93002HKCZ F4, parent WL-0MVXWQFGV000D2AB)

**Problem.** The budget refused *dispatcher-fired* work at admission, but an
operator firing `/skill:implement` or `/skill:audit` by hand walked straight
past it — the pane opened and the ledger was never consulted, so hand-fired
work could take the host over the cap the operator had configured.

**Contract.** A hand-fired `/skill:<kind>` dispatch for **any capped kind**
(`implement`, `audit`, `plan`, `intake`, `risk-effort`) consults the SAME
machine-scoped ledger and caps as the dispatcher, and — when the kind is at or
over its cap — asks first, in the worklist pane, before anything observable
happens. An **uncapped** kind short-circuits the gate entirely: no quota check,
no dialog, no reservation and no ledger entry, so leaving a kind unconfigured
truly leaves it unlimited. `scheduled` prompts are not a work-item kind and
stay outside the budget. The gate lives in `index.ts`'s `route === 'agent'`
block, BEFORE the claim and before any spawn, so it covers **both** branches of
that route with one enforcement point: the interactive pane and the headless
`open_pane: false` background dispatch. Dispatcher-fired work never prompts —
it refuses that candidate, logs the reason and keeps scanning (above).

| State | Behaviour |
|---|---|
| **kind uncapped** | No quota check, no dialog, no reservation and no ledger entry — the claim path proceeds exactly as before the budget existed. |
| **below cap** | No dialog, no extra keypress (the common path is unchanged). The ledger entry is reserved best-effort, so hand-fired work counts against the budget like dispatcher-fired work. |
| **at / over cap** | The bottom-anchored dialog opens over the still-visible selection list. `Enter`/`y` = proceed anyway, `Esc`/`n` = cancel; **cancel is the state on open**, and every other key leaves it there (a stray keypress can never dispatch over quota). |
| **cancel** | Nothing happens: no claim, no pane/background spawn, **no ledger entry**. The work item is untouched. |
| **proceed** | Dispatch continues exactly as before and the ledger entry is reserved with `override: { by: "user" }`, so the decision log and the hold/counter surfaces can distinguish a deliberate human override from drift. |
| **ledger unreadable** | **Fails OPEN** with a visible notice on stderr — `Host dispatch budget ledger unreadable — proceeding without the quota check.` — and the dispatch proceeds without a reservation. The corrupt bytes are never rewritten from this path (the dispatcher's repair owns that). |
| **coordination dir unresolvable** | Proceeds silently: no machine dir means no ledger and no new failure mode (parent AC11). |

**Copy (AC3/AC4).** The dialog names the kind, the live count, the cap and the
overshoot, e.g. `Implement dispatch would exceed the host quota (2 running, max 2) — over by 1.`
(`Plan dispatch …` / `Intake dispatch …` / `Risk & effort dispatch …` for the
other kinds — `hostBudgetTierLabel` maps every kind).
The overshoot is the shared `computeOverQuota` figure — at cap ⇒ over by 1;
already `n` over cap ⇒ over by `n + 1`; a disabled kind (`0`) quotes the
documented `0/0` evidence and is over by 1 — so the dialog and the
dispatcher's log can never disagree.

**Fail directions are deliberately different** (parent design):

| Path | Unreadable ledger | Rationale |
|---|---|---|
| Dispatcher (admission) | **fail closed** — skip that candidate and keep scanning, reason `host-budget-corrupt` (corrupt bytes) / `host-budget-unknown` (lock or I/O failure); no repair from the read (WL-0MWFJD8ZO000J1R8) | nobody is watching; over-admitting is unbounded |
| Interactive (this gate) | **fail open + visible notice** | a human is present and owns the decision; a corrupt ledger must never block their shortcut |

**Modules.** `host-budget-dialog.ts` is the pure dialog half — the copy helper,
`HostBudgetDialogState` key handling (cancel-first), the bordered box and the
bottom-anchored overlay (same composition rules as `ship-it-dialog.ts`), plus
`createHostBudgetPromptHost()`, the renderer↔awaiter bridge: the worklist
registers the renderer, the dispatch path awaits `ask()`. With no renderer
registered — or a TUI torn down while a prompt is pending — an `ask()` resolves
`cancel`, so a dispatch can never silently proceed over quota and can never
hang. `host-dispatch-budget.interactive.ts` is the decision half:
`budgetKindForAgentCommand()` (all five kinds — implement family, audit, plan,
intake, risk-effort; everything else is outside the budget) and
`prepareInteractiveAgentDispatch()`, which resolves the kind's cap (absent ⇒
uncapped ⇒ claim through), counts with the ledger's own per-kind semantics
(`liveCount` for every non-audit kind; the pane-aware
`auditDisplayCount`/`reduceAuditDisplayCounts` for the audit dialog, matching
the header — WL-0MW8IQNY7003JIOL), prompts only at/over cap, then claims.

**Known limitation.** A non-audit kind counts an entry whenever its
`paneId` is in the machine-wide live pane list (the F1 liveness table) —
including stale-but-live entries: since WL-0MW9VQ08W000SN63 a confirmed
dispatch whose pane is in the trusted live list counts regardless of
heartbeat age (pane-derived freshness), so a >2 h run is never silently
dropped from the counter or the cap. The pane branch confirms the
reservation with the captured pane id once `send-to-pi.sh` reports the
split; a headless `open_pane: false` dispatch never gains a pane, so its
entry is recorded (and carries the override) but never counts toward that
kind's cap. The audit dialog's count is pane-aware (the header's display
rule, WL-0MW8IQNY7003JIOL) while its **admission** stays marker-compatible —
the two rules differ only by dead (pane-gone) confirmed entries.

**Tests.** `host-budget-dialog.test.ts` pins the copy/overshoot arithmetic and
every key path; `host-dispatch-budget.interactive.test.ts` pins the gate
against the isolated machine-dir fixture (under-quota no-op, cancel with no
claim/ledger entry, proceed with `override: { by: 'user' }`, the fail-open
notice, both agent branches, and — for WL-0MW8IQNY7003JIOL — dialog-vs-header
agreement for dead / live / unconfirmed / stale audit entries plus the
unchanged implement-tier counting);
`host-budget-dialog-tui.test.ts` drives the REAL worklist with the REAL
shortcut registry and prompt host, proving the dialog renders over the list and
that `y`/`Enter`/`Esc` resolve the dispatch path.

### Depth-aware audit batching (parent WL-0MVEDM8OT007WDRS)

**Problem.** The audit tier resets the idle tracker after every successful
dispatch, so a backlog of auditable `completed`/`in_review` items drains at
most one audit per full idle period — on a busy host the audit queue can sit
untouched for hours even though the proxy is free between audits.

**Contract.** When the queue is deep, one continuous idle window may issue up
to `downtimeAuditBatchMax` **sequential** audit dispatches. The audits stay
serialised globally: at most **one audit is active on the host at any
moment** (see *Host-wide audit serialisation* above) and the audit runner's
Phase 2 remains fully serial (`AUDIT_PHASE2_PARALLELISM=1`). Batching removes
only the *fresh full idle period* requirement **between** consecutive audits
of an already-deep queue.

**Setting.** `downtimeAuditBatchMax` (plugin settings,
`~/.config/herdr/worklog-plugin.json`) — default **`2`**, clamped to
**`[1, 5]`** (`DEFAULT_DOWNTIME_AUDIT_BATCH_MAX`,
`DOWNTIME_AUDIT_BATCH_MAX_MIN` / `DOWNTIME_AUDIT_BATCH_MAX_MAX`,
`clampDowntimeAuditBatchMax` in `downtime-worker.ts`);
non-finite/missing/invalid input falls back to the default. `1` means
**batching off** and restores the legacy single-dispatch-per-idle-window
behaviour. The setting is re-read every tick like
`browseItemCount` / `downtimeMaxAttempts`, so a change applies without a
plugin restart.

**Activation rule.** A batch is armed only when **both** hold:

1. the **audit-eligible depth** is at or above the live `browseItemCount`
   threshold (the same "deep review queue" signal the review-queue gate
   uses), and
2. the clamped `downtimeAuditBatchMax` is **greater than 1**.

The depth is derived from the **already-fetched Herdr head** — the count of
items where `classifyItemForDispatch(item, now) === 'audit'` (root
`completed`/`in_review`, excluding fresh-audited, producer-review,
assignee-held and soft-deleted items) via `computeAuditEligibleDepth`. No
second eligibility definition exists and no additional `wl` subprocess is
added to the common dispatch path. Below the threshold, or with the cap at
`1`, the worker behaves exactly as before: one dispatch followed by a full
idle-tracker reset (`tracker.record(false)` / `perSlotTracker.record([])`).

**Sequential single-audit safety invariants (nothing is relaxed).** Every
gate is still re-checked on **every** tick, including a continuation tick;
the **only** deferral is the dispatcher's own post-dispatch idle reset:

- the continuous idle-duration gate (`downtimeIdleThresholdMs`),
- `DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2` (the audit tier's per-tier minimum),
- per-slot ownership (`slotOwned`) and proxy contention
  (`contention_queue_depth == 0`),
- code freeze, the host-wide dispatch-budget gate and the per-worklog
  `audit-in-flight` single-flight marker,
- the dispatch-pipeline single-flight and the dispatched-marker exclusion —
  each continuation must select a **distinct** item, enforced by the existing
  marker guards plus an explicit batch-local exclusion set of ids already
  dispatched in the window.

A continuation that fails any gate is a **refusal that ends the batch** — it
never target-hops to a different item.

**Batch lifetime (in-memory per worker instance).** The budget is armed with
`auditBatchMax` dispatches and counts down. It is cleared — restoring the
legacy fresh-idle-period requirement — when any of the following happens:

- the cap is reached or the audit-eligible depth drops below
  `browseItemCount`;
- a **non-audit** dispatch occurs (critical/implement/plan/intake/
  risk-effort);
- an audit dispatch ends in any non-`dispatched` outcome (`claim-failed`,
  `claim-rolled-back`, `spawn-failed`, `marker-write-failed`,
  `anchor-unavailable`, `wl-error`, or a gate refusal);
- the worker pauses/cooldowns, leadership is lost, the proxy reports
  busy/ambiguous/stale per-slot data, or no owned slot can host a
  continuation.

The state is in-memory (like `lastDispatchAt` / `cooldownUntil`), so a plugin
restart starts a fresh batch.

**Coordination-mode continuation & deferred leadership hand-off.** The
production path is coordination mode, where the leader dispatches at most one
offer per tick. While a batch is armed, `dispatchFromCoordination` first runs
an **audit-only** continuation over the leader's own Herdr head **window
extension** (the bounded `fetchExtendedHerdrItems` tail of its own head — the
head itself is the already-considered ranking prefix) and
dispatches at most one continuation audit per invocation. The scan is factored
into `dispatchFromOwnHead`, so a continuation applies the **identical**
sequential filter chain as the registered-root sweep and the own-backlog
fallback (classify → dispatched
marker id-guard → attempt budget → non-terminal cooldown → code-freeze → audit
≥ 2 free slots → critical in-flight guard → review-queue hold) and only
`audit` items are eligible. If no audit candidate survives, the registered-root
sweep runs and then the unchanged all-kinds own-backlog fallback.

An own-backlog dispatch normally steps down leadership immediately
(WL-0MUU4XFU90008E24). During a batch the step-down is **deferred to batch
end**: mid-batch continuations do not call `releaseLeadership()`; the
step-down fires exactly once, on the continuation (or the batch-ending
dispatch) that reaches the cap or observes the depth drop. A failed
continuation never hands off.

**Trade-off — proxy-busy caveat.** Only the dispatcher's *own* post-dispatch
reset is deferred. The dispatched audit pane's own occupancy makes the proxy
busy, and a busy poll both resets the idle tracker through the normal per-tick
busy path **and ends the batch window** (a busy poll closes the continuous
idle window, so the budget is cleared and a fresh full idle period is
required). A continuation therefore only fires while the proxy stays idle at
the next poll — fast/quiet audit panes drain in sequence; a busy interlude
restarts the fresh-idle requirement and the next audit dispatch re-arms a
fresh batch while the queue is still deep. Batching is a queue-drain
optimisation, never a relaxation of the idle-duration gate.

**Observability.** Accepted continuations log the observation token
`audit-batch-continue`; a silently deactivated batch logs `audit-batch-end`
(cap/depth). Blocked/held continuations reuse the existing refusal token
(`audit-in-flight`, `host-budget-audit`, `code-freeze`, `slot-owned`,
`proxy-contention`, `review-queue-hold`, `no-candidate`, `slots-unavailable`)
and gain the additive `auditBatchDepth` / `auditBatchCap` /
`auditBatchRemaining` metadata — see *Decision-log entries: audit-batch tokens
& metadata* under *Log schema*.

**Tests.** `downtime-worker.settings.test.ts` pins default/clamp/parse;
`downtime-worker.audit-tier.test.ts` pins the activation rule, the sequential
continuations and the gates that block them;
`downtime-worker.dispatch.test.ts` pins the shallow-depth legacy behaviour;
`coordination-dispatch.test.ts` and `downtime-worker.orchestrator.test.ts` pin
the continuation, the batch-local exclusion set, the failing-continuation
batch end and the deferred leadership hand-off.

#### Verification record (WL-0MVFE1IRB0004X1U, 2026-10-20)

The batch feature (parent WL-0MVEDM8OT007WDRS) was verified as one slice at
`dev` head **4bdc1201**:

| Command | Result |
| --- | --- |
| `npm --silent test -- packages/herdr/src` | **107 files / 3510 tests passed** (no failures, no unhandled rejections) |
| `python3 run_tests.py --scope full` (the configured dev-push gate: `tests/cli` + `tests/unit` at the time of this run; since WL-0MVG4FF9200346NR the canonical gate is the single `tests/` umbrella) | green |
| doc-consistency scan for stale "single-dispatch-only" claims | clean — the only `single-dispatch-per-window` mentions are the deliberate `1` = legacy/off descriptions |

**AC traceability.**

| AC | Implementation | Pinned by |
| --- | --- | --- |
| AC1 depth-aware batching | `computeAuditEligibleDepth`, `resolveAuditBatchStatus`, `clampDowntimeAuditBatchMax`, worker `activeAuditBatch` budget | `downtime-worker.settings.test.ts`, `downtime-worker.audit-tier.test.ts`, `downtime-worker.orchestrator.test.ts` |
| AC2 sequential single-audit safety | conditional reset in `tick()` (every gate re-checked); continuation runs through the unchanged filter chain | `downtime-worker.audit-tier.test.ts` (idle gate, ≥ 2 slots, markers), `coordination-dispatch.test.ts` |
| AC3 no duplicate / re-dispatched items | marker id-guard + `auditBatchDispatchedIds` batch-local exclusion; any non-`dispatched` continuation ends the batch | `coordination-dispatch.test.ts` (AC3, AC6f, batch-local exclusion), `downtime-worker.audit-tier.test.ts` |
| AC4 coordination-mode compatibility | `dispatchFromOwnHead` audit-only continuation from the leader's own head; deferred `ownBacklogDispatch` step-down | `coordination-dispatch.test.ts` (AC4) |
| AC5 observability | `audit-batch-continue` / `audit-batch-end` observation tokens with depth/cap/remaining; existing tokens unchanged | `downtime-worker.orchestrator.test.ts` (batch decisions + metadata), `downtime-log.test.ts` |
| AC6 herdr test coverage | (a)–(f) specs across the four suites named above | `downtime-worker.dispatch.test.ts`, `downtime-worker.audit-tier.test.ts`, `downtime-worker.orchestrator.test.ts`, `coordination-dispatch.test.ts`, `downtime-worker.settings.test.ts` |
| AC7 documentation | this document, `packages/herdr/README.md`, code comments | this verification record |
| AC8 full suite | herdr package suite + configured gate | table above |

Known gate gap (discovered, not fixed here): the configured dev-push gate ran
`tests/cli` + `tests/unit` only, so the herdr package suite is invoked
explicitly for herdr-touching items — tracked as WL-0MVGJ4WSS005BMSI. (Since
WL-0MVG4FF9200346NR the canonical gate is the `tests/` umbrella command, which
covers every `tests/` file but still not `packages/` — see the coverage table
in `docs/dev/test-suite-baseline.md`.)

### Leaf-aware audit dispatch (parent WL-0MSORQ8Y4004YT63)

**What changed.** The audit tier's slot requirement used to be a single
number: ≥ `DOWNTIME_AUDIT_MIN_FREE_SLOTS` (= 2) free slots, because a parent
audit's Phase 2 fan-out (parent pane + one child at
`AUDIT_PHASE2_PARALLELISM=1`) needs two local slots. But most audit
candidates are **leaf** items (no children) whose audit is a single Pi
session needing exactly **one** slot. Leaf-aware dispatch makes the audit
minimum per-**candidate**: `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS` (= 1) for a
trusted leaf, the unchanged `DOWNTIME_AUDIT_MIN_FREE_SLOTS` (= 2) for a
parent — so a pool with only one spare slot can still run leaf audits.

**Admission sequence (band → scope lookup → pin).** A leaf audit can only
dispatch through the leaf slot band:

1. **Band detection** — `isLeafAuditSlotBand(freeSlots)`: the tick is in the
   band when `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS <= freeSlots <
   DOWNTIME_AUDIT_MIN_FREE_SLOTS` (with the shipped constants exactly one
   free slot). At/above the parent minimum every audit candidate is
   admissible **without** a scope lookup (AC1: zero extra `wl` calls in the
   normal case); below the leaf minimum no audit can run.
2. **Scope lookup** — only inside the band the worker classifies the
   candidate via `getAuditCandidateScope` (`wl show <id> --children
   --json`) → `classifyAuditScope`. **Fail-closed (AC1/AC2):** anything
   other than an explicit, trusted `'leaf'` — `{ok:false}`, a missing
   `scope`, an unexpected token, a thrown/absent lookup, a
   `needsProducerReview` candidate, or a non-root candidate — is a
   `'parent'`, restoring the full `DOWNTIME_AUDIT_MIN_FREE_SLOTS` gate. The
   same per-item predicate `auditItemEligible` is the single definition the
   Herdr-head filter, the critical-first scan and the legacy tier chain
   share, so every path decides identically for the same
   candidate/free-slot pair (AC3).
3. **Pin** — a positively classified leaf in the band still has to wait
   for the **same single slot** to be continuously free for the full idle
   threshold (per-slot identity, WL-0MSG7P9N8009PCKG), then the tick
   admits the band as a **pin** (`probeLeafAuditAdmission` →
   `LeafAuditAdmission` → `ctx.leafAuditAdmission` →
   `pinnedAuditItemId`). The pin reserves the relaxed slot for THAT item
   alone (`auditPinAdmits`): every non-audit tier is ineligible
   (implement/plan/intake, critical, scheduled prompts, stalled-resume),
   and the audit tier admits no other candidate. A relaxed tick whose
   pinned item cannot dispatch ends neutrally (`LEAF_AUDIT_PIN_HOLD_REASON`,
   header token `leaf-audit-pin-hold`) — never `no-candidate`, so no
   no-candidate cooldown and no strike.

   Only the **threshold-tracker** branch relaxes on this path: the
   proxy-idle-age branch (`local_idle_seconds`) deliberately keeps the
   configured capacity. The opt-in `downtimeLeafAuditImmediate` toggle is
   the documented exception (see the next subsection).

**Coordination path (leader) — identical semantics, offered pin.** The
leader dispatches from the shared coordination offer file, so its relaxed
slot must be pinned to an item that is actually **offered**
(WL-0MVV1F130009VZ1P). `probeCoordinationLeafAuditAdmission` scans the
offers in file order with the leader's own dispatch-time re-validation
seams (`fetchItem` → `classifyItemForDispatchDetail` → host-budget audit
admission (`getActiveAudit`) → `getAuditCandidateScope` → `classifyAuditScope`) and
admits the first offer that is an eligible root audit candidate with a
trusted `'leaf'` scope. No new ranking, no second eligibility definition.
**Parity requirement:** for an identical payload/candidate set the direct
and coordination paths must decide identically — same classifier, same
single-flight, same scope lookup, same pin — and emit the same
`leaf-audit-admission` evidence. Pinned by the *parity — the direct and
coordination paths decide identically* group and *records the same
`leaf-audit-admission` evidence as the direct path* in
`coordination-dispatch.test.ts`.

**Fail-closed rules (never relax past a refusal).** The band admission and
both per-item gates return `false`/no-admission — restoring today's
behaviour exactly — for every case below; each is also pinned in
`downtime-worker.leaf-audit.test.ts`:

| Case | Outcome |
| --- | --- |
| `freeSlots >= DOWNTIME_AUDIT_MIN_FREE_SLOTS` | eligible, **no** scope lookup (AC1) |
| `freeSlots < DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS` | ineligible, no lookup |
| leaf band, trusted `'leaf'` scope | eligible via the band |
| leaf band, `'parent'` scope | skipped (fail-closed; `audit-tier-budget-skipped` token) |
| leaf band, `{ok:false}`/thrown/absent scope lookup | skipped (fail-closed — treated as parent) |
| active audit in flight (single-flight) | no admission |
| live contention / prefill-gate waiters / prefill pacing deferral | no admission |
| `needsProducerReview === true` candidate | no admission (never relax a budget-exhausted item) |

**Decision-log tokens.** The relaxed band emits **non-blocking**
observations (never a blocking header token, never a strike):

| Token | Meaning | Key fields |
| --- | --- | --- |
| `leaf-audit-admission` | The tick relaxed its required-free-slots gate for ONE pinned leaf audit. | `freeSlots`, `thresholdMetCount`, `requiredFreeSlots`, `leafAuditItemId`, `leafAuditScope: 'leaf'`, `leafAuditImmediate` |
| `audit-tier-budget-skipped` | The audit tier was skipped for a slot-budget reason — in the leaf band because the only candidate is a `parent`/unclassifiable (the audit tier's 2-slot minimum is exactly why). | `skippedTier: 'audit'`, plus the same slot/threshold fields and `leafAuditItemId` / `leafAuditScope` |

Both tokens are emitted on **both** the direct and the coordination path;
the coordination path additionally attributes per-offer rejections with the
`audit-slot-min` gate on the terminal decision entry (see *Empty-offer &
skipped-tier attribution*).

**Dependency status.** The per-slot identity dependency LP-0MSORPUMX002LLIA
is **resolved** — the proxy serves `slots: [{slot_id, is_processing}]` and
herdr trusts that payload per the fail-closed contract WL-0MUXVPXAZ005RESW;
same-slot stability is guaranteed by the per-slot idle tracker
(WL-0MSG7P9N8009PCKG) that the band evidence (`thresholdMetCount`) reads.

**Tests.** `downtime-worker.leaf-audit.test.ts` pins the classifier and its
fail-closed defaults, the leaf-band budget, `auditItemEligible` across the
three selection paths (AC3 agreement group), the pin semantics, the tick
admission with the single-tier pin (AC1/AC2), same-slot identity (AC5),
the non-blocking observation tokens (AC4) and the full fail-closed matrix
(AC3); `coordination-dispatch.test.ts` pins the leader-path probe and the
direct/coordination parity (C5). The closing verification slice (C8,
WL-0MVV1F2W5001883R) adds three end-to-end gates to the leaf-audit suite: the
**pre-change baseline parity** group (AC2 — parent-audit and non-audit
action+reason unchanged on the 2-of-3-free and all-free fixtures), the
**parent AC6 traceability** group (AC5 — one targeted assertion per listed test
obligation: classification, children-query failure → parent gate, per-slot
tracker integration, race-accepting toggle) and the test that pins the
**scripted decision-log scenario**
(`packages/herdr/scripts/leaf-audit-decision-log-scenario.ts`, AC3). The
scenario drives the real worker tick against fixed payloads and prints the
decision-log excerpts reported on the parent work item:

```bash
npx tsx packages/herdr/scripts/leaf-audit-decision-log-scenario.ts
```

**Waiting for the fire-and-forget log is event-driven, never a fixed sleep
(WL-0MW0YD2T6004FRDJ).** The worker writes decision entries with
`void recordDecision(...)`, so `tick()` can resolve before an append lands.
The scenario used to read the log back after a fixed 25 ms sleep; on a
saturated host (load avg 14–23 from a concurrent full suite) the append
sometimes landed later, the captures came back empty, and the suite went red
on the same tree that passed on `--rerun-failures`. The scenario now injects
`deps.recordDecision` — delegating to the same production
`appendCoordinationLogEntry` path, only with an optional simulated delay —
tracks every append the tick starts and awaits them all
(`settleDecisionWrites`, re-checking for appends queued behind an in-flight
write) before reading the log back. A slow append only makes the run slower.
`downtime-worker.leaf-audit.test.ts` pins it with a scenario run under a
150 ms per-append delay: the same three reason tokens (`leaf-audit-admission`,
`audit-tier-budget-skipped`, `slots-unavailable`) are still captured with the
same dispatch outcomes.

**AC traceability (parent WL-0MSORQ8Y4004YT63).**

| AC | Implementation | Pinned by |
| --- | --- | --- |
| AC1 children-query fetch, fail-closed | `getAuditCandidateScope` dep + `classifyAuditScope` (fail-closed `'parent'`) | `downtime-worker.leaf-audit.test.ts` (classifier + fail-closed defaults) |
| AC2 leaf = ≥ 1 slot | `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS = 1`, `isLeafAuditSlotBand`, `auditItemEligible` | leaf-audit tests (1-free leaf dispatch, parent/unknown skip) |
| AC3 parent = all/2-slot gate unchanged | `DOWNTIME_AUDIT_MIN_FREE_SLOTS` unchanged; per-item gate stops doing lookups at/above it | selection-paths-agree tests |
| AC4 same-slot stability | per-slot idle tracker (WL-0MSG7P9N8009PCKG) + band evidence | same-slot-identity worker tests |
| AC5 opt-in race-accepting variant | `downtimeLeafAuditImmediate` (default OFF) | `settings.test.ts` + `downtime-worker.leaf-audit.test.ts` ON/OFF matrix |
| AC6 tests | classification, fail-closed, per-slot tracker integration, toggle | the suites named above + the closing C8 traceability group |
| AC7 documentation | this subsection, `packages/herdr/README.md` (*Leaf-aware audit minimum*), code comments | this document |

### Leaf-audit admission: the opt-in race-accepting toggle (WL-0MVV1F1P1005PO5M)

**Context.** A leaf audit candidate (an item with **no children**, classified
by `classifyAuditScope` from `wl show <id> --children --json`) is audited by a
single Pi session, so one free slot suffices
(`DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS = 1`, C3). By default (C4,
WL-0MVV1F0HK009JQAP) the tick still requires that
slot to have been **continuously free for the full `downtimeIdleThresholdMs`**
(same-slot identity from the per-slot idle tracker) before it admits the tick
for that one pinned leaf audit.

**Setting.** `downtimeLeafAuditImmediate` (plugin settings,
`~/.config/herdr/worklog-plugin.json`) — boolean, default **`false`**
(`DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE`); absent or malformed (a string, a
number, `null`) resolves to `false`. Re-read live on **every** tick, so turning
it on/off applies without a plugin restart.

**Race trade-off (opt-in only).** With the toggle **ON** a positively
classified leaf audit dispatches on **one trusted free unowned slot
immediately** — it does not wait the idle threshold, and therefore races any
interactive request for that slot: the request may take it, and the audit's
first call then falls back to the remote model. The default stays OFF so the
fail-closed policy (parent AC5) is unchanged; onboarding this variant is an
explicit operator decision, never a default.

**Nothing else is relaxed.** The toggle bypasses the threshold **wait** only.
Every refusal still applies on both settings: unusable per-slot detail
(`slots: []` / `slots_stale: true` → `slots-unavailable`),
`capacity_hint: "saturated"` (→ `capacity-saturated`), live contention
(`contention_queue_depth > 0` / `prefill_gate_waiters > 0`), the prefill
serialisation gate (`evaluatePrefillPacing`), owned slots
(`countFreeUnownedSlots` excludes them), the proxy-owned audit budget
(`GET {proxyUrl}/llama/local/audit/availability`; the legacy `maxAudit` cap only
under `HERDR_AUDIT_LOCAL_BUDGET=1`) and a
`parent`/unclassifiable candidate. The relaxed slot stays **pinned** to that
one leaf audit (`ctx.leafAuditAdmission`, the C4 single-tier pin), so no
implement/plan/intake pane can consume it.

**Observability.** The `leaf-audit-admission` decision-log token carries
`leafAuditImmediate` next to `freeSlots` / `thresholdMetCount` /
`requiredFreeSlots` / `leafAuditItemId` / `leafAuditScope`, so a relaxed tick
is attributable to the toggle from the log alone; when the band holds only a
parent candidate the `audit-tier-budget-skipped` observation carries the same
field.

**Tests.** `settings.test.ts` pins default/parse/round-trip and the
absent/malformed → `false` fallback;
`downtime-worker.leaf-audit.test.ts` pins OFF parity with C4, the immediate
ON admission (including under proxy idle-age authority), the live per-tick
read and the full fail-closed matrix under ON.

### Soft-delete exclusion (SA-0MUJBLZC60085DI9)

Every dispatch path excludes soft-deleted items — those with a non-empty
`deletedBy` (set by `wl delete`, which may leave the item's `status`
untouched). `isSoftDeleted()` (trim-aware) is applied in
`classifyItemForDispatch` (the Herdr-head and coordination paths) and in every
`select*` helper (audit, implement, plan/intake, critical). The parse helpers
(`parseNextCandidatesOutput`, `parseImplementCandidatesOutput`,
`parseCriticalCandidatesOutput`, `parseAuditCandidatesOutput`,
`parseShowItemOutput`) carry `deletedBy` to those filters, and the fetcher's
`normalizeItem` preserves it so the live Herdr head carries the field. Before
this guard a deleted item whose status was not `deleted` could be re-selected
and worked a second time. The guard is a neutral sequential filter (never a
strike, never `no-candidate` metadata) and is a single-field check, so it has
negligible cost.

### Producer-review gate (WL-0MTIAL65N004T22F)

Every dispatch tier — audit, critical (including its dependency-frontier walk), implement,
plan, and intake — excludes items with `needsProducerReview === true`. Classification
(`classifyItemForDispatch`) and every `select*` helper check strict `=== true` only, so
absent/false/undefined remain dispatchable. Parsers preserve the flag via `Boolean(...)`
coercion; a missing or unparseable field never crashes the dispatcher. The coordination
leader path equally skips review-gated entries (retaining them for later re-offer after the
flag is cleared). The filter report is "no candidate" (not a `wl-error` strike) and the
no-candidate cooldown is not triggered while review-gated work exists.

**Live Herdr-head thread (WL-0MU72WJ8C0005GIE).** The flag reaches
`classifyItemForDispatch` on BOTH dispatch paths. The normal scan in
`dispatchFromHerdrList` builds its `DowntimeItemInfo` field-by-field from the Herdr
head item, so it must thread `needsProducerReview` explicitly; the offer path
(`computeMostImportantItem`) passes the item object directly, so it always honoured
the flag. Before the threading fix (`022f1b24`) the two paths disagreed and the live
path auto-dispatched a `needsProducerReview: true` item — the regression suite
(`needsProducerReview === true blocks a non-critical item…`) pins the agreement.

### Review-queue depth gate — producer review policy (WL-0MT2UQWOR007CYY9; live-path rewire WL-0MTTSWC1X005P4VD)

The **producer review policy**: while the root-only `completed`/`in_review` queue is deep
(at/over `browseItemCount`, default 20), new NON-CRITICAL `implement` work is held back so
the review bottleneck can drain; audits (the queue drain), `plan`, `intake`, scheduled
prompts and **critical** implements flow unconditionally. A deep queue with nothing
audit-needed reports the neutral reason **`review-queue-hold`** (never `no-candidate`), so
the no-candidate cooldown is never entered while the queue drains and polling resumes the
moment the queue thins.

- **Counting:** root-only `wl list --status completed --stage in_review --root-only --json`
  per worklog root; `browseItemCount` is re-read live from settings each dispatch
  (`DEFAULT_BROWSE_ITEM_COUNT = 20`). **Fail-closed:** a count-query failure activates the
  gate (only critical implements remain eligible) — same convention as the code-freeze
  "ambiguous ⇒ frozen" rule.

> **Child coverage is display-only (WL-0MUBVH8QG0020H9L):** a `completed`/`in_review`
> child never enters the audit tier — it is *covered* by its parent's fresh audit
> (rendered as a dimmed parent-audit symbol in the worklist). Coverage is derived at
> read time by the shared `isCoveredByParent`/`isAuditFresh` predicates; nothing is
> persisted and the root-only dispatch query is unchanged (plus a belt-and-suspenders
> client-side `parentId` exclusion in `selectAuditCandidate`). Durable reporting of
> uncovered children is out of scope here (WL-0MUBVH9FV0027COG).
- **Shared gate implementation** (`readReviewQueueGate` / `isImplementHeldByReviewGate` in
  `downtime-worker.gates.ts`): ONE bounded `wl list` per dispatch/offer computation, applied
  identically on every dispatch path — `dispatchFromHerdrList` (direct Herdr-head
dispatch), `computeMostImportantItem` (coordination check-in offer) and
  `dispatchFromCoordination` (leader dispatch, gated per **offer's own root** via the
  per-root count — `createDowntimeDeps.getReviewQueueCount` targets the passed root with
  `buildWlArgsForRoot`). The legacy tier chain (test-compat fallback) consumes the same
  shared read rather than a second call site. A held implement entry is KEPT (never
  removed/dropped like a freeze or stale offer) so dispatch resumes the moment the queue
  thins.
- **Neutral reason semantics:** `review-queue-hold` is treated by the worker exactly like
  the code-freeze skip — no strike, no cooldown, keep polling. In coordination mode the
  no-candidate probe (WL-0MTEZ4XZJ006Y9U7) treats a `reviewQueueHold` result as
  "not an empty backlog" (no pause); `runCoordinationCheckIn` removes the own entry when
  only held implements remain (nothing offerable) and re-offers on the periodic cadence.

#### Sprint-complete auto-disable REMOVED (RCA root cause A, WL-0MTTSWC1X005P4VD)

Sep 8→9 the sprint-complete auto-disable (parent WL-0MTHSHN5V008R5L0) wrote the
`.herdr-downtime-disabled` marker and **early-returned before leader-election/check-in**
when root-only `completed/in_review` reached `browseItemCount`, halting ALL dispatch AND
check-ins — ContextHub went silent ~21:53Z→07:11Z with zero log lines. That auto-disable is
**removed** from the worker tick; queue depth must never stop audits, plan, intake, critical
implements or coordination check-ins. The `.herdr-downtime-disabled` marker is now written
ONLY by the manual `d` toggle (per-instance durable disable, WL-0MT5SFP990001FNW) and is
honoured live and across restarts — it is never derived from queue depth. The worklist
header's "sprint complete" banner is display-only (a review-queue-depth indicator); it no
longer writes/clears the marker. If a genuinely distinct sprint-complete signal is ever
desired it must be a separate, explicit mechanism (follow-up, out of scope here).

#### Offer-only mode (downtimeOfferOnly) - WL-0MWDDHOK6009GJCC

A herdr instance whose downtime dispatch is deliberately switched off
(`downtimeEnabled: false` or a live manual `d` disable marker) normally produces **no
coordination offer at all**: the enabled/disable gate returns before the leader
election/check-in, so the fleet leader cannot see that root's backlog. The only
workaround used to be hand-registering the root in `downtimeWorklogRoots`, which
duplicates a source of truth the instance already knows. Typical deployments: a
desktop instance that must not run agents locally (no local model capacity, contested
GPU, machine in use) and a laptop kept only as a viewer.

`downtimeOfferOnly` (default `false`) closes the gap. When dispatch is disabled AND
`downtimeOfferOnly: true`, the tick performs the **coordination check-in only**: it
computes and writes/refreshes this instance's `entries` offer via the same
`computeMostImportantItem` computation, filters and staleness semantics as an active
instance (`runCoordinationCheckIn`, unchanged cadence — the non-leader 5-min default,
WL-0MTMPSCL8000O45H; AC6), then stops. A passive instance **never** polls the llama
proxy, takes the leader lease, runs a CAS claim, writes a dispatch marker, reserves
capacity or spawns a pane — the gate routes these ticks through
`runOfferOnlyCheckIn` *before* the election/poll/dispatch phases are reachable (fail
closed in code, not by convention; AC3). The knob is re-read every tick, so a settings
change applies without a plugin restart (AC1).

Composition notes:

- **Fail-open (AC5).** A failed offer computation (`{ok:false}`) or coordination write
  keeps the previous entry intact, never throws out of the tick and never removes
  another instance's entry.
- **Leader-side compatibility (AC6).** The elected leader's dispatch-time re-validation
  (`fetchItem` → `classifyItemForDispatch` → gates) and its 24 h `hasPeerOffer`
  liveness predicate are unchanged — an offer from a passive instance is
  indistinguishable from an active one at dispatch time, so no leader change is
  required and no second selection path exists.
- **Transient quiescence.** Offer-only never renews or takes the lease. An instance
  that already HELD the lease when the mode was switched on keeps it until the 5-min
  TTL expires (nothing renews it), so dispatch may pause for up to one TTL before a
  new election — automatic, safe, and inherent to "the passive instance must not
  dispatch or lead".
- **Prefer over `downtimeWorklogRoots` when the root's instance is running but
  passive.** `downtimeOfferOnly` removes the operational need to maintain the registry
  for such roots: the instance advertises the work it can see itself. The two
  mechanisms are independent and compose — see the registered-root discovery section
  above for when the registry is still the right tool (roots with **no** running herdr
  instance at all).

### Critical-first tier & freeze split-by-skill

> **Scope note (WL-0MTK1ILM2009QYB2):** "critical first" now lives INSIDE the
> Herdr ranking — smart-selection orders critical items at the head of every
> root's Herdr list, so the dispatcher's first-classifyable list item IS the
> critical item whenever the root has one (no separate critical lookup or
> global pre-tier override remains on either dispatch path). The historical
> leader-side critical lookup described below was retired with the
> coordination tier ordering; the freeze split-by-skill rule below still
> applies verbatim as a sequential filter (frozen → audit/implement offers
> and candidates are skipped, plan/intake still dispatch).

**Critical escalation in the Herdr-head contract (WL-0MU6UL3XY001M3VT).**
Critical items are mandatory-always in the Herdr head, but a *non-safety*
filter can still exclude one from dispatch — most notoriously a **stale
dispatched marker** (a previous dispatch was rolled back / the implementing
agent aborted and reset the item to `open` while the standing marker
remained). Before Herdr-head migration (WL-0MTK1ILM2009QYB2) the legacy
critical-first tier re-looked-up the highest-priority open critical item
from outside the head; that tier is unreachable today because the head is
never empty. The result was silent starvation: a critical item blocked by a
stale marker (or the review-queue hold) sat indefinitely while
lower-priority work consumed each idle window (2026-09-18 RCA: three open
critical items undispatched for 30+ hours).

What the contract now guarantees:

1. **Non-safety filters are bypassed for critical work.** Within one idle
   cycle, the direct dispatcher (`dispatchFromHerdrList`) and the
   coordination offer computation (`computeMostImportantItem`) both run a
   **critical-first scan** over the Herdr head's open critical items
   (`selectCriticalFirstCandidates`) — deterministic lowest-`sortIndex`
   first, matching the historical critical-tier ordering — and dispatch /
   offer the first one that passes. The dispatched-marker exclusion and the
   review-queue depth hold are deliberately **not** applied to it (they are
   the non-safety filters named in AC1); the pre-dispatch CAS claim still
   serialises concurrent panes.
2. **Safety gates still block.** The scan applies ONLY the safety gates:
   `needsProducerReview === true` excludes the candidate; the code-freeze /
   ambiguous split-by-skill rule pauses audit/implement-kind candidates
   while plan/intake/risk-effort prep still dispatches (Q1); per-tier
   free-slot minimums gate the dispatch path; the CAS claim and
   per-process single-flight guards are unchanged. The proxy-owned audit
   budget gate remains audit-tier scoped (an open
   critical item is never audit-kind, so matching the legacy tier ordering
   it escalates even while an audit is in flight).
3. **No second ranking is introduced (AC3).** Scanning never re-ranks
   against a separate `wl list` lookup — candidates come only from the
   Herdr head, and only the critical group is re-ordered (by `sortIndex`).
   `computeMostImportantItem` returns the critical item as the instance's
   offer, so the coordination leader (which validates offers at
   dispatch-time without a marker check) dispatches it.
4. **A critical `completed`/`in_review` (audit-kind) item is out of the
   scan's scope** — it is handled by the normal audit tier, so the
   audit-freshness and host-wide audit-budget gates keep acting on it unchanged.

**In-flight guard — the marker bypass is bounded, not unconditional
(WL-0MUBEZ6PE002WLP4 / F3 WL-0MUBVKXQJ000L8EO).** The unconditional bypass
above traded starvation for a *duplicate-dispatch window*: a critical item
whose `status` reverted to `open` at its marker's stage (H5 — an aborted
`implement.py start` reset, a `wl reviewed <id> true` release, a rolled-back
dispatch) while its dispatch pane was still live was re-selected by the
critical-first scan, the CAS claim succeeded (the DB genuinely said `open`),
and a **second pane spawned for the same in-flight item** (H1+H5, confirmed by
the F1 RCA). The critical-first loop (and the normal loop for critical
candidates) now consults an **item-scoped** in-flight signal before
escalating, via `evaluateCriticalFirstGuard`:

| # | Condition | Decision | Reason |
| --- | --- | --- | --- |
| 1 | a live `working` downtime pane whose label suffix is the item id | **skip** | `in-flight-pane` |
| 2 | pane query succeeded and found no such pane | **escalate** | `no-live-pane` |
| 3 | pane query failed/unparseable, marker fresh (age ≤ `markerStaleWindowMs`) | **skip** | `in-flight-unverified` |
| 3b | pane query failed/unparseable, marker stale/absent | **escalate** | `marker-stale-escalation` |

This is deliberately **neither blind fail-closed nor blind fail-open**: a
duplicate is impossible while a pane is proven in-flight, and escalation is
never permanently starved (a pane-query outage only defers it until the
marker goes stale — bounded by `markerStaleWindowMs`, default 24 h, clamped
1 h – 7 d; the same bound documented under "Rolling log trimming, retention & rotation"). It is
benign in practice because pane spawn itself needs herdr, so a persistent
pane-query outage also prevents dispatch.

The guard is **item-scoped and gated on a non-terminal (`working`) agent** —
it never uses the global running-pane count as a dispatch limit (the
WL-0MU2EP6JL006A1U3 invariant is preserved: `count` remains the owner-lease
qualifier only). Panes whose agent is absent, `done`, or `exited`, and idle
or not-yet-started agents, do **not** block dispatch (no idle-pane
deadlock).

The signal is resolved **once per idle cycle** from the same `herdr pane
list` read already used for the owner-lease qualifier
(`getRunningDowntimePanes`, now returning the parsed `records` alongside
`count`/`paneIds`) and threaded into both dispatch loops. A resolver failure
or an unwired dep resolves `{available:false}` and the decision table falls
back to the marker TTL — the resolver never throws into the dispatch loop.

The guard covers **both dispatch paths** (AC5 names both): the direct
Herdr-head dispatcher above, and the **coordination path** (WL-0MUBVKYH5009CGBI
/ F4). On the coordination path the item-scoped signal is resolved **per offer
root** — never the leader's root — preserving the cross-root invariant
(WL-0MTQ14W7L003II5A):

- `computeMostImportantItem` (the owner's check-in offer) skips an in-flight
  critical item and offers its next dispatchable head item instead, returning
  `{ok:true, inFlightHold:true}` when ONLY in-flight criticals remain (a
  non-empty backlog — never `noCandidate`, so no cooldown);
- `dispatchFromCoordination` (the leader) **re-checks at dispatch time** and
  rejects an offer whose pane appeared after the offer was computed (the
  TOCTOU gap), keeping the entry — the offer is still valid once the pane
  finishes. When every surviving offer is in-flight the terminal reason is the
  neutral `in-flight-pane` (never a strike/cooldown).

The leader-side re-check blocks only a **proven** live working pane; an
unavailable query does not stall all coordination dispatch (the owner's offer
computation already applied the marker-TTL fallback).

> **Post-fix verification:** the repeatable duplicate-dispatch scan and its
> results are recorded in
> [downtime-dispatcher-post-fix-verification.md](downtime-dispatcher-post-fix-verification.md)
> (WL-0MUBVL5770009DO9 / F7).

#### Dependency-frontier guard — display includes blocked items, dispatch never targets one (WL-0MWWMPBL8003X59M)

The worklist **deliberately shows** dependency-blocked items
(WL-0MV6TFX0600145M2): an operator must see that an item is waiting on a
blocker. Dispatch is the opposite: a critical item with a live outbound
`depends-on` edge to a non-terminal blocker must **never be the dispatch
target or an offer at itself**. At `plan_complete` with in-cap risk/effort it
would otherwise classify as `implement` and burn a whole agent session on work
it cannot legally do (parent WL-0MWWLLGD2001QKAL; observed on
`AH-0MWWARFUK009KQM7`).

**The invariant: display includes dependency-blocked items, dispatch never
targets one — on every path.**

`resolveHeadDependencyFrontier` (`downtime-worker.dispatch-filter.ts`) is the
ONE place the head/coordination paths consult `depends-on`. It reuses the
legacy frontier walk (`resolveDependencyFrontier`) so the
nearest-open-dispatchable-blocker semantics, the implement caps, the
producer-review exclusion and the cycle/depth bounds are defined once. Every
caller resolves through that helper — they cannot drift:

| Path | Where | Behaviour |
| --- | --- | --- |
| Direct dispatch — critical-first scan | `dispatchFromHerdrList` | redirects to the nearest open blocker (with ITS stage-appropriate skill), or dispatches nothing; a blocked item is never the target |
| Direct dispatch — normal scan | `dispatchFromHerdrList` | skips a dependency-blocked critical item (the critical-first scan owns the redirect) |
| Offer computation — critical-first scan | `computeMostImportantItem` | offers the nearest open blocker, or nothing |
| Offer computation — normal pass | `computeMostImportantItem` | rejects a dependency-blocked critical item with the `dependency-blocked` gate token |
| Own-backlog fallback / audit-batch continuation / registered-root sweep | `dispatchFromOwnHead` (`downtime-worker.head-scan.ts`) | skips a dependency-blocked critical item; the blocker is dispatched from its own root's head |

**Fail closed for the item, continuable for the tick**
(WL-0MXFE9MVF002AX4Y). A `wl dep list` failure (thrown lookup or the legacy
`null` signal) produces **no dispatch of that item** and is recorded with the
stable `dependency-lookup-failed` reason — the dispatcher never falls through
to a silent wrong target. Because the failure is scoped to ONE candidate, it is
a **continuable hold**, not a tick abort: the scan records it
(`HeadScanHolds.dependencyLookup` on a head scan, a per-offer
`offerRejections` token in the leader's offer loop) and steps to the next
candidate/root, so one broken item can never starve the fleet. When nothing
else dispatches, the tick still reports `dependency-lookup-failed` — never
`no-candidate`, so no empty-backlog cooldown is armed for a broken read. The
offer path surfaces the same token as its `EmptyOfferAttribution.reason`. A
chain that legitimately bottoms in closed / non-dispatchable items simply
dispatches nothing at that candidate; a LIVE edge (`dependency-blocked`) on the
leader's offer loop is a continuable, quarantined hold since WL-0MXYKKJGH000TMMS
(see *Continuable vs terminal outcomes* above).

**Foreign (cross-project) blockers are read from the edge, not from
`wl show`** (WL-0MXFE9LYA0064APG). A blocker whose id belongs to a sibling
project's store never appears in THIS store, so a `wl show` against the
local store can only report "not found" — the old read turned every foreign
blocker into `dependency-lookup-failed` and starved the whole schedule.
`wl dep list <id> --json` already resolves a foreign target and reports its
own `status` and `stage`, so `fetchCriticalBlockers` builds the
`CriticalCandidate` from those edge fields and runs **no `wl show`** for a
`foreign: true` edge. The distinction that matters:

| Foreign edge | Read | Outcome |
| --- | --- | --- |
| `foreign_dependency: resolved`, terminal `status`/`stage` | answered by the edge | not an active blocker → dispatch proceeds |
| `foreign_dependency: resolved`, live `status`/`stage` | answered by the edge | `isActiveBlocker` → `dependency-blocked` |
| `foreign_dependency: unresolved` (sibling store read, item absent — reported `deleted`) | answered by the edge | terminal → dispatch proceeds |
| `foreign_dependency: unavailable` or absent | **not trustworthy** | `dependency-lookup-failed` (fail closed) |

A foreign-edge read is therefore only ever "failed" when the resolution
itself is untrustworthy — never merely because the item is foreign. Local
edges keep the `wl show` enrichment (the frontier walk needs
risk/effort/sortIndex), and a local `wl show` parse failure still throws.

**Display is untouched.** No candidate is removed from the Herdr head or the
worklist: the guard only decides whether a *dispatch/offer* happens, so the
operator still sees every blocked item (and can clear its blocker).

#### Claim-boundary dependency re-check (WL-0MWWMPCD2008HSSP)

The selection guards above cannot cover an offer computed by a **peer
instance**: the leader claims and spawns an offer it did not compute, and the
item re-fetch seam (`fetchItem` → `classifyItemForDispatchDetail`) carries no
dependency-edge information. So the LAST gate before the CAS claim — inside
`dispatchClaimedTier` (`downtime-worker.dispatch-claims.ts`) — re-checks the
candidate's outbound `depends-on` edges through the new
`recheckDependenciesForClaim` (`downtime-worker.claim-dependency-guard.ts`):

| Situation | Verdict | Decision-log reason |
| --- | --- | --- |
| No live outbound `depends-on` edge | claim/spawn proceed | — |
| A live edge (target not `completed`/`deleted`, stage not `in_review`/`done`) | refused BEFORE the claim | `dependency-blocked` |
| `wl dep list`/`wl show` throws, or the legacy `null` signal | refused (fail closed) | `dependency-lookup-failed` |
| AUDIT kind | exempt — it re-checks freshness (`hasFreshAudit`) and audits terminal items | — |

Both refusals are **neutral**: no CAS claim, no marker, no pane, no
try-strike and no non-terminal cooldown. `dependency-blocked` ends the tick on
its token; `dependency-lookup-failed` is a **continuable hold** — the leader
records it on the decision entry, steps to the next offer/root and only
reports the token when nothing else dispatches (never `no-candidate`, which
would arm the empty-backlog cooldown). Either way the next idle tick simply
re-checks.

**One read per candidate per tick.** Each dispatch entry point creates ONE
`DependencyRecheckMemo` and passes it to `dispatchClaimedTier`; the F2
selection guard (`resolveHeadDependencyFrontier`) and the claim guard share it
through `memoizeBlockerFetcher`. A candidate a tick inspects twice (e.g. a
critical item walked by the frontier guard and then claimed, or an offer the
leader refuses and later sees again in its own-backlog fallback) therefore
costs exactly one `wl dep list`.

**Critical-first dispatch (WL-0MT3FM8VA005XBHE):** before the non-critical
implement/plan/intake tiers, the leader looks up the highest-priority open
**critical** item at ANY stage via `wl list --priority critical --status open
--json` (which — unlike `wl next` — does NOT exclude dependency-blocked
items) and dispatches it with the **stage-appropriate skill**:

- `idea` → `/skill:intake <id>`
- `intake_complete` → `/skill:plan <id>`
- `plan_complete` → `/skill:implement <id>` (only when risk ≤ Medium AND
  effort ≤ Medium — the F2 caps are retained for the implement kind)

Selection is **deterministic**: a shared round-robin cursor over the
`critical` priority group (`.worklog/downtime-round-robin.json`, see
WL-0MSSRED76008LGB6). The tier needs ≥ 1 free slot (single-pane tier) and
flows through the same `dispatchClaimedTier` pipeline as every other tier —
CAS claim with the stage-appropriate `TIER_EXPECTED` entry
(stale-claim aborts), dispatched-marker write before spawn — so the claim-
CAS, dispatched-marker change-guard, and single-flight guards compose
unchanged. The rolling-log kind is the skill-mapped
`implement`/`plan`/`intake` (never a distinct critical kind).

**Freeze split-by-skill (Q1):** while the code-freeze marker is frozen OR
ambiguous (fail-closed), a critical `plan_complete` (implement-kind)
candidate is SKIPPED — no new code changes land mid-release — but critical
`idea`/`intake_complete` (intake/plan-kind) candidates STILL dispatch: prep
work (intake/plan) is low-risk and allowed during a freeze, exactly matching
the non-critical plan/intake tiers.

**Caps retention (Q2):** a critical `plan_complete` item dispatches with
`/skill:implement` only when risk ≤ Medium AND effort ≤ Medium; an
above-caps critical item is not a valid candidate and the tier falls
through.

### Fair scheduling: global cross-project round-robin (WL-0MTJ7IEI80055V2V)

> **Retired for the coordination leader (WL-0MTK1ILM2009QYB2).** The cross-root
> round-robin cursor ordering below was a *second ranking* on the dispatch path
> and is removed: the coordination leader dispatches ENTRIES in round-robin
> order — originally raw file order, **superseded** by the whole-set rule in
> WL-0MWKY1839000JM5O below — iterating the offers inside each entry (v2: up to
> one nominee per bucket; see *Leader: iterating an entry's offers*).
> Cross-project interleaving is
> achieved by offer removal + re-offer: a dispatched offer is removed (only the
> last offer drops its entry) and the owner re-offers its next head at the next
> check-in, so the next cycle serves the next offer in the file. The cursor module
> (`downtime-round-robin-by-root.ts`) is LIVE on the dispatch path (the per-tier
> second ranking `sortEntriesByRoundRobin` is deleted — WL-0MWFIZ8H5005FVNN):
> `selectFairShareRoot` orders the offers (pure read, no write; the fair-share
> allocator replaced the least-recently-served selection —
> WL-0MXPE8EC90057W3N) and `advanceRoundRobinCursor` charges the dispatching
> root on every consumed offer (`dispatched` / `spawn-failed` /
> `marker-write-failed`), never at selection. The historical description below
> is retained for the record, updated to the dispatch-driven charge.

**Enforced rule: rotate the whole admissible candidate set, fair-share ordered
(WL-0MWKY1839000JM5O; fair-share allocator WL-0MXPE8EC90057W3N, parent
R3/AC4/AC5).** The leader does not rotate only the tick's first choice and then
fall through in coordination-file order. `orderCoordinationEntriesForDispatch`
(`downtime-worker.fairness.ts`) orders the **entire** entry list from
`orderRootsFairShare` — the fair-share/deficit allocator over the cursor state:

- **Highest accrued credit first** (`fairShareCredit`): the even share of the
  last `FAIR_SHARE_WINDOW_SIZE = 64` consumed dispatches
  (`history.length ÷ candidateRootCount`) minus the root's own served count in
  that window. Every dispatch to a peer raises the even share while a skipped
  root's count stays put, so a skipped root accrues credit; equivalently, the
  root with the **lowest served count in the sliding window** is served next.
  This deficit accounting is what keeps a root from exceeding its fair share
  over a sequence of dispatches.
- Then **least-recently-DISPATCHED root first** (unknown/new roots have no
  `lastServed` and sort first, so a project with no dispatch history is never
  penalised); ties alphabetical.
- **Stable within a root** — entries of one root keep their coordination-file
  order, and entries with no candidate root stay last.

The cursor file (`downtime-round-robin-by-root.json`) is schema v2:
`{ "version": 2, "roots": { "<root>": { "lastServed" } }, "history": [ { "root", "at" } ] }`.
`lastServed` is the legacy per-root timestamp field kept readable for the
transition; a v1 flat `{ "<root>": ISO-8601 }` file is migrated on read.
`history` is the bounded sliding window that drives the allocator; `advanceRoot`
appends to it (dropping the oldest entry past 64) in the SAME critical section
as `lastServed` and the run ledger, so the allocator, the run ledger and the
dispatch log cannot drift. Fail-open: a missing/unreadable/corrupt cursor
degrades to empty state (all roots tie on served count and sort alphabetically)
and never blocks dispatch. The registered-root sweep orders the registry inside
the merged candidate universe (offer roots ∪ registered roots) with
`orderRootsFairShare`, so its credit accounting uses the same active roots as
the offer path. `orderRootsLeastRecentlyServed` / `selectLeastRecentlyServed`
remain exported for backwards compatibility but are no longer on the dispatch
path.

A root that is selected but whose offers are all held therefore cannot leave the
fall-through in raw file order: the next candidate is always the next admissible
root, not whichever entry happens to sit next in the file. Since
WL-0MXPE7FAE006263S, a **retained held-demand entry** (see *Held-demand
retention* under the coordination file) is included in `eligibleOfferRoots` and
in `orderRootsFairShare`, so held demand stays in the rotation and in the
fairness denominator rather than looking like no demand. A retained held-demand
entry has the shape `offers: []`, `workItemId: ""`, a stable `heldReason`
(`review-queue-hold` / `non-terminal-cooldown` / `attempt-budget-exhausted` /
`in-flight-hold`), the dispatch `windowSize` that produced the hold and an
absolute `heldUntil` TTL (24 h from first becoming held,
`DEFAULT_HELD_DEMAND_TTL_MS`); past `heldUntil` the next check-in or
`pruneDeadEntries` reverts it to removal. While retained it is a denominator
member only — its empty `offers` keep it undispatched — and the decision row
records `candidateRootCount`, `heldRoots` and `heldReason` so gate holds are
distinguishable from `no-candidate` (no demand).

**The twice-in-succession bound.** While **any peer root has an admissible
offer** — an active peer root whose offer passes every gate and can take the
slot — a root that has already dispatched **twice in succession** is deferred
behind its peers (`deferRunLengthCeilingRoot`, `RUN_LENGTH_CEILING = 2`). This
is an **ordering** rule, never a gate: it moves a ceiling root to the end of the
candidate order so the next genuinely admissible peer dispatches first. The
bound applies at **any** free-slot count, including the normal `freeSlots = 1`
band (WL-0MXPE6KG6009F689 removed the old `freeSlots > 1` / `surplusCapacity`
precondition): a peer's admissible offer is enough, because a single free slot
is one the peer can take. **Held-peer exception:** if every peer is held (no
admissible offer — each is gate-refused), the order is returned unchanged and
the ceiling root still dispatches; the run is recorded, and the decision row
carries an explicit `fairness-run-exceeded` reason token instead of silently
exceeding the bound.
The run length is read from the **machine-scoped run ledger**
(`~/.herdr/downtime/downtime-run-by-root.json`), not from the leader's own
decision log, so a leadership hand-off between roots cannot reset it
(WL-0MWT3Z9M9002Z9BF; see [Run-length source](#run-length-source-the-machine-run-ledger)).
Fail-open: a missing/unreadable/corrupt ledger falls back to the tail of the
leader's own ROTATED decision log (`readCoordinationLogAllEntries`), then to
`1`, so no deferral happens and dispatch proceeds. That fallback covers only
the upgrade / ledger-loss boundary — the next consumed charge recreates the
ledger (WL-0MWT54AR8005LMKN). The registered-root sweep uses the same ordered
candidate list and the same deferral helper, so the two paths cannot drift.

**The run-length ceiling is the only enforced fairness bound; the even share is
measurement-only (WL-0MXSUU7PP004ZOOM, verdict 1 of WL-0MXSI72TJ002NNH5).** The
fair-share allocator is **ordering-only**: `fairShareCredit` /
`orderRootsFairShare` / `selectFairShareRoot` rank and order the admissible
candidate set and never withhold an admissible offer. A root with an admissible
offer therefore keeps dispatching while every peer is gate-refused — including
above twice the served-project even share, because its own backlog can be
self-amplifying (the 2026-12-18 SorraAgents intake/plan loop recorded below). No
hard even-share bound is added; fairness never blocks, fails or delays a
dispatch.

**A selected-but-held root is never charged.** Selection
(`selectFairShareRoot` / `orderRootsFairShare`) is a **pure read**: it takes no
coordination lock and writes nothing, so a tick that selects
a root and consumes nothing leaves `downtime-round-robin-by-root.json`
**byte-identical**. Only a **consumed offer** charges the dispatching root, via
`advanceRoundRobinCursor` and the shared `isConsumedDispatchOutcome` predicate
(`dispatched` / `spawn-failed` / `marker-write-failed`). This is deliberate
(WL-0MWFIZ8H5005FVNN): the cursor records **last dispatch**, not last attempt, so
a root whose offers are all held receives no service and must not be penalised
for it. Charging a held root would park it behind the rotation while it had
nothing to dispatch, and would make the cursor disagree with the dispatch log.
Fairness for a held root comes from the held offer itself (the log names the
gate), not from the cursor.

**Accounting identity:** the cursor file, the machine run ledger and
`.worklog/downtime-dispatches.log` agree about who was served — every dispatch
row in the log corresponds to exactly one charge of that root's cursor entry,
and a charge never happens without a consumed offer (`dispatched` /
`spawn-failed` / `marker-write-failed`), while a selected-but-held root is
charged nothing. The run ledger is advanced in the SAME `advanceRoot`
critical section as the cursor, so the two files cannot drift
(WL-0MWT54AR8005LMKN).

**Per-project fairness metric (WL-0MWKY141H002LULI, parent
WL-0MWKE9VF800101V9 AC3).** Every coordination decision entry — a successful
dispatch as well as a `no-dispatch` refusal — records the fairness fields, so a
night's per-project distribution is auditable from
`.worklog/downtime-coordination.log` alone, without replaying the dispatcher:

| Field | On a dispatch | On `no-dispatch` |
|---|---|---|
| `outcome` | `dispatched` | `no-dispatch` |
| `selectedRoot` | the first **admissible** root — the root that actually proved admissible and served, i.e. equal to `dispatchingRoot` (parent AC5, WL-0MXPE8EC90057W3N: never a permanently held oldest root; an explicit registered-root sweep override still wins) | the fair-share selection (`null` when no candidate root existed) |
| `dispatchingRoot` | the root whose offer was consumed | **absent** (never fabricated) |
| `consecutiveRunLength` | the dispatching root's run length INCLUDING this dispatch (`1` = the previous dispatch went to a different root) | absent |
| `candidateRootCount` / `heldRoots` / `heldReason` | present only when a retained held-demand root exists (WL-0MXPE7FAE006263S) | same |
| `rootOfferSummary` | absent | present only when the tick's snapshot names at least one root (WL-0MXSUUC15006LB1J) |

**No-dispatch attribution telemetry (verdict 3 of WL-0MXSI72TJ002NNH5,
WL-0MXSUUC15006LB1J).** A `no-dispatch` refusal carries `rootOfferSummary`:
one `{ root, offerCount, heldReason? }` entry per known root, in snapshot
order, with the number of offers that root advertised (`0` for a retained
held-demand root, which also carries its `heldReason`) and entries for the
same root aggregated. It is **purely additive and optional** — the key is
absent when the snapshot is empty, names no root, or advertises no offer and
holds no retained held-demand entry (never fabricated), so an empty, rootless
or silent snapshot leaves the decision row byte-compatible with the
pre-feature shape. The summary is derived from the tick's **existing**
coordination-entry snapshot read inside `performDispatch` — no extra probe,
no extra lock and no dispatch delay; it never gates, reorders or admits a
dispatch, and an older reader simply ignores it. Dispatched rows keep their
existing shape and do not carry the field.

A successful dispatch is written as a non-refusal **observation**
(`blocking: false`, so the header token and the starvation tracker are
untouched) and is **never rate-limited** — every slot must be recorded. The
registered-root sweep records the same fields, with `selectedRoot` being the
sweep's own fair-share selection over the merged candidate universe (offer
roots ∪ registered roots) rather than the offer-list selection.

**Worked example: auditing a night from the decision log alone.** The fairness
fields are sufficient to reconstruct a night's per-root distribution without
replaying the dispatcher. Take this chronological excerpt from one root's
`.worklog/downtime-coordination.log` (fairness fields only, ellipses omitted):

```jsonl
{"outcome":"dispatched","selectedRoot":"/p/alpha","dispatchingRoot":"/p/alpha","consecutiveRunLength":1,"reason":"dispatched"}
{"outcome":"dispatched","selectedRoot":"/p/alpha","dispatchingRoot":"/p/alpha","consecutiveRunLength":2,"reason":"dispatched"}
{"outcome":"dispatched","selectedRoot":"/p/beta","dispatchingRoot":"/p/beta","consecutiveRunLength":1,"reason":"dispatched"}
{"outcome":"no-dispatch","selectedRoot":"/p/alpha","rootOfferSummary":[{"root":"/p/alpha","offerCount":1},{"root":"/p/beta","offerCount":2}],"reason":"review-queue-hold"}
{"outcome":"dispatched","selectedRoot":"/p/beta","dispatchingRoot":"/p/beta","consecutiveRunLength":2,"reason":"dispatched"}
{"outcome":"dispatched","selectedRoot":"/p/alpha","dispatchingRoot":"/p/alpha","consecutiveRunLength":1,"reason":"dispatched"}
{"outcome":"dispatched","selectedRoot":"/p/gamma","dispatchingRoot":"/p/gamma","consecutiveRunLength":1,"reason":"dispatched"}
```

Derive the distribution by counting the `dispatchingRoot` of the
`outcome: "dispatched"` rows and taking the maximum `consecutiveRunLength`:

| Root | Dispatches | Longest recorded run |
|---|---|---|
| `/p/alpha` | 3 | 2 |
| `/p/beta` | 2 | 2 |
| `/p/gamma` | 1 | 1 |

Three facts make the audit trustworthy:

- **`no-dispatch` rows never break a run.** They carry `selectedRoot` but no
  `dispatchingRoot`, so they are skipped when counting dispatches — the run
  reflected in `consecutiveRunLength` only counts actual dispatches (row 5 is
  `beta`'s second run because the intervening hold at row 4 served nobody).
- **The bound is self-evident in the data.** No row records a
  `consecutiveRunLength` above `2`, which is the enforced ceiling; the root
  switch from `alpha` (row 2) to `beta` (row 3) is the deferral taking effect
  after `alpha` reached two.
- **A held root is visible and uncharged.** Row 4 selects `/p/alpha` yet
  dispatches nothing, so no cursor charge and no `dispatchingRoot` were
  fabricated; the reason names the gate that held it, and its
  `rootOfferSummary` shows which roots advertised offers (and how many) on that
  refusal tick. A root that appears only
  in `selectedRoot` rows was selected but never served — because a successful
  dispatch now records the served root as `selectedRoot` (AC5), a permanently
  held root can appear in `selectedRoot` only on `no-dispatch` rows.

Count from the log alone; there is no need to read the round-robin cursor file
or re-run the dispatcher.

**Periodic fairness self-check (WL-0MXPE9D5Y001G1F1, parent
WL-0MXPCY08O002C0EQ R6/AC7).** The metric above *records* the evidence;
the self-check *checks* it. `downtime-worker.fairness-selfcheck.ts` reads the
EXISTING decision rows (read-only, `readCoordinationLogAllEntries`) and
applies the three documented thresholds over a sliding
**6-hour evaluation window** (`DEFAULT_FAIRNESS_SELFCHECK_WINDOW_MS`):

| Threshold (`fairnessThreshold`) | Breach condition | Offending `fairnessRoots` |
|---|---|---|
| `even-share` | a root's dispatch count exceeds **2× the even share** (total dispatches ÷ active roots in the window, i.e. the **served projects** — distinct `dispatchingRoot`s with at least one dispatch row; the same measurement denominator as the *Counting rules* below, not the allocator's `candidateRootCount` which also counts retained held-demand roots) — the parent RCA's documented "twice the even share" (2026-12-15: 39 of 65 over 4 roots, limit 32.5) | the breaching root(s), most-offending first |
| `run-length` | any dispatch row with **`consecutiveRunLength > 2`** (`RUN_LENGTH_CEILING`) | the root(s) over the ceiling |
| `selection-override` | the **`selectedRoot != dispatchingRoot`** ratio exceeds 50% on at least 8 selection-carrying dispatch rows (the sample floor keeps a one-tick fall-through from alerting) | the roots that dispatched instead of the selected root |

A dispatch row is a `kind: "decision"` row carrying a non-empty
`dispatchingRoot`; rows whose `at` falls outside the window are ignored
(a missing/unparseable `at` counts as in-window, so evidence is never
silently dropped), and non-decision rows and `no-dispatch` refusals are not
dispatch evidence. On a breach the pass emits **one `fairness-violation`
decision record per breached threshold** through the existing decision
writer, naming the threshold (`fairnessThreshold`), the offending roots
(`fairnessRoots`), a one-line numeric summary (`fairnessDetail`), the
window's dispatch count (`fairnessDispatches`) and window start
(`fairnessWindowStart`). The self-check is **non-blocking end to end** — it
only reads existing rows and writes evidence, and it never gates, reorders or
delays a dispatch. The record is an **observation, not a refusal**
(`blocking: false` — the header blocking token and the starvation tracker
are untouched) and its identical-reason rate limit is disabled because the
**cadence is the per-window rate limit**: `maybeRunFairnessSelfCheckPass`
runs at most once per **30 minutes** (default
`DEFAULT_FAIRNESS_SELFCHECK_INTERVAL_MS`, override
`fairnessSelfCheckIntervalMs`) from `runPaneMaintenance` — the leader-only
periodic maintenance path — fire-and-forget, so no new scheduler process is
introduced and the single-flight dispatch guard keeps its no-extra-await
contract. Fail-open end to end: an unreadable log is an empty history (a
pass), the evaluator is pure and never throws, and the self-check's own
`fairness-violation` rows carry no `dispatchingRoot`, so they are never
mistaken for dispatch evidence on the next pass. The thresholds and record
shape are pinned by `downtime-worker.fairness-selfcheck.test.ts` against
synthetic decision rows for both pass and breach cases.

**Re-measuring concentration after a fix (WL-0MWKY1KL8009PS7K, parent AC5).**
The enforced rule is verified in two ways: deterministically by the four-root
fairness-invariant test, and empirically by re-measuring the live dispatch logs
over a comparable window. The live post-fix re-measurement under the fair-share
allocator is tracked by **WL-0MXPECF61005TST7**. The counting rules below are
the empirical contract — state them with any result so it can be reproduced.

**Amended counting contract (WL-0MXSUU7PP004ZOOM, verdict 1 of
WL-0MXSI72TJ002NNH5).** The 2026-12-18 measurement is reproduced by these four
rules: (1) the even-share **measurement denominator** is the **projects with at
least one dispatch** (served projects); (2) the allocator's **runtime
denominator** (`candidateRootCount`) additionally includes **retained
held-demand roots**, which stay in the rotation and accrue credit without being
dispatched; (3) the **run-length ceiling** is an ordering fall-through — when
**no peer offer is admissible** the ceiling root still dispatches and the
decision row carries `fairness-run-exceeded`; (4) the **self-check is
non-blocking** — its thresholds emit `fairness-violation` observations
(`blocking: false`) and never gate, reorder or delay a dispatch. No hard
even-share bound is added; the run-length ceiling is the only enforced fairness
bound.

*Counting rules.*

- **Window.** A contiguous ISO-8601 interval (`--since` … `--until`), starting
  **no earlier than the moment the fix became live** — not the merge commit: a
  long-lived worker loads code only on restart, so a window that straddles a
  code change (or merely a merge) mixes two behaviours and is not evidence.
- **Rows.** Only dispatch rows that carry a `paneId` (a pane was actually
  opened) count; the un-enriched "dispatched marker" rows and
  `pane-close`/error rows are ignored. Duplicate rows for one dispatch
  (identical `dispatchedAt` + `paneId` + `itemId` + `kind`) are counted once.
- **Project key.** The row's `cwd` basename (the project root), not the log's
  location.
- **Regime check.** The rows must be produced by the fixed code. The live
  marker is the fairness fields in `.worklog/downtime-coordination.log`: a
  decision entry carrying `selectedRoot` proves a build that includes the
  fairness accounting and therefore the whole-set rotation. The fair-share
  allocator is additionally identified by the cursor's v2 `history` field and by
  successful-dispatch rows whose `selectedRoot` equals `dispatchingRoot` (never
  a pinned unserved root). **No `selectedRoot`
  in the window ⇒ the measurement is inconclusive, not a pass** — the running
  worker predates the fix.
- **Even share.** `total dispatches in the window ÷ number of projects with at
  least one dispatch` (projects with an admissible offer that got served).
  Threshold: **no project above twice its even share**. This is the measurement
  denominator (the same `activeRoots` set the self-check divides by); the
  allocator's own runtime denominator (`candidateRootCount`) additionally
  includes retained held-demand roots, which stay in the rotation and accrue
  credit without being dispatched. A breach is a **measurement observation, not
  an enforcement action**: the allocator is ordering-only, so a root with a
  self-amplifying intake backlog keeps dispatching while every peer offer is
  gate-refused.
- **Consecutive run.** Merge every project's rows chronologically and take the
  longest maximal same-project sequence. Threshold: **no run longer than 2**
  (`RUN_LENGTH_CEILING`) — the bound the code enforces while **a peer root has
  an admissible offer** at any free-slot count (parent
  WL-0MWKE9VF800101V9 AC1; WL-0MXPE6KG6009F689 removed the old
  surplus-capacity precondition). A longer run is therefore a breach only after
  the precondition is checked: a run of 3 or more on ticks where every peer offer
  was refused by a gate is the documented fall-through (`fairness-run-exceeded`
  on the decision row), so attribute the breach
  against the peer check-ins / `no-dispatch` rows before calling it a defect.
  The ceiling is an ordering fall-through, not a hard cap: when no peer offer
  is admissible the order is returned unchanged, the ceiling root dispatches
  and the decision row carries `fairness-run-exceeded`.
  The code enforces the run length from the machine run ledger
  (`downtime-run-by-root.json`), which survives a leadership hand-off and log
  rotation and is advanced on every **consumed** outcome
  (`dispatched` / `spawn-failed` / `marker-write-failed`); the decision-log
  `consecutiveRunLength` is the **cross-check**, not the source. The ledger
  deliberately persists across a dispatcher restart — no reset, no age-out
  (WL-0MXSUU8SF005CDNT, verdict 2 of WL-0MXSI72TJ002NNH5) — so the first
  post-restart dispatch continues the pre-restart run.
- **Kind mix.** Dispatches per project per `kind` (`intake` / `plan` /
  `risk-effort` / `implement` / `audit`).
- **Accounting identity.** Count `dispatchingRoot` over the window's
  `outcome: "dispatched"` decision entries and compare per project with the
  dispatch-log counts; take the maximum `consecutiveRunLength` and compare with
  the computed runs. The two must agree wherever the decision rows are retained
  — but the leader's decision log rotates in hours (see [Retention &
  rotation](#rolling-log-trimming-retention--rotation)), so treat a missing
  decision counterpart as an evidence limit, not a mismatch, and treat the
  machine run ledger as the authoritative run source. Because the run counts
  CONSUMED offers, a `spawn-failed` / `marker-write-failed` refusal advances it
  without a `dispatched` row; read such a row as an advance when reconciling
  (`isConsumedDispatchOutcome` is the shared predicate).

*Recorded measurement — 2026-11-19T12:22:49Z onward (NOT a pass).* The window
held 4 active projects and 8 dispatches (12:37:40Z → 14:09:22Z): AI_Hell 4
(`intake` 2 / `plan` 2, longest run 2), SorraAgents 2 (`risk-effort` 1 / `plan`
1), ContextHub 1 (`implement`), games_curator 1 (`audit`); even share 2.00, so
the largest ratio was 2.00× and the longest run 2 — both exactly **at** the
thresholds, on a sample far too small to demonstrate anything. It is recorded
as **inconclusive** because the regime check failed: the live worker process was
started 2026-11-18T15:39Z (a long-lived `tsx src/start.ts` plugin pane), i.e.
before the fairness metric (22:41Z) and the fix (12:22Z), and no decision entry
in any project's coordination log carries the fairness fields. The immediately
preceding pre-fix window (2026-11-19T00:00Z–12:22Z, 13 dispatches, 5 projects)
still shows the signature — SorraAgents 6 (2.31× even share) — which confirms
the method detects the defect when the fixed code is not running. Re-measurement
after a dispatcher restart is tracked by **WL-0MWNN84HO004DXQU**.

*Recorded measurement — 2026-11-22T15:30:00Z → 2026-11-23T10:10:00Z
(WL-0MWNN84HO004DXQU; concentration PASS, run-length FAIL).* The post-restart
window held 5 active projects and 53 dispatches, even share 10.6: SorraAgents 16
(**1.51×**; `audit` 7 / `implement` 5 / `plan` 3 / `risk-effort` 1), AI_Hell 13
(1.23×), ContextHub 9 (0.85×), Tableau-Card-Engine 8 (0.75×), tce-the-rising 7
(0.66×). No project exceeded twice its even share, but the longest consecutive
run was **3**, twice (SorraAgents 2026-11-22T21:02Z→21:35Z; Tableau-Card-Engine
2026-11-23T00:46Z→00:58Z) against a ceiling of 2. The accounting identity agrees
**exactly** on the decision-covered sub-window (03:17Z→10:07Z, 13 dispatches,
max `consecutiveRunLength` 2): every dispatch has exactly one matching
`dispatched` decision row. Two measured evidence limits qualify the result: the
leader's decision log rotated ≈ every 2.2 h at the tick rate then (466
decision rows per 2 h 15 m; four 500-line generations ≈ 6.5 h — since
WL-0MXZCT8FC001QXYT the default is 1,000 lines × 5 files, ≥ 12 h at tick
cadence), so the first 40
dispatches have no decision-log counterpart and the two runs' precondition
cannot be re-derived; and the run-length read is per-leader (its own log's
current file), so a leadership hand-off resets it to the fail-open `1`. In the
retained rows `selectedRoot` is pinned to `tce-the-rising` (uncharged because
its offer was never consumed) while `dispatchingRoot` rotates across all five
served roots — the whole-set rotation and its fall-through working as designed,
with `dispatchingRoot` as the accounting key. Follow-up:
**WL-0MWT3Z9M9002Z9BF**. The sub-window evidence limit is inherent to *this*
window (its earlier generations had rotated); the later 2026-11-27 window below
re-verifies the identity across every dispatch because its whole window fits in
the retained history.

*Recorded measurement — 2026-11-24T12:19:00Z → 2026-11-25T11:09:00Z (PASS on
both thresholds).* The window starts at the live-worker restart of
2026-11-24T12:19:53Z, which loaded both runtime fix commits — `4df6fc24f` (the
machine run ledger, WL-0MWT3Z9M9002Z9BF) and `862339848` (ledger written inside
the round-robin charge critical section plus the decision-log fallback,
WL-0MWT54AR8005LMKN). The only later fix commits are test-isolation and comment
refresh, so the window exercises the complete runtime fix. The **regime check
passes**: the leader's `downtime-coordination.log` carries `selectedRoot` rows
throughout (leader instance `c8d80de3-…`, latest decision row
2026-11-25T11:10Z), so the running worker includes the fairness accounting and
the whole-set rotation.

Counts (rows with a `paneId`, deduped; project key = `cwd` basename): **27
dispatches, 4 active projects, even share 6.75**:

| Project | Dispatches | × even share | Longest run | Kind mix |
|---|---|---|---|---|
| ContextHub | 12 | **1.78×** | 2 | `plan` 5, `implement` 3, `audit` 3, `intake` 1 |
| AI_Hell | 9 | 1.33× | 2 | `implement` 6, `plan` 2, `intake` 1 |
| Tableau-Card-Engine | 4 | 0.59× | 1 | `audit` 2, `plan` 1, `implement` 1 |
| tce-the-rising | 2 | 0.30× | 1 | `plan` 2 |

No project exceeded twice its even share (max **1.78×**) and the longest
consecutive run was **2**, against a ceiling of 2 — **both thresholds are met**.
The only multi-dispatch runs were ContextHub at 2026-11-24T14:27Z→14:32Z and
AI_Hell at 2026-11-25T05:25Z→05:32Z, each length 2.

**Accounting identity** (decision-covered sub-window 2026-11-25T08:43Z→11:09Z,
3 dispatches): every `outcome:"dispatched"` decision row carries
`dispatchingRoot` + `consecutiveRunLength`, all length 1, matching the
dispatch-log rows one-for-one; no `spawn-failed`/`marker-write-failed` consumed
outcome occurred in the retained window, and the machine run ledger
(`downtime-run-by-root.json` = tce-the-rising, `runLength` 1 at 11:01:05Z)
agrees.

**Sample-size caveat.** 27 dispatches over 22 h 50 m is smaller than the
pre-fix 53-dispatch window, but it comfortably exceeds the ≥3-active-projects
precondition, and both the concentration ratio (1.78×) and the hard run-length
pass (max 2) sit well inside their thresholds. This window supersedes the
2026-11-22/23 result, whose run-length failure was the leadership-hand-off
defect fixed by WL-0MWT3Z9M9002Z9BF and re-audited via WL-0MWT54AR8005LMKN.

*Recorded measurement — 2026-11-27T09:32:44Z → 2026-11-27T17:00:00Z (full
coordination-log retention; both thresholds met).* This window closes the
WL-0MWNN84HO004DXQU AC4 evidence limit on the 2026-11-22/23 record: it is read
from **all four retained coordination-log generations** (`.log.3` → `.log`, one
leader instance `8aed93da-…`, contiguous 09:32Z→17:00Z), so the accounting
identity is checked across **every** dispatch in the window rather than a
decision-covered sub-window. The older window could verify only its last 13
dispatches because its earlier generations had already rotated past the window
start; the retained window is now ≥ 12 h at the tick cadence (5,000 entries,
see [Retention & rotation](#rolling-log-trimming-retention--rotation)) so the
same evidence window is preserved with margin.

Counts (rows with a `paneId`, deduped; project key = `cwd` basename): **13
dispatches, 4 active projects, even share 3.25**:

| Project | Dispatches | × even share | Longest run | Kind mix |
|---|---|---|---|---|
| tce-the-rising | 5 | **1.54×** | 1 | `audit` 3, `implement` 1, `intake` 1 |
| SorraAgents | 4 | 1.23× | 1 | `audit` 2, `implement` 1, `intake` 1 |
| AI_Hell | 3 | 0.92× | 1 | `implement` 2, `audit` 1 |
| Tableau-Card-Engine | 1 | 0.31× | 1 | `intake` 1 |

No project exceeded twice its even share (max **1.54×**) and the longest
consecutive run was **1**, against a ceiling of 2 — **both thresholds are met**.
The regime check passes throughout: every decision row in the window carries
`selectedRoot` and comes from the single leader instance. 13 dispatches over
7 h 27 m is a thin sample (the dispatcher is capacity-bound at ≈ 1.7
attested/h), so this is a **no-breach observation**, complementary to the
53-dispatch 2026-11-22/23 window rather than a replacement for it.

**Accounting identity — exact across the whole window.** Concatenating the four
generations yields 13 `outcome:"dispatched"` decision rows whose
`dispatchingRoot` counts (tce-the-rising 5 / SorraAgents 4 / AI_Hell 3 /
Tableau-Card-Engine 1) are **identical** to the dispatch-log aggregates, with
maximum `consecutiveRunLength` 1 equal to the computed longest run (1). The
window's 1,576 decision rows are 1,563 `no-dispatch` and 13 `dispatched` — no
`spawn-failed` / `marker-write-failed` consumed outcome occurred, so no row
needed ledger-only reconciliation. Four rows again show `selectedRoot` ≠
`dispatchingRoot` (all pinned to AI_Hell while the charge rotated); the
dispatch row's `cwd` matches `dispatchingRoot` in every case, confirming
`dispatchingRoot` is the accounting key and the pinned-offer fall-through is
benign.

```bash
PROJECTS=/home/rgardler/projects
LEADER=$PROJECTS/games_curator   # the leader at measurement time
SINCE=2026-11-27T09:32:44Z; UNTIL=2026-11-27T17:00:00Z

# Decision side: all four retained generations, one chronological pass.
ls "$LEADER"/.worklog/downtime-coordination.log* | sort -V \
  | while read -r f; do cat "$f"; done \
  | jq -r --arg since "$SINCE" --arg until "$UNTIL" \
    'select(.kind=="decision" and .at>=$since and .at<$until and .outcome=="dispatched")
     | [(.dispatchingRoot|split("/")|last), (.consecutiveRunLength|tostring)] | @tsv' \
  | sort | uniq -c

# Dispatch side: every project's own log.
for p in "$PROJECTS"/*/; do
  f=$p.worklog/downtime-dispatches.log
  [ -f "$f" ] || continue
  jq -r --arg since "$SINCE" --arg until "$UNTIL" \
    'select(.paneId!=null and .dispatchedAt>=$since and .dispatchedAt<$until)
     | [(.cwd|split("/")|last), .kind] | @tsv' "$f"
done | sort | uniq -c
```

*Recorded measurement — 2026-12-17T13:15:13Z → 2026-12-17T22:20:00Z (NOT a
pass — inconclusive: the fixed worker is not running; WL-0MXPECF61005TST7).* The
window starts at the first fairness fix commit `0aa2cf2df` and was captured
promptly while the live logs still held it. Counts (rows with a `paneId`,
deduped; project key = `cwd` basename): **14 dispatches, 3 active projects,
even share 4.67**:

| Project | Dispatches | × even share | Longest run | Kind mix |
|---|---|---|---|---|
| ContextHub | 5 | 1.07× | 2 | `intake` 2, `plan` 2, `risk-effort` 1 |
| SorraAgents | 5 | 1.07× | **5** | `intake` 5 |
| AI_Hell | 4 | 0.86× | 2 | `intake` 1, `plan` 1, `implement` 1, `audit` 1 |

The even-share threshold is met (max **1.07×**), but the **run-length threshold
is breached**: the longest consecutive run was **5** (SorraAgents,
19:36Z→20:54Z) and three decision rows record `consecutiveRunLength > 2`
(3, 4, 5). `selectedRoot` is pinned to `tce-the-rising` (never dispatched) with
12 of 14 dispatches (86%) to a different root — the pre-fix signature.

**Regime check: FAIL — the fixed worker has never been loaded.** Every decision
row in the window (781 rows, 765 `no-dispatch`, 14 `dispatched`) comes from
leader instance `da34c785-…`, process started **2026-12-15T11:18:07Z**, running
commit **`2c1a25492`** (committed 2026-12-15T03:42:32Z) — **11 commits behind**
the first fairness fix `0aa2cf2df` (2026-12-17T13:15:13Z). The last
`dispatcher-start` record is 2026-12-17T00:44:25Z (commit `27d3a271a`), also
pre-fix; no dispatcher process has been restarted since the fix landed on `dev`
(`HEAD` `9e665a6a5`). Because `tsx` keeps the module graph loaded at process
start ([Running-code freshness](#running-code-freshness--which-commit-is-the-dispatcher-actually-running-wl-0mwwmpdvm009ltqr)),
the fix has never been live: the breaches above are the **pre-fix code still
running**, not a regression of the fix. This window proves nothing about the
fix — it is **inconclusive**, not a pass (the same false-negative the
2026-11-19 record captured). Restart and re-measurement are tracked by
**WL-0MXS4XXR6007HG2Q**.

*Recorded measurement — 2026-12-17T23:36:21Z → 2026-12-18T16:20:00Z (NOT a
pass — thresholds missed; the fixed worker is live; WL-0MXS4XXR6007HG2Q).* The
dispatcher panes were restarted at 2026-12-17T23:36:21Z onto commit
**`1c4f93fb2`** (committed 2026-12-17T23:19:18Z), which is a descendant of every
fairness fix (`0aa2cf2df`, `f9249db07`, `4fd0656ac`, `6e3af6d5a`, `9e665a6a5`).
The window starts at that restart instant and ends at capture; first dispatch
2026-12-18T01:01:34Z, last 2026-12-18T16:06:16Z. Counts (rows with a `paneId`,
deduped; project key = `cwd` basename): **43 dispatches, 4 active projects,
even share 10.75, 2× limit 21.5**:

| Project | Dispatches | × even share | Longest run | Kind mix |
|---|---|---|---|---|
| SorraAgents | 22 | **2.05×** | **7** | `intake` 14, `plan` 7, `audit` 1 |
| ContextHub | 8 | 0.74× | 2 | `implement` 3, `intake` 3, `plan` 2 |
| AI_Hell | 8 | 0.74× | 2 | `implement` 4, `plan` 3, `intake` 1 |
| tce-the-rising | 5 | 0.47× | 1 | `implement` 4, `intake` 1 |

**Both thresholds are missed.** Concentration: SorraAgents 22 exceeds twice its
even share (limit 21.5) at **2.05×**. Run length: the longest consecutive run
is **7** (SorraAgents 02:19:15Z→03:09:50Z), with a second run of 6
(01:14:33Z→01:34:50Z), against a ceiling of 2. That is the stricter reading;
the allocator's own non-blocking self-check logged **39 `fairness-violation`
records** across the window (25 `run-length`, 14 `even-share`), confirming the
fixed self-check is live too. Eleven dispatch rows carry the
`fairness-run-exceeded` fall-through token (the ceiling root still dispatched
while every peer offer was gate-refused). The earlier sub-window
(23:36:21Z→04:27:26Z, recorded on WL-0MXSI72TJ002NNH5) showed the same failure at
2.96× (SorraAgents 17 of 23) and the same longest run 7; this longer window
still fails even-share, though only just (22 vs limit 21.5).

**Regime check: PASS — the fixed worker is live.** Every decision row in the
window (964 leader rows, plus audit-budget-divergence rows) carries
`sourceCommit` `1c4f93fb2c467dd176b603bcb608cb72624457ca`; the
`dispatcher-start` records written at 23:36:23–23:36:46Z name the same commit
with `sourceStale: false`. All 43 enriched dispatch decisions have
`selectedRoot == dispatchingRoot` (0% selection override); a further 4
un-enriched `dispatched` marker rows carry `selectedRoot` pinned to
`tce-the-rising` without a `dispatchingRoot`/`paneId` and are ignored by the
counting rules. **Accounting identity is exact:** decision `dispatchingRoot`
counts (SorraAgents 22 / ContextHub 8 / AI_Hell 8 / tce-the-rising 5) match the
dispatch-log aggregates one-for-one. The maximum recorded
`consecutiveRunLength` is **8** (first post-restart dispatch, 01:02:44Z): the
machine run ledger carries a pre-restart SorraAgents run across the restart
(no reset on start), so the recorded maximum over-counts the in-window run by
one; the ledger carry-over is the deliberate restart semantics recorded under
[Run-length source](#run-length-source-the-machine-run-ledger) (verdict 2,
WL-0MXSUU8SF005CDNT; WL-0MXSUU9UE000EH5S closed as not-required).

**Verdict: FAIL (thresholds missed) — not a pass.** Follow-up filed as
**WL-0MXSI72TJ002NNH5** (*Fairness enforcement gap: post-fix window 2026-12-18
fails even-share and run-length thresholds*), with child verdicts for the
even-share bound, run-ledger restart carry-over and no-dispatch attribution
(WL-0MXSUU5P3002XZNZ and siblings).

**Verdict 1 (WL-0MXSUU5P3002XZNZ, recorded on WL-0MXSI72TJ002NNH5): documented
fall-through + measurement artefact — not an enforcement gap.** Under the
amended counting contract above, the 2026-12-18 even-share breach (SorraAgents
22 against limit 21.5, 2.05×) is reproduced by the **served-project**
denominator while SorraAgents' self-amplifying intake/plan backlog fed its own
queue; every peer tick inside the runs was gate-refused and the eleven
`fairness-run-exceeded` rows are the documented fall-through. No hard even-share
bound is added and no behaviour changes.

*Recorded measurement — 2026-12-17T23:36:21Z → 2026-12-18T16:20:00Z, post-fix
verdict applied (documented fall-through, not a defect).* The post-fix window
outcome is recorded above: **both thresholds were missed as measured**
(SorraAgents 22 = **2.05×** even share against the 21.5 limit; longest
consecutive run **7**), with the regime check PASS (`sourceCommit`
`1c4f93fb2`) and the accounting identity exact — 39 non-blocking
`fairness-violation` observations and 11 `fairness-run-exceeded` fall-through
rows. The verdicts on WL-0MXSI72TJ002NNH5 (WL-0MXSUU5P3002XZNZ, comment
WL-C0MYBQT4BW006OPMT) reclassify the measurement under the amended counting
contract: **verdict 1** documented fall-through + measurement artefact, not an
enforcement gap (the run-length ceiling is the only enforced bound; the
even-share breach is the served-project denominator responding to SorraAgents'
self-amplifying intake/plan backlog), so no hard even-share bound is added;
**verdict 2** no change required (the machine run ledger persists across a
restart — the crl 8 carry-over is the pre-restart run of 7 plus the first
post-restart dispatch); **verdict 3** attribution telemetry adopted (the
additive `rootOfferSummary` field on `no-dispatch` rows). **Verdict:
documented fall-through + measurement artefact — explained under the amended
counting contract, not a defect.** No dispatcher behaviour changed (the
follow-up items landed tests and additive telemetry only:
WL-0MXSUU6PB0062R4A, WL-0MXSUU8SF005CDNT, WL-0MXSUUAVW0075ENX), so no new
behaviour window is required; this post-fix window and its verdict are the
reference record.

*Attribution of the two length-3 runs (WL-0MWT3Z9M9002Z9BF AC5).* The two runs
are attributed to the **leadership-hand-off defect now fixed**, not to a
dispatching defect in the peers:

- **Mechanism.** The bound read the run from the **leader's own**
  `downtime-coordination.log`. Decision rows are appended with the leader's
  `cwd`, so a hand-off to a different root left the new leader's log empty of
  the previous leader's dispatches: `previousDispatchRun` returned `null`, the
  bound failed **open** and the new leadership could dispatch the same root to a
  run of 3 before its own log reached length 2. Both breaches fall inside a
  window in which the leader's log rotates in ≈ 2.2 h, so the exact hand-off
  instant cannot be re-derived — but the structural cause fully explains a
  policy of 2 producing runs of 3, and the fix removes it (the run now comes
  from the machine ledger, which survives the hand-off).
- **Peer admissibility could not be re-derived.** At both moments at least two
  peer roots had published offers (run 1: AI_Hell, tce-the-rising; run 2:
  AI_Hell, tce-the-rising, SorraAgents), but their decision rows were rotated
  away, so whether each offer was *admissible* (past every gate) is unknown.
  The gate that **could** have held each peer offer, in the order the filter
  chain consults them, is: producer-review / assignee hold / effort cap →
  code-freeze → slot minimum → review-queue depth (`implement` only) → in-flight
  critical guard → host/audit budget. A peer offer held by any of these is the
  documented fall-through; a peer offer that was admissible and still lost the
  slot is the defect. Because the run ledger (not the log) now feeds the bound
  and it retained the live run, a future re-measurement classifies the breach
  directly from network-retained evidence rather than failing open.

*Evidence retention for a three-day audit (WL-0MWT3Z9M9002Z9BF AC4).* The
leader's decision log is **not** a three-day store: re-measured at the observed
tick rate (466 decision rows in 2 h 15 m ⇒ ≈ 207 decisions/h; 1,000-line cap ×
5 files ≈ 5,000 rows) it retains ≈ **24 h** at the measured rate, and always
≥ 12 h at the 10 s tick cadence even at one row per tick — though still not
the multi-day store the retention policy once claimed. Claims that therefore **cannot** be
re-derived after rotation: (a) the per-tick peer-admissibility check at the
moment of a run (used for attribution), and (b) the precise dispatch time of
any dispatch older than the retained window. The **aggregates an operator MUST
capture while the evidence is live** (append to the work item, not the log):
per-project dispatch counts, per-project kind mix, the chronological root
sequence (for the longest run), and — for every length-3 run — the peer
check-in rows and `no-dispatch` rows in the same hour. See [Retention &
rotation](#rolling-log-trimming-retention--rotation) for the capture recipe.

**Run-length source: the machine run ledger.** `consecutiveRunLength` is
recorded to, and the ceiling reads from, a **machine-scoped run ledger**
(`~/.herdr/downtime/downtime-run-by-root.json`, one `{ root, runLength, at }`
record) in the coordination directory every leader already trusts
(WL-0MWT3Z9M9002Z9BF, revised by WL-0MWT54AR8005LMKN). Decision + trade-off:

- **Leadership-independent.** One record any leader on the host reads/writes, so
  a hand-off between roots cannot reset a live run to the fail-open `1` — the
  defect that produced the two length-3 runs above.
- **Keyed on the round-robin cursor's `worklogRoot` identity,** so a future
  remote-host ledger (WL-0MWNYIL3Y0093GY0) can key it the same way.
- **Cost: ZERO extra lock acquisitions.** The record is a read-modify-write
  inside the **existing round-robin charge critical section** (`advanceRoot`'s
  `tryAcquireCoordLock` hold, the same one that updates
  `downtime-round-robin-by-root.json`). It is not a second acquisition and
  never nests, so the "one lock, one critical section" property holds and the
  two files cannot drift. It advances on every **consumed** outcome
  (`dispatched` / `spawn-failed` / `marker-write-failed`), exactly the
  `isConsumedDispatchOutcome` charge points. Selection remains a pure read.
- **One record, not a per-root map:** a map cannot express dispatch ORDER, so it
  could not answer "what was the last dispatch?", which the current run's
  identity depends on.
- **Restart semantics — deliberately NOT reset or aged out across a dispatcher
  restart (WL-0MXSUU8SF005CDNT, verdict 2 of WL-0MXSI72TJ002NNH5;
  WL-0MXSUU9UE000EH5S closed as not-required).** The ledger is machine-scoped,
  so the first post-restart dispatch is charged the pre-restart run: the
  2026-12-18 `consecutiveRunLength` 8 at 01:02:44Z is the pre-restart
  SorraAgents run of 7 extended by the first post-restart dispatch, a correct
  reflection of the run rather than a defect. Resetting or ageing out would
  reintroduce the leadership-hand-off reset defect the ledger exists to fix
  and open a restart loophole in the run-length bound. A missing, unreadable
  or corrupt ledger still fails open as below.
- **Fail-open end-to-end:** a missing/unreadable/corrupt ledger falls back to
  the tail of the leader's own ROTATED decision log, then to `1`; lock
  contention or a failed write leave the record unchanged. Never a block,
  failure or delay. The fallback covers only the upgrade / ledger-loss
  boundary — the next consumed charge recreates the ledger.

Rejected alternatives: a cross-generation read of the leader's own log (still
per-leader-root — it widens the window within one leadership but cannot survive
hand-off) and a second durable per-root cursor (the round-robin cursor already
stores last-dispatch time; a run duplicate would add a source of truth that can
drift). The on-disk round-robin cursor format
`{ "<worklogRoot>": "<ISO-8601>" }` is **unchanged**; the run state lives in a
separate single record. Legacy (non-coordination) direct-mode entries keep their
existing shape.

**Which outcomes charge (WL-0MWFIZ8H5005FVNN).** The charge point is the
**consumed offer**, decided by one shared predicate
(`isConsumedDispatchOutcome`) used by both the leader offer loop and the
registered-root sweep — never at selection, and never for a hold that keeps
the offer in the coordination file:

| Offer outcome | Offer removed? | Cursor charged? |
|---|---|---|
| `dispatched` | yes | **yes** — the root was served |
| `spawn-failed` | yes | **yes** — the offer is consumed even though no pane lives |
| `marker-write-failed` | yes | **yes** — same consumed-offer class |
| `claim-failed` | no | no |
| `claim-rolled-back` | no | no |
| `anchor-unavailable` | no | no |
| reservation `admit: false` | no | no |
| `host-budget-*` / `audit-budget-*` refusal | no | no |
| non-dispatchable offer dropped in the filter chain (`removeOffer`, offer stayed in the entry) | no | no |

Selection (`selectFairShareRoot` / `orderRootsFairShare`) takes no coordination
lock and writes nothing, so a tick that selects a root and consumes nothing
leaves the cursor file **byte-identical** — a root is never parked behind the
rotation for an empty turn. Because the old selection-time charge also charged a root that
dispatched from a **non-front** slot, restoring the charge at consumption is
what keeps the rotation honest in both directions.

**Gate asymmetry: which gates hold prep work (WL-0MWKY1CIJ00462ZD).** The
gate-coverage is deliberately uneven across dispatch kinds, and the asymmetry is
large enough to look like a fairness defect from a log alone:

| Gate | Holds | Does **not** hold |
|---|---|---|
| Review-queue depth (`isImplementHeldByReviewGate`) | non-critical `implement` only | `audit`, `plan`, `intake`, `risk-effort`, critical `implement` |
| Host-CPU gate | `audit`, `implement` | `plan`, `intake`, `risk-effort` |
| Audit slot minimum / leaf-audit pin | `audit` | every other kind |

So a prep-tier offer (`intake` / `plan` / `risk-effort`) is never held by the
review-queue, CPU or audit-slot gates, while `implement` and `audit` offers are.
On a machine where one project has a large prep backlog and its peers have
mature implement/audit backlogs, the prep project can look like it "wins"
repeatedly.

**Verdict: a real asymmetry, but not a fairness defect (ruled out with
evidence).** A root whose offers are all held has **no admissible offer** by
definition — that is a legitimate scarcity signal, not an ordering failure. After
the whole-set rotation and the twice-in-succession bound, any root that *does*
have an admissible `implement` or `audit` offer is served within two slots, so a
prep-only root cannot monopolise the dispatcher while a peer has ready work. The
bound is the intended mechanism; **no gate was relaxed, reordered or duplicated
to buy fairness**, and the override-precedence regression tests stay green
(WL-0MWKY1CIJ00462ZD).

**Fail-open:** a missing, corrupt, or unreadable cursor degrades to empty
state — all roots tie on served count and sort alphabetically — and the cursor
never blocks dispatch. Lock contention during cursor WRITES also degrades
gracefully (selection is a lock-free read; WL-0MWFIZ8H5005FVNN).

**Cursor persistence across restarts:** the cursor (last-served timestamps plus
the bounded fair-share `history` window) is written to disk whenever an offer
is consumed, so a leader restart picks up the most-recently served root and the
fair-share window from the persisted file. No cursor state is lost.

**Critical override (global pre-tier) — retired by WL-0MTK1ILM2009QYB2, kept as
history; per-root "critical first" survives via the Herdr ranking:** the critical
tier is evaluated
**before** the round-robin tier order. A critical entry at ANY stage
(intake/plan/implement) dispatches immediately regardless of round-robin
ordering — critical items jump ahead of all non-critical work. The
critical tier uses deterministic `sortIndex` ordering (not round-robin)
so the lowest-sortIndex critical item is always dispatched first.

**Tier priority (global) — retired by WL-0MTK1ILM2009QYB2, kept as history:**
audit → critical (pre-tier override) →
implement → plan → intake. Within each non-critical tier, round-robin
ordering applies.
**Dependency-frontier dispatch (Q3):** when the selected critical item is
dependency-blocked (`wl dep list <id>` outbound `depends-on` edges), the
worker follows the blocking chain to the nearest OPEN blocker and dispatches
THAT blocker with its own stage-appropriate skill
(intake/plan/implement). Chains bottoming out in closed/non-dispatchable/
above-caps items (or cycles) → no frontier candidate → the tier falls
through to the non-critical order.

**Fail-closed lookup:** the critical tier consults its lookup on EVERY
dispatch — including during a code freeze — and resolves through the same
`DowntimeNextResult` error channel as the other tiers: `{ok:true,
candidate:null}` is a GENUINELY empty critical tier (falls through to the
non-critical tiers); `{ok:false}` is a `wl`/parse failure — a CLI-error
strike, never a silent fall-through (a broken critical lookup can never
masquerade as "no critical work").

### Multi-worklog support (F4 cross-root + F5 single budget)

Each machine-wide entry records `worklogRoot` (preferred) + `directory` alias.
The single leader dispatches offers across **worklogRoots** in
**least-recently-dispatched root order** (`selectLeastRecentlyServed` — a pure
read; the cursor records last dispatch and a consumed offer charges it,
WL-0MWFIZ8H5005FVNN) and spawns each pane in the entry's
`worklogRoot`. The slot budget is machine-wide: ONE leader poll →
ONE `freeSlots` snapshot **derived from the per-slot array** — the only
trusted availability source (fail-closed contract, WL-0MUXVPXAZ005RESW) —
forwarded to the sole
dispatch call — no per-worklog duplication (F5 WL-0MTII48OV008P2QU;
WL-0MT50LKAK001EF5Q single cap source). The **local coordination/ledger**
paths are single-machine, and the **audit budget** is cross-machine via the
proxy-owned audit-availability read (WL-0MW95GBEG005ERHS) rather than a
flock/NFS extension (see *Proxy-derived audit admission*).

#### Cross-root `assignee` merge rule (WL-0MV85WBZ2004VDUQ)

`assignee` is a scheduling hold, not a protected data field: assigning an item
holds it from auto-dispatch and clearing the assignee releases it. Cross-root
sync therefore treats a cleared `assignee` (`''`) as **meaningful intent**
rather than an absent/default value:

- `assignee` is **not** a regression-guarded merge field (it is absent from
  `mergeParticipatingFields` in `src/sync.ts`). A newer remote `''` clears a
  local non-empty assignee and propagates **without** `--accept-regressions`.
- Empty-vs-non-empty assignee merges resolve **last-writer-wins** by
  `updatedAt` (deterministic lexicographic tie-break at equal timestamps) via
  `isEmptyMeaningfulField()` — so a stale local claim can never resurrect a
  released hold, and a newer local hold is not cleared by a stale remote `''`.
- `status`, `stage` and `priority` remain regression-guarded unchanged: a
  newer remote default is still refused and the local value kept.

Rationale and the accepted answer to the epic's Q1 live in the parent epic
appendix (Option A — status-neutral assignee CAS claim). Cross-root coverage:
`tests/cli/sync-assignee-clear.test.ts` (two worklog roots, real `wl sync`).

### Owner lease, pane liveness & contention feedback (WL-0MTYZXSLN008HZOW;
    pane-count cap removed by WL-0MU2EP6JL006A1U3)

**Problem:** with a single-slot local LLM the worker over-dispatched agent
panes because the free-slot gate used the instantaneous per-tick proxy poll —
an agent on a tool call (wl, bash, tests) left the slot "free", so multiple
`Downtime triggered` panes queued on one slot (`contention_queued_count` 6,
~78 s cumulative queue time).

**Fix — the parts that remain (lease/ownership/contention):**

1. **Owner-lease gate (AC2)** — a non-null Local Proxy owner lease
   (`local_owner_session_id` / `local_owner_lease_remaining_seconds`) counts
   as "slot busy" for the dispatch decision when the worker has a live
   dispatch pane; only a truly unowned slot is dispatchable.
   Dispatch outcome reason: `slot-owned`.

   **Lease contract (WL-0MU8809SZ0022VZG; cross-repo dependency:
   `llm-manager`).** The lease is **adaptive**, NOT a fixed ~180 s. The
   implementation lives in `llm-manager` (`proxy/proxy/router_helpers.py`):
   it extends a static base in proportion to the generation and caps it at
   `local_dispatch_lease_max_seconds` (**default 1500 s**), with chunk/prefill
   refresh buffers keeping it alive while a stream is active. A long agent
   generation therefore holds the lease for its **whole run** — the RCA
   observed a dispatched-pane lease run 836 s → 0 (WL-0MU87ZGPP0029V28).
   The dispatcher does **not** wait out a lease: it dispatches into genuinely
   free **unowned** slots via the per-slot gate (WL-0MU8807BI008C9ME), and a
   lease held by a dispatched pane (which already owns its own slot) does not
   block the OTHER free unowned slots. The lease is a **decision-log signal
   only** (`ownerPresent`): the ownership gate itself is derived from the
   trusted per-slot array (a slot with a live `owner_session_id` is never
   free). The maximum is pinned in code as
   `LOCAL_DISPATCH_LEASE_MAX_SECONDS`; if `llm-manager` changes the default,
   revisit that constant and this section so the assumption cannot drift
   silently again.
2. **Per-slot owner tracking (AC5)** — `LlamaSlot` carries an optional
   `owner_session_id`; `countFreeUnownedSlots` excludes owned slots from the
   free count and the per-slot idle tracker resets an owned slot's timer, so
   a slot with a live lease is never considered available for a new pane.

   **Fail closed on unusable per-slot detail (WL-0MUXVPXAZ005RESW).** The
   proxy serves `slots: []` together with `slots_stale: true` when its fresh
   `/slots` query fails: the slot COUNTS come from the last-known cache but
   the per-slot detail is unavailable. An empty array is **not** "zero free
   slots". Under the fail-closed contract, absent, empty, or stale per-slot
   detail is **unusable**: the worker refuses to dispatch and records the
   distinct reason `slots-unavailable` (header token `no-slots`), so a
   fail-closed stop is distinguishable from `slot-owned` / `proxy-contention`
   in the decision log and herdr header. The inaccurate count-based fallback
   (and its `countBasedFreeSlots` / `countBasedSpareCapacity` / `leaseReserve`
   / `ownerLeaseCount` helpers) has been **removed** — `available_slots` is
   never used as a dispatch budget. The proxy-side improvement (serve cached
   per-slot detail when stale) is tracked separately in `llm-manager`
   (LP-0MUFSVXID0039ZAQ).
3. **Contention feedback (AC6)** — the proxy's LIVE `contention_queue_depth`
   is parsed; while > 0 the dispatcher backs off with outcome reason
   `proxy-contention` until the queue drains. The sibling
   `contention_queued_count` is a CUMULATIVE counter (never decremented;
   resets only on a proxy restart) and is telemetry only — it must never
   gate dispatch (WL-0MU1DWXO600153OI: using it wedged dispatch permanently
   after the first queue event, even with depth 0).

These gates are neutral refusals — never a strike, never a cooldown — and
apply to BOTH dispatch paths (coordination leader and legacy direct chain).
The in-flight pipeline guard (`dispatch-in-flight`) remains as a same-process
safeguard bounding PIPELINES (claim → marker → spawn), not live panes.

**No client-side pane cap (WL-0MU2EP6JL006A1U3).** The
`downtimeMaxRunningPanes` setting (and its legacy alias
`downtimeMaxConcurrentDispatches`) has been **removed**, together with
`DEFAULT_DOWNTIME_MAX_RUNNING_PANES` / `clampDowntimeMaxRunningPanes`. It
counted *live panes* via `deps.getRunningDowntimePanes` and refused dispatch
at `running-panes >= cap` (reason `running-pane-cap`). Because dispatched
panes deliberately **stay open until an operator closes them**, that count
never released and the worker dispatched exactly one item per pane-close —
overnight dispatch stalled silently (a neutral refusal logs nothing).

**The local LLM idle check is the sole concurrency limiter.** Each running
agent holds a proxy slot/lease, so the free-slot idle gate already bounds
real concurrency; adding a pane count on top is both redundant and harmful.
Consequences of the removal:

- `getRunningDowntimePanes` / `countRunningDowntimePanes` remain, but feed
  **only** the `slotOwned` qualifier ("does this worker have a pane of its
  own?") so an operator's own lease does not block spare-capacity dispatch.
- A failed liveness query is now **fail-open**: it no longer blocks dispatch
  (a `herdr pane list` hiccup must not silently stop the dispatcher); the
  proxy's own lease/ownership signals still gate slot capacity.
- A settings file still carrying either removed key loads cleanly and the key
  is ignored.

### Pane-closure reaper (WL-0MUJL1NAH0042GOS)

Dispatched panes should not linger once their agent has finished or died.
Two mechanisms were built; only the scheduled reaper is active, and it is
idempotent:

- **Dispatch monitor (`pane-lifecycle.ts`, WL-0MU308WSF0002JWN) — DISABLED
  (WL-0MUMEKDK0008LKH8).** It closed *dispatched* panes recorded in the
  rolling dispatch log (`.worklog/downtime-dispatches.log`) once their item
  reached a terminal or attention state, but was observed to close panes
  prematurely (stage-propagation lag; `requires-attention` outcomes still
  closing) and to race with the reaper (the two share only a non-atomic
  idempotency key). The worker therefore no longer invokes it
  (`PANE_LIFECYCLE_MONITOR_ENABLED` is `false`). The classifier and its unit
  tests are retained pending a redesign — do not re-enable it without first
  reworking the double-close race.
- **Scheduled pane-closure reaper — the only active auto-close path** — covers
  panes the monitor never saw
  (manually opened panes, and marker-less panes whose agent died). It runs
  on the downtime-worker tick at most once per `PANE_CLOSE_REAPER_INTERVAL_MS`
  (default 60 s), gated by the `paneCloseEnabled` setting (default on), with
  a `paneCloseIdleThresholdMinutes` idle threshold (default 0 — idle close
  disabled — clamped [0, 1440]) and a `paneCloseGracePeriodMinutes` grace
  period (default 5, clamped [1, 1440]).

The reaper classifies each Herdr pane via the shared `classifySession()`
module (`packages/herdr/src/pane-close.ts`): close when the final assistant
message carries the `</end_session>` marker line in its accepted placement (as
its last content, or immediately before the documented closing summary line —
tolerant of both placements, matching the partner contract
`SA-0MXP880D20051J6J`), or (only when the idle threshold is positive) when the
agent is alive but idle beyond the threshold. It never
closes an `implement` pane, an item awaiting producer review, the invoking
pane, a pane with live children, or a pane still within its grace period. A
dead agent is **not** closed — the operator may still need to read the final
output. A close failure for one pane is recorded and the run continues; a
reaper throw is caught and logged so it can never crash the worker.

**One close path owns the close record (WL-0MWJ7QYX0001KAQX AC1).** A
successful close (never a dry run, never a failed close) writes all three
side effects in ONE per-pane block: the host-budget release
(`ReaperDeps.releasePaneBudget`), the proxy audit-lease release
(`ReaperDeps.releaseAuditLease`, for an `audit` pane) and the rolling-log
`entryType:'pane-close'` record (`ReaperDeps.recordPaneCloseEntry`) that
`isNonTerminalCooldownActive` and the recent-dispatch view read. That record
is written by the reaper alone — the disabled dispatch monitor's
`recordPaneClose` never runs in production, so before this the cooldown had no
input in production. The outcome is derived from what the reaper can observe:
a `</end_session>` marker close of an `intake` pane is
`closed-as-intake-complete`, of a `plan`/`risk-effort` pane
`closed-as-plan-complete`; `audit` stays `requires-attention` (the reaper must
never invent an audit verdict); an idle-threshold reap is an abandonment. An
`unknown`-kind pane belongs to no dispatch tier and is recorded in the
per-run ledger only. The per-run `.worklog/pane-close-ledger.jsonl` is
retained as the DIAGNOSTIC snapshot (one row per evaluated pane, including
failed closes and dry runs), and `alreadyClosedPaneIds` — scraped from the
same rolling-log record — is the cross-run idempotency key.

**Free the budget, keep the pane (WL-0MWJVY6NR001E0FS).** The same pass also
releases the host dispatch-budget slot of every pane whose session is
**finished** (`isSessionFinished`: the `</end_session>` marker in its accepted
placement or a terminal `done`/`exited` status), independent of the close
decision — so the
never-closed `implement` pane and the dead-agent-guard `audit` pane stop
holding their tier. Only the ledger entry is removed; the pane stays open for
the operator to inspect.

**Active-agent signals (parent AC3).** The production deps
(`pane-close-herdr.ts`) populate the classifier's activity signals so
long-running-but-silent agents are not reaped: the raw herdr `agent_status`
(a `work`-class status keeps the pane `active`), recent file modifications
in the pane's workspace (`dirHasRecentModifications`, 2-minute window,
bounded scan), and the count of spawned child processes from
`herdr pane process-info` (excluding the pane's own foreground
process-group leader, so an idle agent is not misclassified as having
children). The work-item stage and producer-review flag are fetched once
per pane (`getItemInfo`) and recorded in every
`CloseReasonSnapshot`/reaper-ledger row (parent AC6).

**Coexistence.** With Mechanism B disabled there is a single active closer,
so the previous non-atomic double-close race is gone and the close record has
one writer. The reaper still skips pane ids already recorded as handled in the
rolling dispatch log, so any historical monitor entries remain honoured — and,
since the reaper now writes that log itself, the same skip is its real
cross-run idempotency guard.
Session-scoped child processes are torn down on close
(`packages/herdr/src/process-group.ts`), so spawned audit/plan runners are
not reparented to PID 1.

### Migration & legacy retirement (F6 WL-0MTII4CWT00452HU, parent AC5)

The machine dir `~/.herdr/downtime/` (or `HERDR_COORDINATION_DIR`) is
**authoritative** once provisioned. Legacy per-worklog
`downtime-coordination.json` / `downtime-leader.lock` /
`downtime-leader-lease.json` files are no longer written and are not read
as fallback — they are orphaned and ignored. Guarantees:

- No double-dispatch or double-join: a stable `instanceId` writes at most
  one `entries` offer regardless of stale legacy file presence — and none at
  all while its window is empty, in which case the top-level `leader` block
  (above) is what records it.
- Fail-safe: unreadable/missing machine coordination or lease files
  degrade to "no dispatch this cycle" — never crash, never drop another
  entry.
- Dispatch/coordination **logs** (`downtime-dispatches.log`,
  `downtime-coordination.log`) remain per worklog root (retained location)
  for per-project observability; they are not migrated — stale per-worklog
  coordination files do not imply log migration.

## Watchdog snapshot and fault classifier (WL-0MXZCT4BD0088C25)

The machine-level downtime-dispatch watchdog observes and diagnoses a stalled
dispatch pipeline. This read-only slice covers **observe → diagnose**: one
snapshot per run and exactly one classified fault verdict with evidence, in
human and `--json` form. Remediation (bounded cursor charge, item
WL-0MXZCT5SA005EBU1), Discord escalation (WL-0MXZCT7360028Q2J), the installer
and dry-run enablement (WL-0MXZCT9X80089SKP) and the dispatcher decision-log
heartbeat (WL-0MXZCT8FC001QXYT) are sibling work items.

### Module layout

| Module | Responsibility | Exports |
|---|---|---|
| `downtime-watchdog.deps.ts` | The injected exec/deps boundary (the ONLY external seam; remediation mutation allow-list pinned by the safety harness) | `WatchdogDeps`, `WATCHDOG_DEPS_SEAMS`, `WATCHDOG_READ_ONLY_SEAMS`, `WATCHDOG_MUTATION_SEAMS`, `WATCHDOG_BOOKKEEPING_SEAMS`, `WATCHDOG_NOTIFICATION_SEAMS`, `WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST`, `checkRemediationAllowlist` |
| `downtime-watchdog.types.ts` | Pure snapshot/verdict vocabulary + production thresholds | `WatchdogSnapshot`, `WatchdogVerdict`, `WatchdogEvidence`, `WatchdogFaultClass`, `WATCHDOG_STALL_THRESHOLD_MS` (45 min), `WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS` (600 s) |
| `downtime-watchdog.snapshot.ts` | Read-only snapshot collector + pure parsers, reusing the dispatcher's own parsers | `collectWatchdogSnapshot`, `isReadOnlyWatchdogExecArgv`, `parseDecisionRows`, `parseDispatchLogText`, `parseLeaderLease`, `parseCursorSnapshot` |
| `downtime-watchdog.classifier.ts` | Pure precedence-ordered fault classifier (no I/O, no clock read) | `classifyWatchdogSnapshot` |
| `downtime-watchdog.remediation.ts` | Bounded, allow-listed remediation keyed by fault class (only `root-starvation` → cursor charge) + state/log bookkeeping | `remediateWatchdogVerdict`, `WATCHDOG_REMEDIATION_ALLOWLIST`, `parseWatchdogRemediationState`, `WATCHDOG_ACTION_RATE_LIMIT_MS`, `WATCHDOG_MAX_CONSECUTIVE_UNSUCCESSFUL` |
| `downtime-watchdog.escalation.ts` | Discord episode escalation: `discord.webhook_url` precedence loader, embed builder, episode/reminder/recovery bookkeeping in the shared state file | `escalateWatchdogVerdict`, `resolveDiscordWebhookUrl`, `buildWatchdogEscalationEmbed`, `buildWatchdogAllClearEmbed`, `parseSimpleYaml` |
| `downtime-watchdog.ts` | Run entry + human/JSON verdict + remediation + escalation renderers | `runWatchdog`, `formatWatchdogVerdictHuman`, `formatWatchdogVerdictJson`, `formatWatchdogRunHuman`, `formatWatchdogRunJson` |
| `scripts/downtime-watchdog.ts` | Thin CLI entry under `tsx`; the production `WatchdogDeps` wiring (subprocess/HTTP/state read, cursor charge, state/log writes) | `parseWatchdogCliArgs`, `runWatchdogCli`, `createProductionWatchdogDeps` |

### Snapshot sources

Every source is read through the injected `WatchdogDeps` boundary (`exec`,
`httpGet`, `readState`); no watchdog module imports a subprocess, network or
filesystem primitive directly (static scan in
`downtime-watchdog.safety.test.ts`). Reads are fail-open: a missing or
unreadable source becomes absent evidence, never a throw.

| Source | Read | Mapped snapshot field |
|---|---|---|
| `downtime-leader-lease.json` (machine coordination dir) | `readState` | `leaderLease` (`leaderId`, `root` resolved from the coordination entry, `updatedAt`, `ttlSeconds`, `expiresAt`) |
| `downtime-coordination.json` | `readState` | `coordinationEntries` (offers, `lastUpdated`, `heldReason`) |
| check-in rows in each root's `downtime-coordination.log*` | `readState` | `instancesCheckingIn` (plus freshness of coordination entries, 2 × the 5-min check-in cadence) |
| `downtime-round-robin-by-root.json` | `readState` | `cursorFile` (schema v2, legacy v1 flat map migrated on read) |
| `dispatch-budget.json` + `budget.json` caps | `readState` | `budget` (`liveByKind`, `caps`) and `implementCap` |
| every root's `downtime-dispatches.log` | `readState` | `lastDispatchByRoot` (last real dispatch marker), three-strike `errorPause`, `wlErrorCount` |
| offered-item re-reads `wl --worklog-dir <root>/.worklog show <id> --json` + `dep list <id> --json` | `exec` (cwd = root) | per-offer `gateHolds` (`not-open`, `producer-review`, `scheduling-hold`, `not-started`, `dependency-blocked`, `wl-error`) |
| `herdr pane list` | `exec` | `panes` (`kind` from the downtime label prefix, `alive` from the shared liveness predicate) |
| `GET /llama/local/status` | `httpGet` | `proxyStatus` (`llamaServerRunning`, `availableSlots`, `totalSlots`, `capacityHint`, `idleAgeSeconds`) |
| `GET /llama/local/audit/availability` (via the dispatcher's pinned audit-availability client) | `httpGet` | `auditAvailability` (proxy verdict, `cap`, `live`, `reason`) |
| host CPU sample (`/proc/loadavg` ÷ `/proc/cpuinfo` cores) | `readState` | `hostCpu` (`load1`, `cores`, `percent`) |
| current leader's rotated `downtime-coordination.log*` decision history | `readState` | `decisionLogExcerpt` (bounded to the latest 50 rows) + `decisionRowCounts` (full window) |
| code-freeze marker `<root>/.worklog/code-freeze.json`, `.herdr-downtime-disabled`, quiet-hours flag | `readState` / option | `holds` (`codeFreeze` tri-state, `manualDisable`, `quietHours`) |

Leader-root resolution: the lease `leaderId` is matched to the `instanceId` on
the newest decision row across roots; that root's current + rotated
`downtime-coordination.log*` files (numbered siblings `.1`…`.<N>`, newest
suffix first) are the decision history. If no row matches, the lease's
resolved root is used; otherwise the merged rows of every inspected root are
the fallback.

### Opportunity precondition — "not dispatching" is NOT "blocked"

A stall (`stall: true`) is only reported when there is **opportunity**:

- the proxy is reachable, running, idle (`capacityHint: idle`), has at least
  one free slot and its idle age is at or above the idle-age threshold
  (600 s);
- the implement cap is not full (`inFlight < cap`, `cap > 0`);
- at least one advertised offer is admissible (no gate hold);
- no hold is active (code freeze frozen/ambiguous, manual disable, quiet
  hours), no empty-backlog cooldown row (`reason: no-candidate`) is present,
  and no budget is full (host budget caps, proxy audit availability);
- the last real dispatch is older than the 45 min stall threshold (or none
  was ever recorded).

Legitimate states still name their observed fault class
(`expected-hold`, `proxy-not-idle`, `budget-full`, `audit-budget-saturated`,
`all-offers-gated`) with `stall: false`, and are never notified. A full
implement cap with a live pane classifies as `none` with `stall: false`.

### Fault-class decision table (precedence order)

The classifier returns the **first** matching class; every verdict carries the
class, `stall`, `observedAt`, a one-line `summary` and the `evidence` block.

| # | Fault class | Trigger evidence | `stall` |
|---|---|---|---|
| 1 | `no-leader` | no lease, or the lease is expired (explicit `expiresAt` or `updatedAt + ttlSeconds`, default TTL 300 s) | opportunity && overdue |
| 2 | `instances-down` | no instance checking in (no fresh coordination entry and no recent check-in row) | opportunity && overdue |
| 3 | `paused-errors` | a three-strike error pause entry (`attempt >= 3` or "pausing dispatch") within the 60 min cooldown window | opportunity && overdue |
| 4 | `expected-hold` | code freeze `frozen`/`ambiguous`, manual disable marker, or quiet hours | always `false` |
| 5 | `proxy-unavailable` | `llama_server_running` false / status unreachable / `totalSlots <= 0` | demand && not capped/cooldown && overdue (free slots cannot be measured) |
| 6 | `proxy-not-idle` | proxy busy / `availableSlots <= 0` / `idleAgeSeconds` below 600 s | always `false` |
| 7 | `budget-full` | any host-dispatch budget kind with `cap > 0` and `live >= cap` | always `false` |
| 8 | `audit-budget-saturated` | proxy audit availability `available: false` or `reason: audit-budget-saturated` | always `false` |
| 9 | `all-offers-gated` | offers exist but none is admissible (every offered item carries a gate hold) | always `false` |
| 10 | `root-starvation` | opportunity + overdue + ≥ 2 no-dispatch rows pinned on the same `selectedRoot` with a dominant reason token (≥ 2) and no `dispatchingRoot` in the window | `true` |
| 11 | `wl-error` | `wl` error evidence (dispatch-log error entries or `wl-error` decision rows) | opportunity && overdue |
| 12 | `unknown-stall` | opportunity + overdue and no earlier class matched | `true` |
| 13 | `none` | no fault class applies (healthy, legitimately idle, cooldown, implement cap full, or no demand) | `false` |

Dominant tokens use the full-window `decisionRowCounts` when served (so the
golden livelock's 915 `dependency-blocked` beats 911 `idle-age-qualified`),
else the excerpt counts; ties break lexicographically. `stuckRoot` is populated
only for `root-starvation`.

### Verdict evidence fields

| Field | Meaning |
|---|---|
| `faultClass`, `stall`, `observedAt`, `summary` | the single classified verdict |
| `freeSlots`, `totalSlots`, `proxy` | proxy capacity and idle-age reading (with the threshold) |
| `implementCap` | `{ cap, inFlight, full }` from the host budget ledger |
| `admissibleOfferCount`, `totalOfferCount`, `gatedOfferCount` | offer/gate tallies |
| `lastDispatchAt`, `lastDispatchAgeSeconds`, `dispatchOverdue` | most recent real dispatch across roots |
| `decisionWindowRowCount`, `dispatchRowCount`, `decisionRowCounts` | decision-log window scale |
| `dominantSelectedRoot`, `dominantSelectedRootCount` | mode `selectedRoot` across no-dispatch rows |
| `dominantReason`, `dominantReasonCount` | dominant refusal token (e.g. `dependency-blocked`) |
| `stuckRoot` | the starved root (only on `root-starvation`) |
| `cursorLastChargedAt` | latest fair-share cursor charge (evidence the cursor never moved) |
| `inFlightPanes`, `inFlightPaneIds` | live downtime panes |
| `leaderId`, `leaseValid`, `instancesCheckingIn` | leadership/liveness evidence |
| `holds`, `activeHolds`, `cooldownActive` | hold/override evidence |
| `wlErrorCount`, `errorPause`, `auditAvailability`, `budget`, `hostCpu` | optional live evidence |

The golden `root-starvation` fixture (2026-12-21/22 AI_Hell livelock) reports
`stuckRoot` = the AI_Hell root, `dominantReason` = `dependency-blocked`
(915 in the full window), `lastDispatchAgeSeconds` = 125220 s and
`cursorLastChargedAt` = the last history entry before the stall.

### CLI

```bash
npx tsx scripts/downtime-watchdog.ts [--json]
```

Options: `--json`, `--coordination-dir <dir>`, `--proxy-url <url>`,
`--root <path>` (repeatable), `--now <iso>` (deterministic replay),
`--quiet-hours`, `--dry-run` (default), `--apply`, `--allow-root <path>`
(repeatable), `--help`. Exit `0` when a verdict is printed (including a
stall verdict), `2` on argument errors, `1` on an unexpected failure.

Human form prints the verdict line, summary, one indented line per evidence
field and a remediation block; `--json` prints the `WatchdogVerdict` object
with an added `remediation` field. The snapshot/classification run is
strictly read-only: `isReadOnlyWatchdogExecArgv` pins the `exec` command
allow-list (`herdr pane list`, `wl … show`, `wl … dep list`) and the collector
never calls the mutation seam (`writeCursor`).

### Bounded cursor remediation (WL-0MXZCT5SA005EBU1)

The remediation surface is keyed by fault class and initially has exactly one
entry: `root-starvation` → charge the stuck root's fair-share cursor through
`writeCursor` (production wiring calls `advanceRoot`, which takes the existing
coordination lock and fails open on contention). Every other fault class is
report-only. No remediation path closes/kills/restarts a pane, server or
leader, writes a work item/claim/assignee/`needsProducerReview`/budget ledger
entry, or performs any git/worktree/stash operation; the safety harness pins
the remediation allow-list to `['writeCursor']` and keeps the watchdog's own
state/log writes in a separate bookkeeping seam category.

Gates and bounds:

- **Dry-run default.** A plain run never mutates; remediation runs only with
  `--apply` (or `dryRun: false`).
- **Global kill switch.** The presence of
  `<coordinationDir>/watchdog-disabled` (mirroring the
  `.herdr-downtime-disabled` convention) skips remediation while diagnosis
  still runs.
- **Per-root allow list.** `--allow-root <path>` (repeatable) gates which
  stuck roots may be charged; the default is empty (fail-closed: no root
  allowed).
- **Rate limit and suppression.** At most one action per (fault class, root)
  per hour (`WATCHDOG_ACTION_RATE_LIMIT_MS`), with a per-episode suppression
  window. An applied action whose window elapses while the same fault
  persists counts as unsuccessful.
- **Two-strike stop.** Two consecutive unsuccessful actions on the same
  (fault class, root) stop remediation and record an escalation marker in
  `lastEscalationByClass` for the escalation slice.
- **Fail-closed preconditions.** Lock contention, unreadable/malformed state,
  insufficient decision history or a missing `stuckRoot` report and do not
  act.

State is persisted in `<coordinationDir>/watchdog-state.json` (episodes with
ids, last action per (fault class, root), escalation markers) and the audit
trail in `<coordinationDir>/watchdog.log`, bounded to the last
`WATCHDOG_LOG_MAX_LINES` (500) lines by the production append seam. Both are
written through the injected `writeState`/`appendLog` bookkeeping seams, never
directly by watchdog modules.

### Discord episode escalation (WL-0MXZCT7360028Q2J)

The escalation slice turns an actionable stall verdict into a Discord webhook
message through the injected `postWebhook` notification seam (a separate
boundary category — never a remediation mutation and never on the remediation
allow-list). The production wiring in `scripts/downtime-watchdog.ts` posts the
JSON payload with a timeout; every failure returns `{ok:false}` and never
throws.

Webhook resolution follows the documented `discord.webhook_url` precedence,
matching SorraAgents `skill/ship/scripts/discord-notify.js`:

1. `<project>/.worklog/config.private.yaml`
2. `<project>/.worklog/config.yaml`
3. `~/.pi/agent/config.yaml`

The first file defining a non-empty `discord.webhook_url` wins; config reads
go through the `readState` seam. The URL is never logged, persisted or echoed
in an outcome.

Episode behaviour:

- **One alert per fault episode.** The first actionable stall verdict sends an
  embed carrying the fault class, evidence (free/total slots, admissible offer
  count, last dispatch age, stuck root, dominant reason token, in-flight
  panes), the remediation outcome (`reason` + `detail`, or why no action ran)
  and the owning work-item id (`WL-0MXYMK2K1005ONZC`).
- **Daily reminder throttle.** While the same `faultClass|root` episode stays
  active, repeated runs send nothing within 24 h; the first run at/after
  `WATCHDOG_ESCALATION_REMINDER_INTERVAL_MS` (24 h) sends one reminder.
- **One all clear on recovery.** When the verdict returns to `none` while an
  alerted episode is active, one "all clear" embed is sent and the episode is
  marked recovered; later healthy runs send nothing.
- **Legitimate states are silent.** `all-offers-gated`, `budget-full`,
  `expected-hold`, `proxy-not-idle`, `audit-budget-saturated` and any
  non-actionable verdict send nothing (no alert, no all clear).
- **Delivery failure tolerance.** A failed delivery is logged to
  `watchdog.log`, leaves the episode state unchanged so the next run retries,
  and never crashes the run or changes the diagnosis exit code.
- **Shared state.** Escalation bookkeeping (episodes with ids, opened/
  last-notified/recovered instants, reminder counts, active episode key) lives
  in the same `watchdog-state.json` under `escalation`, preserving the
  remediation slice; state files written before this slice parse with empty
  escalation bookkeeping.
- **Dry-run default.** A plain run never sends or persists escalation state;
  escalation runs only with `--apply` (or `dryRun: false`).

### Watchdog cron installer and enablement (WL-0MXZCT9X80089SKP)

`scripts/install-downtime-watchdog.sh` wires the watchdog into cron, modelled
on `scripts/install-audit-log-hygiene.sh`: one managed crontab entry tagged
with a stable marker comment (`# managed by install-downtime-watchdog.sh
(worklog downtime watchdog)`), idempotent on re-run, and never touching
unrelated crontab lines. The default schedule is hourly (`17 * * * *`) and the
entry runs `npx tsx scripts/downtime-watchdog.ts --dry-run` (report only),
appending stdout/stderr to the bounded cron log.

**Install** (idempotent; re-running replaces a stale managed entry):

```bash
scripts/install-downtime-watchdog.sh
```

**Dry-run verification** (the watchdog's default mode is read-only; run it
before enabling and after any change):

```bash
npx tsx scripts/downtime-watchdog.ts --json --root <worklog-root>
```

Exit `0` with a verdict (`faultClass`, `summary`, `remediation.reason =
"dry-run"`, `escalation.reason = "dry-run"`) is a clean dry run. A clean pass
against live state was recorded on 2026-12-23: verdict `expected-hold`
(manual-disable hold active, `stall: false`), remediation and escalation both
`dry-run`, nothing persisted or sent.

**Enablement** (bounded, allow-listed remediation): the default entry is
dry-run only. To enable remediation, re-run the installer with the extra
watchdog arguments — the installer rewrites the managed entry in place:

```bash
WATCHDOG_CRON_ARGS="--apply --allow-root <worklog-root>" scripts/install-downtime-watchdog.sh
```

The allow list is fail-closed: `--apply` with no `--allow-root` charges no
root. Re-run with `WATCHDOG_CRON_ARGS="--dry-run"` (or just re-run the
installer with the default) to return to report-only.

**Global kill switch.** Create `<coordination dir>/watchdog-disabled` (default
`~/.herdr/downtime/watchdog-disabled`, mirroring the
`.herdr-downtime-disabled` convention) to skip remediation while diagnosis
still runs; remove the file to re-enable. The installer `--help` and this
runbook are the operator-facing references for it.

**Uninstall** (preserves unrelated entries):

```bash
scripts/install-downtime-watchdog.sh --remove
```

**Expected log and state locations** (coordination dir defaults to
`HERDR_COORDINATION_DIR` or `~/.herdr/downtime`):

| Path | Contents |
|---|---|
| `<coordination dir>/watchdog-cron.log` | cron stdout/stderr capture; rotated to `.1` by `--rotate-log` once over `WATCHDOG_LOG_MAX_BYTES` (default 5 MiB) |
| `<coordination dir>/watchdog.log` | watchdog audit trail, bounded to `WATCHDOG_LOG_MAX_LINES` (500) lines |
| `<coordination dir>/watchdog-state.json` | episodes, last action per (fault class, root), escalation bookkeeping |
| `<coordination dir>/watchdog-disabled` | global kill-switch marker (presence disables remediation) |

Installer environment overrides (test seams): `CRONTAB`, `HOME`,
`WATCHDOG_CRON_SCHEDULE`, `WATCHDOG_COORDINATION_DIR`, `WATCHDOG_LOG_FILE`,
`WATCHDOG_LOG_MAX_BYTES`, `TSX_CMD`, `WATCHDOG_CRON_ARGS`.

## Timing defaults (canonical)

The original spec (parent AC8) said "30s proxy poll + 4 min continuous idle
threshold". **Accepted variance (2026-08-24): the code defaults are
canonical — 10s dispatch poll, 60s continuous idle threshold, with the proxy
status refresh unchanged at 30s.**

**Shipped slot pool: `N = 4`, current since 2026-12-22** (llama-server
`--parallel 4`, `proxy/config.yaml` `session_slot_pool_size: 4`; llm-manager
`LP-0MXXWGOKK004NA6U`, commit `0e09f2e57` "Change local slot count 2 -> 4 at
the 655,360-token window"; the live `/llama/local/status` reports `total_slots:
4`). The required-free-slots default (configured ceiling 2) binds below N−1=3
and therefore selects the **2-of-4 spare-capacity** branch — two slots stay
free for interactive work and downtime dispatch may use up to two (the pool
was `N = 2` from 2026-10-17 to 2026-12-22, where the default resolved 1-of-2;
WL-0MX4TH1IZ002M5DU). Every polled decision entry carries the
RESOLVED `requiredFreeSlots` together with `thresholdMetCount` and
`totalSlots`, so the branch a tick took is auditable from
`.worklog/downtime-*.log` alone; `packages/herdr/scripts/live-dispatch-branch-evidence.ts`
runs one live tick through the production path and prints the entry it wrote.

| Setting | Default | Source |
|---|---|---|
| Dispatch poll interval | **10 s** (`downtimePollIntervalMs`) | `DEFAULT_DOWNTIME_POLL_INTERVAL_MS`, floor 10 s (`downtime-worker.constants.ts`) |
| LLM continuous idle threshold | **60 s** (`downtimeIdleThresholdMs`) — top of the measured 45–60 s knee, re-confirmed 2026-12-15 under the current cache (`docs/dev/idle-gate-hazard-remeasurement-2026-12-14.md`, *Recommendation and follow-ups*); the per-threshold numbers are the hazard table in `DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS`'s comment (`downtime-worker.constants.ts`) | `DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS`, floor 1 s (`downtime-worker.constants.ts`) |
| Required free slots | configured ceiling **2** (`downtimeRequiredFreeSlots`), resolved against the live pool as `min(configured, total_slots − 1)` → **2 of 4 free at the shipped `N=4`** (spare-capacity dispatch: the ceiling 2 binds below `N−1=3`, so two slots stay reserved and downtime work may use up to two). At `N=3` it resolves to 2 of 3, at `N=2` to 1 of 2; at `N≤1` — or with an explicit `0` — all slots must be free. A stale "2 of 3" literal previously made `2 < 2` false and silently disabled spare-capacity mode at the shipped pool (WL-0MX4TH1IZ002M5DU) | `DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS`, `DOWNTIME_SPARE_CAPACITY_SLOTS` and `resolveRequiredFreeSlots` (`downtime-worker.constants.ts`), resolved once per poll in `downtime-worker.orchestrator-tick.ts` |
| Proxy status refresh | 30 s (`refreshIntervalMs`) | `settings.ts` (unchanged, pre-refactor cadence) |
| Registration reconciliation cadence | **10 min** (`downtimeRegistrationReconcileMinutes`; clamped to 0 – 1440, `0` disables; leader tick only, before the registered-root sweep, WL-0MXH1A2BP002OBCX — see [Project-workspace registration reconciliation](#project-workspace-registration-reconciliation-wl-0mxh1a2bp002obcocx-child-of-wl-0mxeyruik0005xo43)) | `DEFAULT_DOWNTIME_REGISTRATION_RECONCILE_MINUTES`, `clampDowntimeRegistrationReconcileMinutes` (`settings.ts`), cadence state `downtime-registration-reconcile-state.json` |
| Leader lease TTL | 5 min (`DEFAULT_LEASE_TTL_SECONDS = 300`) | `leader-election.ts` |
| Leader check-in | 4 min (`DEFAULT_LEADER_CHECK_IN_MS`) — leader re-offer + lease renew inside 5-min TTL | `downtime-worker.constants.ts`, `leader-election.ts` |
| Follower check-in | 5 min (`DEFAULT_COORDINATION_CHECK_IN_MS`, WL-0MTMPSCL8000O45H) — non-leader re-offer | `downtime-worker.constants.ts` |
| No-candidate cooldown | 60 min (`downtimeNoCandidateCooldownMs`; probe-before-pause in coordination mode, re-offer cancels) | `downtime-worker.constants.ts` |
| Success-marker staleness window | **24 h** (`downtimeMarkerStaleWindowMs`; clamped to 1 h – 7 d; releases a stranded success marker at an unchanged stage, WL-0MU6UL0RJ008IHGT; the **same** window bounds the `hasPeerOffer` peer-entry liveness check, WL-0MVR8GDJ3008WY3Y AC7) | `DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS` (`downtime-worker.constants.ts`), `clampDowntimeMarkerStaleWindowMs` (`downtime-worker.clamps.ts`) |
| Non-terminal pane-close cooldown | **30 min** (`downtimeNonTerminalCooldownMs`; clamped to 1 min – 24 h; holds same-kind re-dispatch after a non-terminal pane close, WL-0MUKYERLZ006ELL5) | `DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS` (`downtime-worker.constants.ts`), `clampDowntimeNonTerminalCooldownMs` (`downtime-worker.clamps.ts`) |
| Per-item/per-kind attempt cap | **3** (`downtimeMaxAttempts`; clamped to 1 – 10; flags `needsProducerReview` and stops re-dispatch of that kind once the cap is reached at the current stage, WL-0MUKYEXMK0033MFK) | `DEFAULT_DOWNTIME_MAX_ATTEMPTS` (`downtime-worker.constants.ts`), `clampDowntimeMaxAttempts` (`downtime-worker.clamps.ts`), `countAttempts` (`downtime-log.ts`) |
| Depth-aware audit-batch cap | **2** (`downtimeAuditBatchMax`; clamped to 1 – 5; `1` = batching off, legacy single-dispatch-per-window; allows sequential audit continuations in one idle window while the audit-eligible depth is at/above `browseItemCount`, WL-0MVEDM8OT007WDRS) | `DEFAULT_DOWNTIME_AUDIT_BATCH_MAX` (`downtime-worker.constants.ts`), `DOWNTIME_AUDIT_BATCH_MAX_MIN`/`MAX`, `clampDowntimeAuditBatchMax` (`downtime-worker.clamps.ts`) |
| Stalled-work scan | enabled (`downtimeStallScanEnabled`; re-read live; `false` disables the pre-dispatch scan and falls through to normal dispatch, WL-0MUYMBK6H005PY16) | `DEFAULT_DOWNTIME_STALL_SCAN_ENABLED` (`downtime-worker.constants.ts`) |
| Stalled-work threshold | **5 min** / `300000` ms (`downtimeStallThresholdMs`; minimum continuous not-`working` duration before an in-place resume; clamped to 60 s – 60 min; invalid/missing falls back to the default, WL-0MUYMBK6H005PY16) | `DEFAULT_DOWNTIME_STALL_THRESHOLD_MS` (`downtime-worker.constants.ts`), `clampDowntimeStallThresholdMs` (`downtime-worker.clamps.ts`) |
| Capacity-starvation alert window | **2 h** (`downtimeCapacityStarvationAlertMs`; clamped to 5 min – 24 h; continuous capacity-refusal run that triggers a `capacity-starved` observation, WL-0MVKNC2N50025HXE) | `DEFAULT_DOWNTIME_CAPACITY_STARVATION_ALERT_MS`, `clampDowntimeCapacityStarvationAlertMs` (`capacity-starvation.ts`) |
| Long-running pane window | **3 h** (`downtimeLongRunningThresholdMs`; clamped to 1 h – 48 h; progress window before a live `working` pane is reported on a starvation signal, WL-0MVKNC2N50025HXE) | `DEFAULT_DOWNTIME_LONG_RUNNING_THRESHOLD_MS`, `clampDowntimeLongRunningThresholdMs` (`long-running-panes.ts`) |
| Pane-closure reaper cadence | **60 s** (`PANE_CLOSE_REAPER_INTERVAL_MS`; gated by `paneCloseEnabled`, WL-0MUJL1NAH0042GOS) | `pane-close-scheduler.ts` |
| Pane-closure idle threshold | **0 min** — idle close disabled (`paneCloseIdleThresholdMinutes`; clamped to 0 min – 24 h) | `pane-close-scheduler.ts` |
| Pane-closure grace period | **5 min** (`paneCloseGracePeriodMinutes`; clamped to 1 min – 24 h; no pane is eligible for close within this window of first dispatch, WL-0MUMM5IUF003EVT8) | `pane-close-scheduler.ts` |
| (removed) Max running downtime panes | **none** — no client-side pane cap; the LLM idle / free-slot check is the concurrency limiter (WL-0MU2EP6JL006A1U3) | `downtime-worker.constants.ts` |

Both dispatch-poll and idle-threshold are configurable in the herdr plugin
settings file (`~/.config/herdr/worklog-plugin.json`,
`downtimePollIntervalMs` / `downtimeIdleThresholdMs`) and are clamped on
load (see `clampDowntimePollInterval` / `clampDowntimeIdleThresholdMs` in
`downtime-worker.clamps.ts`). The **superseded** rationale for the old 75 s
threshold (raised to 75 s by WL-0MUV0VEFW007ZBB7) — that it exceeded the
1-minute slot-exhaustion cooldown so existing sessions could reclaim the slot
before a new work item was dispatched — was refuted by the 48 h local-Qwen
study (WL-0MX4UR6LO009OIC1): the 45–60 s knee is
flat, so 75 s's extra 15 s bought only ~1 pp of collision reduction while
discarding ~half the quiet windows. The shipped 60 s threshold sits at the top
of that measured knee; the per-threshold numbers are the hazard table in
`DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS`'s comment (`downtime-worker.constants.ts`).

**Re-measured 2026-12-14/15 under the current cache** (dated report
[`docs/dev/idle-gate-hazard-remeasurement-2026-12-14.md`](./idle-gate-hazard-remeasurement-2026-12-14.md),
48 h window `2026-12-12 20:00` → `2026-12-14 20:00` GMT, `cache-ram` 40,960 MiB,
2 slots, `local_max_concurrent_prefills: 1`): the hazard curve is flat 30 → 90 s
(still-quiet 7.63 → 3.57 %, 4.65 % at 60 s; mid-task 85–87 %, flat), a threshold
change moves well under one interruption per day at 35.1 dispatches/day, and a
collision no longer incurs a cold-prefill penalty (10 of 11 colliding 16–32 k
interactive prompts restored their slot; no first-byte delta). The
recommendation (WL-0MXNNWGP1005CFLF) is therefore **no change**: keep the 60 s
default and keep every tier's free-slot minimum —
`DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2` (the 190 `audit-tier-budget-skipped` blocks at `freeSlots = 1` were the
only free-slot blocks; dropping the minimum breaks the spare-slot invariant and
gains no throughput), and the leaf-audit band unchanged (`downtimeLeafAuditImmediate`
opt-in stays the 1-slot lever). No default or config value changed.
The success-marker staleness
window (`downtimeMarkerStaleWindowMs`) is likewise configurable and clamped
on load
(`clampDowntimeMarkerStaleWindowMs`). The non-terminal pane-close cooldown
(`downtimeNonTerminalCooldownMs`) is likewise configurable and clamped on load
(`clampDowntimeNonTerminalCooldownMs`). `downtimeRequiredFreeSlots` is
configurable and clamped on load (`clampDowntimeRequiredFreeSlots`), but its
value is a CEILING: the effective requirement is always re-resolved against
the polled `total_slots` as `min(configured, total_slots − 1)`, so it can
never demand the whole pool (WL-0MX4TH1IZ002M5DU). The per-item/per-kind attempt cap
(`downtimeMaxAttempts`) is likewise configurable and clamped on load
(`clampDowntimeMaxAttempts`). The depth-aware audit-batch cap
(`downtimeAuditBatchMax`) is likewise configurable and clamped on load
(`clampDowntimeAuditBatchMax`); see *Depth-aware audit batching* above for its
activation rule and the sequential single-audit safety invariants. The stalled-work scan enable flag
(`downtimeStallScanEnabled`) and threshold (`downtimeStallThresholdMs`) are
likewise re-read live every tick and clamped on load
(`clampDowntimeStallThresholdMs`).

## Files & runtime artifacts

| Path | Purpose |
|---|---|
| `packages/herdr/src/dispatcher-anchor*.ts` | The dispatcher-anchor module family: the barrel (`dispatcher-anchor.ts`, re-exports only) over the sibling modules — constants/types (`contract.ts`), `herdr` output parsers (`cli-parsers.ts`), subprocess helpers + deps factory (`herdr-cli.ts`), anchor/tab-anchor persistence (`persistence.ts`), Dispatcher provisioning and per-prefix tab anchors (`tab-anchors.ts`), project workspace + item-ID placement (`placement.ts`) (full layout: [dispatcher-anchor module layout](#dispatcher-anchor-module-layout-wl-0mvghcp9005sjpz)) |
| `packages/herdr/src/machine-coordination.ts` | Machine coordination dir resolver (`~/.herdr/downtime` / `HERDR_COORDINATION_DIR`) |
| `packages/herdr/src/source-identity.ts` | Running-code freshness (`resolveSourceIdentity`, `processStartMs`, `formatStaleSourceWarning`, ambient dispatcher identity) — the loaded commit + process start time attached to coordination-log entries (WL-0MWWMPDVM009LTQR) |
| `packages/herdr/src/dispatcher-start-log.ts` | Writes the once-per-start `kind: 'dispatcher-start'` record and the one-off stale-runtime warning (WL-0MWWMPDVM009LTQR) |
| `packages/herdr/src/leader-election.ts` | Lock acquisition, lease management, re-election (machine dir) |
| `packages/herdr/src/coordination.ts` | Coordination file read/write (entries, prune, upsert) — machine dir `downtime-coordination.json` |
| `packages/herdr/src/downtime-worker*.ts` | The downtime-worker module family: the barrel (`downtime-worker.ts`, re-exports only) over the sibling modules — worker tick orchestration (`downtime-worker.orchestrator*.ts`, `worker-contract.ts`, `launch-fence.ts`), dispatch (`dispatch.ts`, `dispatch-filter.ts`, `dispatch-claims.ts`, `dispatch-cpu-gate.ts`, `dispatch-contract.ts`), coordination (`coordination.ts`, `coordination-leader.ts`), the bounded head scan + registered-root sweep (`head-scan.ts`), gates/prompts/stalled-resume, pane, idle/poller, parsers/selection, constants/types/clamps (full layout: [Module layout](#module-layout)) |
| `packages/herdr/src/downtime-worker.audit-lease-renew.ts` | The audit-lease renewal sweep (`runAuditLeaseRenewPass`, `maybeRunAuditLeaseRenewPass`, `resetAuditLeaseRenewEpisodes`): renews a live audit's proxy lease for its whole lifetime and re-acquires after a `404` lost lease — never releases a lease (WL-0MXMH5WB10025E19, WL-0MXMH6RVU003YZY6) |
| `packages/herdr/src/stalled-work.ts` | Stalled-pane classifier + machine-wide scan + in-place resume orchestrator (`classifyStalledPane`, `scanStalledPanes`, `resumeStalledPane`) |
| `packages/herdr/src/capacity-starvation.ts` | Capacity-refusal episode tracker + `capacity-starved` signal (`CapacityStarvationTracker`, `isCapacityRefusal`, clamp) — observation only (WL-0MVKNC2N50025HXE) |
| `packages/herdr/src/long-running-panes.ts` | Long-running pane detector (`classifyLongRunningPane`, `scanLongRunningPanes`, clamp) — observation only (WL-0MVKNC2N50025HXE) |
| `packages/herdr/src/downtime-log*.ts` | The downtime-log module family: the barrel (`downtime-log.ts`, re-exports only) over the sibling modules — storage/rotation policy and atomic append (`downtime-log-storage.ts`), host-budget refusal vocabulary (`downtime-log-budget.ts`), coordination/decision log (`downtime-log-coordination.ts`), dispatch log and pane-close entries (`downtime-log-entries.ts`), dispatched-marker readers and suppression decisions (`downtime-log-markers.ts`), recent-dispatches projection and time blocks (`downtime-log-recent.ts`) (full layout: [downtime-log module layout](#downtime-log-module-layout-wl-0mvgkhft4003x6jw)) |
| `packages/herdr/src/pane-close.ts` | Shared pane-closure classifier (`classifySession`, `extractFinalAssistantText`) and the shared finished-session predicate (`isSessionFinished`, `hasEndSessionMarker`) consumed by the reaper, the finished-session budget release and `pane-triage` (WL-0MUJL1NAH0042GOS, WL-0MWJVY6NR001E0FS) |
| `packages/herdr/src/host-dispatch-budget.live-panes.ts` | The budget's LIVE-pane projection (`liveBudgetPanesFromRecords`): trims `done`/`exited` agents AND marker-finished panes (via the `finishedSessionPaneIds` set) from the full pane-record set, so a finished session whose pane stays open no longer counts against its tier (WL-0MWJVY6NR001E0FS, WL-0MX7YDJUT006W9YI) |
| `packages/herdr/src/host-dispatch-budget.finished-sessions.ts` | Detects live dispatch panes whose Pi session is FINISHED (`</end_session>` marker in its accepted placement — last content or immediately before the documented closing summary line, partner `SA-0MXP880D20051J6J` — or `exited` status; NOT `done`) so the tick reconcile pass frees their budget slot independent of `paneCloseEnabled`; owns the production session reader (WL-0MX7TX1VN003O3OM, WL-0MX7YDJUT006W9YI) |
| `packages/herdr/src/pane-close-reaper.ts` | Closure reaper orchestration + CLI (`runReaper`, `runReaperCli`, `finishedSessionReleaseIdentity`) — close decisions, the finished-session budget release (an additional, idempotent caller of the tick pass's release; runs only when `paneCloseEnabled`), and the single close block that owns the rolling-log `entryType:'pane-close'` record + audit-lease release (WL-0MWJ7QYX0001KAQX AC1, WL-0MX7TX1VN003O3OM) |
| `packages/herdr/src/pane-close-scheduler.ts` | Periodic scheduling, settings clamps, enabled guard (`runScheduledPaneClose`) |
| `packages/herdr/src/pane-close-herdr.ts` | Production `ReaperDeps` over `herdr pane list` + `herdr pane process-info` + pi session logs (activity probes: agent status, recent file modifications, spawned child processes) |
| `packages/herdr/src/process-group.ts` | Session-scoped child-process teardown (SIGTERM → grace → SIGKILL) |
| `packages/herdr/shared/send-to-pi.sh` | `--anchor <paneId>` \u2192 `herdr pane split --pane <anchor>` (no `pane current` in anchor mode); forwards `--cwd`/`--model`/`AUDIT_PHASE2_PARALLELISM` and injects `HERDR_REQUEST_PRIORITY` from `--request-priority` |
| `packages/herdr/shared/grid.py` | Grid rebalance around anchor pane |
| `~/.herdr/downtime/downtime-project-workspaces.json` | The per-root project-workspace registration map `{ byRoot: { "<normalisedRoot>": { workspaceId, paneId?, tabId?, updatedAt? } }, reconciledAt? }` (machine dir) — learned write-through from live plugin-pane matches **and** reconciled on the leader tick at the bounded cadence (WL-0MXH1A2BP002OBCX); `reconciledAt` is map-level so a record's `updatedAt` keeps its "last successful live plugin-pane match" meaning |
| `~/.herdr/downtime/downtime-registration-reconcile-state.json` | Registration-reconciliation cadence bookkeeping `{ lastReconcileAt }` (machine dir) — bounds the reconcile pass to `downtimeRegistrationReconcileMinutes`; fail-safe, never crashes the leader tick |
| `~/.herdr/downtime/downtime-dispatch-anchor.json` | Persisted Dispatcher fallback anchor `{ paneId, workspaceId, initialTerminalPaneId? }` (machine dir; AC4 fallback + scheduled prompts only). The optional capture names the workspace's initial terminal and is dropped once the scheduled-dispatch success path retires it (WL-0MXHFEBNT007UPFW) |
| ~~`~/.herdr/downtime/downtime-dispatch-tab-anchors.json`~~ | **Retired** (per-prefix map). Item tabs are discovered via `herdr tab list`; a leftover file is no longer read. |
| `~/.herdr/downtime/downtime-leader.lock` | Leader lock file (machine dir, `O_CREAT\|O_EXCL`) |
| `~/.herdr/downtime/downtime-leader-lease.json` | Leader lease (5-min TTL, machine dir) |
| `~/.herdr/downtime/downtime-coordination.json` | Shared coordination list (machine dir, one entry per instance) plus the `leader` block naming the elected leader and its latest decision token (WL-0MW1VINII003IL7R) |
| `~/.herdr/downtime/downtime-coordination.lock` | Coordination lock (machine dir, guards anchor provisioning + coordination writes) |
| `~/.herdr/downtime/downtime-round-robin-by-root.json` | Global per-`worklogRoot` round-robin cursor `{ "<root>": "<ISO-8601>" }` — records each root's LAST DISPATCH; the least-recently-dispatched root starts the offer ordering and the registered-root sweep. Selection is a pure read; only a consumed offer charges the cursor (WL-0MTJDX4M4007YH5U, WL-0MWFIZ8H5005FVNN; fail-open) |
| `~/.herdr/downtime/downtime-run-by-root.json` | Machine-scoped consecutive-run ledger — a single `{ "root": "<worklogRoot>", "runLength": N, "at": "<ISO-8601>" }` record of the last **consumed** dispatch run, extended/reset on each consumed dispatch (`dispatched` / `spawn-failed` / `marker-write-failed`) INSIDE the existing round-robin charge critical section (one lock acquisition for both files). The leadership-independent run-length source the twice-in-succession bound reads, with the leader's own rotated decision log as its fail-open fallback (WL-0MWT3Z9M9002Z9BF, WL-0MWT54AR8005LMKN; fail-open). Persists across a dispatcher restart by design — no reset, no age-out (WL-0MXSUU8SF005CDNT) |
| `~/.herdr/downtime/host-id` | Stable machine identity (WL-0MX3LR5JE002Z4PS): one token (a UUID), read/validated at dispatcher start and created once with an exclusive `O_EXCL` write. Written as `hostId` on every decision entry and dispatch marker/enrichment so per-host local slot-seconds are computable from the dispatcher's own logs. Absent/unwritable → the process falls back to `host:<hostname>`, then to no id. Fail-open; never a gate |
| `~/.herdr/downtime/dispatch-budget.json` | Machine-scoped dispatch-budget ledger `{ version: 1, entries: [{ kind, itemId, attemptId?, instanceId, paneId?, root, startedAt, heartbeatAt, override? }] }` — one entry per in-flight capped dispatch of any kind (WL-0MVXY0WQF0069YDJ; uncapped kinds are never recorded, WL-0MW50EHZ6007QBPB; key `(itemId, kind)` since WL-0MWFJD5T4003OM91, so an implement and an audit dispatch of one item coexist). `attemptId` is the release identity `reserve` mints and `release` must present, together with the confirmed `paneId`; audit entries stale-release after 2 h. **Audit entries are observability-only for admission** (WL-0MW95GBEG005ERHS): the header/dialog/sweep read them, but they can never refuse an audit — the proxy owns that decision |
| `~/.herdr/downtime/dispatch-budget.log` | **Append-only audit trail** of every ledger mutation (WL-0MWFJDGXQ001OXP8): one JSONL line per reserve/confirm/release/reap/sweep/repair carrying `at`, `op`, `kind`, `itemId`, `paneId`, `instanceId`, `reason`, `actor`, `liveBefore`, `liveAfter`. Bounded by the coordination-log retention policy (1,000 lines/file × 5 files). Fail-open — a broken trail never blocks a dispatch. Rotated siblings are `dispatch-budget.log.1`…`.4` |
| `~/.herdr/downtime/dispatch-budget-remote-sessions.json` | Remote-model session marker `{ version: 1, sessions: [{ sessionId, paneId?, root?, route?, markedAt }] }` (WL-0MY7IEXX50099YJB): records the live dispatch sessions currently classified remote (the tail of their classifiable route-log responses is ≥2 consecutive `remote:<provider>` responses via `isRemoteRoute`; a latest `local` response counts active again). Re-validated against the route log on every read — a hint/index for diagnostics and unknown-pane reads, never authoritative; pruned when the pane closes or the entry is released. Fail-open (an unreadable/corrupt file excludes nothing) |
| `~/.herdr/downtime/budget.json` | Optional per-kind caps as a map over kinds, e.g. `{ "implement": 2, "audit": 1, "plan": 3 }` (absent → the `implement: 2` / `audit: 1` defaults, every other kind uncapped; `0` disables a kind; `HERDR_HOST_MAX_<KIND>` overrides — the single env vocabulary). **Implement-tier only for admission**: `maxAudit` is **not** the audit-admission authority — it is the one-release legacy cap (`HERDR_AUDIT_LOCAL_BUDGET=1`) and the local figure the divergence log compares against |
| `~/.herdr/downtime/active-audit` | ~~Host-wide audit serialisation marker~~ **Retired and deleted** (WL-0MVXY0XPF006YUHA F2, WL-0MWF34IEP00221NU): no reader, writer or remover remains; a leftover file is ignored entirely |
| `<worklog-root>/.worklog/downtime-leader.lock` | Legacy per-worklog lock (orphaned after F6, ignored) |
| `<worklog-root>/.worklog/downtime-coordination.log` | Check-ins, elections, pruning + every dispatch decision — successful dispatches and `no-dispatch` refusals alike, carrying the per-project fairness fields `selectedRoot` / `dispatchingRoot` / `consecutiveRunLength` / `outcome` (item-scoped terminal refusals also carry the item id as `itemId`, WL-0MXZCT8FC001QXYT). Per worklog; rotating, 1,000 entries/file × 5 files = 4,001–5,000 entries — ≥ 12 h at the current 10 s tick cadence, ≈ 24 h at the measured ≈ 207 rows/h — see [Retention & rotation](#rolling-log-trimming-retention--rotation) |
| `<worklog-root>/.worklog/downtime-dispatches.log` | Dispatched items (per worklog, retained; includes `anchor-unavailable` neutral no-dispatch) |
| `<worklog-root>/.worklog/dispatcher-claim-attempts.log` | Bounded (500-entry) dispatch-attempt evidence written immediately after a successful CAS claim (`entryType: 'claim-attempt'`, `itemId`, `kind`, `claimAssignee`, `attemptedAt`, `stage`) — makes a claim with no dispatch record detectable (SA-0MXQ493DA006RB9E AC2) |
| `<worklog-root>/.worklog/dispatcher-claim-pending-release.log` | Bounded (200-entry) pending claim-release entries recorded when an aborted dispatch's CAS rollback fails; executed and cleared by the scheduled sweep (SA-0MXQ493DA006RB9E AC1) |
| `<worklog-root>/.worklog/local-route.log` | Per-response local-preference route evidence written by the Worklog pi extension (bounded at 2000 lines; `at`/`sessionId`/`preference`/`route`/`fallbackReason`/`model`/`ticket`, WL-0MVLJTV03000KIQZ) |
| `<worklog-root>/.worklog/pane-close-ledger.jsonl` | Pane-closure reaper per-run diagnostic ledger (one JSONL row per evaluated pane, per worklog, WL-0MUJL1NAH0042GOS) — retained alongside, and NOT a substitute for, the rolling-log `entryType:'pane-close'` record the reaper owns (WL-0MWJ7QYX0001KAQX AC1) |

## Troubleshooting / operations

- **Pane landed in the project workspace but not under the item tab:** the item-ID tab invariant is anchor-by-ID — every automated pane must split the item tab's root pane. Check (a) `herdr tab list --workspace <workspaceId>` shows a tab labelled exactly the work-item id and `herdr pane get <tabRootPaneId>` is alive; (b) the resolved project workspace is the one whose `Work Items` plugin pane has `HERDR_RESOLVED_CWD` equal to the item's worklog root (`herdr pane process-info --pane <pluginPane>` → `shell_pid` → `grep HERDR_RESOLVED_CWD /proc/<pid>/environ`); (c) the running plugin loads this repo's code — `herdr plugin list` must show `worklog-selection-list` → `local:/…/packages/herdr` (stale `dist/` or a dangling worktree link breaks resolution; rebuild with `npm run build` in `packages/herdr`). To reset an item tab, close it (`herdr tab close <tabId>`) — the next dispatch re-creates it under the coordination lock.
- **No `Downtime triggered …` pane but `anchor-unavailable` in logs:** neither the project workspace/item tab nor the Dispatcher fallback anchor could be provisioned (fail-closed, never the leader's pane). For the project path check the `pane list` / `process-info` / `/proc/<pid>/environ` reads (no `Work Items` pane for the root, missing `HERDR_RESOLVED_CWD`, or unreadable `/proc` on non-Linux); for the fallback check `~/.herdr/downtime/` writability, coordination lock contention (`downtime-coordination.lock`), and the `herdr workspace create --label Dispatcher` / `herdr tab create --workspace <id> --label <itemId> --no-focus` JSON parse (shape drift across herdr versions). The worker degrades to “no dispatch this cycle” and retries next idle tick; an empty/missing anchor file or unreadable machine dir is treated as missing (never a crash).
- **Pane landed in the wrong project's workspace:** resolution is fail-closed — it never selects another root's workspace. Check (a) the item's `cwd` (worklog root) matches exactly the plugin pane's `HERDR_RESOLVED_CWD` (trailing-slash tolerant); (b) when ≥2 `Work Items` panes resolve to the same root the focused pane wins, else the lowest pane id — close the surplus plugin pane to remove the ambiguity; (c) stale `dist/` in the running plugin (rebuild with `npm run build` in `packages/herdr`). If no plugin pane resolves, panes intentionally fall back to the `Dispatcher` workspace — that is AC4, not a misroute.
- **`host-budget-corrupt` in the decision log / the worklist counter
  disappears:** the machine ledger exists but cannot be read as a valid
  document (a partial write from an older version, a hand edit, a byte-level
  truncation). Admission fails closed and never rewrites it, so every budgeted
  tier stays refused until it is repaired. Inspect
  `~/.herdr/downtime/dispatch-budget.json`, keep a copy, then rebuild it from
  the running panes with `node packages/herdr/dist/pane-close-cli.js
  --repair-budget-ledger` (it refuses rather than writing a partial
  reconstruction — close or rename any listed pane whose label carries no
  work-item id, then re-run).
- **No dispatches happening:** confirm a leader is elected (lease file
  present + recent `lastUpdated` refresh), the proxy reports idle for ≥ 60 s
  continuously, and the coordination list has offers. Check
  `downtime-coordination.log` for check-ins and the dispatches log for the
  last dispatch.
- **A root's worklist pane was recreated and the root went dark (stale
  registration):** the registered `paneId` in
  `~/.herdr/downtime/downtime-project-workspaces.json` no longer exists, so
  placement/poller checks targeted a dead pane. The elected leader reconciles
  the map against the live `Work Items` panes every **10 minutes** by default
  (`downtimeRegistrationReconcileMinutes`, `0` disables) and re-points, prunes
  or registers automatically — see [Project-workspace registration
  reconciliation](#project-workspace-registration-reconciliation-wl-0mxh1a2bp002obcocx-child-of-wl-0mxeyruik0005xo43).
  Manual check: `herdr pane list` for the root's live `Work Items` pane versus
  `byRoot[root].paneId` in the map; decision-log entries
  `operation: 'registration-reconcile'` (`registration-refresh` /
  `registration-prune` / `registration-stale`) record every transition. A
  record's `updatedAt` older than the map-level `reconciledAt` is **normal**
  (no refresh action was due) — not a stuck-root signal.
- **A worklog root with dispatchable work is never served:** if no herdr
  instance runs in that root it writes no coordination offer, so the offer
  path can never see it. A root that *does* run an instance with dispatch
  disabled is better served by `downtimeOfferOnly` than by the registry —
  see the decision table under
  [*Which cross-root mechanism applies when*](#which-cross-root-mechanism-applies-when-offers-passive-instances-or-downtimeworklogroots).
  Register a root in `downtimeWorklogRoots` (the
  absolute path of the worklog ROOT — the parent of `.worklog/`), then
  confirm `loadSettings` kept it: a relative path, a missing/unreadable
  directory, or one without `.worklog/worklog.db` is dropped **per entry**
  (fail-open), so a typo silently yields `[]` and no sweep. The sweep only
  runs when the offer list yields nothing dispatchable, so check the
  decision log for `selectionPath: registered-root-sweep` and remember each
  root's own code freeze, review-queue depth and in-flight panes still gate
  it.
- **Audits skipped with `audit-budget-saturated` (WL-0MW95GBEG005ERHS):**
  the **proxy** reports its audit budget saturated — its audit cap is at its
  live-audit-lease count, possibly held by ANOTHER ContextHub host sharing the
  same local `llama-server` GPU. This is expected cross-machine serialisation,
  not a failure: audits resume when a live lease expires or is released on the
  proxy. Inspect the proxy read (`curl <proxyUrl>/llama/local/audit/availability`) and
  the decision log (`grep 'audit-budget-saturated'
  <root>/.worklog/downtime-coordination.log`). **To raise the audit cap now,
  change the proxy's audit-budget configuration** (sibling llm item
  `LP-0MW95FYMH006XYNK`) — raising `budget.json` `maxAudit` has **no effect**
  on default audit admission. The proxy URL is `downtimeProxyUrl` in
  `~/.config/herdr/worklog-plugin.json` (default
  `http://192.168.0.199:8000`), the same URL the status poller and reserve
  client use.
- **Audits skipped with `audit-budget-unknown` (WL-0MW95GBEG005ERHS):** the
  audit tier **failed closed** because the proxy cannot answer — `404`
  (`endpoint-absent`, the proxy predates `/llama/local/audit/availability`),
  `unreachable` (timeout/network/`http-<status>`), `unparsable` (`bad-body`),
  or no availability seam wired. Audit dispatch stops with a named reason
  rather than silently trusting a per-host cap. Check the proxy URL reachability
  and version; the `detail` on the decision entry names the failing exchange.
  **Fallback for one release:** set `HERDR_AUDIT_LOCAL_BUDGET=1` to restore
  the pre-proxy `budget.json` `maxAudit` + local-ledger decision (the
  `host-budget-audit` / `host-budget-unknown` tokens, and an
  `audit-budget-legacy` warning entry), or upgrade the proxy.
- **Audits skipped with `host-budget-audit`
  (the one-release `HERDR_AUDIT_LOCAL_BUDGET=1` legacy path only):** the local
  ledger reports `maxAudit` fresh audit reservations, so an audit is already
  running — possibly dispatched by another project's dispatcher. Inspect the
  ledger (`cat ~/.herdr/downtime/dispatch-budget.json`), the legacy cap (`cat
  ~/.herdr/downtime/budget.json`) and the decision log
  (`grep -E 'host-budget-audit' <root>/.worklog/downtime-coordination.log`).
  `host-budget-corrupt` means the ledger contained corrupt/unreadable bytes
  (left byte-identical; recovery is `--repair-budget-ledger` — check for a
  hand-edited/corrupt `dispatch-budget.json`), or
  `host-budget-unknown` means the reservation lock or an I/O read failed. A leftover `active-audit` file is ignored entirely
  (its readers were deleted). Remove `HERDR_AUDIT_LOCAL_BUDGET` to return to
  the proxy-owned budget.
  Set `HERDR_COORDINATION_DIR` when testing to avoid the live machine dir.
- **Diagnosing wl errors with per-strike logs (WL-0MTJPYM53003ORCV):**
  when the downtime worker encounters CLI errors, it now logs a **structured
  JSONL entry on every strike** (not just the third). To diagnose:

  ```bash
  # Extract all per-strike error entries for a specific time window
  grep '"message":.*consecutive' .worklog/downtime-dispatches.log \
    | jq -s '[.[] | select(.at > "2026-09-02T01:00:00" and .at < "2026-09-02T06:00:00")]' \
    | jq '.[].stderrExcerpt'
  ```

  **Distinguishing probe failures from dispatch failures:** look at the
  `probeContext` field:

  - `probeContext: "coordination-probe"` — the coordination probe failed
    (the shared coordination file check-in or offer probe errored). This
    usually indicates a worklog-root accessibility issue on the leader.
  - `probeContext: "dispatch-cli"` — the dispatch-tier `wl` lookup failed
    (e.g. `wl next` or `wl list` returned an error). This usually points
    to a worklog parsing or network issue.

  **Aggregating across machines:** in a multi-machine setup, each machine
  has its own `~/.herdr/downtime/` directory. Collect the
  `downtime-dispatches.log` from each machine's `.worklog/` directory and
  correlate by `at` timestamp to build a complete picture.

  **Key fields:** see [Log schema](#log-schema) below for all documented
  fields. The `attempt` field (1, 2, or 3) identifies the strike number;
  `stderrExcerpt` (≤ 200 chars) carries the truncated error output;
  `exitCode` (if available) is the CLI exit code.

## Log schema

### Decision-log entries: audit-batch tokens & metadata (parent WL-0MVEDM8OT007WDRS AC5)

The decision log (`<cwd>/.worklog/downtime-coordination.log`, entries with
`kind: 'decision'`) records audit-batch decisions alongside the existing
refusal reasons. Every entry keeps today's standard fields (`freeSlots`,
`totalSlots`, `ownerPresent`, `runningPanes`, `contentionDepth`) and the same
rate limit: an identical reason inside `DOWNTIME_DECISION_LOG_MIN_INTERVAL_MS`
(10 min) is suppressed, a reason change always writes. When the proxy serves
them, every entry also carries the capacity/prefill evidence
(`capacityHint`, `statusSchemaVersion`, `prefillsInFlight`,
`maxConcurrentPrefills`, `prefillGateWaiters`, `prefillBudgetSeconds`,
`queueEtaSeconds`, `queueEtaOccupancySeconds`, `queueEtaBusySlots`,
`prefillEtaCalibrated`, `slotPhases`, `slotPrefillEtaSeconds`); prefill pacing
refusals use the distinct reasons/tokens `prefill-gate`, `prefill-cap` and
`prefill-eta`. The reservation slices add two more distinct tokens:
`reservation-refused` (header token `reservation-lost`, with the proxy's own
reason in `reservationReason` plus `admit: false` / `retryAfterS` /
`projectedWaitS`) and `idle-window-spent` (header token `window-spent`, with
`pendingLaunches`) — see [One launch per idle
window](#one-launch-per-idle-window-parent-wl-0mvikrfp0005jdl8-ac3-slice-c3).
The header blocking
token is still updated on **every refusal** and never on the observation
tokens below.

| Token | Meaning | Batch metadata |
|---|---|---|
| `audit-batch-continue` | An **accepted** audit continuation (never the first dispatch of a batch). | `auditBatchDepth`, `auditBatchCap`, `auditBatchRemaining` — the budget still available **after** this dispatch (`0` on the dispatch that consumes the last continuation). |
| `audit-batch-end` | An armed batch ended **silently** after a successful audit dispatch (cap reached / depth dropped). Emitted at most once per batch-ending dispatch, never for a refusal. | Same three fields plus `auditBatchEndReason: 'cap' \| 'depth'`. |

**Blocked/held continuations reuse the existing tokens unchanged** —
`audit-in-flight` and `host-budget-audit` / `host-budget-unknown`
(host-budget blocks), `slot-owned`,
`proxy-contention`, `code-freeze`, `review-queue-hold`, `no-candidate`,
`slots-unavailable` — and gain `auditBatchDepth` / `auditBatchCap` /
`auditBatchRemaining` (the budget still available when the continuation was
held) as **additive** fields whenever a batch was armed. A refusal ends the
batch, so no separate `audit-batch-end` line is written for it. Decisions
with no batch armed keep their existing shape: the metadata fields are
absent.

```json
{"kind":"decision","operation":"no-dispatch","instanceId":"…",
 "reason":"audit-batch-continue","freeSlots":2,"totalSlots":4,
 "ownerPresent":false,"runningPanes":1,"contentionDepth":0,
 "auditBatchDepth":7,"auditBatchCap":2,"auditBatchRemaining":1,
 "at":"2026-10-20T02:00:00.000Z"}
```

### Empty-offer & skipped-tier attribution (WL-0MVR8FKMU009XTED)

A starved root must be **self-diagnosing**: "why is nothing being dispatched?"
is answered from the log alone, without reading the dispatcher's source or
re-running classification by hand. Two additive surfaces provide the answer.

**1. The check-in records an empty-offer reason.** Every `operation:
'checkin'` entry in `.worklog/downtime-coordination.log` that leaves
`workItemId: null` carries a machine-readable `reason`. The entry itself
already existed (one line per check-in), so this is **attribution on an
existing line**, not a new line per cycle — the rolling 100-entry bound and the
check-in cadence are unchanged.

| `reason` | Meaning | Extra fields |
|---|---|---|
| `empty-window` | The Herdr head lookup returned no items at all. | `windowSize: 0` |
| `all-window-items-held` | **Every** candidate was rejected solely by a non-empty `assignee` (the producer sentinel `Map`, …). | `heldAssignees` (sorted, deduplicated sentinels), `windowSize`, `dominantGate: 'assignee-hold'`, `gateCounts` |
| `all-window-items-gated` | Candidates were rejected by other gates. | `dominantGate` (the gate that rejected the most items), `gateCounts`, `windowSize` |
| `code-freeze` | Every rejection was the freeze split-by-skill pause. | `dominantGate`, `gateCounts` |
| `review-queue-hold` | Every rejection was the deep review-queue hold. | `dominantGate`, `gateCounts` |
| `attempt-budget-exhausted` | Every rejection was the per-item/per-kind attempt budget. | `dominantGate`, `gateCounts` |
| `in-flight-hold` | Every rejection was the critical in-flight guard. | `dominantGate`, `gateCounts` |
| `non-terminal-cooldown` | Every rejection was the non-terminal pane-close cooldown. | `dominantGate`, `gateCounts` |
| `stalled-resume` | A stalled pane was resumed in place, so no new offer was made. | — |
| `wl-error` | The offer computation failed; the existing entry was **kept** (fail-open). | `error`, `workItemId` (the kept offer) |

The per-item gate tokens (`gateCounts` keys and `dominantGate`) are stable
strings: `soft-deleted`, `producer-review`, `assignee-hold`,
`not-dispatchable`, `audit-fresh`, `audit-recency`, `effort-cap`,
`dispatched-marker`, `attempt-budget-exhausted`, `non-terminal-cooldown`,
`code-freeze`, `cpu-saturated`, `audit-slot-min`, `review-queue-hold`,
`in-flight-pane`, `slots-unavailable`, `audit-budget` (the proxy-derived
audit budget refused the audit offer — the per-offer counterpart of the
`auditBudgetHold` terminal hold, WL-0MWDDHVF2004PTYX AC5), `wl-error`.

`active-implement-or-audit-in-project` is the per-project offer-spreading gate
(WL-0MXBZ1O7K001WI0X): an implement/audit candidate refused because the project
already has a live implement/audit dispatch and an offerable plan/intake item.
It is recorded on the SUCCESSFUL check-in line as
`suppressedImplementOrAudit: { gate, itemIds }` rather than in an empty-offer
summary — the gate fires only when prep work is offered, so it can never be the
sole hold and never drives the `no-candidate` cooldown.

**The result semantics are unchanged.** A fully-held window is still
`noCandidate` (the 60-minute no-candidate cooldown behaves exactly as before,
and the genuinely-empty-backlog path is byte-identical); only the explanation
is added. The attribution is derived in memory from the window already read —
no extra `wl` spawn.

```json
{"kind":"coordination","operation":"checkin","instanceId":"87558ae9",
 "workItemId":null,"reason":"all-window-items-held","windowSize":30,
 "heldAssignees":["Map"],"dominantGate":"assignee-hold",
 "gateCounts":{"assignee-hold":30},"at":"2026-10-27T22:05:00.000Z"}
```

**2. The leader attributes every offer it rejects.** A coordination-mode
decision entry whose terminal reason collapsed a rejected offer list (for
example a bare `no-candidate`) additionally carries `offerRejections` — one
element per rejected entry, with the entry's work item, its worklog root and
the gate that rejected it:

```json
{"kind":"decision","operation":"no-dispatch","instanceId":"…",
 "reason":"no-candidate","freeSlots":2,"totalSlots":2,
 "offerRejections":[{"workItemId":"WL-ABC","worklogRoot":"/repo/a",
                     "gate":"assignee-hold","assignee":"Map"}],
 "at":"2026-10-27T22:06:00.000Z"}
```

`offerRejections` is evidence only: it is recorded on the **existing**
rate-limited refusal line (an identical reason inside
`DOWNTIME_DECISION_LOG_MIN_INTERVAL_MS` is still suppressed), and the refusal
token / header blocking token / dispatch decision are unchanged. The
`audit-slot-min` gate attributes an audit offer skipped by the raw slot budget;
the tick-level `audit-tier-budget-skipped` observation (see [Prefill
serialisation pacing](#prefill-serialisation-pacing-wl-0mvhszrzq00482qx-wl-0mvr8fi4q0007cgr))
carries the same budgets for **both** the direct and the coordination path.

**Tests.** `downtime-worker.offer-attribution.test.ts` pins the aggregation
tokens (empty window, all-held with sentinels, dominated gate, tie-break, sole
dedicated gate, the shared `classifyWindowHold` helper);
`coordination-dispatch.test.ts` pins each check-in token end-to-end (including
the `wl-error` entry-kept path and the unchanged no-candidate/entry-removal
semantics), the leader's per-offer rejections, and that they appear on the
terminal decision entry.

### Audit-budget clarity evidence on the audit rung (WL-0MX1UYPAH006C0BU)

**The problem it closes.** The audit rung outranks the host/implement rung in
`resolveTerminalOutcome` deliberately, but a non-audit offer refused by the
machine-wide *implement* cap is recorded only on `hostBudgetHold`
(`host-budget-implement`), which writes **no** `offerRejections` entry. Such a
tick reports `audit-budget-saturated` while the implement cap is the reason
nothing else dispatched, and the decision line carried only the audit `budget`
— so the retained log could not distinguish three different situations. The
additive `auditBudgetClarity` evidence makes the tick self-describing (parent
branch 2; ordering and terminal reason documented in [Audit-budget fall-through
ordering](#audit-budget-fall-through-ordering-wl-0mx1uysmt00946cs)).

**Shape.** Present **only** on the audit-budget rung (absent on every other
outcome), attached by `withAuditBudgetClarity` and forwarded verbatim onto the
no-dispatch decision entry by `refusalDecisionFields`
(`downtime-worker.orchestrator-signals.ts`), beside the audit `budget`:

| Field | Meaning |
|---|---|
| `auditBudgetClarity.advertisedOffers[]` | One element per offer the tick's head read advertised: `{ worklogRoot, workItemId, bucket }`. `bucket` is the offer's **declared** bucket (`implement` / `audit` / `prep`) — evidence only, never a gate verdict — or `unclassified` for a legacy v1 bare head, whose bucket only the classifier knows. |
| `auditBudgetClarity.silentHolds[]` | Every **non-audit** hold the tick recorded *outside* `offerRejections`: `{ source, bucket, reason, budget? }`. `source` is `offer-path` (the leader's offer loop → `hostBudgetHold`) or `own-head` (the own-backlog fallback / registered-root sweep / audit-batch continuation → `HeadScanHolds.hostBudget`); `reason` is the hold's gate token (`host-budget-implement` / `host-budget-unknown`); `budget` is its `{ live, max }`. Empty when no silent hold was recorded. |

Both arrays come from one pure projection, `collectAuditBudgetClarity`
(`downtime-worker.audit-budget-clarity.ts`), over the head read plus holds the
tick already recorded — no fetch, no re-classification, no gate. The evidence
types live in the dependency-free leaf
`downtime-worker.audit-budget-clarity.types.ts`, so `constants.ts` and
`dispatch-contract.ts` need no mutual import.

**How to read the line.** The three readings an operator needs are
distinguishable without reading the dispatcher:

| What the decision entry shows | What happened |
|---|---|
| `silentHolds: []` and `advertisedOffers` audit-only (or empty) | **No non-audit nominee was advertised** on this head read — a supply gap, not a gate. The audit rung is the whole story. |
| `silentHolds` names `host-budget-implement` (with its `budget`) | A non-audit nominee **was** advertised and was refused by the machine-wide implement cap; the audit rung merely outranks it in reporting. `source` says whether the offer path or an own-head/sweep scan recorded the hold. |
| a non-audit `offerRejections` token (`review-queue-hold`, `cpu-saturated`, `slots-unavailable`, …) | A non-audit offer was refused by that named gate — which, not the audit budget, is why nothing else dispatched. |

**Worked example.** The retained 2026-11-29 lines predate the field, so no
verbatim captured entry exists. The JSON below is the shape the same tick now
records, using the replay's observed facts (audit `budget` `{live:1,max:1}`,
`freeSlots` 2, one audit rejection) and the pinned fixture's implement-cap
figures:

```json
{"kind":"decision","operation":"no-dispatch","instanceId":"8aed93da",
 "reason":"audit-budget-saturated","freeSlots":2,"totalSlots":2,
 "budget":{"live":1,"max":1},
 "offerRejections":[{"workItemId":"WL-AUD","worklogRoot":"/repo/a",
                     "gate":"audit-budget"}],
 "auditBudgetClarity":{
   "advertisedOffers":[
     {"worklogRoot":"/repo/a","workItemId":"WL-AUD","bucket":"audit"},
     {"worklogRoot":"/repo/a","workItemId":"WL-IMP","bucket":"implement"}],
   "silentHolds":[
     {"source":"offer-path","bucket":"implement",
      "reason":"host-budget-implement","budget":{"live":5,"max":5}}]},
 "at":"2026-11-29T09:38:35.045Z"}
```

Read it as: the audit offer `WL-AUD` was advertised and refused by the audit
budget (the `offerRejections` entry + `budget`); the implement nominee
`WL-IMP` was **also** advertised and was held by the implement cap at 5/5
(`silentHolds`). Before the field, the second half was invisible — which is
exactly why the replay left all 75 retained `audit-budget-saturated` ticks
indeterminate. For the "nothing else was advertised" reading the same entry
carries an audit-only `advertisedOffers` and `silentHolds: []`; for "refused by
a named gate" the non-audit gate token appears in `offerRejections` instead.

**Evidence only.** The field changes no verdict, ordering or attribution: the
audit refusal stays an `offerRejections` entry with the `audit-budget` token,
the terminal precedence is untouched, and the evidence rides the *existing*
rate-limited no-dispatch line (no new line). Pinned by the `audit-budget
decision-log clarity (WL-0MX1UYPAH006C0BU)` block in
`coordination-dispatch.test.ts`: both readings (an audit-only head read →
`silentHolds: []`; an advertised implement nominee held at 5/5 surfaced beside
the attributable audit rejection), the decision-entry forwarding through
`refusalDecisionFields`, and the own-head / `unclassified` legacy case.

### Decision-log entries: reservation evidence (parent WL-0MVIKRFP0005JDL8 AC4, slice C2)

Every polled decision entry produced by a dispatch attempt that asked the
proxy for a capacity ticket carries the reservation evidence as **additive**
fields:

| Field | Meaning |
|---|---|
| `reservationTicket` | `{ id, grantedAt }` — the granted gate ticket (absent on a refusal). |
| `admit` | `true` when the proxy granted this poll, `false` on a `429` refusal. |
| `projectedWaitS` | The proxy's projected wait before local capacity: `0` on a grant, the refusal's `retry_after_s` on a refusal. |
| `retryAfterS` | The refusal's `retry_after_s` deferral advice (refusals only). |
| `reservationReleased` | `true` when a granted ticket could not be forwarded to a pane (marker/spawn failure) — the ticket is treated as released/expired and never reused. |

A refusal records the proxy's own reason VERBATIM in `reservationReason`
while the entry's `reason` is the grouped `reservation-refused` token (header
`reservation-lost`), so a lost reservation race is never confused with
herdr's own pacing. The proxy's reason vocabulary is open
(`reserved-fallback`, `prefill-gate` — shared with the pacing stop, the same
underlying gate — `queue-full`, and any future reason); it is mapped onto the
decision log's token of record by
[the refusal-reason mapping](#decision-log-vocabulary-proxy-refusal-reasons-wl-0mxah6guu001fixl),
never branched on.
Fail-open dispatches (older proxy: 404/500/timeout) record none of these
fields, so the log shape is unchanged for a pre-feature proxy.

```json
{"kind":"decision","operation":"no-dispatch","instanceId":"…",
 "reason":"queue-full","freeSlots":2,"totalSlots":4,
 "ownerPresent":false,"runningPanes":1,"contentionDepth":0,
 "admit":false,"retryAfterS":12,"projectedWaitS":12,
 "at":"2026-10-24T02:00:00.000Z"}
```

### Decision-log entries: unusable proxy poll (WL-0MXVT6IVJ001J18E)

An unusable or ambiguous proxy poll — the HTTP fetch failed, timed out, got a
non-ok status, returned invalid JSON, or failed a fail-closed
`parseLlamaStatus` rule (`total_slots <= 0`, unknown `capacity_hint`, …) — is
**observable** from the decision log and the worklist header, never silently
dropped (the 2026-12-19/20 stall: the proxy reported `total_slots: 0` /
`capacity_hint: "unknown"`, and the tick's `status === null` branch recorded
nothing for hours).

| Field | Meaning |
|---|---|
| `reason` | `proxy-status-unusable` — a stable, distinct token from the post-parse `slots-unavailable` refusal |
| header token | `proxy-unusable` (`decisionHeaderToken`), shown as `[downtime held: proxy-unusable]` |
| `proxyFailureClass` | The classified failure: `timeout`, `network-error`, `http-error`, `invalid-json`, `parse-rejected` (or `unknown` for a poller exposing no failure seam) |
| `httpStatus` | Present for `http-error`: the non-ok HTTP status code |

The entry is written at the decision log's per-reason rate limit (10 min); a
rate-limited repeat still updates `blockReason` / the header token, and the
diagnostic sink line (`Downtime dispatch paused: proxy status unusable
(<class>) …`) is emitted once per decision write so the TUI console shows the
pause without spamming the ~10 s tick. The branch stays fail-closed: no
dispatch, and every tracker reset (global idle, per-slot, audit batch, launch
fence) is preserved. The failure is evidence only — a following usable poll
takes the normal dispatch path and the reason never sticks.

```json
{"kind":"decision","operation":"no-dispatch","outcome":"no-dispatch",
 "reason":"proxy-status-unusable","freeSlots":0,"totalSlots":0,
 "ownerPresent":false,"runningPanes":null,"contentionDepth":0,
 "proxyFailureClass":"parse-rejected","at":"2026-12-20T00:05:25.000Z"}
```

### Decision-log vocabulary: proxy refusal reasons (WL-0MXAH6GUU001FIXL)

The dispatcher is moving its capacity verdict onto the proxy (parent epic
WL-0MXAH6CKM009F96K), so proxy admission refusals now reach the decision log.
Two vocabularies answer "why was this dispatch not admitted?" and only ONE of
them may be authoritative for tooling:

- the **decision log's vocabulary of record** — the short, stable tokens in
  this document (`prefill-gate`, `prefill-cap`, `prefill-eta`,
  `capacity-saturated`, `queue-full`, `reserved-fallback`, …). Operator
  tooling, the audit worked example, the capacity-starvation tracker and
  `packages/herdr/scripts/leaf-audit-decision-log-scenario.ts` read it, and
  historical comparisons depend on it not moving. **This is the authoritative
  vocabulary for the log.**
- the **proxy's OPEN refusal vocabulary** (`eta_exceeds_budget`,
  `prefill_eta_exceeds_deadline`, `prefill_eta_exceeds_safety_budget`,
  `prefill_eta_exceeds_capacity`, `prefill_budget_exceeded`,
  `context_too_large`, …). It is allowed to grow version to version, so it is
  **authoritative only for diagnosis**: it is preserved verbatim in the
  adjacent `proxyReason` evidence field and never becomes the entry's
  `reason`.

The single mapping table lives in one module
(`packages/herdr/src/downtime-worker.proxy-refusal-tokens.ts`,
`PROXY_REFUSAL_TOKEN_MAP`); `recordDecision` applies it, so no seam can leak a
proxy token into the log.

| Proxy refusal reason | Decision-log token | Why that token |
|---|---|---|
| `prefill-gate` | `prefill-gate` | Identity: the proxy's gate and the pacing stop are the same underlying gate |
| `queue-full` | `queue-full` | Identity: an existing reserve-handshake refusal |
| `reserved-fallback` | `reserved-fallback` | Identity: an existing reserve-handshake refusal |
| `eta_exceeds_budget` | `prefill-eta` | Temporal: the projected wait does not fit the admission bound |
| `eta_exceeds_budget_direct` | `prefill-eta` | Temporal: the same bound, labelled on the free-slot path |
| `prefill_eta_exceeds_deadline` | `prefill-eta` | Temporal: projected time-to-first-byte reaches the prefill deadline |
| `prefill_eta_exceeds_safety_budget` | `prefill-eta` | Temporal: the deadline-relative safety budget bound |
| `prefill_budget_exceeded` | `prefill-cap` | Capacity: the proxy's own flat cap on the prefill it would run |
| `prefill_eta_exceeds_capacity` | `capacity-saturated` | Capacity: the prompt cannot finish inside the deadline's token capacity |
| `context_too_large` | `capacity-saturated` | Capacity: the physical KV-slot / per-entry context ceiling |
| *(any other reason)* | `proxy-refused` | Documented neutral fallback — a vocabulary gap, reported at WARN |

The proxy's ADMIT-side reasons (`within_budget`, `insufficient_samples`,
`no_budget`, `policy_off`) have no row on purpose: they can never accompany a
`429`, so seeing one as a decision reason is a contract surprise and is
reported as an unmapped gap rather than mapped to a refusal token.

**What the log line looks like.** An identity mapping is byte-shape-identical
to today — the entry's `reason` is the proxy's reason, with **no** new field,
so historical queries for `prefill-gate` / `prefill-cap` / `prefill-eta` keep
matching. A rewritten mapping adds `proxyReason` (the proxy's reason,
verbatim) and keeps the mapped token as `reason`; an unmapped reason adds
`proxyReasonUnmapped: true` and records `reason: "proxy-refused"`.

```json
{"kind":"decision","operation":"no-dispatch","instanceId":"…",
 "reason":"prefill-eta","proxyReason":"prefill_eta_exceeds_deadline",
 "freeSlots":1,"totalSlots":4,"at":"2026-12-05T02:00:00.000Z"}
```

**Adding a new proxy reason.** When the proxy introduces a refusal reason:

1. add a row to `PROXY_REFUSAL_TOKEN_MAP` (the module's doc comment groups the
   rows as identity / temporal / capacity and states the rationale),
2. add the row to this table,
3. add it to the documented-set fixture in
   `packages/herdr/src/downtime-worker.proxy-refusal-tokens.test.ts` (that test
   fails until the table and the documented set agree), and
4. do **not** invent a new decision-log token: reuse the token that names the
   same operator-visible situation, or the neutral `proxy-refused` fallback if
   there is genuinely no equivalent yet.

Until step 1 happens, the reason is still safe: it is logged under
`proxy-refused` with its verbatim value and a WARN naming the file to extend,
and it is deliberately NOT a member of `CAPACITY_REFUSAL_REASONS`, so an
unknown reason can never fake a capacity-starvation episode.

```json
{"kind":"decision","operation":"no-dispatch","instanceId":"…",
 "reason":"proxy-refused","proxyReason":"a_reason_invented_tomorrow",
 "proxyReasonUnmapped":true,"freeSlots":1,"totalSlots":4,
 "at":"2026-12-05T02:00:00.000Z"}
```

### Decision-log entries: tooling-failure evidence (WL-0MXTXVRDP000X9OK)

A `wl-error` no-dispatch decision row carries the failure behind the refusal
as **additive** evidence: `error` — the failing `wl`/CLI error text, the same
field the entry-kept `operation: 'checkin'` rows already use — and `command`,
the failing call (`getHerdrListHead`, `getActiveAudit`,
`getNextAuditCandidate`, `getNextCriticalCandidate`,
`getNextItem:intake_complete`, `getNextItem:idea`, `claimItem`, `fetchItem`).
Both are copied from the dispatch outcome by `refusalDecisionFields`
(`downtime-worker.orchestrator-signals.ts`) and only on a `wl-error` reason,
so every other refusal keeps its existing entry shape. The quiet-hour report's
`tooling` family (which maps `wl-error` and `host-budget-reconcile-failed`)
can therefore be triaged from the log alone: `command` names what broke, and
`error` says why.

```json
{"kind":"decision","operation":"no-dispatch","instanceId":"…",
 "reason":"wl-error","error":"wl list failed: SQLITE_BUSY",
 "command":"getNextCriticalCandidate",
 "freeSlots":2,"totalSlots":4,"at":"2026-12-19T02:10:03.000Z"}
```

A `wl-error` refusal therefore stays attributable even when it never reaches
the three-strike pause line (below), which only fires on the third
consecutive strike. `host-budget-reconcile-failed` already names its failing
operation and message in `detail` (`downtime-worker.budget-reconcile.ts`), so
it needed no new field.

### `DowntimeErrorEvent` fields (per-strike error log entries)

These fields are written to `.worklog/downtime-dispatches.log` when
`pauseAfterPersistentErrors` is called (every wl-error strike and the
three-strike pause). All fields except `message`, `at`, and `cwd` are
optional — only fields with actual data are serialized.

| Field | Type | Description |
|---|---|---|
| `message` | string | Human-readable summary (e.g. "Downtime worker: 3 consecutive wl CLI errors…") |
| `at` | string (ISO 8601) | UTC timestamp of the event |
| `cwd` | string | The worklog root directory from which the dispatch was attempted |
| `attempt` | number | Strike number (1, 2, or 3) — the sequence index of this consecutive error |
| `stderrExcerpt` | string (≤ 200 chars + `[truncated]`) | Truncated stderr output from the failing `wl` command; appended with `[truncated]` if longer than 200 chars |
| `exitCode` | number \| null | Non-zero exit code of the `wl` command, or null if not available |
| `timeoutMs` | number | Timeout in milliseconds for the failing `wl` command (typically `DOWNTIME_WL_TIMEOUT_MS = 10_000`) |
| `workItemId` | string | The work item ID being dispatched when the error occurred (may be `undefined` for coordination-probe failures) |
| `command` | string | The failing `wl` call (e.g. `getNextItem:intake_complete`, `getNextCriticalCandidate`, `fetchItem`), copied from the dispatch outcome's `command` (WL-0MXTXVRDP000X9OK) |
| `probeContext` | string | One of `"coordination-probe"` (shared coordination file probe) or `"dispatch-cli"` (dispatch-tier `wl` call) |

### Dispatch marker fields: selection provenance + pane id (F6)

Successful dispatch marker entries (and their post-spawn enrichment entry)
carry two additional provenance fields (WL-0MUBVL251006JAQ0 / F6), so the next
duplicate-dispatch RCA is answerable from the log alone:

| Field | Type | Description |
|---|---|---|
| `selectionPath` | string | Which loop selected the candidate: `critical-first`, `normal-scan`, `coordination-offer`, `registered-root-sweep` (registered-root discovery, WL-0MVR8GDJ3008WY3Y), `own-backlog` (coordination own-backlog fallback, WL-0MUU4XFU90008E24), `scheduled-prompt`, or `legacy-tier` |
| `selectionReason` | string | Machine-readable reason: e.g. `no-live-pane`, `marker-stale-escalation`, `in-flight-pane` (skip), `non-critical`, `leader-offer`, `registered-root-sweep` (WL-0MVR8GDJ3008WY3Y), `own-backlog-fallback` (WL-0MUU4XFU90008E24), `scheduled-due`, `critical-tier` |
| `paneId` | string \| null | (Enrichment entry only) the resolved dispatch pane/session id, or `null` when it could not be resolved — never a guess |
| `enrichment` | `true` | (Enrichment entry only) discriminator marking a post-spawn enrichment rather than a fresh dispatch |

**Post-spawn enrichment (AC6.2/AC6.3).** The pane id is not available before
the pane spawns (the marker is written BEFORE the spawn, fail-closed), so a
second **best-effort** entry is appended after a successful spawn. It copies
`itemId`/`kind`/`stage`/`dispatchedAt` verbatim from the success marker, so the
dispatched-marker readers (last-entry-wins, stale-release, fail-closed
staleness) see an **unchanged** marker state. Appending is fail-open: a missing
dep, a thrown resolver, or an unresolved pane never blocks, rolls back, or
un-marks the dispatch (an unresolved pane is recorded as `paneId: null`).
Legacy entries without the new fields parse and behave exactly as before, and
`scan_duplicate_dispatches.py` excludes `enrichment: true` entries from its
dispatch count (they are not a second dispatch) while reporting
`selectionPaths` / `selectionReasons` / `paneIds` for post-fix evidence.

### Rolling log trimming, retention & rotation

**Dispatch log (`downtime-dispatches.log`) — unchanged:** the log file is
bounded to the most recent 100 entries (`DOWNTIME_LOG_MAX_ENTRIES`). Entries
are appended; when the file exceeds 100 lines the first lines are truncated.
The dispatched-marker readers (audit/implement/plan/intake scope guards) and
the recent-dispatches view depend on this single-file contract and are
untouched by the retention work.

**Coordination log (`downtime-coordination.log`) — size-based rotation with
N kept (WL-0MVKNC28B003UOLX):** the current file holds up to
`COORDINATION_LOG_MAX_ENTRIES` (default **1,000**) entries; when the next
append would exceed that the whole current file rotates to a numbered sibling
(`downtime-coordination.log.1`, `.2`, … — `.1` is the newest rotated file)
and a fresh current file starts, so the entry that triggers the rotation is
never lost. At most `COORDINATION_LOG_MAX_ROTATED_FILES` (default **4**)
siblings are kept; the oldest is dropped. The retained window is therefore
**bounded** by `maxEntries × (1 + maxRotatedFiles)` entries and never falls
below `maxEntries × maxRotatedFiles + 1` — with the shipped default
(1,000/file × 4 rotated) the coordination log always holds between 4,001 and
5,000 entries, with disk bounded to ~5,000 JSONL lines. This guarantees the
watchdog's 12 h stall window at the current tick cadence (WL-0MXZCT8FC001QXYT):
12 h of 10 s ticks is 4,320 rows, which fits inside the 5,000-entry budget even
at the worst case of one row per tick.

**No-dispatch decision rate limiting is PER REASON (WL-0MXYKKJGH000TMMS AC4).**
The decision writer (`recordDecision`, `downtime-worker.orchestrator-dispatch.ts`)
records each refusal/observation reason at most once per
`DOWNTIME_DECISION_LOG_MIN_INTERVAL_MS` (10 min). The limit was previously a
single-slot `lastDecisionReason` check, so two alternating reasons (the incident's
`dependency-blocked` refusal and the `idle-age-qualified` observation, every ~6 s)
reset each other and were written on every tick — rotating the 500-entry file
every ~40 min and discarding 12 h of dispatch history. Each reason now carries
its own last-write instant (`ctx.decisionReasonWrittenAt`), so a reason change
still writes immediately (first sighting) while alternating repeats are
deduplicated; a legacy context without the map falls back to the single-slot
check unchanged. A single repeated refusal reason now writes at most 6 lines/hour (72 per 12 h), so an alternating two-reason tick no longer consumes the window.

**Retained TIME depends on the tick rate (WL-0MWT3Z9M9002Z9BF AC4,
WL-0MXZCT8FC001QXYT).** The bound above is in ENTRIES, not hours. At the
previous 500/file × 4-file default the measured ≈ 466 decision rows per 2 h
15 m (≈ 207/h) retained only ≈ 6.5–9.7 h; the shipped 1,000/file × 5-file
default covers ≥ 12 h even at the worst case of one row per 10 s tick (4,320
rows) and ≈ 24 h at the measured rate (5,000 rows ÷ ≈ 207/h). It is still
**not** a three-day store and it is not unbounded. To make a multi-day audit
possible without raising the caps, capture the aggregates while the evidence
is live (see the recipe below);
the machine run ledger (`downtime-run-by-root.json`) and the round-robin cursor
retain the *current* run and last-dispatch time indefinitely for the run-length
bound itself, so only the *historical per-tick attribution* is lost to rotation.
The policy is configurable via the worker config
(`coordinationLogMaxEntries` / `coordinationLogMaxRotatedFiles` on
`DowntimeWorkerConfig.config()`) and clamped by `resolveCoordinationLogPolicy`
(10–10,000 entries; 0–20 siblings; 0 siblings = no rotation, single-file
trim). `readCoordinationLogEntries` keeps reading the **newest** file
(unchanged contract); `readCoordinationLogAllEntries` returns the full
chronological history over the rotated siblings plus the current file.
`hourlyReasonTally` (same module) counts no-dispatch decision reasons per UTC
hour over a time range.

**Atomic replacement (WL-0MUBVL1FI0071WN3 / F5).** Both logs (and every
rotated sibling) are written **atomically**: `appendRollingJsonl` writes the
full new content to a temporary sibling file
(`.<file>.<pid>.<random>.tmp` in the same directory, so the rename stays on
one filesystem) and `rename`s it over the target. A concurrent reader — in
particular the dispatched-marker readers that scan the log by kind — therefore
sees either the whole previous file or the whole new one, **never** a
truncated, empty, or partially written log. Previously the writer did
`readFile → push → trim → writeFile` directly on the target, so a reader could
momentarily observe an empty file and lose a marker (a contributing factor in
the duplicate-dispatch RCA, WL-0MUBEZ6PE002WLP4 / H3). The temp file is
removed on failure before the error is rethrown and the target is left
untouched; trimming/rotation and the throw-on-I/O-failure (fail-closed)
contract are unchanged, and the JSONL format stays human-readable.

**Operator summary recipe (WL-0MVKNC28B003UOLX AC3) — per-hour no-dispatch
reason tally for a given night.** The decision log is the only forensic
evidence of capacity-saturation starvation, so a post-mortem must be able to
reconstruct "how many of which reason per hour". Concatenate the rotated
siblings with the current file (they are in append order) and tally
`kind: 'decision'` entries by UTC hour and `reason`:

```bash
# Per-hour no-dispatch reason tally across ALL retained history
ls .worklog/downtime-coordination.log* 2>/dev/null \
  | sort -V \
  | while read -r f; do cat "$f"; done \
  | jq -r 'select(.kind == "decision") | [(.at[0:13] + ":00Z"), .reason] | @tsv' \
  | sort | uniq -c | sort -k2,2 -k1,1nr

# Restrict to a night (e.g. 2026-10-22T21:00Z → 2026-10-23T05:30Z)
ls .worklog/downtime-coordination.log* 2>/dev/null \
  | sort -V \
  | while read -r f; do cat "$f"; done \
  | jq -r 'select(.kind == "decision" and .at >= "2026-10-22T21:00" and .at < "2026-10-23T05:30") \
          | [(.at[0:13] + ":00Z"), .reason] | @tsv' \
  | sort | uniq -c | sort -k2,2 -k1,1nr
```

The same tally is available programmatically via
`readCoordinationLogAllEntries(cwd)` + `hourlyReasonTally(entries, { from, to })`.

**Fairness-audit capture recipe (WL-0MWT3Z9M9002Z9BF AC4) — capture before
rotation.** Because the decision log retains ≈ 24 h at the measured rate
(≥ 12 h at tick cadence), an operator auditing a multi-day window must capture these aggregates
**while the rows are live** and paste them into the work item (rotation destroys
the underlying rows, not the captured summary):

```bash
# (1) Per-project dispatch counts + kind mix (dispatch log carries paneId rows).
for f in .worklog/downtime-dispatches.log; do
  jq -r 'select(.paneId != null) | [.cwd, .kind] | @tsv' "$f"
done | sort | uniq -c | sort -k2,2 -k3,3

# (2) Chronological root sequence (for the longest maximum same-root run).
for f in .worklog/downtime-dispatches.log; do
  jq -r 'select(.paneId != null) | [.dispatchedAt, .cwd] | @tsv' "$f"
done | sort | awk '{print $2}' \
  | awk 'NR==1{p=$1;c=1;next} $1==p{c++;next} {print c" "p; p=$1;c=1} END{print c" "p}' \
  | sort -nr | head

# (3) For every length-3 run, the peer check-ins and no-dispatch rows in the
#     same hour (the attribution evidence — copy the concrete rows, they rotate).
ls .worklog/downtime-coordination.log* 2>/dev/null | sort -V \
  | while read -r f; do cat "$f"; done \
  | jq -c 'select((.kind=="coordination" and .operation=="checkin") or .outcome=="no-dispatch")' \
  | sort
```

What **cannot** be re-derived after rotation (state it explicitly in the report):
the per-tick peer-admissibility verdict at the moment of a run, and any dispatch
timestamp older than the retained window. What **is** durable: the current run
(`~/.herdr/downtime/downtime-run-by-root.json`) and each root's last-dispatch
time (`downtime-round-robin-by-root.json`) — both machine-scoped, updated
inside the SAME round-robin charge lock hold, unaffected by rotation or
leadership hand-off.

### Backward compatibility

The `DowntimeLogEntry` interface treats all new fields as optional:

```typescript
export interface DowntimeLogEntry {
  at: string;
  cwd: string;
  message: string;
  // Legacy
  error?: string;
  // Enriched (WL-0MTJPYM53003ORCV)
  stderrExcerpt?: string;
  exitCode?: number | null;
  timeoutMs?: number;
  workItemId?: string;
  command?: string;
  probeContext?: string;
  attempt?: number;
  // Enriched (WL-0MUBVL251006JAQ0 / F6) — selection provenance + enrichment
  selectionPath?: string;
  selectionReason?: string;
  paneId?: string | null;
  enrichment?: true;
}
```

Older herdr versions reading the log will see `undefined` for the new
fields and continue to work — they simply ignore them.

- **Two leaders:** impossible with `O_CREAT|O_EXCL` on one machine; if it
- **Two leaders:** impossible with `O_CREAT|O_EXCL` on one machine; if it
  appears, check for leftover stale lock files — delete the **machine-dir**
  `~/.herdr/downtime/downtime-leader.lock` + lease to force re-election (per-
  worklog `.worklog/` stale locks are orphaned and no longer consulted after
  the F6 migration).
- **Corrupt coordination file:** read failures are treated as "missing" —
  the instance degrades to the pre-refactor no-dispatch behavior, never
  crashes. The file is safe to delete; instances rebuild it at their next
  check-in.
- **Lease expiry after a crash:** the other instances detect the stale lease
  (TTL 5 min), clean up, and re-elect automatically.

## Recent Dispatches View (Herdr)

The Herdr worklist exposes a **recent dispatches** view (`f d`, or
`/wl dispatches`) that projects the local rolling dispatch log into browsable
rows (WL-0MUGLL9SS002E1D2). It exists because the pane-closure reaper (see
[Pane-closure reaper](#pane-closure-reaper-wl-0mujl1nah0042gos)) now
auto-closes panes whose dispatched work reached a clean terminal state, so
completed work otherwise disappears from the active worklist without a durable
trace.

- **Local-log scope only.** The view reads
  `<worklog-root>/.worklog/downtime-dispatches.log` for the **current worklog
  root** — the same per-root file the dispatcher writes. It deliberately does
  **not** aggregate across project roots; machine-wide cross-project reporting
  is a separate effort (`/skill:dispatch-logs`, WL-0MTJQOZ0K007KD40).
- **Bounded window.** The log keeps only the most recent
  `DOWNTIME_LOG_MAX_ENTRIES` (100) entries, so a very busy period can push an
  older candidate out of the retained window. There is no separate result cap:
  the view shows every item still present in the log.
- **Projection semantics.** Rows are deduplicated by work item id (one row
  per id) and grouped into 4-hour **UTC** time blocks by each item's most
  recent log timestamp (e.g. `00:00–04:00`, `04:00–08:00`, …,
  `20:00–24:00`). Blocks are ordered **newest first** (the most recent
  activity at the top, WL-0MVLEM606008UAL1), and within each block
  items stay **newest-first**; a heading (`29 Sep 2026, 00:00–04:00`) is
  rendered before each block through the existing group-heading path. Rows
  whose timestamp is missing or unparseable collect into a trailing
  **`Unknown time`** block. Each row is annotated with the dispatch `kind`
  and the latest pane-close `outcome` where available. The id and title come
  from the log for items absent from `wl`, so closed/deleted items still
  appear.
- **Same icons as the live views.** The log decides which items appear and
  their order, but a row for an item that still exists in `wl` is rendered
  from the **live work item** (the same data the other Herdr views use), so
  its status/stage/audit/producer-review/priority icons are identical to those
  views (WL-0MUGLL9SS002E1D2). Only items no longer present in `wl` fall back
  to log-derived metadata: they render the dispatch marker's stage icon and
  show `—` for fields the log does not carry.
- **Read-only & fail-safe.** The view never writes the log or mutates work
  items, and a missing/unreadable/empty/malformed log renders an empty list
  (0 items) with no crash. Selecting a row opens the detail view with a
  best-effort `wl show <id>` fetch that falls back to the log-derived
  metadata for closed/deleted items.
- **Single filter slot.** Dispatches replaces (and is replaced by) the
  stage/priority filters; bare `/wl` clears all three axes (WL-0MSKC8T46006999S).

## Cross-host slot fairness (WL-0MWNYIL3Y0093GY0)

**The genuinely shared resource across machines is the proxy's local GPU slots**,
not the coordination ledger. The local coordination dir, leader election and
dispatch-budget ledger are **single-machine by design** (`machine-coordination.ts`;
see *Multi-worklog support* above) — but every ContextHub host that dispatches
amounts to a *separate* single-machine dispatcher contending for the **one**
shared proxy. The audit tier is already cross-machine (the proxy owns its budget
and lease — see *Proxy-derived audit admission*); the **implement / plan / intake
and general local slots are not**: local lease arbitration is **session-keyed and
carries no host identity**, so a host's share grows with the number of sessions
(panes / instances) it happens to run. That is why a machine running many
dispatchers can take a disproportionate share while a machine running one
starves, even though the GPU is frequently idle.

**Measured, not assumed.** A 2026-11-30 window against the shared proxy recorded
two participating hosts: `192.168.0.191` generated 94.2 % of status polls and
held 100 % of the audit slot, while the proxy host generated 5.8 %; local slots
were idle 52.7 % of the time. The full per-host table, methodology, exact
reproduction queries, the root-cause analysis of four mechanisms (session-keyed
leases + same-session re-acquisition + non-preemptive idle retention; share
scaling with instance count; a single global free-slot snapshot; and the
absence of host-keyed accounting), the fairness definition and the options
paper live in
[cross-host-slot-fairness.md](./cross-host-slot-fairness.md).

**Invariant (F1).** A host's share of local slot-seconds must **not** scale with
its number of dispatcher instances; with `N` hosts holding demand each is
bounded by `ceil(1/N)`. **Work-conserving (F2):** a host with no dispatchable
work gets no reservation and its share is redistributed, so fairness never idles
the GPU for a host with nothing to do. The recommended fix is
**proxy-side host-keyed fair-share lease admission** (`LP-0MX3LRE4I0097UJY`,
with the attribution prerequisite `LP-0MX3LRGWF008CTK0`); the no-proxy-change
interim is `WL-0MX3LR4LS004ZBMY`. Measurement of the contended window is
`WL-0MX3LR6IO0049JRD`. All existing gates are preserved — fairness
changes only the lease grant, never a safety gate.

**Reading the numbers.** The measurement helper is
`scripts/cross-host-slot-fairness-report.ts` (pure reducer
`packages/herdr/src/cross-host-slot-fairness.ts`, unit-tested). It runs off-log
and is never imported by the dispatcher. Note that the proxy log carries
`client_ip` only on `status_request` and `audit_lease_*` events; general local
lease/dispatch events carry the session, not the host — so the per-host
local-slot-seconds column needs the per-host dispatch logs (and eventually
`WL-0MX3LR5JE002Z4PS`).

## Related

- Work item: **WL-0MWNYIL3Y0093GY0** *Fairness across remote dispatching hosts*
  — the cross-host measurement, RCA and options paper in
  [cross-host-slot-fairness.md](./cross-host-slot-fairness.md), with follow-ups
  `LP-0MX3LRE4I0097UJY`, `LP-0MX3LRGWF008CTK0`, `WL-0MX3LR4LS004ZBMY`,
  `WL-0MX3LR5JE002Z4PS`, `WL-0MX3LR6IO0049JRD`
- Work item: **WL-0MST3OJ8S0001ROL** *Refactor Downtime Dispatcher: leader
  election with shared coordination file* (+ its children H3UF5/H9UT6/HA1B/
  HA7LP/HAE2/HAKDT)
- Work item: **WL-0MTF0KLO10043YAN** *Single machine-wide downtime leader
  across all worklogs* (+ F1 resolver / F2 shared file with worklogRoot / F3
  machine-wide election / F4 cross-root dispatch / F5 global slot budget /
  F6 migration & legacy retirement / F7 docs+green)
- Work item: **WL-0MT3FM8VA005XBHE** *Downtime dispatcher: critical items
  always progress first regardless of stage* (critical-first tier + freeze
  split-by-skill + caps retention + dependency-frontier dispatch)
- Work item: **WL-0MTTSWC1X005P4VD** *P2 (CRITICAL): Replace sprint-complete
  auto-disable with review policy on live path* (RCA root cause A/B2 fix —
  review-queue depth gate rewired onto the live Herdr path, sprint-complete
  auto-disable removed, marker manual-only)
- Package README: `packages/herdr/README.md` → *Downtime worker (local-LLM
  idle dispatch)* and *Interactive pane placement (work-item-ID tabs)*
- Work item: **WL-0MUYI3JAO002BTNL** / **WL-0MUYI3K8H007MPKF** *Interactive
  item-ID-tab placement for worklist dispatch (both channels) and its
  fail-safe placeholder root-pane cleanup* (documented in *Interactive
  dispatch pane placement* above)
- Work item: **WL-0MXHFEBNT007UPFW** *Repoint Dispatcher anchor and remove
  initial terminal* (parent WL-0MXBWWW9K007ROBM) — the scheduled-dispatch
  success path repoints the fallback anchor at its spawned pane, then retires
  the workspace's captured initial terminal (documented in *`Dispatcher`
  workspace lifecycle* above)
- Work item: **WL-0MW5JE0SZ0057K30** *Dispatcher opening a pane but not
  executing a command* — late placement (after host-budget admission) and
  placeholder root-pane cleanup on every pre-spawn abort (documented in *No
  orphaned placeholder pane* above)
- Work item: **WL-0MUMA5OMH0024PN1** *When dispatching a new workload first
  scan all workspaces and panes for stalled work* (+ its children
  WL-0MUYMBK6H005PY16 settings / WL-0MUYMBMCG000Z4WP pane-record enrichment /
  WL-0MUYMBO9X000WDF6 classifier / WL-0MUYMBPZ5004LBFX resume orchestrator /
  WL-0MUYMBSA90092QV2 dispatch wiring / WL-0MUYMBUAK007H10J verification;
  documented in *Stalled-work scan and resume* above)
- Work item: **WL-0MUU4XFU90008E24** *Own-backlog dispatch fallback must
  relinquish leadership* (bounded own-root fallback + voluntary
  `releaseLeadership()` hand-off; documented in *Own-backlog fallback &
  leadership hand-off* above)
- Work item: **WL-0MVR8GDJ3008WY3Y** *Downtime leader cannot see a worklog
  root with no running herdr instance* (registered-root discovery — option
  O1; documented in *Registered-root discovery* above) with its children for
  the `downtimeWorklogRoots` setting + validation, the registered-root
  sweep, and the liveness-aware `hasPeerOffer`
- Work item: **WL-0MTJDX4M4007YH5U** *global round-robin cursor module
  (`downtime-round-robin-by-root`)* — the least-recently-DISPATCHED cursor the
  sweep reuses for root-level fairness
- Work item: **WL-0MTMPIQBE001J41P** *stale coordination entry pruning
  (deliberate no-op)* — entry expiry stays a no-op; liveness lives only in
  the `hasPeerOffer` read predicate
- Work item: **WL-0MST3OJ8S0001ROL** *Refactor Downtime Dispatcher: leader
  election with shared coordination file* — the coordination/offer
  architecture the registered-root sweep composes with
- Docs work item: **WL-0MT76H3Z900908TV** (this page)
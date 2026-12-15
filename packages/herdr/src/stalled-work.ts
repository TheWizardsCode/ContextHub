/**
 * packages/herdr/src/stalled-work.ts — pure stalled-pane classifier
 * (WL-0MUYMBO9X000WDF6, parent WL-0MUMA5OMH0024PN1).
 *
 * The downtime dispatcher must, before opening a NEW pane, notice an existing
 * pane whose pi agent stopped working on a non-terminal work item and resume
 * that work in place. This module provides the pure decision half of that
 * feature: {@link classifyStalledPane} maps a `herdr pane list` record + the
 * pane's work-item info + guard inputs to `{ stalled: true, kind }` or
 * `{ stalled: false, reason }` with no CLI/IO, so every stall condition and
 * every safety/no-progress exclusion is unit-testable in isolation.
 *
 * The resume orchestrator (`resumeStalledPane`) lands in a sibling item
 * (WL-0MUYMBPZ5004LBFX) and builds on this classifier.
 *
 * Reuse, not duplication: `paneItemIdFromLabel` (pane-label), the
 * non-terminal status/stage check (`isActiveBlocker`, hydrator), the
 * non-terminal pane-close cooldown (`isNonTerminalCooldownActive`,
 * downtime-log) and the per-item/per-kind attempt cap
 * (`isAttemptBudgetExhausted`, downtime-worker) are the canonical predicates.
 *
 * Model cooldown (WL-0MV5639GG00085Q7): the scan also reads the machine-wide
 * model-cooldown signal and matches entries to panes by `paneId`. An ACTIVE
 * entry (`cooldownUntil` in the future) is never woken — strictness — and a
 * DUE entry is an additional WAKE TRIGGER that bypasses the generic stall
 * threshold while keeping every other safety gate. The resume consumes the
 * marker on success.
 *
 * Turn-end evidence (WL-0MXKTZHWN003SW8X): "not working for N minutes" is not
 * evidence of a stall. herdr reports a pi session that handed a decision back
 * to the producer as `idle` — the same state as a genuinely stuck one — and
 * the `agent-blocked` status herdr documents for approval/question UIs is
 * never reported for pi (nothing emits the `herdr:blocked` event). The
 * generic path therefore ALSO requires the pane's own session log to show a
 * turn that was cut short (`error`/`length`); a cleanly-ended (`stop`) or
 * cancelled (`aborted`) turn is `awaiting-operator` and unreadable/absent
 * evidence is `last-turn-unknown`. Both are neutral skips. Only downtime
 * dispatched panes (`Downtime triggered …`) are candidates at all — a
 * `Manually triggered …` operator pane is `operator-pane` and never touched.
 * The due model-cooldown marker stays authoritative (the in-pane recovery loop
 * writes it only on provider exhaustion), so it keeps bypassing the evidence
 * gate as well as the threshold.
 */

import { isActiveBlocker } from './hydrator.js';
// The scan/resume option and candidate shapes live in the shared downtime
// types module since WL-0MVLII0NO007JJBA (the extracted dispatch pipeline and
// its stalled-resume helper consume them without importing the barrel).
import type {
  StalledPaneCandidate,
  StalledPaneReason,
  StalledResumeFailureReason,
  StalledResumeOutcome,
  StalledResumeOutcomeReason,
  StalledScanOptions,
} from './downtime-worker.types.js';
import { isNonTerminalCooldownActive, type DowntimeLogEntry } from './downtime-log.js';
import type { ModelCooldownEntry } from '@worklog/shared/model-cooldown';
import {
  DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
  isAttemptBudgetExhausted,
  type DowntimeItemInfo,
  type DowntimeItemResult,
  type DowntimeSkillKind,
  type HerdrPaneRecord,
} from './downtime-worker.js';
// Canonical pane-label parsing (WL-0MWHWH1HV009C46C): item-id extraction
// lives in `pane-label.ts`, not the dispatcher's pane module — one parse
// for the reaper, the dispatcher and the stalled-work classifier. The
// agent-presence discovery check is the shared `hasPaneAgent` predicate
// (WL-0MWHWH6XL0025YX2 AC1) — one "pane hosts an agent" test across every
// discovery consumer.
import { paneItemIdFromLabel } from './pane-label.js';
import { isDowntimePaneLabel } from './pane-label.js';
import { hasPaneAgent } from './pane-discovery.js';

// Re-exported so `stalled-work.ts` keeps its public surface for every existing
// consumer (WL-0MVLII0NO007JJBA moved the declarations to the shared types
// module).
export type {
  StalledPaneCandidate,
  StalledPaneReason,
  StalledResumeFailureReason,
  StalledResumeOutcome,
  StalledResumeOutcomeReason,
  StalledScanOptions,
} from './downtime-worker.types.js';

// ── Guard inputs ──────────────────────────────────────────────────────

/**
 * The guard inputs the classifier needs beyond the pane and item themselves.
 * Kept explicit (rather than reading settings/log directly) so the classifier
 * stays pure.
 */
export interface StalledPaneGuards {
  /** Rolling downtime dispatch log (cooldown, attempt budget, stall anchor). */
  entries: DowntimeLogEntry[];
  /** Non-terminal pane-close cooldown window (ms). */
  nonTerminalCooldownMs: number;
  /** Per-item/per-kind dispatch attempt cap. */
  maxAttempts: number;
  /**
   * The machine-wide model-cooldown entry matching this pane (by `paneId`),
   * or `null`/absent when the pane has none (WL-0MV5639GG00085Q7). While
   * `cooldownUntil` is in the future the pane is known to be waiting on a
   * throttled provider and must NOT be woken (strictness); once it has
   * passed, the marker is the WAKE TRIGGER and the generic stall threshold is
   * bypassed.
   */
  modelCooldown?: ModelCooldownEntry | null;
  /**
   * Evidence from the pane's own session log about its most recent assistant
   * turn (WL-0MXKTZHWN003SW8X). `null`/absent means no readable evidence, which
   * the generic path treats as `last-turn-unknown` (fail safe, never inject).
   * The DUE model-cooldown path does not consult it — that marker is already
   * authoritative evidence.
   */
  lastTurn?: StalledLastTurn | null;
}

// ── Decision types ────────────────────────────────────────────────────

/**
 * Machine-readable reason a pane is NOT a stalled candidate. One code per
 * stall condition / safety exclusion so callers can log or assert precisely:
 *
 *  - `no-agent`                 — the pane hosts no live pi agent.
 *  - `operator-pane`            — the label is not a downtime dispatched pane
 *                                 (`Manually triggered …` / free-form).
 *  - `no-item-id`               — the label has no parseable work-item id.
 *  - `kind-unknown`             — the label carries no dispatch kind.
 *  - `item-terminal`            — the item is completed/deleted or in_review/done.
 *  - `needs-producer-review`    — the item is flagged for producer review.
 *  - `agent-working`            — the agent is actively working (not stalled).
 *  - `agent-blocked`            — the agent is blocked (never hijacked).
 *  - `kind-stale`               — the item advanced past the pane's kind.
 *  - `cooldown-active`          — the non-terminal pane-close cooldown holds it.
 *  - `model-cooldown-active`    — a machine-wide model cooldown is still active
 *                                 (`cooldownUntil` in the future).
 *  - `attempt-cap-exhausted`    — the per-item/per-kind attempt cap is reached.
 *  - `last-activity-unknown`    — no activity timestamp to measure a stall.
 *  - `awaiting-operator`        — the last turn ended cleanly (`stop`) or was
 *                                 cancelled (`aborted`): the producer has it.
 *  - `last-turn-unknown`        — no readable turn-end evidence, so a stall
 *                                 cannot be proven (fail safe).
 *  - `stall-threshold-not-elapsed` — not-working for less than the threshold.
 */


/** The classifier's decision: stalled (with the derived kind) or a reason. */
export type StalledPaneDecision =
  | { stalled: true; kind: DowntimeSkillKind }
  | { stalled: false; reason: StalledPaneReason };

// ── Label → kind ──────────────────────────────────────────────────────

/** Every dispatch kind a pane label can name. */
const STALLED_PANE_KINDS: readonly DowntimeSkillKind[] = [
  'implement',
  'risk-effort',
  'intake',
  'audit',
  'plan',
];

/**
 * Derive the dispatched kind from a pane label. Recognises the launcher's
 * `<Downtime|Manually> triggered <kind> …` convention (the kind token is
 * immediately after `triggered`, so a title word can never masquerade as the
 * kind). Returns `null` for any other label — including a free-form
 * `Manually triggered prompt …` pane, which has no dispatch kind.
 */
export function stalledPaneKindFromLabel(label: string | undefined): DowntimeSkillKind | null {
  if (typeof label !== 'string' || label === '') return null;
  const match = /(?:downtime|manually)\s+triggered\s+([a-z][a-z-]*)/i.exec(label);
  if (match === null) return null;
  const token = match[1].toLowerCase();
  return (STALLED_PANE_KINDS as readonly string[]).includes(token)
    ? (token as DowntimeSkillKind)
    : null;
}

// ── Turn-end evidence (WL-0MXKTZHWN003SW8X) ─────────────────────────

/**
 * Evidence about the pane's most recent assistant turn, read from the pane's
 * own pi session log. It is the ONLY thing that distinguishes a genuinely
 * stuck session from one that deliberately handed control back to the
 * producer — herdr reports both as `idle`.
 */
export interface StalledLastTurn {
  /**
   * The turn's `stopReason` as pi recorded it (`stop`, `error`, `length`,
   * `aborted`, `toolUse`, …). Absent when the transcript recorded none.
   */
  stopReason?: string;
}

/**
 * The assistant `stopReason` values that mean the turn was CUT SHORT: pi never
 * completed it, so the pane is genuinely stuck and may be resumed.
 *
 *  - `error`  — the provider/transport failed mid-turn.
 *  - `length` — the model hit its token ceiling and the in-pane continuation
 *               loop never resumed the turn.
 *
 * Everything else is NOT stall evidence. `stop` means the turn completed and
 * control is back with the producer (that is exactly the state a session
 * parked on a question or approval request reports), and `aborted` means the
 * operator cancelled it — nudging either would inject work into a session the
 * producer is deliberately holding.
 */
export const RESUMABLE_STALL_STOP_REASONS: ReadonlySet<string> = new Set([
  'error',
  'length',
]);

/**
 * The evidence gate's verdict for a pane's most recent assistant turn.
 *
 *  - `resumable`        — the turn was cut short; a resume is justified.
 *  - `awaiting-operator` — the turn ended cleanly or was cancelled; the
 *                         session is the producer's, never the dispatcher's.
 *  - `unknown`          — no turn-end evidence (no session path, unreadable
 *                         log, or an unrecorded stop reason). Fail safe.
 */
export type StalledTurnVerdict = 'resumable' | 'awaiting-operator' | 'unknown';

/**
 * Classify a pane's last-turn evidence (WL-0MXKTZHWN003SW8X AC1). Pure and
 * total: every input — including `undefined`/`null`/garbage — maps to one of
 * three verdicts, with the conservative non-`resumable` answer wherever the
 * evidence is ambiguous.
 */
export function stalledTurnVerdict(
  lastTurn: StalledLastTurn | null | undefined,
): StalledTurnVerdict {
  if (lastTurn === null || lastTurn === undefined) return 'unknown';
  const raw = lastTurn.stopReason;
  if (typeof raw !== 'string') return 'unknown';
  const stopReason = raw.trim().toLowerCase();
  if (stopReason === '') return 'unknown';
  if (RESUMABLE_STALL_STOP_REASONS.has(stopReason)) return 'resumable';
  if (stopReason === 'stop' || stopReason === 'aborted') return 'awaiting-operator';
  // `toolUse` (a tool call whose turn never completed is ambiguous — the tool
  // may simply have run and produced no further assistant message) and any
  // unfamiliar value: no proof of a stall.
  return 'unknown';
}

/**
 * Reduce pi session-log entries to the last-turn evidence the gate reads
 * (WL-0MXKTZHWN003SW8X AC1). Takes the MOST RECENT assistant entry — a failed
 * turn frequently carries no text at all, so text presence is irrelevant.
 * Returns `null` when no entry recorded a stop reason.
 */
export function lastTurnFromEntries(
  entries: readonly { stopReason?: string }[],
): StalledLastTurn | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const stopReason = entries[index]?.stopReason;
    if (typeof stopReason === 'string' && stopReason.trim() !== '') {
      return { stopReason };
    }
  }
  return null;
}

/**
 * The pane's pi session-log path, when herdr recorded one. This is both the
 * evidence source and the path a relaunch replays (`--session <path>`).
 */
export function stalledPaneSessionPath(pane: HerdrPaneRecord): string | undefined {
  const value = pane.agentSession?.value;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// ── Kind vs item-stage progression ────────────────────────────────────

/** Worklog stage rank (higher = further through the lifecycle). */
const ITEM_STAGE_RANK: Record<string, number> = {
  idea: 0,
  intake_complete: 1,
  plan_complete: 2,
  // Retired `in_progress` stage — an item being implemented. Rank it with
  // plan_complete so an implement pane is not treated as stale.
  in_progress: 2,
  in_review: 3,
  done: 4,
};

/** The stage at which each dispatched kind operates. */
const KIND_STAGE_RANK: Record<DowntimeSkillKind, number> = {
  intake: 0,
  plan: 1,
  'risk-effort': 2,
  implement: 2,
  audit: 3,
};

/**
 * True when the item has already advanced past the pane's dispatched kind
 * (parent AC4): e.g. an `intake` pane on an item now at `intake_complete`, or
 * an `implement` pane on an item now at `in_review`. An unknown stage cannot
 * prove advancement, so it fails open (not stale).
 */
export function itemAdvancedPastKind(kind: DowntimeSkillKind, stage: string | undefined): boolean {
  const itemRank = typeof stage === 'string' ? (ITEM_STAGE_RANK[stage] ?? -1) : -1;
  return itemRank > KIND_STAGE_RANK[kind];
}

// ── Not-working duration ──────────────────────────────────────────────

/** `herdr agent_status` values that mean the agent is actively working. */
const WORKING_AGENT_STATUSES: ReadonlySet<string> = new Set([
  'work',
  'working',
  'busy',
  'running',
]);

/**
 * Timestamp of the item's last observed progress, used as the anchor for the
 * "not-working has persisted at least the threshold" test. It is the LATER of
 * the item's `updatedAt` and the item's most recent dispatch marker for
 * `kind`, so a pane freshly dispatched for an item last updated long ago is
 * not mistaken for a stall. Returns `null` when neither is parseable — the
 * caller treats that as an unprovable stall (fail-safe: skip).
 */
export function resolveLastActivityAt(
  itemInfo: DowntimeItemInfo,
  entries: DowntimeLogEntry[],
  itemId: string,
  kind: DowntimeSkillKind,
): number | null {
  let anchor: number | null = null;
  if (typeof itemInfo.updatedAt === 'string' && itemInfo.updatedAt !== '') {
    const updated = Date.parse(itemInfo.updatedAt);
    if (!Number.isNaN(updated)) anchor = updated;
  }
  for (const entry of entries) {
    if (entry.itemId !== itemId || entry.kind !== kind) continue;
    if (entry.outcome === 'spawn-failed') continue;
    if (entry.enrichment === true) continue;
    if (typeof entry.dispatchedAt !== 'string') continue;
    const dispatched = Date.parse(entry.dispatchedAt);
    if (Number.isNaN(dispatched)) continue;
    if (anchor === null || dispatched > anchor) anchor = dispatched;
  }
  return anchor;
}

// ── Classifier ────────────────────────────────────────────────────────

/**
 * Decide whether a `herdr pane list` record describes a STALLED pane
 * (parent AC1/AC4). A pane is stalled when ALL hold:
 *
 *  1. it hosts a live pi agent (`agent` present);
 *  2. its label is a DOWNTIME dispatched pane (`Downtime triggered …`) — an
 *     operator's `Manually triggered …` pane is never hijacked;
 *  3. its label suffix parses to a non-terminal item (status not
 *     `completed`/`deleted`, stage not `in_review`/`done`);
 *  4. its `agent_status` is not `blocked` and not actively working;
 *  5. its not-working state has persisted at least `thresholdMs`;
 *  6. its own session log shows a turn that was CUT SHORT (`error`/`length`) —
 *     a cleanly-ended or cancelled turn is `awaiting-operator` and absent
 *     evidence is `last-turn-unknown` (WL-0MXKTZHWN003SW8X);
 *
 * and NONE of the safety/no-progress exclusions apply: producer-review flag,
 * non-terminal pane-close cooldown, attempt cap, or item advanced past the
 * pane's dispatched kind.
 *
 * The one exception to condition 6 is the DUE machine-wide model cooldown: its
 * marker is written only by the in-pane recovery loop on provider exhaustion,
 * so it is authoritative evidence on its own and still wakes the pane without
 * the threshold.
 *
 * Pure: `now` and `thresholdMs` are injected so the decision is deterministic.
 * Skips are neutral by construction — the caller must not turn them into a
 * CLI-error strike or a `no-candidate` cooldown.
 *
 * @param pane       Parsed `herdr pane list` record.
 * @param itemInfo   The item named by the pane's label suffix.
 * @param guards     Log-derived cooldown/attempt/anchor inputs.
 * @param now        Current epoch ms (injectable for tests).
 * @param thresholdMs Minimum continuous not-working duration for a stall.
 */
export function classifyStalledPane(
  pane: HerdrPaneRecord,
  itemInfo: DowntimeItemInfo,
  guards: StalledPaneGuards,
  now: number = Date.now(),
  thresholdMs: number = DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
): StalledPaneDecision {
  // 1. A live pi agent must be present (an `agent` value is set).
  if (!hasPaneAgent(pane)) {
    return { stalled: false, reason: 'no-agent' };
  }

  // 2. Only a downtime dispatched pane may be resumed. A `Manually triggered
  //    …` (or free-form) pane belongs to the operator, who is present by
  //    definition — the same never-touch rule the pane-close reaper applies to
  //    the invoking pane (WL-0MXKTZHWN003SW8X AC3).
  if (!isDowntimePaneLabel(pane.label)) {
    return { stalled: false, reason: 'operator-pane' };
  }

  // 3. The label must carry a work-item id and a dispatch kind.
  const itemId = paneItemIdFromLabel(pane.label);
  if (itemId === '') {
    return { stalled: false, reason: 'no-item-id' };
  }
  const kind = stalledPaneKindFromLabel(pane.label);
  if (kind === null) {
    return { stalled: false, reason: 'kind-unknown' };
  }

  // 4. The item must be non-terminal (not completed/deleted, not
  //    in_review/done) — reuse the canonical predicate.
  if (!isActiveBlocker(itemInfo)) {
    return { stalled: false, reason: 'item-terminal' };
  }

  // 5. Producer-review flag is a hard exclusion.
  if (itemInfo.needsProducerReview === true) {
    return { stalled: false, reason: 'needs-producer-review' };
  }

  // 6. The agent must be neither actively working nor blocked.
  const status = (pane.agentStatus ?? '').toLowerCase().trim();
  if (WORKING_AGENT_STATUSES.has(status)) {
    return { stalled: false, reason: 'agent-working' };
  }
  if (status === 'blocked') {
    return { stalled: false, reason: 'agent-blocked' };
  }

  // 7. The item must not have advanced past the pane's dispatched kind.
  if (itemAdvancedPastKind(kind, itemInfo.stage)) {
    return { stalled: false, reason: 'kind-stale' };
  }

  // 8. No-progress guards: non-terminal pane-close cooldown, then attempt cap.
  if (
    isNonTerminalCooldownActive(
      guards.entries,
      itemId,
      kind,
      itemInfo.stage,
      guards.nonTerminalCooldownMs,
      now,
    )
  ) {
    return { stalled: false, reason: 'cooldown-active' };
  }
  if (
    isAttemptBudgetExhausted(
      guards.entries,
      itemId,
      kind,
      itemInfo.stage,
      guards.maxAttempts,
    )
  ) {
    return { stalled: false, reason: 'attempt-cap-exhausted' };
  }

  // 9. Machine-wide model cooldown (WL-0MV5639GG00085Q7). While an entry is
  //    still active (`cooldownUntil > now`) the pane is known to be waiting
  //    on a throttled provider: never wake it early — an ACTIVE cooldown
  //    overrides even an elapsed generic stall threshold (strictness). Once
  //    `cooldownUntil` has passed the marker becomes the WAKE TRIGGER, so the
  //    pane is resumable WITHOUT waiting for the generic stall threshold
  //    below. Every safety gate above still applies to a due candidate, and
  //    the marker itself is the turn-end evidence (the in-pane recovery loop
  //    writes it only when provider exhaustion cut a turn short), so the
  //    evidence gate below is deliberately bypassed here
  //    (WL-0MXKTZHWN003SW8X AC5).
  const modelCooldown = guards.modelCooldown;
  if (modelCooldown) {
    if (modelCooldown.cooldownUntil > now) {
      return { stalled: false, reason: 'model-cooldown-active' };
    }
    return { stalled: true, kind };
  }

  // 10. Turn-end evidence (WL-0MXKTZHWN003SW8X AC1/AC2): "idle" is not proof
  //     of a stall. herdr reports a session parked on a producer question as
  //     `idle` too, and never reports `blocked` for pi, so the only reliable
  //     discriminator is how the pane's own last turn ended.
  const turnVerdict = stalledTurnVerdict(guards.lastTurn);
  if (turnVerdict === 'awaiting-operator') {
    return { stalled: false, reason: 'awaiting-operator' };
  }
  if (turnVerdict === 'unknown') {
    return { stalled: false, reason: 'last-turn-unknown' };
  }

  // 11. The not-working state must have persisted at least the threshold.
  const lastActivityAt = resolveLastActivityAt(itemInfo, guards.entries, itemId, kind);
  if (lastActivityAt === null) {
    return { stalled: false, reason: 'last-activity-unknown' };
  }
  if (now - lastActivityAt < thresholdMs) {
    return { stalled: false, reason: 'stall-threshold-not-elapsed' };
  }

  return { stalled: true, kind };
}

// ── herdr agent CLI seams ─────────────────────────────────────────────

/**
 * Literal continuation prompt submitted when resuming a stalled pane
 * (parent AC2 / intake Q5): a fixed neutral nudge, never a stage-appropriate
 * skill command. Kept as a named constant so the orchestrator and its tests
 * share one source of truth.
 */
export const STALLED_RESUME_PROMPT = 'continue';

/**
 * Why a `herdr agent prompt` / `herdr agent start` invocation did not resume
 * the pane. Every value is a NEUTRAL outcome — the caller must never turn it
 * into a CLI-error strike, a crash, or a duplicate resume:
 *
 *  - `agent-blocked`        — the CLI refused because the agent is blocked.
 *  - `agent-prompt-stalled` — the submission was accepted but the agent never
 *                             reached `working`/`blocked` within the CLI's
 *                             documented 5 s window.
 *  - `pane-vanished`        — the pane/agent disappeared (e.g. the pane-close
 *                             reaper closed it) between scan and resume.
 *  - `cli-error`            — any other herdr/CLI failure.
 */


/** Result of one herdr agent prompt/start invocation (injected seam). */
export type StalledResumeCliResult =
  | { ok: true }
  | { ok: false; reason: StalledResumeFailureReason; error?: string };

/** Options for relaunching an exited agent in its own pane. */
export interface StalledResumeStartOptions {
  /** pi session log path to continue; absent → `pi --continue`. */
  sessionPath?: string;
}

/**
 * Injectable I/O seams for {@link resumeStalledPane}. Production wires them
 * to the real herdr CLI, the rolling dispatch log and the worklog flag write;
 * tests stub them so the orchestrator is fully unit-testable without a live
 * herdr session or filesystem.
 */
export interface ResumeStalledPaneDeps {
  /** Submit `continue` to a live agent: `herdr agent prompt <paneId> continue`. */
  promptAgent(paneId: string, text: string): Promise<StalledResumeCliResult>;
  /**
   * Relaunch pi in an existing pane (agent exited) continuing its session:
   * `herdr agent start pi --kind pi --pane <paneId>` with
   * `-- --session <path>` (or `-- --continue`). The caller submits the
   * literal `continue` prompt afterwards.
   */
  startAgent(paneId: string, opts: StalledResumeStartOptions): Promise<StalledResumeCliResult>;
  /** Read the item root's rolling dispatch log (cooldown/attempt/anchor inputs). */
  readEntries(cwd: string): Promise<DowntimeLogEntry[]>;
  /**
   * Read the pane's last-turn evidence from its pi session log
   * (WL-0MXKTZHWN003SW8X AC4). Called with the path herdr recorded on the pane
   * (`agent_session.value`) and re-read here so the decision uses the CURRENT
   * turn end, not the scan's snapshot. OPTIONAL: absent (or a throw, or `null`)
   * means no evidence → `last-turn-unknown`, so an unwired seam never injects.
   */
  readLastTurn?(sessionPath: string): Promise<StalledLastTurn | null>;
  /** Append a dispatch-attempt marker to the item root's rolling log. */
  recordAttempt(cwd: string, entry: DowntimeLogEntry): Promise<void>;
  /** Flag an item whose attempt budget is exhausted for producer review. */
  markNeedsProducerReview(itemId: string, cwd: string): Promise<boolean>;
  /**
   * Consume the pane's durable machine-wide model-cooldown marker after a
   * SUCCESSFUL resume (WL-0MV5639GG00085Q7), so the same pane is not woken
   * repeatedly. Best-effort: a failure is swallowed (the resume already
   * happened). OPTIONAL — absent skips the clear.
   */
  clearCooldown?(paneId: string): Promise<boolean>;
  /** Per-item/per-kind dispatch attempt cap. */
  maxAttempts: number;
  /** Injectable clock (defaults to `Date.now`). */
  now?(): number;
}

/**
 * Build the `herdr agent start` argument vector for relaunching pi in an
 * existing pane and continuing the item's session. Uses `--session <path>`
 * when the pane records one, else `pi --continue` (most recent session).
 * Pure so the continuation contract is unit-testable without a live CLI.
 */
export function buildStalledResumeStartArgs(
  paneId: string,
  opts: StalledResumeStartOptions = {},
): string[] {
  const args = ['agent', 'start', 'pi', '--kind', 'pi', '--pane', paneId];
  if (typeof opts.sessionPath === 'string' && opts.sessionPath !== '') {
    args.push('--', '--session', opts.sessionPath);
  } else {
    args.push('--', '--continue');
  }
  return args;
}

/**
 * Classify a raw herdr/CLI failure into a neutral resume failure reason.
 * Recognises the CLI's documented codes (`agent_blocked`,
 * `agent_prompt_stalled`) and a vanished pane; everything else is
 * `cli-error`. Pure so the mapping is unit-testable without a live herdr.
 */
export function classifyHerdrAgentFailure(
  raw: string | null | undefined,
): StalledResumeFailureReason {
  const text = (raw ?? '').toLowerCase();
  if (text.includes('agent_blocked') || text.includes('already blocked')) {
    return 'agent-blocked';
  }
  if (text.includes('agent_prompt_stalled') || text.includes('prompt stalled')) {
    return 'agent-prompt-stalled';
  }
  if (
    (text.includes('pane') || text.includes('pane_id')) &&
    (text.includes('not found') ||
      text.includes('no such') ||
      text.includes('does not exist') ||
      text.includes('unknown pane'))
  ) {
    return 'pane-vanished';
  }
  return 'cli-error';
}

// ── Resume orchestrator ───────────────────────────────────────────────

/**
 * Process-wide in-flight resume guard, keyed by `(paneId, itemId)`
 * (parent AC5): a second concurrent resume of the same pane/item in this
 * process is a neutral `concurrent-resume` skip, so a stalled pane is never
 * prompted twice in the same cycle.
 */
const _stalledResumeInFlight = new Set<string>();

/**
 * Test helper: clear the in-process resume guard between tests.
 */
export function _resetStalledResumeInFlight(): void {
  _stalledResumeInFlight.clear();
}

function stalledResumeKey(paneId: string, itemId: string): string {
  return `${paneId}\u0000${itemId}`;
}

/** Inputs for one in-place resume attempt. */
export interface StalledResumeInput {
  /** Parsed `herdr pane list` record for the stalled pane. */
  pane: HerdrPaneRecord;
  /** The item named by the pane's label suffix. */
  item: DowntimeItemInfo;
  /** The item's worklog root (resolved from the pane's cwd / agent_session). */
  cwd: string;
  /** Non-terminal pane-close cooldown window (ms). */
  nonTerminalCooldownMs: number;
  /** Minimum continuous not-working duration (ms). */
  thresholdMs?: number;
  /**
   * The dispatched kind derived from the pane label by the scan. The
   * classifier re-derives it from the label and wins on any mismatch, so the
   * two parses can never silently diverge.
   */
  kind: DowntimeSkillKind;
  /**
   * The machine-wide model-cooldown entry matching this pane (from the scan),
   * or `null` when the pane was selected by the generic stall path
   * (WL-0MV5639GG00085Q7). A due entry bypasses the stall threshold; an
   * active entry still blocks the resume (re-checked here against `now`).
   */
  modelCooldown?: ModelCooldownEntry | null;
}



/** Best-effort producer-review escalation — never throws. */
async function flagStalledResumeBudgetExhausted(
  deps: ResumeStalledPaneDeps,
  itemId: string,
  cwd: string,
): Promise<void> {
  try {
    await deps.markNeedsProducerReview(itemId, cwd);
  } catch {
    // fail-closed: a flag write failure must never crash the worker
  }
}

/** Session log path recorded on the pane, when present. */
function stalledResumeSessionPath(pane: HerdrPaneRecord): string | undefined {
  return stalledPaneSessionPath(pane);
}

/**
 * Read a pane's last-turn evidence through an injected reader, fail-safe
 * (WL-0MXKTZHWN003SW8X). An unwired reader, a pane with no recorded session
 * path, a throw or a `null` all mean "no evidence" — which the classifier
 * turns into `last-turn-unknown`, never an injection.
 */
async function readStalledLastTurn(
  pane: HerdrPaneRecord,
  readLastTurn: ((sessionPath: string) => Promise<StalledLastTurn | null>) | undefined,
): Promise<StalledLastTurn | null> {
  if (typeof readLastTurn !== 'function') return null;
  const sessionPath = stalledPaneSessionPath(pane);
  if (sessionPath === undefined) return null;
  try {
    return (await readLastTurn(sessionPath)) ?? null;
  } catch {
    return null; // fail-safe: unreadable evidence is never a resume reason
  }
}

/**
 * Attempt an IN-PLACE resume of a stalled pane (parent AC2/AC5/AC6). It
 * re-classifies the pane against the item's CURRENT rolling log and the
 * pane's CURRENT last-turn evidence, then:
 *
 *  - a live agent receives the literal `continue`
 *    (`herdr agent prompt <paneId> continue`);
 *  - a pane whose agent has exited (`done`/`exited`) has pi relaunched in the
 *    SAME pane continuing its session (`herdr agent start pi …`), after which
 *    the literal `continue` prompt is submitted.
 *
 * It records a dispatch attempt for `(item, kind)` on success, so the existing
 * per-item/per-kind attempt cap applies to resumes too, and enforces that cap
 * up front — escalating via `needsProducerReview` when exhausted.
 *
 * TURN-END EVIDENCE (WL-0MXKTZHWN003SW8X): a resume happens only when the
 * pane's own session log shows a turn that was cut short (`error`/`length`).
 * A session parked on a producer question ends its turn cleanly, so it is
 * `awaiting-operator` and receives no prompt — the case this gate exists for.
 *
 * FAIL-SAFE: every not-resumed outcome (a classifier exclusion, a concurrent
 * resume, a `blocked` agent, `agent_prompt_stalled`, a vanished pane, or any
 * CLI error) is NEUTRAL — it never throws, never records a strike, and never
 * spawns a duplicate. A successful resume is the ONLY path that records an
 * attempt. A new pane is NEVER spawned: the resume always targets
 * `pane.paneId`.
 */
export async function resumeStalledPane(
  input: StalledResumeInput,
  deps: ResumeStalledPaneDeps,
): Promise<StalledResumeOutcome> {
  const { pane, item, cwd, kind, nonTerminalCooldownMs } = input;
  const itemId = item.id;
  const base = { paneId: pane.paneId, itemId, kind };

  // 1. Concurrency guard (paneId, itemId): a second resume in flight for the
  //    same pane/item is a neutral skip.
  const key = stalledResumeKey(pane.paneId, itemId);
  if (_stalledResumeInFlight.has(key)) {
    return { resumed: false, reason: 'concurrent-resume', ...base };
  }
  _stalledResumeInFlight.add(key);

  try {
    // 2. Re-classify against the item's CURRENT log (cooldown, attempt cap,
    //    stall anchor) and the pane's CURRENT turn end. Fail-safe: an
    //    unreadable log yields [] and unreadable evidence yields no evidence.
    let entries: DowntimeLogEntry[] = [];
    try {
      entries = await deps.readEntries(cwd);
    } catch {
      entries = [];
    }
    const lastTurn = await readStalledLastTurn(pane, deps.readLastTurn);
    const decision = classifyStalledPane(
      pane,
      item,
      {
        entries,
        nonTerminalCooldownMs,
        maxAttempts: deps.maxAttempts,
        modelCooldown: input.modelCooldown ?? null,
        lastTurn,
      },
      (deps.now ?? Date.now)(),
      input.thresholdMs ?? DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
    );
    if (!decision.stalled) {
      // Attempt-budget exhaustion is the one exclusion that escalates: flag
      // the item for producer review so a repeatedly stalled pane surfaces
      // instead of looping through idle cycles forever (parent AC2).
      if (decision.reason === 'attempt-cap-exhausted') {
        await flagStalledResumeBudgetExhausted(deps, itemId, cwd);
      }
      return { resumed: false, reason: decision.reason, ...base };
    }

    // 3. Resume in place. An exited agent is relaunched in the SAME pane
    //    (continuing its session) before the literal prompt is submitted; a
    //    live agent is prompted directly.
    const status = (pane.agentStatus ?? '').toLowerCase().trim();
    const mustRelaunch = status === 'done' || status === 'exited';
    if (mustRelaunch) {
      const started = await deps.startAgent(pane.paneId, {
        sessionPath: stalledResumeSessionPath(pane),
      });
      if (!started.ok) {
        return { resumed: false, reason: started.reason, ...base };
      }
    }
    const prompted = await deps.promptAgent(pane.paneId, STALLED_RESUME_PROMPT);
    if (!prompted.ok) {
      return { resumed: false, reason: prompted.reason, ...base };
    }

    // 4. Record the dispatch attempt (success only) — reuses the normal
    //    claim/attempt bookkeeping so the cap applies to resumes too. A write
    //    failure is swallowed (fail-open): the resume already happened and a
    //    logging failure must not turn it into a crash or a wrong outcome.
    try {
      await deps.recordAttempt(cwd, {
        itemId,
        kind,
        dispatchedAt: new Date((deps.now ?? Date.now)()).toISOString(),
        cwd,
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.stage !== undefined ? { stage: item.stage } : {}),
        // AC6: the evidence that justified the injection, so a misfire is
        // auditable from the rolling log alone.
        ...(lastTurn?.stopReason !== undefined
          ? { lastTurnStopReason: lastTurn.stopReason }
          : {}),
      });
    } catch {
      // fail-open: the resume already happened
    }

    // 5. Consume the machine-wide model-cooldown marker (WL-0MV5639GG00085Q7):
    //    a resumed pane is no longer waiting on the provider, so the same
    //    pane must not be woken again on the next cycle. Best-effort — a clear
    //    failure must not turn a successful resume into a failure.
    if (typeof deps.clearCooldown === 'function') {
      try {
        await deps.clearCooldown(pane.paneId);
      } catch {
        // fail-open: the resume already happened
      }
    }

    return { resumed: true, via: mustRelaunch ? 'start' : 'prompt', ...base };
  } catch {
    // Any unexpected throw (an unwired/throwing seam) is a neutral CLI error.
    return { resumed: false, reason: 'cli-error', ...base };
  } finally {
    _stalledResumeInFlight.delete(key);
  }
}

// ── Machine-wide scan (WL-0MUYMBSA90092QV2) ───────────────────────────

/**
 * Injectable I/O seams for {@link scanStalledPanes}. Production wires these to
 * the real machine-wide `herdr pane list`, the `wl show` fetch and the rolling
 * dispatch log; tests stub them so the scan is fully unit-testable without a
 * live herdr session or filesystem.
 */
export interface StalledScanDeps {
  /** Machine-wide pane list; `null` on an unreadable/unparseable read. */
  listPanes(): Promise<HerdrPaneRecord[] | null>;
  /** Fetch one item by id against its own worklog root (fail-closed). */
  fetchItem(itemId: string, cwd: string): Promise<DowntimeItemResult>;
  /** Read the item root's rolling dispatch log. */
  readEntries(cwd: string): Promise<DowntimeLogEntry[]>;
  /**
   * Read a pane's last-turn evidence from its pi session log
   * (WL-0MXKTZHWN003SW8X AC4). OPTIONAL: absent (or a throw, or `null`) means
   * no evidence → `last-turn-unknown`, so a scan will not offer a candidate it
   * cannot justify.
   */
  readLastTurn?(sessionPath: string): Promise<StalledLastTurn | null>;
  /**
   * Resolve the item's worklog root from the pane's `cwd` / `agent_session`.
   * Returns `null` when the root cannot be resolved unambiguously — the scan
   * fails closed (skips the pane) rather than resuming against a wrong root.
   */
  resolveRoot(pane: HerdrPaneRecord, fallbackCwd: string): string | null;
  /**
   * Read EVERY stored machine-wide model-cooldown entry — active AND
   * expired/due — for the wake path (WL-0MV5639GG00085Q7). The recovery loop
   * writes the marker while a pane is in proxy backoff; a marker whose
   * `cooldownUntil` has passed is exactly the pane the dispatcher must wake.
   * `null`/a throw is fail-safe: the scan simply has no cooldown candidates.
   * OPTIONAL — absent leaves the generic stall scan unchanged.
   */
  readStoredModelCooldowns?(): Promise<ModelCooldownEntry[] | null>;
}

/**
 * The machine-wide cooldown entry matching a pane, keyed by `paneId`
 * (WL-0MV5639GG00085Q7). The recovery loop writes the pane id
 * (`HERDR_PANE_ID`) whenever it is available; a session-only entry cannot be
 * mapped to a pane record, so it is ignored (fail-safe). Returns `null` when
 * the pane has no entry.
 */
export function matchModelCooldownEntry(
  pane: HerdrPaneRecord,
  cooldowns: ModelCooldownEntry[],
): ModelCooldownEntry | null {
  for (const entry of cooldowns) {
    if (entry.paneId !== null && entry.paneId === pane.paneId) return entry;
  }
  return null;
}

/**
 * Machine-wide stalled-pane scan (WL-0MUYMBSA90092QV2 AC1/AC4): classify
 * every `herdr pane list` record and return the resumable stalled candidates
 * in list order. Pure orchestration over injected I/O so the ordering, the
 * cross-root resolution and the fail-safe exclusions are unit-testable.
 *
 * FAIL-SAFE: an empty array when the scan is disabled, the pane list is
 * unreadable/unparseable, or nothing is stalled. A per-pane failure (an
 * unresolvable root, a failed `wl show`, a thrown log read) skips that pane
 * and NEVER aborts the scan or throws. A code-frozen cycle skips `audit`/
 * `implement` panes so a resume can never bypass the freeze split-by-skill.
 *
 * ATTENDANCE + EVIDENCE (WL-0MXKTZHWN003SW8X): only downtime dispatched panes
 * are considered (`Manually triggered …` panes belong to the operator), and
 * the pane's own session log must show a turn that was cut short — a session
 * parked on a producer question ends cleanly and is therefore never offered.
 */
export async function scanStalledPanes(
  deps: StalledScanDeps,
  fallbackCwd: string,
  opts: StalledScanOptions,
): Promise<StalledPaneCandidate[]> {
  if (opts.enabled !== true) return [];
  let panes: HerdrPaneRecord[] | null;
  try {
    panes = await deps.listPanes();
  } catch {
    return []; // fail-safe: an unreadable scan degrades to no stalled resume
  }
  if (!Array.isArray(panes) || panes.length === 0) return [];
  const now = opts.now ?? Date.now();

  // Machine-wide model-cooldown signal (WL-0MV5639GG00085Q7): read ONCE per
  // scan. An unreadable/absent signal is fail-safe — no cooldown candidates,
  // and the generic stall path below is unchanged.
  let modelCooldowns: ModelCooldownEntry[] = [];
  if (typeof deps.readStoredModelCooldowns === 'function') {
    try {
      modelCooldowns = (await deps.readStoredModelCooldowns()) ?? [];
    } catch {
      modelCooldowns = [];
    }
  }

  const candidates: StalledPaneCandidate[] = [];
  const cooldownCandidates: StalledPaneCandidate[] = [];
  for (const pane of panes) {
    // Cheap pre-checks before any per-pane I/O (mirrors the classifier).
    if (!hasPaneAgent(pane)) continue;
    // Attendance (WL-0MXKTZHWN003SW8X AC3): an operator pane is never hijacked.
    if (!isDowntimePaneLabel(pane.label)) continue;
    const itemId = paneItemIdFromLabel(pane.label);
    if (itemId === '') continue;
    const kind = stalledPaneKindFromLabel(pane.label);
    if (kind === null) continue;
    // Code-freeze split-by-skill: never resume an audit/implement pane while
    // frozen/ambiguous — the resume path composes with, never bypasses, it.
    if (opts.frozen && (kind === 'audit' || kind === 'implement')) continue;
    const root = deps.resolveRoot(pane, fallbackCwd);
    if (root === null) continue; // unresolvable root → fail closed (skip)
    let fetched: DowntimeItemResult;
    try {
      fetched = await deps.fetchItem(itemId, root);
    } catch {
      continue;
    }
    if (!fetched.ok) continue;
    let entries: DowntimeLogEntry[] = [];
    try {
      entries = await deps.readEntries(root);
    } catch {
      entries = [];
    }
    const modelCooldown = matchModelCooldownEntry(pane, modelCooldowns);
    // Turn-end evidence (WL-0MXKTZHWN003SW8X AC4): read the pane's own session
    // log. A due cooldown candidate skips the read — the marker is already
    // authoritative — but everything else needs proof of a cut-short turn.
    const lastTurn =
      modelCooldown === null ? await readStalledLastTurn(pane, deps.readLastTurn) : null;
    const decision = classifyStalledPane(
      pane,
      fetched.info,
      {
        entries,
        nonTerminalCooldownMs: opts.nonTerminalCooldownMs,
        maxAttempts: opts.maxAttempts,
        modelCooldown,
        lastTurn,
      },
      now,
      opts.thresholdMs,
    );
    if (decision.stalled) {
      const candidate: StalledPaneCandidate = {
        pane,
        item: fetched.info,
        cwd: root,
        kind: decision.kind,
        modelCooldown,
      };
      // A due cooldown candidate is preferred over a generic stalled pane
      // (WL-0MV5639GG00085Q7): it is a known model-blocked pane whose wake
      // window has just opened. The resume loop still resumes at most ONE
      // candidate per cycle.
      if (modelCooldown !== null) cooldownCandidates.push(candidate);
      else candidates.push(candidate);
    }
  }
  return [...cooldownCandidates, ...candidates];
}

/**
 * packages/herdr/src/downtime-worker.fairness.ts — per-project fairness
 * accounting for dispatch decisions.
 *
 * Parent: WL-0MWKE9VF800101V9 (dispatcher seems to unevenly distribute work).
 * Work item: WL-0MWKY141H002LULI (record a per-project fairness metric on
 * dispatch decisions, parent AC3).
 *
 * Every dispatch decision records
 *
 *  - `selectedRoot` — the first ADMISSIBLE root (on a successful dispatch
 *    that is the served root; the fair-share selection on a refusal; absent/
 *    null only when there was no candidate root at all, never fabricated);
 *  - `dispatchingRoot` — the root whose offer was actually consumed (absent on
 *    a `no-dispatch` decision);
 *  - `consecutiveRunLength` — the dispatching root's run length INCLUDING this
 *    dispatch.
 *
 * The leader reports two cheap facts on its outcome (`attemptedRoot`, the root
 * whose offer it tried, and — for the registered-root sweep — `selectedRoot`,
 * its own candidate-universe selection). The orchestrator, which already holds
 * the tick's offer snapshot and owns the decision-log write, composes the final
 * evidence here.
 *
 * ## Run-length source (WL-0MWT3Z9M9002Z9BF — leadership-independent)
 *
 * The run length is read from a **machine-scoped run ledger** in the
 * coordination directory (`~/.herdr/downtime/downtime-run-by-root.json` via
 * `downtime-run-ledger.ts`), NOT the leader's own decision log. The ledger is
 * written by the round-robin charge itself (`advanceRoot`), in the SAME
 * coordination-lock critical section that advances the cursor, on every
 * **consumed** outcome (`dispatched`, `spawn-failed`, `marker-write-failed`),
 * so there is no second lock acquisition and this module never writes it
 * (WL-0MWT54AR8005LMKN).
 *
 * The previous design derived the run length from the tail of the leader's own
 * `<leader-root>/.worklog/downtime-coordination.log`. Because decision rows are
 * appended with the *leader's* `cwd`, a leadership hand-off to a different root
 * left the new leader's log empty of the previous leader's dispatches, so
 * `previousDispatchRun` returned `null` and the ceiling failed **open** for the
 * first two dispatches of every new leadership (two live runs of 3 were the
 * observed consequence, WL-0MWNN84HO004DXQU).
 *
 * The machine ledger is the only leadership-independent store the dispatcher
 * already trusts and is keyed on the same `worklogRoot` identity as the
 * round-robin cursor. The full decision and its rejected alternatives are
 * recorded on WL-0MWT3Z9M9002Z9BF and in `downtime-run-ledger.ts`.
 *
 * ## Fail-open
 *
 * The ledger is read first; when it is missing/unreadable/corrupt the read
 * falls back to the tail of the leader's own ROTATED decision log
 * (`readCoordinationLogAllEntries`), and when that is empty too it degrades to
 * "no previous dispatch", i.e. a run length of `1`. The fallback covers only
 * the upgrade / ledger-loss boundary — the next consumed charge recreates the
 * ledger — so the hand-off defect cannot return. Nothing here can block, fail
 * or delay a dispatch: every reader returns a total value and never throws.
 */

import type { CoordinationEntry } from './coordination.js';
import {
  readCoordinationLogAllEntries,
  type CoordinationLogEntry,
} from './downtime-log-coordination.js';
import { readCurrentDispatchRun } from './downtime-run-ledger.js';
import {
  orderRootsFairShare,
  selectFairShareRoot,
} from './downtime-round-robin-by-root.js';
import { entryOffers } from './downtime-worker.offer-selection.js';

/**
 * Fairness evidence copied onto a dispatch decision entry (WL-0MWKY141H002LULI,
 * parent AC3).
 *
 * `selectedRoot` is `null` only when no candidate root existed. On a
 * successful dispatch `dispatchingRoot` and `consecutiveRunLength` are always
 * present; on a `no-dispatch` decision `dispatchingRoot` is absent rather than
 * fabricated.
 */
export interface FairnessDecisionEvidence {
  /** The root selection put first this tick (`null` = no candidate root). */
  selectedRoot: string | null;
  /** The root whose offer was consumed — absent on a `no-dispatch` decision. */
  dispatchingRoot?: string;
  /** The dispatching root's run length including this dispatch (`>= 1`). */
  consecutiveRunLength?: number;
  /**
   * Held-demand fairness evidence (WL-0MXPE7FAE006263S AC2/AC3): the number of
   * candidate roots in the fairness denominator (admissible offers PLUS
   * retained held-demand entries), the held roots with their stable reason,
   * and a flat `heldReason` convenience for the first held root. Absent when
   * no root is held, so every earlier evidence shape is unchanged.
   */
  candidateRootCount?: number;
  heldRoots?: HeldRootEvidence[];
  heldReason?: string;
  /**
   * No-dispatch attribution telemetry (WL-0MXSUUAVW0075ENX /
   * WL-0MXSUUC15006LB1J, verdict 3 of WL-0MXSI72TJ002NNH5): a per-root offer
   * summary derived purely from the tick's coordination-entry snapshot read.
   * Present only when at least one root is known; absent (never fabricated)
   * when the snapshot is empty, so earlier row shapes stay byte-compatible.
   */
  rootOfferSummary?: RootOfferSummaryEntry[];
}

/** One root's offer summary as a no-dispatch decision entry records it. */
export interface RootOfferSummaryEntry {
  root: string;
  offerCount: number;
  heldReason?: string;
}

/** One retained held-demand root as the fairness evidence records it. */
export interface HeldRootEvidence {
  root: string;
  heldReason: string;
  windowSize?: number;
  heldUntil?: string;
}

/** True when an entry is a retained held-demand denominator entry (no offers). */
export function isHeldDemandEntry(entry: CoordinationEntry): boolean {
  return typeof entry.heldReason === 'string' && entry.heldReason.trim().length > 0;
}

/** Terminal-hold flags a retained held-demand entry contributes to a tick. */
export interface HeldEntryTerminalHold {
  review: boolean;
  cooldown: boolean;
  budget: boolean;
  inFlight: boolean;
  overnight: boolean;
  auditEligibleDepth?: number;
}

/** Map a retained held-demand entry's `heldReason` onto the terminal hold flags. */
export function heldEntryTerminalHold(entry: CoordinationEntry): HeldEntryTerminalHold {
  const reason = typeof entry.heldReason === 'string' ? entry.heldReason : '';
  return {
    review: reason === 'review-queue-hold',
    cooldown: reason === 'non-terminal-cooldown',
    budget: reason === 'attempt-budget-exhausted',
    inFlight: reason === 'in-flight-hold' || reason === 'in-flight-pane',
    overnight: reason === 'overnight-audit-hold',
    ...(typeof entry.auditEligibleDepth === 'number'
      ? { auditEligibleDepth: entry.auditEligibleDepth }
      : {}),
  };
}

/** The retained held-demand roots of an entry snapshot, in snapshot order. */
export function heldRootEvidence(entries: readonly CoordinationEntry[]): HeldRootEvidence[] {
  return entries
    .filter((entry) => entry.instanceId.length > 0 && isHeldDemandEntry(entry))
    .map((entry) => ({
      root: entry.worklogRoot ?? entry.directory,
      heldReason: entry.heldReason as string,
      ...(typeof entry.windowSize === 'number' && Number.isFinite(entry.windowSize)
        ? { windowSize: entry.windowSize }
        : {}),
      ...(typeof entry.heldUntil === 'string' && entry.heldUntil.length > 0
        ? { heldUntil: entry.heldUntil }
        : {}),
    }));
}

/**
 * Fairness evidence distinguishing HELD DEMAND from NO DEMAND
 * (WL-0MXPE7FAE006263S AC2/AC3): when the snapshot contains retained
 * held-demand entries, report them (with their stable gate-hold reason) and
 * the full denominator count — admissible roots PLUS held roots. Returns `{}`
 * when no root is held so every pre-feature decision-entry shape stays
 * byte-identical.
 */
export function heldDemandFairnessFields(
  entries: readonly CoordinationEntry[],
): Pick<FairnessDecisionEvidence, 'candidateRootCount' | 'heldRoots' | 'heldReason'> {
  const heldRoots = heldRootEvidence(entries);
  if (heldRoots.length === 0) return {};
  return {
    candidateRootCount: eligibleOfferRoots(entries).length,
    heldRoots,
    heldReason: heldRoots[0].heldReason,
  };
}

/**
 * Per-root offer summary over an entry snapshot (WL-0MXSUUAVW0075ENX /
 * WL-0MXSUUC15006LB1J, verdict 3): one entry per known root, in snapshot order,
 * with the number of offers it advertised (0 for a retained held-demand root)
 * and its stable hold reason when present. Entries without a root identity are
 * skipped — a root is never fabricated.
 */
export function rootOfferSummary(
  entries: readonly CoordinationEntry[],
): RootOfferSummaryEntry[] {
  const byRoot = new Map<string, RootOfferSummaryEntry>();
  for (const entry of entries) {
    if (entry.instanceId.length === 0) continue;
    const root = entry.worklogRoot ?? entry.directory;
    if (typeof root !== 'string' || root.length === 0) continue;
    const held = isHeldDemandEntry(entry);
    const offerCount = entryOffers(entry).length;
    if (offerCount === 0 && !held) continue;
    const existing = byRoot.get(root);
    if (existing === undefined) {
      byRoot.set(root, {
        root,
        offerCount,
        ...(held ? { heldReason: entry.heldReason as string } : {}),
      });
    } else {
      existing.offerCount += offerCount;
      if (existing.heldReason === undefined && held) {
        existing.heldReason = entry.heldReason as string;
      }
    }
  }
  return [...byRoot.values()];
}

/**
 * Fairness evidence carrying the per-root offer summary: returns the field
 * only when the snapshot names at least one root, so an empty or rootless
 * snapshot leaves the decision row byte-compatible (`{}`).
 */
export function rootOfferSummaryFields(
  entries: readonly CoordinationEntry[],
): Pick<FairnessDecisionEvidence, 'rootOfferSummary'> {
  const summary = rootOfferSummary(entries);
  return summary.length === 0 ? {} : { rootOfferSummary: summary };
}

/**
 * The roots the OFFER path can select this tick: one per live instance entry
 * that still advertises at least one offer OR is a retained held-demand entry.
 * Held-demand roots are denominator members, not offers (their `offers` stay
 * empty), so they count in the fairness rotation without ever being
 * dispatched. Same filter the leader applies before its
 * fair-share selection call, so the orchestrator derives the identical
 * selection from its own snapshot.
 */
export function eligibleOfferRoots(entries: readonly CoordinationEntry[]): string[] {
  return entries
    .filter(
      (entry) =>
        entry.instanceId.length > 0 &&
        (entryOffers(entry).length > 0 || isHeldDemandEntry(entry)),
    )
    .map((entry) => entry.worklogRoot ?? entry.directory);
}

/**
 * The root the fair-share allocator puts first for this tick's offer list.
 * Pure read (never charges the cursor); replaces the least-recently-served
 * selection on the dispatch path (WL-0MXPE8EC90057W3N, parent R3).
 */
export function selectedRootForTick(
  coordinationDir: string,
  entries: readonly CoordinationEntry[],
): string | null {
  return selectFairShareRoot(coordinationDir, eligibleOfferRoots(entries));
}

/**
 * The consecutive-run bound (parent WL-0MWKE9VF800101V9 AC1): a root that has
 * already dispatched this many times in succession is deferred behind its
 * peers at ANY free-slot count (WL-0MXPE6KG6009F689 — the ceiling is never
 * disabled by the normal single-free-slot band). When no peer can take the
 * slot the ceiling root still runs and the decision carries the
 * {@link FAIRNESS_RUN_EXCEEDED_TOKEN} token.
 */
export const RUN_LENGTH_CEILING = 2;

/**
 * Decision token stamped on a dispatch that runs the ceiling root once more
 * (WL-0MXPE6KG6009F689, parent AC1/AC2): the root had already dispatched
 * {@link RUN_LENGTH_CEILING} times in succession and no admissible peer took
 * the slot, so the ceiling was exceeded EXPLICITLY rather than silently. It
 * rides the existing decision-row writer as the decision's reason token.
 */
export const FAIRNESS_RUN_EXCEEDED_TOKEN = 'fairness-run-exceeded';

/** A decision entry as the run-length scan needs to see it (defensive read). */
function dispatchRunOf(entry: CoordinationLogEntry): {
  root: string;
  length: number | null;
} | null {
  if (entry.kind !== 'decision') return null;
  const root = entry.dispatchingRoot;
  if (typeof root !== 'string' || root.length === 0) return null;
  const length =
    typeof entry.consecutiveRunLength === 'number' &&
    Number.isFinite(entry.consecutiveRunLength) &&
    entry.consecutiveRunLength > 0
      ? Math.trunc(entry.consecutiveRunLength)
      : null;
  return { root, length };
}

/**
 * The most recent consumed dispatch recorded in a decision-log history: its
 * dispatching root and the run length it recorded (or, for an older entry that
 * predates the field, the number of consecutive same-root entries visible in
 * the tail).
 *
 * Entries that are not dispatch decisions (`no-dispatch` refusals, check-ins,
 * prune records) are skipped — a no-dispatch tick neither extends nor breaks a
 * run of dispatches. Returns `null` when the history holds no dispatch.
 *
 * This is the FALLBACK source only (ledger absent/unreadable). Pure and total:
 * never throws, tolerant of malformed entries.
 */
export function previousDispatchRun(
  entries: readonly CoordinationLogEntry[],
): { root: string; length: number } | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const current = dispatchRunOf(entries[i]);
    if (current === null) continue;
    if (current.length !== null) {
      return { root: current.root, length: current.length };
    }
    // No recorded length (an entry written before the field existed): count
    // the consecutive same-root dispatch entries visible in the tail.
    let length = 0;
    for (let j = i; j >= 0; j -= 1) {
      const row = dispatchRunOf(entries[j]);
      if (row === null) continue;
      if (row.root !== current.root) break;
      length += 1;
    }
    return { root: current.root, length };
  }
  return null;
}

/**
 * The consecutive-run length to record for a dispatch to `root`, given the
 * decision-log history: one more than the previous dispatch's run when that
 * dispatch went to the same root, otherwise `1`.
 *
 * Used only by the fail-open fallback (ledger absent/unreadable). Pure and
 * total: a corrupt/absent history (or any parse failure by the caller) yields
 * the fail-open default `1`.
 */
export function nextConsecutiveRunLength(
  entries: readonly CoordinationLogEntry[],
  root: string,
): number {
  if (root.length === 0) return 1;
  const previous = previousDispatchRun(entries);
  if (previous === null || previous.root !== root) return 1;
  return previous.length + 1;
}

/**
 * Read the previous dispatch run, ledger first.
 *
 * The machine-scoped ledger is the ONE run-length accounting source; a
 * leadership hand-off between roots cannot reset a live run to `1` because
 * every leader on the host reads the same record. It is keyed on the same
 * `worklogRoot` identity as the round-robin cursor.
 *
 * **Fail-open fallback chain (WL-0MWT54AR8005LMKN AC4):** when the ledger is
 * missing/unreadable/corrupt (an upgrade or ledger-loss boundary), fall back to
 * the tail of `countingCwd`'s ROTATED decision log; when that holds no dispatch
 * either, resolve `null` — "no previous dispatch" — and ordering degrades to
 * today's behaviour. Never throws, never blocks, fails or delays a dispatch.
 */
export async function readPreviousDispatchRun(
  coordinationDir: string,
  countingCwd?: string,
): Promise<{ root: string; length: number } | null> {
  try {
    const fromLedger = readCurrentDispatchRun(coordinationDir);
    if (fromLedger !== null) return fromLedger;
  } catch {
    // fall through to the decision-log fallback
  }
  if (countingCwd === undefined || countingCwd.length === 0) return null;
  try {
    return previousDispatchRun(await readCoordinationLogAllEntries(countingCwd));
  } catch {
    return null; // fail-open: no history, no deferral
  }
}

/**
 * The run length a dispatched `root` should record, derived from the SAME
 * machine ledger the ordering bound reads.
 *
 * The charge (`advanceRoot`) has already advanced the ledger by the time the
 * orchestrator records the decision, so a present record names the dispatching
 * root and its value includes this dispatch. A present record naming a
 * DIFFERENT root means this dispatch starts a fresh run of `1` — also derived
 * from the ledger.
 *
 * Fail-open: when the ledger is absent/unreadable/corrupt, fall back to the
 * decision-log tail (then `1`), exactly like {@link readPreviousDispatchRun},
 * so the recorded metric and the bound agree on the same fail-open value.
 */
async function recordedRunLength(
  coordinationDir: string,
  countingCwd: string,
  root: string,
): Promise<number> {
  if (root.length === 0) return 1;
  try {
    const current = readCurrentDispatchRun(coordinationDir);
    if (current !== null) return current.root === root ? current.length : 1;
  } catch {
    // fall through to the decision-log fallback
  }
  try {
    return nextConsecutiveRunLength(await readCoordinationLogAllEntries(countingCwd), root);
  } catch {
    return 1; // fail-open: unknown history records the default run length
  }
}

/**
 * Stamp the `fairness-run-exceeded` token on a dispatch outcome when the root
 * that dispatched IS the ceiling root (WL-0MXPE6KG6009F689, parent AC1/AC2):
 * the run exceeded {@link RUN_LENGTH_CEILING} with no admissible peer taking
 * the slot, so the decision says so explicitly instead of silently breaching
 * the bound. Identity when the dispatching root is not the ceiling root or the
 * outcome did not dispatch.
 */
export function withRunExceeded<T extends { dispatched?: boolean; reason?: string }>(
  outcome: T,
  dispatchingRoot: string,
  ceilingRoot: string | null,
): T {
  return ceilingRoot !== null && dispatchingRoot === ceilingRoot && outcome.dispatched === true
    ? { ...outcome, reason: FAIRNESS_RUN_EXCEEDED_TOKEN }
    : outcome;
}

/**
 * Apply the run-length ceiling to candidate roots in rotation order and report
 * whether a ceiling root remains in the order.
 *
 * When `previousRun` shows the same root dispatched at least
 * {@link RUN_LENGTH_CEILING} times in succession and `surplusCapacity` is true,
 * that root is moved to the END of the order: peers are tried first, so the
 * next genuinely admissible peer dispatches instead. A root whose peers are all
 * held still falls through to this root — the bound only bites while a peer has
 * an admissible offer, exactly as parent AC1 states — and `ceilingRoot` names
 * it so the decision can carry the `fairness-run-exceeded` token. A
 * single-candidate set is NOT skipped (WL-0MXPE6KG6009F689): the order is
 * unchanged and `ceilingRoot` still names the root at the ceiling.
 *
 * Pure and total: no I/O, never throws; any condition failing means the order is
 * returned unchanged (fail-open — today's behaviour).
 */
export function applyRunLengthCeiling(
  orderedRoots: readonly string[],
  previousRun: { root: string; length: number } | null,
  surplusCapacity: boolean,
): { ordered: string[]; ceilingRoot: string | null } {
  const ordered = [...orderedRoots];
  if (!surplusCapacity || previousRun === null) return { ordered, ceilingRoot: null };
  if (previousRun.length < RUN_LENGTH_CEILING) return { ordered, ceilingRoot: null };
  const index = ordered.indexOf(previousRun.root);
  if (index < 0) return { ordered, ceilingRoot: null };
  const [deferred] = ordered.splice(index, 1);
  ordered.push(deferred);
  return { ordered, ceilingRoot: previousRun.root };
}

/**
 * Defer a run-length ceiling root behind its peers (parent AC1).
 *
 * Thin wrapper over {@link applyRunLengthCeiling}: the reordered roots only.
 * `orderedRoots` is fresh — the input is never mutated. Pure and total.
 */
export function deferRunLengthCeilingRoot(
  orderedRoots: readonly string[],
  previousRun: { root: string; length: number } | null,
  surplusCapacity: boolean,
): string[] {
  return applyRunLengthCeiling(orderedRoots, previousRun, surplusCapacity).ordered;
}

/**
 * Order the leader's ENTIRE entry list for dispatch (WL-0MWKY1839000JM5O) and
 * report the root at/over the run-length ceiling, if any.
 *
 * The whole admissible candidate set is rotated, not just the tick's first
 * choice: entries follow the fair-share allocator (highest accrued credit /
 * lowest served count in the sliding window first, then least-recently-served,
 * ties alphabetical), so a
 * selected-but-fully-held root no longer leaves fall-through in raw
 * coordination-file order. The parent AC1 run-length bound then defers a root
 * that already dispatched twice in succession behind its peers at ANY
 * free-slot count, including the normal single-slot band (WL-0MXPE6KG6009F689),
 * using the machine run ledger (this module's SINGLE run-length source, with
 * the decision-log tail as its fail-open fallback). The ledger is read for
 * EVERY candidate cardinality, including one, and `ceilingRoot` names the root
 * at/over the ceiling so the leader can stamp the `fairness-run-exceeded` token
 * when no peer takes the slot. Stable: entries of one root keep file order, and
 * entries with no candidate root stay last.
 *
 * Pure read of the cursor and the ledger; the ledger/fallback reads are
 * fail-open. Never mutates `entries` and never throws.
 */
export async function orderCoordinationEntriesForDispatchWithCeiling(
  entries: readonly CoordinationEntry[],
  opts: {
    coordinationDir: string;
    countingCwd: string;
    surplusCapacity?: boolean;
    /**
     * Registered-root registry merged into the fair-share universe (R5 /
     * AC6, WL-0MXPE8EC90057W3N): they participate in ordering/credit
     * accounting without inventing offer entries. Best-effort merge — the
     * offers-win rung precedence is unchanged (existing sweep contract).
     */
    registeredRoots?: readonly string[];
  },
): Promise<{ entries: CoordinationEntry[]; ceilingRoot: string | null }> {
  const roots = orderRootsFairShare(opts.coordinationDir, [
    ...eligibleOfferRoots(entries),
    ...(opts.registeredRoots ?? []).map((root) => root.trim()).filter((root) => root.length > 0),
  ]);
  const previousRun =
    roots.length > 0
      ? await readPreviousDispatchRun(opts.coordinationDir, opts.countingCwd)
      : null;
  const { ordered: orderedRoots, ceilingRoot } = applyRunLengthCeiling(
    roots,
    previousRun,
    opts.surplusCapacity ?? true,
  );
  const rank = new Map(orderedRoots.map((root, index) => [root, index]));
  if (rank.size === 0) return { entries: [...entries], ceilingRoot: null };
  const rankOf = (entry: CoordinationEntry): number =>
    rank.get(entry.worklogRoot ?? entry.directory) ?? Number.MAX_SAFE_INTEGER;
  return {
    entries: [...entries].sort((a, b) => rankOf(a) - rankOf(b)),
    ceilingRoot,
  };
}

/**
 * Order the leader's ENTIRE entry list for dispatch, returning only the
 * entries (the pre-WL-0MXPE6KG6009F689 shape).
 */
export async function orderCoordinationEntriesForDispatch(
  entries: readonly CoordinationEntry[],
  opts: { coordinationDir: string; countingCwd: string; surplusCapacity?: boolean },
): Promise<CoordinationEntry[]> {
  return (await orderCoordinationEntriesForDispatchWithCeiling(entries, opts)).entries;
}

/**
 * Compose the fairness evidence for one dispatch decision.
 *
 *  - `no-dispatch`: only `selectedRoot` (the sweep's own selection when it
 *    supplied one, else the offer-path selection). `dispatchingRoot` is absent
 *    rather than fabricated.
 *  - `dispatched`: `selectedRoot` plus the root that actually dispatched and
 *    its run length, READ from the machine-scoped run ledger the round-robin
 *    charge already advanced (never written here), so the log and the ledger
 *    name the same value.
 *
 * The charge (`advanceRoot`) is the SINGLE ledger write site — it runs on every
 * consumed outcome (`dispatched`, `spawn-failed`, `marker-write-failed`) inside
 * the existing coordination-lock critical section, so there is no second lock
 * acquisition and no write from this composer (WL-0MWT54AR8005LMKN).
 *
 * `tickSelectedRoot` may be `null` when the offer list selected nothing (for
 * example an own-backlog dispatch); a successful dispatch then names its own
 * dispatching root as the selection rather than recording a misleading null.
 */
export async function dispatchDecisionFairness(input: {
  coordinationDir: string;
  countingCwd: string;
  tickSelectedRoot: string | null;
  selectedRootOverride?: string | null;
  dispatchingRoot?: string;
  dispatched: boolean;
  /** The tick's coordination-entry snapshot, for held-demand evidence. */
  entries?: readonly CoordinationEntry[];
}): Promise<FairnessDecisionEvidence> {
  const {
    coordinationDir,
    countingCwd,
    tickSelectedRoot,
    selectedRootOverride,
    dispatchingRoot,
    dispatched,
  } = input;
  const heldEvidence =
    input.entries !== undefined ? heldDemandFairnessFields(input.entries) : {};
  if (!dispatched || dispatchingRoot === undefined) {
    return { selectedRoot: selectedRootOverride ?? tickSelectedRoot, ...heldEvidence };
  }
  return {
    // Parent AC5 / R3 (WL-0MXPE8EC90057W3N): a successful dispatch records the
    // root that actually proved ADMISSIBLE and served (never a permanently
    // held oldest root); an explicit sweep override still wins.
    selectedRoot: selectedRootOverride ?? dispatchingRoot ?? tickSelectedRoot,
    dispatchingRoot,
    consecutiveRunLength: await recordedRunLength(coordinationDir, countingCwd, dispatchingRoot),
    ...heldEvidence,
  };
}

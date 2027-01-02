/**
 * packages/herdr/src/host-dispatch-budget.counting.ts — the ONE in-flight
 * counting rule for the implement tier (WL-0MWFJDD8R005F5BV, parent
 * WL-0MWFJD1RV008FCCR).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS MODULE EXISTS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * Both operator-facing surfaces derived "how many dispatches are in flight"
 * from the ledger ALONE (`readHostBudgetStatus` for the worklist header,
 * `admitHostDispatch` / `prepareInteractiveAgentDispatch` for the cap
 * decision). A live implement pane whose ledger entry was never written — or
 * was lost — was invisible to both: on 2026-11-13 that hid 6 of 10 running
 * dispatches and let the host run 10 implements against `maxImplement: 6`
 * without a single `host-budget-implement` refusal.
 *
 * The ledger is a side-effect ledger (best-effort reserve/confirm/release), so
 * it can never be the sole source of truth for "what is running". The pane
 * list already carries the evidence: every dispatcher pane label ends in
 * ` - <work-item-id>`.
 *
 * ## The rule
 *
 *     live = (entries the ledger counts for the tier)
 *          + (live dispatcher panes of that tier that NO entry accounts for)
 *
 *  - The ledger half is the existing pure reduction (`reduceLedgerCounts`), so
 *    dead-but-present entries stay excluded and a stale-but-live implement
 *    entry still counts (WL-0MW9VQ08W000SN63).
 *  - The pane half is a live pane whose label decodes to this tier and whose
 *    `(tier, itemId)` no retained entry names — counted ONCE, so a pane that
 *    owns an entry is never double counted.
 *  - An UNKNOWN pane read (`livePanes: undefined`) contributes NOTHING: the
 *    figure falls back to the freshness rule and never invents panes or a
 *    zero (WL-0MW9VQX5T001GCUP).
 *
 * Every consumer calls one of the two exports here — the pure
 * {@link countLiveWork} (the display surfaces, which must not write) or the
 * fs-backed {@link readHostBudgetLiveWork} (admission and the interactive
 * gate, which also reap) — so the header and the cap decision cannot drift.
 */

import {
  livePaneIdSet,
  reduceAuditDisplayCounts,
  reduceFreshCounts,
  reduceLedgerCounts,
  reap,
  readBudget,
  HOST_BUDGET_STALE_WINDOW_MS,
  type HostBudgetCounts,
  type HostBudgetEntry,
  type HostBudgetFailure,
  type HostBudgetKind,
  type HostBudgetLivePane,
  type HostBudgetOptions,
} from './host-dispatch-budget.js';
import { decodeBudgetPaneLabel } from './host-dispatch-budget.repair.js';
import {
  excludeRemoteWork,
  observeRemoteSessions,
  type HostBudgetRemoteState,
} from './host-dispatch-budget.remote.js';

/** The union figure for one tier, with the evidence behind it. */
export interface HostBudgetLiveWork {
  kind: HostBudgetKind;
  /** The ledger's own count for the tier (unchanged semantics). */
  reserved: number;
  /**
   * Pane ids of live dispatcher panes of this tier that NO entry accounts for.
   * Surface-only detail (the budget dialog); never a gate.
   */
  unreservedPaneIds: string[];
  /** The ONE figure both the header and admission use: `reserved + unreserved`. */
  live: number;
  /** Per-tier ledger counts (unchanged semantics, both tiers). */
  counts: HostBudgetCounts;
  /** Entries the rule excluded as dead (reaped on the fs-backed read). */
  reaped: number;
}

/** Result of the fs-backed read. */
export type HostBudgetLiveWorkResult = ({ ok: true } & HostBudgetLiveWork) | HostBudgetFailure;

/**
 * The union counting rule (pure, non-mutating).
 *
 * `livePanes` of `undefined` means pane liveness is UNKNOWN: the pane half
 * contributes nothing and the figure is the freshness-rule ledger count, so a
 * failed herdr read can neither invent work nor report a false zero.
 */
export function countLiveWork(
  entries: readonly HostBudgetEntry[],
  livePanes: readonly HostBudgetLivePane[] | undefined,
  kind: HostBudgetKind,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
  remote?: HostBudgetRemoteState,
): HostBudgetLiveWork {
  // Remote-model sessions do not consume local capacity
  // (WL-0MY7IEXX50099YJB): scope BOTH the ledger and pane halves so a remote
  // dispatch is excluded exactly once (its pane can never re-appear as an
  // unreserved pane).
  const scoped = excludeRemoteWork(entries, livePanes, remote);
  const scopedEntries = scoped.entries;
  const scopedPanes = scoped.livePanes;
  const livePaneIds = scopedPanes === undefined ? undefined : livePaneIdSet(scopedPanes);
  const reduction = reduceLedgerCounts(scopedEntries, livePaneIds, now, staleWindowMs);
  const reserved = reduction.counts[kind];

  const unreservedPaneIds: string[] = [];
  if (scopedPanes !== undefined) {
    // Retained entries are the post-sweep set: a reaped (dead, pane-less)
    // entry cannot "own" a live pane, and a stale-but-live implement entry is
    // retained precisely because its pane is alive.
    const owned = new Set<string>();
    for (const entry of reduction.retained) {
      if (entry.kind !== kind) continue;
      owned.add(entry.itemId);
      if (entry.paneId !== undefined) owned.add(`pane:${entry.paneId}`);
    }
    const seen = new Set<string>();
    for (const pane of scopedPanes) {
      if (typeof pane.paneId !== 'string' || pane.paneId === '') continue;
      const decoded = decodeBudgetPaneLabel(pane.title);
      if (decoded.kind !== kind) continue;
      // No work-item id ⇒ the pane cannot be attributed to an entry NOR
      // attributed as a distinct unreserved dispatch; skip it rather than
      // counting an unattributable pane twice.
      if (decoded.itemId === null) continue;
      if (owned.has(decoded.itemId) || owned.has(`pane:${pane.paneId}`)) continue;
      if (seen.has(decoded.itemId)) continue;
      seen.add(decoded.itemId);
      unreservedPaneIds.push(pane.paneId);
    }
  }

  // Reap evidence is computed over the FULL ledger/liveness rule so a
  // remote-marked stale dead entry is still cleaned up on read (reaping never
  // deletes a marked live entry — it is live, so it is retained).
  const reapEvidence =
    remote !== undefined && remote.marks.length > 0
      ? reduceLedgerCounts(
          entries,
          livePanes === undefined ? undefined : livePaneIdSet(livePanes),
          now,
          staleWindowMs,
        ).reaped.length
      : reduction.reaped.length;
  return {
    kind,
    reserved,
    unreservedPaneIds,
    live: reserved + unreservedPaneIds.length,
    counts: reduction.counts,
    reaped: reapEvidence,
  };
}

/**
 * The audit tier's pane-aware DISPLAY count \u2014 entry half PLUS live-audit-pane
 * union (WL-0MX7YDJUT006W9YI).
 *
 * The entry half is {@link reduceAuditDisplayCounts}: fresh audit entries whose
 * pane is live (a confirmed entry whose pane is gone is a dead audit and must
 * not render as in flight), with `undefined` panes falling back to the
 * freshness rule.
 *
 * The pane half is the SAME union shape the implement tier uses: a live
 * audit-labelled pane that NO retained entry accounts for counts once. It is
 * what keeps the header honest when a running audit's ledger entry was
 * wrongly swept (the `done`-transient bug this item fixes) — the audit is
 * still in flight even though its local ledger row is gone. A finished
 * (marker/`exited`) pane is already excluded from `livePanes` by
 * `liveBudgetPanesFromRecords`, so it never re-appears here. `undefined` panes
 * contribute nothing (UNKNOWN never invents work).
 *
 * Read-only: unlike {@link readHostBudgetLiveWork} it never reaps or rewrites
 * the ledger (the header render and the interactive gate must not mutate
 * machine state).
 */
export function countAuditDisplayWork(
  entries: readonly HostBudgetEntry[],
  livePanes: readonly HostBudgetLivePane[] | undefined,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
  remote?: HostBudgetRemoteState,
): number {
  const scoped = excludeRemoteWork(entries, livePanes, remote);
  const scopedEntries = scoped.entries;
  const scopedPanes = scoped.livePanes;
  if (scopedPanes === undefined) {
    return reduceFreshCounts(scopedEntries, now, staleWindowMs).counts.audit;
  }
  const livePaneIds = livePaneIdSet(scopedPanes);
  const reduction = reduceAuditDisplayCounts(scopedEntries, livePaneIds, now, staleWindowMs);
  let live = reduction.counts.audit;

  const owned = new Set<string>();
  for (const entry of reduction.retained) {
    if (entry.kind !== 'audit') continue;
    owned.add(entry.itemId);
    if (entry.paneId !== undefined) owned.add(`pane:${entry.paneId}`);
  }
  const seen = new Set<string>();
  for (const pane of scopedPanes) {
    if (typeof pane.paneId !== 'string' || pane.paneId === '') continue;
    const decoded = decodeBudgetPaneLabel(pane.title);
    if (decoded.kind !== 'audit') continue;
    if (decoded.itemId === null) continue;
    if (owned.has(decoded.itemId) || owned.has(`pane:${pane.paneId}`)) continue;
    if (seen.has(decoded.itemId)) continue;
    seen.add(decoded.itemId);
    live += 1;
  }
  return live;
}

/**
 * Read the ledger and return the union figure for one tier.
 *
 * Mirrors `liveCount`'s side effects exactly — a stale, pane-less entry is
 * reaped best-effort on read so a crashed leader cannot wedge the host, and
 * NOTHING is reaped on an unknown pane read — while counting by the shared
 * union rule above. The returned figure already excludes the reaped entries
 * (the reduction excludes them before the write), so lock contention only
 * defers the cleanup.
 */
export function readHostBudgetLiveWork(
  kind: HostBudgetKind,
  livePanes: readonly HostBudgetLivePane[] | undefined,
  opts: HostBudgetOptions = {},
): HostBudgetLiveWorkResult {
  const read = readBudget(opts);
  if (!read.ok) return read;
  const now = opts.now ?? Date.now();
  const windowMs = opts.staleWindowMs ?? HOST_BUDGET_STALE_WINDOW_MS;
  // Observe which live sessions are CURRENTLY remote from the route log
  // (WL-0MY7IEXX50099YJB) before counting; the route log is re-read every time
  // and fail-open: an unreadable log or marker leaves the session counted.
  const remote = observeRemoteSessions({
    dir: opts.dir,
    ...(opts.root !== undefined ? { root: opts.root } : {}),
    entries: read.ledger.entries,
    livePanes,
    now,
  });
  const work = countLiveWork(read.ledger.entries, livePanes, kind, now, windowMs, remote);
  if (work.reaped > 0) {
    // Best-effort cleanup of exactly the entries the rule already excluded; the
    // count is unaffected, so a failure (lock contention) only defers it.
    reap(livePanes, { ...opts, now, staleWindowMs: windowMs });
  }
  return { ok: true, ...work };
}

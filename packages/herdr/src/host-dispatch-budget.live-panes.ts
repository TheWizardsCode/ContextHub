/**
 * packages/herdr/src/host-dispatch-budget.live-panes.ts — the LIVE-pane
 * projection the dispatch budget counts against (WL-0MWJVY6NR001E0FS).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS MODULE EXISTS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * The machine-wide pane read (`getRunningDowntimePanes` →
 * `RunningPanesResult.records`) deliberately carries the FULL parsed pane set:
 * the in-flight guard and the pane-close paths need the label suffix of every
 * pane, whether or not its agent is still alive. The dispatch-budget counting
 * rule (`host-dispatch-budget.counting.ts`) is a different question: it asks
 * "how much work is in flight?", and a pane whose agent session has ENDED is
 * not in flight.
 *
 * The budget surfaces used to feed every record straight into the union count,
 * so a finished session whose pane stayed OPEN — an `implement` pane is never
 * auto-closed, and a terminal `audit` pane is caught by the dead-agent guard —
 * kept its tier slot occupied for the whole 2 h staleness window even after
 * the reaper had released its ledger entry. The pane half of the union rule
 * still counted it, so the header and admission stayed at the cap while idle,
 * finished panes sat open.
 *
 * The union rule's own vocabulary is already "LIVE dispatcher panes", so this
 * module makes the feed say what the rule means: a pane whose herdr agent
 * status is TERMINAL (`done`/`exited` — the shared
 * {@link isTerminalAgentStatus} vocabulary), or whose session is FINISHED by
 * the authoritative `</end_session>` marker, has ended its session and is
 * excluded (WL-0MX7YDJUT006W9YI).
 *
 * Terminal status alone is not enough: a finished `implement` session that
 * settles to herdr `idle` (pi alive at the prompt) is still open and still
 * listed, so the union rule would re-add it as an unreserved pane and the tier
 * would stay at its cap. The caller therefore passes the `finishedPaneIds`
 * set (computed from the same records by `finishedSessionPaneIds`) so the
 * marker-finished pane is excluded from the count too. Every other status —
 * `working`, `idle`, an empty/unknown value, or a record with no status at
 * all — stays counted unless it is marker-finished (fail-open: a herdr quirk
 * can never over-admit).
 */

import { livePaneIdSet, type HostBudgetLivePane } from './host-dispatch-budget.js';
import { isTerminalAgentStatus, type HerdrPaneRecord } from './pane-discovery.js';
import { sessionIdFromSessionPath } from './downtime-worker.route-outcome.js';

/**
 * Project the full pane-record set onto the budget's LIVE-pane list.
 *
 * A record is INCLUDED only when it is genuinely in-flight work:
 *
 *  - its agent status is NOT terminal ({@link isTerminalAgentStatus}); and
 *  - its pane id is NOT in the optional `finishedPaneIds` set (a session whose
 *    final assistant message carries the `</end_session>` marker line — as its
 *    last content or immediately before the documented closing summary line —
 *    computed by `finishedSessionPaneIds` from the SAME records). The marker is the
 *    authoritative "session ended" contract: a finished `implement` pane that
 *    settles to herdr status `idle`/`working` (pi alive at the prompt) would
 *    otherwise still count against its tier even after its ledger entry was
 *    released (WL-0MX7YDJUT006W9YI). Terminal status remains a fail-open
 *    secondary signal, so a caller that omits `finishedPaneIds` keeps the
 *    pre-existing behaviour.
 *
 * The `label` is forwarded as the pane `title` so the ledger's repair/adoption
 * path can still decode the `(kind, itemId)` suffix.
 *
 * Pure and order-preserving; safe to call on every admission/display read.
 */
export function liveBudgetPanesFromRecords(
  records: readonly HerdrPaneRecord[],
  finishedPaneIds?: ReadonlySet<string>,
): HostBudgetLivePane[] {
  const panes: HostBudgetLivePane[] = [];
  for (const record of records) {
    if (isTerminalAgentStatus(record.agentStatus)) continue;
    if (finishedPaneIds !== undefined && finishedPaneIds.has(record.paneId)) continue;
    panes.push({
      paneId: record.paneId,
      ...(typeof record.label === 'string' ? { title: record.label } : {}),
      // Session id (WL-0MWTAD9NV000IVK5): a session-only model-cooldown entry
      // has no paneId, so the relief predicate needs this to match its pane.
      // It is also the route-log key for the remote-session exclusion
      // (WL-0MY7IEXX50099YJB).
      ...(typeof record.agentSession?.value === 'string'
        ? sessionIdOption(sessionIdFromSessionPath(record.agentSession.value))
        : {}),
      // Pane cwd locates the route log (`<root>/.worklog/local-route.log`) for
      // the remote-session exclusion (WL-0MY7IEXX50099YJB).
      ...(typeof record.cwd === 'string' && record.cwd !== ''
        ? { root: record.cwd }
        : {}),
    });
  }
  return panes;
}

/**
 * Project a raw pane-record read onto the budget's LIVE pane-id set — the
 * join key the per-project offer-spreading rule uses against the ledger
 * (WL-0MXBZ1O7K001WI0X AC5).
 *
 * Exactly {@link liveBudgetPanesFromRecords} reduced to ids, so the "live"
 * definition (non-terminal agent status, marker-finished panes excluded) can
 * never drift between the budget counters and the offer gate. Pure and
 * order-preserving; it never performs a pane read itself.
 */
export function liveBudgetPaneIdsFromRecords(
  records: readonly HerdrPaneRecord[],
  finishedPaneIds?: ReadonlySet<string>,
): ReadonlySet<string> {
  return livePaneIdSet(liveBudgetPanesFromRecords(records, finishedPaneIds));
}

/** Shape a known session id into the optional-field spread. */
function sessionIdOption(sessionId: string | undefined): { sessionId?: string } {
  return sessionId !== undefined ? { sessionId } : {};
}

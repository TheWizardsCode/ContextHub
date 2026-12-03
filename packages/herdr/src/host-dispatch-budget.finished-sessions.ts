/**
 * packages/herdr/src/host-dispatch-budget.finished-sessions.ts — detect panes
 * whose Pi session is FINISHED while the pane is still OPEN, so the tick
 * reconcile pass can free their dispatch-budget slot (WL-0MX7TX1VN003O3OM,
 * follow-up to WL-0MWJVY6NR001E0FS).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS MODULE EXISTS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * `WL-0MWJVY6NR001E0FS` shipped a finished-session release, but its only
 * caller is the pane-close reaper — which the worker runs ONLY when
 * `paneClose.enabled` is true. An operator who keeps `paneCloseEnabled: false`
 * (no auto-close) therefore also disabled the *budget* release: the ledger
 * accumulated entries for finished sessions and the tier stayed at its cap
 * while finished panes sat open.
 *
 * The intended safety net (`host-dispatch-budget.live-panes.ts`) only drops
 * panes whose herdr status is terminal `done`/`exited`. A finished `implement`
 * or `audit` pane whose pi process ended typically reports `unknown`/`idle`
 * (a shell prompt), so it is still counted; the reconcile sweep only removes
 * an entry once the pane disappears from `herdr pane list` entirely.
 *
 * This module supplies the missing signal to the tick reconcile pass: which
 * live dispatch panes have an authoritatively FINISHED session. The pass then
 * releases those entries — independent of `paneCloseEnabled`, and for BOTH the
 * implement and audit tiers (the release keys off the ledger entry's own
 * `kind`). It is purely a *budget* signal: a finished pane is never closed.
 *
 * The "finished" definition is the ONE already used by the pane-close
 * classifier ({@link isSessionFinished}): the session file's final assistant
 * message ends with the `</end_session>` marker, OR the herdr agent status is
 * terminal (`done`/`exited`). A still-working session (`working` and no
 * marker), an unknown/blank status with no marker, or an unreadable session
 * file are NOT finished — fail-open, so a live session never loses its slot.
 */

import { isSessionFinished } from './pane-close.js';
import { isTerminalAgentStatus, type HerdrPaneRecord } from './pane-discovery.js';
import { decodeBudgetPaneLabel } from './host-dispatch-budget.repair.js';

/**
 * Reads the final assistant text from a pi session log path. Injected so the
 * detector is unit-testable without real files; the worker wires the real
 * `readFinalAssistantEntries` + `extractFinalAssistantText` composition.
 *
 * Called only for a pane that carries a budget label and a non-terminal
 * status; a throw is swallowed (treated as "no text" → not finished).
 */
export type FinalAssistantTextReader = (sessionPath: string) => string;

/**
 * Pane ids (from `records`) whose Pi session is authoritatively FINISHED.
 *
 * A record is considered only when its label decodes to a budget pane (a
 * `Downtime`/`Manually triggered` dispatch) with a work-item id — an unrelated
 * panel pane (the worklist TUI, an idle shell) can never own a ledger entry,
 * so it is skipped without a session-file read. Among those:
 *
 *  - a terminal agent status (`done`/`exited`) ⇒ finished (no file read);
 *  - otherwise the session's final assistant text is read and the marker
 *    decides; an absent/empty/unreadable session path ⇒ NOT finished.
 *
 * Order-preserving and side-effect-free apart from the injected reader.
 */
export function finishedSessionPaneIds(
  records: readonly HerdrPaneRecord[],
  readFinalText: FinalAssistantTextReader,
): Set<string> {
  const finished = new Set<string>();
  for (const record of records) {
    const paneId = record.paneId;
    if (typeof paneId !== 'string' || paneId === '') continue;
    const decoded = decodeBudgetPaneLabel(record.label);
    if (decoded.kind === null || decoded.itemId === null) continue;

    if (isTerminalAgentStatus(record.agentStatus)) {
      finished.add(paneId);
      continue;
    }
    const sessionPath = record.agentSession?.value;
    if (typeof sessionPath !== 'string' || sessionPath === '') continue;

    let lastAssistantText = '';
    try {
      lastAssistantText = readFinalText(sessionPath);
    } catch {
      lastAssistantText = ''; // fail-open: an unreadable file is NOT finished
    }
    if (isSessionFinished({ lastAssistantText, agentStatus: record.agentStatus })) {
      finished.add(paneId);
    }
  }
  return finished;
}

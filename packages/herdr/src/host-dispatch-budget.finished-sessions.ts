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
 * The "finished" definition is the `</end_session>` marker (the authoritative
 * end-of-session contract the skills emit) in its accepted placement — a line
 * in the final assistant message, either as its last content or immediately
 * followed by the documented closing `<work-item-id>: <one-line summary>`
 * line (`hasEndSessionMarker`; partner contract `SA-0MXP880D20051J6J`) — OR
 * an `exited` herdr status (the process is genuinely gone). `done` is deliberately NOT finished: herdr
 * documents it as "ready for input" (a completed turn; the session may
 * continue) and a freshly-spawned dispatch pane transiently reports `done`
 * before pi registers `working`, so treating it as finished wrongly freed a
 * just-confirmed entry and dropped a running audit to `0/1`
 * (WL-0MX7YDJUT006W9YI). A still-working session (`working`/`idle`/`unknown`
 * and no marker), or an unreadable session file, are NOT finished — fail-open,
 * so a live session never loses its slot.
 */

import { extractFinalAssistantText, hasEndSessionMarker } from './pane-close.js';
import type { HerdrPaneRecord } from './pane-discovery.js';
import { readFinalAssistantEntries } from './pane-close-herdr.js';
import { decodeBudgetPaneLabel } from './host-dispatch-budget.repair.js';

/**
 * Reads the final assistant text from a pi session log path. Injected so the
 * detector is unit-testable without real files; the worker wires the real
 * `readFinalAssistantEntries` + `extractFinalAssistantText` composition.
 *
 * Called only for a pane that carries a budget label with a session path; a
 * throw is swallowed (treated as "no text" → not finished).
 */
export type FinalAssistantTextReader = (sessionPath: string) => string;

/**
 * The production session-file reader: the bounded tail of the pi session log,
 * reduced to the final assistant message text. Fail-open — `readFinalAssistantEntries`
 * already returns `[]` on an unreadable file, so an absent/missing session
 * reads as "no text" (NOT finished).
 *
 * Exported so the count path (`hostBudgetLivePanes`) and the tick reconcile
 * pass share ONE reader, and therefore ONE definition of "finished".
 */
export const defaultFinalAssistantTextReader: FinalAssistantTextReader = (sessionPath) =>
  extractFinalAssistantText(readFinalAssistantEntries(sessionPath));

/**
 * Pane ids (from `records`) whose Pi session is authoritatively FINISHED.
 *
 * A record is considered only when its label decodes to a budget pane (a
 * `Downtime`/`Manually triggered` dispatch) with a work-item id — an unrelated
 * panel pane (the worklist TUI, an idle shell) can never own a ledger entry,
 * so it is skipped without a session-file read. Among those, "finished" is:
 *
 *  - the session's final assistant text carries the `</end_session>` marker
 *    line (the authoritative end-of-session contract the skills emit), either
 *    as its last content or immediately followed by the documented closing
 *    `<work-item-id>: <one-line summary>` line; OR
 *  - the herdr agent status is **`exited`** — the process is genuinely gone.
 *
 * `done` is deliberately NOT treated as finished: herdr documents `done` as
 * "the agent is ready for input" (a completed *turn*, the session may
 * continue), and a freshly-spawned dispatch pane transiently reports `done`
 * before pi registers `working`. Treating it as finished released a
 * just-confirmed entry and dropped the running audit to `0/1`
 * (WL-0MX7YDJUT006W9YI). `working`/`idle`/`unknown`/blank are likewise not
 * finished. An absent/empty/unreadable session path with no `exited` status is
 * NOT finished (fail-open, so a live session never loses its slot).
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

    // `exited` is the process-is-gone terminal state; `done` is NOT (see above).
    if ((record.agentStatus ?? '').toLowerCase() === 'exited') {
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
    if (hasEndSessionMarker(lastAssistantText)) {
      finished.add(paneId);
    }
  }
  return finished;
}

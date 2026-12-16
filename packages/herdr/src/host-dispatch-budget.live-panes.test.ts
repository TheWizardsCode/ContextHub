/**
 * packages/herdr/src/host-dispatch-budget.live-panes.test.ts — a FINISHED
 * session must not hold its dispatch-budget slot (WL-0MWJVY6NR001E0FS).
 *
 * The project never auto-closes an `implement` pane (and a terminal `audit`
 * pane is caught by the dead-agent guard), so a finished session's pane stays
 * OPEN. The union counting rule adds a live dispatcher pane that no entry
 * accounts for, and the budget surfaces used to feed every parsed pane record
 * — terminal agents included — into that projection. A finished, deliberately
 * open pane therefore kept its tier slot occupied for the whole 2 h staleness
 * window even after the reaper had released its ledger entry: the producer saw
 * `5/5` budget used with two completed panes sitting open.
 *
 * `liveBudgetPanesFromRecords` projects the FULL pane-record set onto the LIVE
 * subset (the shared `isPaneAgentLive` definition) so a session whose agent has
 * ended (`done`/`exited`) stops counting immediately — the reaper's release
 * removes the ledger entry, and this projection removes the pane half. These
 * tests pin both halves and the end-to-end admission/header consequence.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { admitHostDispatch } from './host-dispatch-budget.admission.js';
import { countAuditDisplayWork, countLiveWork, readHostBudgetLiveWork } from './host-dispatch-budget.counting.js';
import { HOST_BUDGET_CONFIG_FILE } from './host-dispatch-budget.js';
import { readHostBudgetStatus } from './host-budget-status.js';
import {
  liveBudgetPaneIdsFromRecords,
  liveBudgetPanesFromRecords,
} from './host-dispatch-budget.live-panes.js';
import { finishedSessionPaneIds } from './host-dispatch-budget.finished-sessions.js';
import type { HerdrPaneRecord } from './pane-discovery.js';
import {
  makeBudgetEntry,
  withMachineDir,
  writeBudgetLedger,
} from './host-dispatch-budget.fixtures.js';

const NOW = Date.parse('2026-11-22T23:30:00.000Z');

const implementLabel = (itemId: string) => `Downtime triggered implement Do it - ${itemId}`;
const auditLabel = (itemId: string) => `Downtime triggered audit Audit it - ${itemId}`;

/** One `herdr pane list` record as the discovery parse reports it. */
function record(overrides: Partial<HerdrPaneRecord> & { paneId: string }): HerdrPaneRecord {
  return { agent: 'pi', agentStatus: 'working', ...overrides };
}

function writeCaps(dir: string, caps: { maxImplement?: number; maxAudit?: number }): void {
  writeFileSync(join(dir, HOST_BUDGET_CONFIG_FILE), JSON.stringify(caps, null, 2), 'utf8');
}

// ── The projection ────────────────────────────────────────────────────

describe('liveBudgetPanesFromRecords — only LIVE agents are in-flight work', () => {
  it('keeps working/idle/blank-status agents and forwards the label as the title', () => {
    const panes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:work', agentStatus: 'working', label: implementLabel('WL-1') }),
      record({ paneId: 'p:idle', agentStatus: 'idle', label: implementLabel('WL-2') }),
      record({ paneId: 'p:blank', agentStatus: undefined, label: implementLabel('WL-3') }),
    ]);

    expect(panes).toEqual([
      { paneId: 'p:work', title: implementLabel('WL-1') },
      { paneId: 'p:idle', title: implementLabel('WL-2') },
      { paneId: 'p:blank', title: implementLabel('WL-3') },
    ]);
  });

  it.each(['done', 'exited', 'DONE', 'Exited'])(
    'drops a pane whose agent status is terminal (%s)',
    (agentStatus) => {
      const panes = liveBudgetPanesFromRecords([
        record({ paneId: 'p:done', agentStatus, label: implementLabel('WL-1') }),
        record({ paneId: 'p:live', agentStatus: 'working', label: implementLabel('WL-2') }),
      ]);

      expect(panes.map((p) => p.paneId)).toEqual(['p:live']);
    },
  );

  it('keeps a record with no status (fail-open — never over-admit on a quirk)', () => {
    const panes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:none', agentStatus: undefined }),
    ]);

    expect(panes.map((p) => p.paneId)).toEqual(['p:none']);
  });
});

// ── The union counting rule over the projection ────────────────────────

describe('countLiveWork — a finished, open pane releases its slot (AC1)', () => {
  it('does NOT count a fresh entry whose confirmed pane has finished (done)', () => {
    const entries = [makeBudgetEntry({ itemId: 'WL-DONE', paneId: 'p:done' })];
    const panes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:done', agentStatus: 'done', label: implementLabel('WL-DONE') }),
    ]);

    const work = countLiveWork(entries, panes, 'implement', NOW);

    // Neither the ledger half (no live pane ⇒ no pane-derived freshness) nor
    // the pane half counts it — the slot is freed without any pane close.
    expect(work.reserved).toBe(0);
    expect(work.unreservedPaneIds).toEqual([]);
    expect(work.live).toBe(0);
  });

  it('does NOT count a finished pane whose ledger entry was already released', () => {
    // The reaper released the entry; only the (deliberately open) pane remains.
    const panes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:done', agentStatus: 'exited', label: implementLabel('WL-DONE') }),
    ]);

    expect(countLiveWork([], panes, 'implement', NOW).live).toBe(0);
  });

  it('still counts a working session (a live pane is in-flight work)', () => {
    const entries = [makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'p:live' })];
    const panes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:live', agentStatus: 'working', label: implementLabel('WL-LIVE') }),
    ]);

    expect(countLiveWork(entries, panes, 'implement', NOW).live).toBe(1);
  });

  it('keeps a still-running sibling dispatch for the SAME item when one finishes', () => {
    // Two dispatches for one item: one implement pane finished, one audit pane
    // is still working. Only the finished pane's entry is gone; the sibling's
    // pane keeps its slot.
    const entries = [makeBudgetEntry({ kind: 'audit', itemId: 'WL-BOTH', paneId: 'p:audit' })];
    const panes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:impl', agentStatus: 'done', label: implementLabel('WL-BOTH') }),
      record({ paneId: 'p:audit', agentStatus: 'working', label: auditLabel('WL-BOTH') }),
    ]);

    expect(countLiveWork(entries, panes, 'implement', NOW).live).toBe(0);
    expect(countLiveWork(entries, panes, 'audit', NOW).live).toBe(1);
  });
});

// ── End-to-end: admission + header admit the tier again on finish ──────

describe('admission/header — the tier is admitted again when a session finishes', () => {
  it('admits a new implement dispatch once the only in-flight pane finished', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 1 });
      // The finished pane's fresh entry is still on the ledger (the reaper has
      // not run yet); only the pane projection can free the slot right now.
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-DONE', paneId: 'p:done' })]);
      const livePanes = liveBudgetPanesFromRecords([
        record({ paneId: 'p:done', agentStatus: 'done', label: implementLabel('WL-DONE') }),
      ]);

      const admission = admitHostDispatch(
        { kind: 'implement', itemId: 'WL-NEXT', instanceId: 'i', root: '/repo' },
        { dir, now: NOW, livePanes },
      );

      expect(admission).toMatchObject({ admitted: true, live: 0, max: 1 });
    });
  });

  it('refuses while the pane is still working (no false release)', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 1 });
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'p:live' })]);
      const livePanes = liveBudgetPanesFromRecords([
        record({ paneId: 'p:live', agentStatus: 'working', label: implementLabel('WL-LIVE') }),
      ]);

      const admission = admitHostDispatch(
        { kind: 'implement', itemId: 'WL-NEXT', instanceId: 'i', root: '/repo' },
        { dir, now: NOW, livePanes },
      );

      expect(admission).toMatchObject({
        admitted: false,
        live: 1,
        max: 1,
        reason: 'host-budget-implement',
      });
    });
  });

  it('the header figure drops for the finished pane', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 1 });
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-DONE', paneId: 'p:done' })]);
      const livePanes = liveBudgetPanesFromRecords([
        record({ paneId: 'p:done', agentStatus: 'done', label: implementLabel('WL-DONE') }),
      ]);

      const status = readHostBudgetStatus({ dir, now: NOW, livePanes });

      expect(status?.implement.live).toBe(0);
      expect(status?.implement.max).toBe(1);
    });
  });
});

// ── Audit tier: the display/count drops on finish (AC2) ────────────────

describe('audit tier — a finished audit session frees its slot (AC2)', () => {
  it('drops a fresh audit entry whose pane has finished (no 2 h stall)', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxAudit: 1 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({ kind: 'audit', itemId: 'WL-AUDIT', paneId: 'p:audit' }),
      ]);
      const livePanes = liveBudgetPanesFromRecords([
        record({ paneId: 'p:audit', agentStatus: 'done', label: auditLabel('WL-AUDIT') }),
      ]);

      const work = readHostBudgetLiveWork('audit', livePanes, { dir, now: NOW });
      expect(work.ok && work.live).toBe(0);

      // The header's audit display rule (pane-aware) drops it too.
      const status = readHostBudgetStatus({ dir, now: NOW, livePanes });
      expect(status?.audit.live).toBe(0);
    });
  });

  it('keeps a working audit session counted', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxAudit: 1 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({ kind: 'audit', itemId: 'WL-AUDIT', paneId: 'p:audit' }),
      ]);
      const livePanes = liveBudgetPanesFromRecords([
        record({ paneId: 'p:audit', agentStatus: 'working', label: auditLabel('WL-AUDIT') }),
      ]);

      const status = readHostBudgetStatus({ dir, now: NOW, livePanes });
      expect(status?.audit.live).toBe(1);
    });
  });
});

// ── WL-0MX7YDJUT006W9YI: finished-but-open implement + audit union ────────

describe('a marker-finished, open implement pane does not count (AC1)', () => {
  it('excludes an idle pane whose session ended with </end_session>', () => {
    // A finished implement session settles to herdr `idle` (pi alive at the
    // prompt) with the final assistant message ending in the marker. Its ledger
    // entry is released by the tick pass; without the marker-aware exclusion the
    // union rule would re-count the pane as unreserved and the tier stays full.
    const entries = [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:fin' })];
    const finished = new Set(['p:fin']);
    const records = [
      record({ paneId: 'p:fin', agentStatus: 'idle', label: implementLabel('WL-FIN') }),
    ];
    // Before the fix the projection keeps the pane; with the finished set it is
    // excluded from the count entirely.
    expect(countLiveWork(entries, liveBudgetPanesFromRecords(records), 'implement', NOW).live).toBe(1);
    expect(
      countLiveWork(entries, liveBudgetPanesFromRecords(records, finished), 'implement', NOW).live,
    ).toBe(0);
  });

  it('end-to-end: the header implement count drops for an idle, marker-finished pane', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 1 });
      writeBudgetLedger(dir, []);
      // No ledger entry (already released), only the open finished pane.
      const records = [
        record({ paneId: 'p:fin', agentStatus: 'idle', label: implementLabel('WL-FIN') }),
      ];
      const livePanes = liveBudgetPanesFromRecords(records, new Set(['p:fin']));

      expect(readHostBudgetStatus({ dir, now: NOW, livePanes })?.implement.live).toBe(0);
    });
  });

  it('still counts a working implement pane not in the finished set', () => {
    const records = [
      record({ paneId: 'p:live', agentStatus: 'working', label: implementLabel('WL-LIVE') }),
    ];
    expect(
      countLiveWork([], liveBudgetPanesFromRecords(records, new Set(['p:fin'])), 'implement', NOW)
        .live,
    ).toBe(1);
  });
});

describe('audit union — a live audit pane with no entry still counts (AC2)', () => {
  it('counts a working audit pane whose ledger entry was previously swept', () => {
    // The audit's ledger entry was wrongly swept; only the live, working audit
    // pane remains. The header must still show 1 in flight.
    const livePanes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:audit', agentStatus: 'working', label: auditLabel('WL-RUN') }),
    ]);
    expect(countAuditDisplayWork([], livePanes, NOW)).toBe(1);
  });

  it('does NOT double count when the entry is present AND accounted for', () => {
    const entries = [
      makeBudgetEntry({ kind: 'audit', itemId: 'WL-RUN', paneId: 'p:audit' }),
    ];
    const livePanes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:audit', agentStatus: 'working', label: auditLabel('WL-RUN') }),
    ]);
    expect(countAuditDisplayWork(entries, livePanes, NOW)).toBe(1);
  });

  it('does NOT count a live audit pane that is a DIFFERENT item from the entry', () => {
    const entries = [
      makeBudgetEntry({ kind: 'audit', itemId: 'WL-ONE', paneId: 'p:one' }),
    ];
    const livePanes = liveBudgetPanesFromRecords([
      record({ paneId: 'p:one', agentStatus: 'working', label: auditLabel('WL-ONE') }),
      record({ paneId: 'p:two', agentStatus: 'working', label: auditLabel('WL-TWO') }),
    ]);
    expect(countAuditDisplayWork(entries, livePanes, NOW)).toBe(2);
  });

  it('falls back to the freshness rule when the live pane list is UNKNOWN', () => {
    const entries = [makeBudgetEntry({ kind: 'audit', itemId: 'WL-ONE' })];
    expect(countAuditDisplayWork(entries, undefined, NOW)).toBe(1);
  });
});

// ── The live pane-ID projection (WL-0MXBZ1O7K001WI0X AC5) ─────────────

describe('liveBudgetPaneIdsFromRecords — the ledger join key', () => {
  it('projects exactly the LIVE panes (terminal statuses and finished ids dropped)', () => {
    const records = [
      record({ paneId: 'p:work', agentStatus: 'working', label: implementLabel('WL-1') }),
      record({ paneId: 'p:done', agentStatus: 'done', label: implementLabel('WL-2') }),
      record({ paneId: 'p:exited', agentStatus: 'exited', label: implementLabel('WL-3') }),
      record({ paneId: 'p:finished', agentStatus: 'working', label: implementLabel('WL-4') }),
    ];
    const live = liveBudgetPaneIdsFromRecords(records, new Set(['p:finished']));
    expect([...live].sort()).toEqual(['p:work']);
  });

  it('keeps genuinely-live panes with unknown/blank status (fail-open)', () => {
    const live = liveBudgetPaneIdsFromRecords([
      record({ paneId: 'p:blank', agentStatus: undefined, label: implementLabel('WL-1') }),
    ]);
    expect([...live]).toEqual(['p:blank']);
  });
});

// ── Tolerant marker placement: finished panes leave the live projection ──
// (WL-0MXP8W0Q5004MTSW / parent AC2). The documented skill closing line
// `<work-item-id>: <one-line summary>` may follow the `</end_session>` marker.
// The new tolerant expectations are committed RED as `it.fails(...)` (the repo
// TDD pattern used by WL-0MXP8VWB1004QOFR): implementation child
// WL-0MXP8W67C002WS2P flips them to plain `it(...)` once `hasEndSessionMarker`
// accepts that placement.

const TOLERANT_FINISHED_TEXT =
  '## Summary\n\nWork complete.\n\n</end_session>\n\nWL-FIN: finished the task';

/** A dispatch-labeled record carrying a session log path for the marker read. */
function markerPane(
  paneId: string,
  agentStatus: string,
  itemId: string,
): HerdrPaneRecord {
  return record({
    paneId,
    agentStatus,
    label: implementLabel(itemId),
    agentSession: { agent: 'pi', kind: 'path', value: `/sessions/${paneId}.jsonl` },
  });
}

describe('tolerant marker-finished panes leave the live projection (parent AC2)', () => {
  it('excludes idle and working panes finished with the marker as the last line', () => {
    const records = [
      markerPane('p:idle', 'idle', 'WL-IDLE'),
      markerPane('p:work', 'working', 'WL-WORK'),
    ];
    const finished = finishedSessionPaneIds(records, () => 'All done.\n\n</end_session>');

    expect(finished.size).toBe(2);
    expect(liveBudgetPanesFromRecords(records, finished)).toEqual([]);
    expect([...liveBudgetPaneIdsFromRecords(records, finished)]).toEqual([]);
  });

  it('never excludes a genuinely live pane that has no marker', () => {
    const records = [
      markerPane('p:idle', 'idle', 'WL-IDLE'),
      markerPane('p:work', 'working', 'WL-WORK'),
    ];
    const finished = finishedSessionPaneIds(records, () => 'Still working on it…');

    expect(finished.size).toBe(0);
    expect(liveBudgetPanesFromRecords(records, finished).map((pane) => pane.paneId)).toEqual([
      'p:idle',
      'p:work',
    ]);
    expect([...liveBudgetPaneIdsFromRecords(records, finished)].sort()).toEqual([
      'p:idle',
      'p:work',
    ]);
  });

  it.fails(
    'excludes an idle pane whose final message has the marker plus a trailing closing summary',
    () => {
      const records = [markerPane('p:idle', 'idle', 'WL-IDLE')];
      const finished = finishedSessionPaneIds(records, () => TOLERANT_FINISHED_TEXT);

      expect(finished.has('p:idle')).toBe(true);
      expect(liveBudgetPanesFromRecords(records, finished)).toEqual([]);
      expect([...liveBudgetPaneIdsFromRecords(records, finished)]).toEqual([]);
    },
  );

  it.fails(
    'excludes a working pane whose final message has the marker plus a trailing closing summary',
    () => {
      const records = [markerPane('p:work', 'working', 'WL-WORK')];
      const finished = finishedSessionPaneIds(records, () => TOLERANT_FINISHED_TEXT);

      expect(finished.has('p:work')).toBe(true);
      expect(liveBudgetPanesFromRecords(records, finished)).toEqual([]);
      expect([...liveBudgetPaneIdsFromRecords(records, finished)]).toEqual([]);
    },
  );
});

/**
 * packages/herdr/src/host-dispatch-budget.finished-sessions.test.ts — the
 * finished-session budget release (WL-0MX7TX1VN003O3OM, follow-up to
 * WL-0MWJVY6NR001E0FS).
 *
 * The release must fire from the TICK reconcile pass — independent of the
 * pane-close reaper / `paneCloseEnabled` — for BOTH the implement and audit
 * tiers, identity-safely, and must never free a still-working session's slot.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  finishedSessionPaneIds,
  type FinalAssistantTextReader,
} from './host-dispatch-budget.finished-sessions.js';
import { reconcileBudgetLedger } from './host-dispatch-budget.reconcile.js';
import { readBudget, budgetLedgerPath } from './host-dispatch-budget.js';
import { readFinalAssistantEntries } from './pane-close-herdr.js';
import { extractFinalAssistantText } from './pane-close.js';
import type { HerdrPaneRecord } from './pane-discovery.js';
import {
  makeBudgetEntry,
  makeLivePaneList,
  readBudgetLedger,
  withMachineDir,
  writeBudgetLedger,
} from './host-dispatch-budget.fixtures.js';

const NOW = Date.parse('2026-12-03T16:00:00.000Z');

/** A dispatch-labeled pane record with an optional session path + status. */
function paneRecord(
  paneId: string,
  label: string,
  opts: { agentStatus?: string; sessionPath?: string } = {},
): HerdrPaneRecord {
  return {
    paneId,
    label,
    ...(opts.agentStatus !== undefined ? { agentStatus: opts.agentStatus } : {}),
    ...(opts.sessionPath !== undefined
      ? { agentSession: { agent: 'pi', kind: 'path', value: opts.sessionPath } }
      : {}),
  };
}

const implementLabel = (itemId: string) => `Downtime triggered implement Do it - ${itemId}`;
const auditLabel = (itemId: string) => `Manually triggered audit Audit it - ${itemId}`;

// ── Detector ──────────────────────────────────────────────────────────

describe('finishedSessionPaneIds', () => {
  it('flags a pane whose session file ends with the </end_session> marker even while agentStatus is working (AC1)', () => {
    const reader: FinalAssistantTextReader = () => 'All done.</end_session>';
    const ids = finishedSessionPaneIds(
      [paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'working', sessionPath: '/s.p1' })],
      reader,
    );
    expect([...ids]).toEqual(['p:1']);
  });

  // Tolerant marker placement (WL-0MXP8VWB1004QOFR / parent AC1): the
  // documented skill closing `<work-item-id>: <one-line summary>` may follow
  // the marker line. Was committed RED as `it.fails(...)`; implementation
  // child WL-0MXP8W67C002WS2P flipped it to plain `it(...)` once the shared
  // predicate accepts that placement (this file consumes `hasEndSessionMarker` via it).
  it(
    'flags a pane whose marker line is followed by the documented closing summary (AC1 tolerant)',
    () => {
      const reader: FinalAssistantTextReader = () =>
        'Work complete.\n\n</end_session>\n\nWL-1: finished the task';
      const ids = finishedSessionPaneIds(
        [paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'idle', sessionPath: '/s.p1' })],
        reader,
      );
      expect(ids.has('p:1')).toBe(true);
    },
  );

  it('does NOT flag an idle pane whose text has no marker (fail-open unchanged)', () => {
    const reader: FinalAssistantTextReader = () => 'Work complete, awaiting review.';
    const ids = finishedSessionPaneIds(
      [paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'idle', sessionPath: '/s.p1' })],
      reader,
    );
    expect(ids.size).toBe(0);
  });

  it('flags `exited` without reading the session file, but NOT `done` (WL-0MX7YDJUT006W9YI)', () => {
    // `exited` = the process is genuinely gone → finished. `done` = "ready for
    // input" (a completed turn; the session may continue) and is what a
    // freshly-spawned dispatch pane transiently reports, so it is NOT finished.
    let reads = 0;
    const reader: FinalAssistantTextReader = () => {
      reads += 1;
      return '';
    };
    const ids = finishedSessionPaneIds(
      [
        paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'done', sessionPath: '/s.p1' }),
        paneRecord('p:2', auditLabel('WL-2'), { agentStatus: 'exited', sessionPath: '/s.p2' }),
      ],
      reader,
    );
    expect(ids.has('p:1')).toBe(false); // `done` alone is NOT finished
    expect(ids.has('p:2')).toBe(true); // `exited` is finished (process gone)
    // `exited` short-circuits the file read; the `done` pane still reads (to
    // check the authoritative marker).
    expect(reads).toBe(1);
  });

  it('flags a `done` pane when its session carries the </end_session> marker', () => {
    // A finished session that settles to `done` is still recognised via the
    // authoritative marker, even though `done` alone is not terminal.
    const reader: FinalAssistantTextReader = () => 'All done.</end_session>';
    const ids = finishedSessionPaneIds(
      [paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'done', sessionPath: '/s.p1' })],
      reader,
    );
    expect(ids.has('p:1')).toBe(true);
  });

  it('does NOT flag a still-working pane whose text lacks the marker (AC4 fail-open)', () => {
    const reader: FinalAssistantTextReader = () => 'still thinking…';
    const ids = finishedSessionPaneIds(
      [paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'working', sessionPath: '/s.p1' })],
      reader,
    );
    expect(ids.size).toBe(0);
  });

  it('does NOT flag an unknown/blank status with no marker nor session path', () => {
    const reader: FinalAssistantTextReader = () => '';
    const ids = finishedSessionPaneIds(
      [
        paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'unknown' }),
        paneRecord('p:2', implementLabel('WL-2')),
      ],
      reader,
    );
    expect(ids.size).toBe(0);
  });

  it('does NOT flag a non-budget panel pane (no item id) even with a terminal status', () => {
    const reader: FinalAssistantTextReader = () => '</end_session>';
    const ids = finishedSessionPaneIds(
      [{ paneId: 'p:1', label: 'Work Items', agentStatus: 'done' }],
      reader,
    );
    expect(ids.size).toBe(0);
  });

  it('treats a throwing session reader as not-finished (fail-open)', () => {
    const reader: FinalAssistantTextReader = () => {
      throw new Error('boom');
    };
    const ids = finishedSessionPaneIds(
      [paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'idle', sessionPath: '/s.p1' })],
      reader,
    );
    expect(ids.size).toBe(0);
  });

  it('reads the marker from a real session log file (pi shape)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-finished-session-'));
    try {
      const session = join(dir, 'sess.jsonl');
      writeFileSync(
        session,
        [
          JSON.stringify({ type: 'user', text: 'do it' }),
          JSON.stringify({
            message: { role: 'assistant', content: [{ type: 'text', text: 'done</end_session>' }] },
          }),
        ].join('\n'),
      );
      // Compose the real reader the worker wires.
      const reader: FinalAssistantTextReader = (p) => extractFinalAssistantText(readFinalAssistantEntries(p));
      const ids = finishedSessionPaneIds(
        [paneRecord('p:1', implementLabel('WL-1'), { agentStatus: 'working', sessionPath: session })],
        reader,
      );
      expect(ids.has('p:1')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Reconcile pass integration (the tick home) ────────────────────────

describe('reconcileBudgetLedger finished-session release', () => {
  it('releases a finished IMPLEMENT entry while the pane is still open (AC1)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);
      const outcome = reconcileBudgetLedger(
        makeLivePaneList([{ paneId: 'p:1', title: implementLabel('WL-FIN') }]),
        { dir, now: NOW },
        new Set(['p:1']),
      );
      expect(outcome).toMatchObject({ ran: true, released: 1, failures: [] });
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('releases a finished AUDIT entry while the pane is still open (AC2)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({ kind: 'audit', itemId: 'WL-AUD', paneId: 'p:2' }),
      ]);
      const outcome = reconcileBudgetLedger(
        makeLivePaneList([{ paneId: 'p:2', title: auditLabel('WL-AUD') }]),
        { dir, now: NOW },
        new Set(['p:2']),
      );
      expect(outcome).toMatchObject({ ran: true, released: 1, failures: [] });
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('is identity-safe: a sibling dispatch for the SAME item (different pane) keeps its entry (AC3)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({ itemId: 'WL-SHARED', paneId: 'p:finished' }),
        makeBudgetEntry({ itemId: 'WL-SHARED', paneId: 'p:running' }),
      ]);
      // Both panes are live; only p:finished's session has ended.
      const outcome = reconcileBudgetLedger(
        makeLivePaneList([
          { paneId: 'p:finished', title: implementLabel('WL-SHARED') },
          { paneId: 'p:running', title: implementLabel('WL-SHARED') },
        ]),
        { dir, now: NOW },
        new Set(['p:finished']),
      );
      expect(outcome.released).toBe(1);
      expect(readBudgetLedger(dir)?.entries.map((entry) => entry.paneId)).toEqual(['p:running']);
    });
  });

  it('does NOT release a still-working pane not in the finished set (AC4)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-WORK', paneId: 'p:1' })]);
      const outcome = reconcileBudgetLedger(
        makeLivePaneList([{ paneId: 'p:1', title: implementLabel('WL-WORK') }]),
        { dir, now: NOW },
        new Set<string>(),
      );
      expect(outcome.released).toBe(0);
      expect(readBudgetLedger(dir)?.entries.map((entry) => entry.itemId)).toEqual(['WL-WORK']);
    });
  });

  it('is a no-op when no finished pane set is supplied (existing callers unchanged)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'p:1' })]);
      const outcome = reconcileBudgetLedger(
        makeLivePaneList([{ paneId: 'p:1', title: implementLabel('WL-LIVE') }]),
        { dir, now: NOW },
      );
      expect(outcome.released).toBe(0);
      expect(readBudgetLedger(dir)?.entries.map((entry) => entry.itemId)).toEqual(['WL-LIVE']);
    });
  });

  it('releases entries of any capped kind (kind-general, AC6)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({ kind: 'implement', itemId: 'WL-1', paneId: 'p:1' }),
        makeBudgetEntry({ kind: 'audit', itemId: 'WL-2', paneId: 'p:2' }),
      ]);
      const outcome = reconcileBudgetLedger(
        makeLivePaneList([
          { paneId: 'p:1', title: implementLabel('WL-1') },
          { paneId: 'p:2', title: auditLabel('WL-2') },
        ]),
        { dir, now: NOW },
        new Set(['p:1', 'p:2']),
      );
      expect(outcome.released).toBe(2);
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('writes NOTHING on an UNKNOWN pane read, even with finished ids (AC5)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);
      const before = readBudget({ dir });
      const outcome = reconcileBudgetLedger(undefined, { dir, now: NOW }, new Set(['p:1']));
      expect(outcome).toMatchObject({ ran: false, released: 0 });
      expect(readBudget({ dir })).toEqual(before);
    });
  });

  it('emits a session-finished audit-trail reason on release', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);
      reconcileBudgetLedger(
        makeLivePaneList([{ paneId: 'p:1', title: implementLabel('WL-FIN') }]),
        { dir, now: NOW, actor: 'instance-x' },
        new Set(['p:1']),
      );
      // The audit trail lives beside the ledger.
      const raw = readFileSync(join(dir, 'dispatch-budget.log'), 'utf8');
      expect(raw).toContain('"op":"release"');
      expect(raw).toContain('"reason":"session-finished"');
    });
  });

  it('never closes the pane — the release only mutates the ledger (AC7)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);
      // No close seam exists on this path; assert the pane read is unchanged and
      // only the ledger entry is gone (the pane list is passed, not consumed).
      const livePanes = makeLivePaneList([{ paneId: 'p:1', title: implementLabel('WL-FIN') }]);
      reconcileBudgetLedger(livePanes, { dir, now: NOW }, new Set(['p:1']));
      expect(livePanes.map((pane) => pane.paneId)).toEqual(['p:1']);
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('is idempotent: a second pass over the cleaned ledger releases nothing (AC7)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);
      const panes = makeLivePaneList([{ paneId: 'p:1', title: implementLabel('WL-FIN') }]);
      const first = reconcileBudgetLedger(panes, { dir, now: NOW }, new Set(['p:1']));
      const second = reconcileBudgetLedger(panes, { dir, now: NOW }, new Set(['p:1']));
      expect(first.released).toBe(1);
      expect(second.released).toBe(0);
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('budget ledger path is the machine ledger (sanity)', async () => {
    await withMachineDir((dir) => {
      expect(budgetLedgerPath(dir)).toContain('dispatch-budget.json');
    });
  });
});

// ── Tick pass wiring (the reaper is NOT involved) ────────────────────
//
// AC1/AC2 demand the release fire from the tick reconcile pass with
// `paneCloseEnabled: false`. This harness drives `reconcileHostBudgetPass`
// directly with a cfg whose `paneClose` is disabled/absent and a dep that
// returns real pane records pointing at real session files — no reaper, no
// close seam.

describe('reconcileHostBudgetPass releases finished sessions with the reaper disabled', () => {
  function makeCtx(
    dir: string,
    records: HerdrPaneRecord[],
  ): import('./downtime-worker.orchestrator-dispatch.js').OrchestratorContext {
    return {
      opts: {
        deps: {
          getRunningDowntimePanes: async () => ({ ok: true, count: records.length, records }),
        },
      },
      instanceId: 'instance-test',
      lastBudgetReconcileAt: 0,
    } as unknown as import('./downtime-worker.orchestrator-dispatch.js').OrchestratorContext;
  }

  // `paneClose: { enabled: false }` — the exact production setting from the bug.
  const cfg = {
    cwd: '/repo',
    paneClose: { enabled: false, idleThresholdMinutes: 0 },
  } as unknown as import('./downtime-worker.orchestrator-dispatch.js').OrchestratorConfig;

  it('releases a finished implement entry on the tick, pane stays open (AC1/AC7)', async () => {
    const { reconcileHostBudgetPass } = await import('./downtime-worker.budget-reconcile.js');
    await withMachineDir(async (dir) => {
      const session = join(dir, 'impl.jsonl');
      writeFileSync(
        session,
        JSON.stringify({
          message: { role: 'assistant', content: [{ type: 'text', text: 'done</end_session>' }] },
        }) + '\n',
      );
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);

      const ctx = makeCtx(dir, [
        paneRecord('p:1', implementLabel('WL-FIN'), {
          agentStatus: 'unknown', // pane stayed open with a shell; NOT terminal
          sessionPath: session,
        }),
      ]);
      await reconcileHostBudgetPass(ctx, cfg, () => {});

      // The ledger entry is gone; nothing was closed (no close seam exists).
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('releases a finished audit entry on the tick (AC2)', async () => {
    const { reconcileHostBudgetPass } = await import('./downtime-worker.budget-reconcile.js');
    await withMachineDir(async (dir) => {
      const session = join(dir, 'audit.jsonl');
      writeFileSync(
        session,
        JSON.stringify({
          message: { role: 'assistant', content: [{ type: 'text', text: 'reviewed</end_session>' }] },
        }) + '\n',
      );
      writeBudgetLedger(dir, [
        makeBudgetEntry({ kind: 'audit', itemId: 'WL-AUD', paneId: 'p:2' }),
      ]);

      const ctx = makeCtx(dir, [
        paneRecord('p:2', auditLabel('WL-AUD'), {
          agentStatus: 'unknown',
          sessionPath: session,
        }),
      ]);
      await reconcileHostBudgetPass(ctx, cfg, () => {});

      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('keeps a still-working pane across the tick (AC4)', async () => {
    const { reconcileHostBudgetPass } = await import('./downtime-worker.budget-reconcile.js');
    await withMachineDir(async (dir) => {
      const session = join(dir, 'busy.jsonl');
      writeFileSync(
        session,
        JSON.stringify({
          message: { role: 'assistant', content: [{ type: 'text', text: 'still going' }] },
        }) + '\n',
      );
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-WORK', paneId: 'p:1' })]);

      const ctx = makeCtx(dir, [
        paneRecord('p:1', implementLabel('WL-WORK'), {
          agentStatus: 'working',
          sessionPath: session,
        }),
      ]);
      await reconcileHostBudgetPass(ctx, cfg, () => {});

      expect(readBudgetLedger(dir)?.entries.map((entry) => entry.itemId)).toEqual(['WL-WORK']);
    });
  });

  it('writes nothing when the pane read is UNKNOWN (AC5)', async () => {
    const { reconcileHostBudgetPass } = await import('./downtime-worker.budget-reconcile.js');
    await withMachineDir(async (dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);
      const before = readFileSync(budgetLedgerPath(dir), 'utf8');
      const ctx = {
        opts: { deps: { getRunningDowntimePanes: async () => ({ ok: false }) } },
        instanceId: 'instance-test',
        lastBudgetReconcileAt: 0,
      } as unknown as import('./downtime-worker.orchestrator-dispatch.js').OrchestratorContext;
      await reconcileHostBudgetPass(ctx, cfg, () => {});
      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(before);
    });
  });

  it('fires through the full tick (runPaneMaintenance) while the pane-close reaper is DISABLED — AC1 end-to-end', async () => {
    const { runPaneMaintenance } = await import('./downtime-worker.orchestrator-tick.js');
    const { HOST_BUDGET_RECONCILE_INTERVAL_MS } = await import(
      './host-dispatch-budget.reconcile.js'
    );
    await withMachineDir(async (dir) => {
      const session = join(dir, 'impl.jsonl');
      writeFileSync(
        session,
        JSON.stringify({
          message: { role: 'assistant', content: [{ type: 'text', text: 'done</end_session>' }] },
        }) + '\n',
      );
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:1' })]);

      const reaper = {
        // Wire a reaper runner that must NOT be called (paneClose disabled) and
        // a close seam that must never fire. Both are recorded for assertion.
        called: false,
      };
      const ctx = {
        opts: {
          deps: {
            getRunningDowntimePanes: async () => ({
              ok: true,
              count: 1,
              records: [
                paneRecord('p:1', implementLabel('WL-FIN'), {
                  agentStatus: 'unknown',
                  sessionPath: session,
                }),
              ],
            }),
            runPaneCloseReaper: async () => {
              reaper.called = true;
            },
          },
        },
        instanceId: 'instance-test',
        lastPaneMonitorAt: 0,
        lastPaneCloseReaperAt: 0,
        lastBudgetReconcileAt: 0,
      } as unknown as import('./downtime-worker.orchestrator-dispatch.js').OrchestratorContext;

      // `paneClose: { enabled: false }` is the production setting from the bug.
      runPaneMaintenance(ctx, cfg, HOST_BUDGET_RECONCILE_INTERVAL_MS);

      // Fire-and-forget: wait for the ledger write to land.
      const { waitFor } = await import('vitest').then((m) => ({ waitFor: m.vi.waitFor }));
      await waitFor(() => expect(readBudgetLedger(dir)?.entries).toEqual([]));
      // The pane-close reaper was never invoked (paneClose disabled).
      expect(reaper.called).toBe(false);
    });
  });
});

/**
 * packages/herdr/src/host-dispatch-budget.reconcile.test.ts — tick
 * reconciliation of the budget ledger (WL-0MWFJDEY5002FBRE, parent
 * WL-0MWFJD1RV008FCCR).
 *
 * The two reconciliation primitives (`reap`, `sweepClosedPanes`) used to run
 * only from the pane-close reaper — which had not run since 12 Nov — and from
 * `liveCount`'s opportunistic reap, whose write failures were swallowed. So a
 * dead confirmed entry lingered for hours, a pane-less entry was permanently
 * uncountable, and a failing write was indistinguishable from "nothing to
 * reap".
 *
 * This suite pins the tick pass: bounded cadence, trusted pane list only, adopt
 * a pane-less entry whose pane appeared, surface write failures, and stay
 * idempotent.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { getMachineCoordinationDir } from './machine-coordination.js';
import { resolveEffectiveDir } from './coordination.js';

import {
  HOST_BUDGET_RECONCILE_INTERVAL_MS,
  reconcileBudgetLedger,
} from './host-dispatch-budget.reconcile.js';
import { readBudgetAuditTrail } from './host-dispatch-budget.audit.js';
import { finishedSessionPaneIds } from './host-dispatch-budget.finished-sessions.js';
import { liveBudgetPanesFromRecords } from './host-dispatch-budget.live-panes.js';
import type { HerdrPaneRecord } from './pane-discovery.js';
import { budgetLedgerPath, readBudget } from './host-dispatch-budget.js';
import {
  makeBudgetEntry,
  makeLivePaneList,
  readBudgetLedger,
  withMachineDir,
  writeBudgetLedger,
  writeRawBudgetLedger,
} from './host-dispatch-budget.fixtures.js';
import { runPaneMaintenance } from './downtime-worker.orchestrator-tick.js';
import type { OrchestratorContext } from './downtime-worker.orchestrator-dispatch.js';
import type { OrchestratorConfig } from './downtime-worker.orchestrator-dispatch.js';

const NOW = Date.parse('2026-11-13T22:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const implementPane = (itemId: string) => `Downtime triggered implement Do it - ${itemId}`;

describe('cadence constant', () => {
  it('is bounded and documented', () => {
    // One minute: the figure self-heals within a tick or two of a change while
    // the two possible ledger writes stay far below the ~10 s tick rate.
    expect(HOST_BUDGET_RECONCILE_INTERVAL_MS).toBe(60_000);
  });
});

describe('reconcileBudgetLedger', () => {
  it('does NOT sweep a confirmed entry whose pane is still present but transiently terminal (AC2/AC3, WL-0MX7YDJUT006W9YI)', async () => {
    await withMachineDir((dir) => {
      // A freshly-spawned pane briefly reads `done`/`exited` before pi registers
      // `working`. The raw presence set says the pane id is still listed, so the
      // sweep must NOT treat it as closed.
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-FRESH', paneId: 'p:1' })]);
      const outcome = reconcileBudgetLedger(
        // The status-filtered live feed would DROP a `done` pane → historic bug.
        makeLivePaneList([]),
        { dir, now: NOW },
        undefined,
        new Set(['p:1']),
      );
      expect(outcome.swept).toBe(0);
      expect(readBudgetLedger(dir)?.entries.map((entry) => entry.itemId)).toEqual(['WL-FRESH']);
    });
  });

  it('does sweep a confirmed entry whose pane is genuinely absent from the raw read (AC4)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-GONE', paneId: 'p:gone' })]);
      const outcome = reconcileBudgetLedger(
        makeLivePaneList([]),
        { dir, now: NOW },
        undefined,
        new Set(['p:other']),
      );
      expect(outcome.swept).toBe(1);
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });
  it('drops a confirmed entry whose pane has closed — the 2026-11-13 dead entry (AC2)', async () => {
    await withMachineDir((dir) => {
      // The dead entry from the RCA: confirmed, its pane long gone, heartbeat
      // 19:27 while the pane list no longer lists it.
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          itemId: 'AH-0MW0KSCU20096B02',
          paneId: 'w50:p64',
          heartbeatAt: new Date(NOW - HOUR).toISOString(),
        }),
        makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'w50:p65' }),
      ]);

      const outcome = reconcileBudgetLedger(
        makeLivePaneList([{ paneId: 'w50:p65', title: implementPane('WL-LIVE') }]),
        { dir, now: NOW },
      );

      expect(outcome).toMatchObject({ ran: true, swept: 1, failures: [] });
      expect(readBudgetLedger(dir)?.entries.map((entry) => entry.itemId)).toEqual(['WL-LIVE']);
    });
  });

  it('reaps a stale, pane-less entry', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          itemId: 'WL-STALE',
          heartbeatAt: new Date(NOW - 3 * HOUR).toISOString(),
        }),
      ]);

      const outcome = reconcileBudgetLedger(makeLivePaneList([]), { dir, now: NOW });

      expect(outcome.swept + outcome.reaped).toBeGreaterThanOrEqual(1);
      expect(readBudgetLedger(dir)?.entries).toEqual([]);
    });
  });

  it('ADOPTS a pane-less entry whose pane has appeared (AC3)', async () => {
    await withMachineDir((dir) => {
      // The confirm was missed: the entry has no pane id but the pane exists.
      writeBudgetLedger(dir, [
        makeBudgetEntry({ itemId: 'WL-RUNNING', heartbeatAt: new Date(NOW).toISOString() }),
      ]);

      const outcome = reconcileBudgetLedger(
        makeLivePaneList([{ paneId: 'p:1', title: implementPane('WL-RUNNING') }]),
        { dir, now: NOW },
      );

      expect(outcome.adopted).toEqual([
        { itemId: 'WL-RUNNING', kind: 'implement', paneId: 'p:1' },
      ]);
      expect(readBudgetLedger(dir)?.entries[0].paneId).toBe('p:1');
    });
  });

  it('adopts through a decorated or manually-triggered label too', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({ itemId: 'WL-DECORATED', heartbeatAt: new Date(NOW).toISOString() }),
        makeBudgetEntry({
          kind: 'audit',
          itemId: 'WL-MANUAL',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);

      const outcome = reconcileBudgetLedger(
        makeLivePaneList([
          { paneId: 'p:1', title: '⚠️ Downtime triggered implement Do it - WL-DECORATED' },
          { paneId: 'p:2', title: 'Manually triggered audit Audit it - WL-MANUAL' },
        ]),
        { dir, now: NOW },
      );

      expect(outcome.adopted.map((entry) => entry.paneId).sort()).toEqual(['p:1', 'p:2']);
    });
  });

  it('writes NOTHING when the pane list is UNKNOWN (AC1)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          itemId: 'WL-DEAD',
          paneId: 'p:dead',
          heartbeatAt: new Date(NOW - 3 * HOUR).toISOString(),
        }),
        makeBudgetEntry({ itemId: 'WL-PANELESS', heartbeatAt: new Date(NOW).toISOString() }),
      ]);
      const before = readFileSync(budgetLedgerPath(dir), 'utf8');

      const outcome = reconcileBudgetLedger(undefined, { dir, now: NOW });

      expect(outcome).toMatchObject({ ran: false, swept: 0, reaped: 0, adopted: [], failures: [] });
      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(before);
    });
  });

  it('is idempotent: a second pass is a pure read (no failures, no change)', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'p:1' })]);
      const panes = makeLivePaneList([{ paneId: 'p:1', title: implementPane('WL-LIVE') }]);

      expect(reconcileBudgetLedger(panes, { dir, now: NOW })).toMatchObject({
        swept: 0,
        reaped: 0,
        adopted: [],
        failures: [],
      });
      const afterFirst = readFileSync(budgetLedgerPath(dir), 'utf8');
      expect(reconcileBudgetLedger(panes, { dir, now: NOW })).toMatchObject({
        swept: 0,
        reaped: 0,
        adopted: [],
        failures: [],
      });
      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(afterFirst);
    });
  });

  it('reports a corrupt ledger instead of throwing, and leaves it untouched', async () => {
    await withMachineDir((dir) => {
      const corrupt = '{ not json';
      writeRawBudgetLedger(dir, corrupt);

      const outcome = reconcileBudgetLedger(makeLivePaneList([]), { dir, now: NOW });

      // Every step that touches the ledger refuses a document it cannot trust,
      // so the pass reports all three and writes nothing.
      expect(outcome.failures.map((failure) => failure.op).sort()).toEqual([
        'adopt',
        'reap',
        'sweep',
      ]);
      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(corrupt);
    });
  });

  it('reports a write failure rather than throwing (lock contention)', async () => {
    await withMachineDir(async (dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          itemId: 'WL-DEAD',
          paneId: 'p:dead',
          heartbeatAt: new Date(NOW - 3 * HOUR).toISOString(),
        }),
      ]);
      // Hold the coordination lock so the sweep's write cannot proceed.
      const { tryAcquireCoordLock } = await import('./coordination.js');
      const lock = tryAcquireCoordLock(dir);
      expect(lock).not.toBeNull();
      try {
        const outcome = reconcileBudgetLedger(makeLivePaneList([]), { dir, now: NOW });
        expect(outcome.failures.length).toBeGreaterThan(0);
        expect(outcome.failures[0].op).toBe('sweep');
        // Best-effort: the corrupt/contended path never throws.
        expect(readBudget({ dir }).ok).toBe(true);
      } finally {
        lock?.();
      }
    });
  });
});

// ── Tick wiring ───────────────────────────────────────────────────────

describe('the worker tick runs the reconciliation at a bounded cadence (AC1)', () => {
  /** Minimal orchestrator context for `runPaneMaintenance`. */
  function makeContext(
    getRunningDowntimePanes: () => Promise<{
      ok: boolean;
      count?: number;
      records?: { paneId: string; label?: string }[];
    }>,
    coordinationDir?: string,
  ): OrchestratorContext {
    return {
      opts: {
        deps: { getRunningDowntimePanes },
        ...(coordinationDir !== undefined ? { coordinationDir } : {}),
      },
      instanceId: 'instance-test',
      lastPaneMonitorAt: 0,
      lastPaneCloseReaperAt: 0,
      lastBudgetReconcileAt: 0,
    } as unknown as OrchestratorContext;
  }

  const cfgFor = (cwd: string): OrchestratorConfig =>
    ({ cwd, paneClose: undefined }) as unknown as OrchestratorConfig;

  it('runs a pass when the cadence has elapsed, and not before', async () => {
    await withMachineDir(async (dir) => {
      writeBudgetLedger(dir, [makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'p:1' })]);
      const listing = vi.fn(async () => ({
        ok: true,
        count: 1,
        records: [{ paneId: 'p:2', label: implementPane('WL-EXTRA') }],
      }));
      const ctx = makeContext(listing);
      const cfg = cfgFor(dir);
      const firstTick = HOST_BUDGET_RECONCILE_INTERVAL_MS;

      runPaneMaintenance(ctx, cfg, firstTick);
      // Fire-and-forget: let the pass settle.
      await vi.waitFor(() => expect(listing).toHaveBeenCalledTimes(1));

      // A second tick inside the cadence does not re-read the pane list.
      runPaneMaintenance(ctx, cfg, firstTick + HOST_BUDGET_RECONCILE_INTERVAL_MS - 1);
      await Promise.resolve();
      expect(listing).toHaveBeenCalledTimes(1);

      // Past the cadence it runs again.
      runPaneMaintenance(ctx, cfg, firstTick + HOST_BUDGET_RECONCILE_INTERVAL_MS);
      await vi.waitFor(() => expect(listing).toHaveBeenCalledTimes(2));
    });
  });

  it('an UNKNOWN pane read performs no write (AC1)', async () => {
    await withMachineDir(async (dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          itemId: 'WL-DEAD',
          paneId: 'p:dead',
          heartbeatAt: new Date(Date.now() - 3 * HOUR).toISOString(),
        }),
      ]);
      const before = readFileSync(budgetLedgerPath(dir), 'utf8');
      const ctx = makeContext(async () => ({ ok: false }));

      runPaneMaintenance(ctx, cfgFor(dir), HOST_BUDGET_RECONCILE_INTERVAL_MS);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(before);
    });
  });

  it('a coordinated worker reconciles its own coordination dir, never the machine ledger (WL-0MXPECNEM001ZNG8)', async () => {
    // The harness pattern that produced the live epoch-1970 `sweep` rows: a
    // worker in coordination mode with a tmp `coordinationDir` (+ a mocked
    // empty/other pane list) but the non-tmp placeholder `cwd: '/repo'`.
    // Re-deriving the ledger dir from `cfg.cwd` resolved to the LIVE machine
    // ledger and swept its real confirmed entries, recording the fake-timer
    // `at` (1970-01-01). The pass must target the worker's coordination dir.
    await withMachineDir(async (machineDir) => {
      const coordDir = mkdtempSync(join(tmpdir(), 'reconcile-coord-dir-'));
      try {
        writeBudgetLedger(machineDir, [
          makeBudgetEntry({ itemId: 'WL-MACHINE', paneId: 'p:machine' }),
        ]);
        writeBudgetLedger(coordDir, [makeBudgetEntry({ itemId: 'WL-COORD', paneId: 'p:coord' })]);
        const ctx = makeContext(
          async () => ({
            ok: true,
            count: 1,
            records: [{ paneId: 'p:other', label: implementPane('WL-EXTRA') }],
          }),
          coordDir,
        );

        runPaneMaintenance(ctx, cfgFor('/repo'), HOST_BUDGET_RECONCILE_INTERVAL_MS);
        await new Promise((resolve) => setTimeout(resolve, 20));

        // The worker's OWN coordination-dir ledger was reconciled...
        expect(readBudgetLedger(coordDir)?.entries.some((e) => e.itemId === 'WL-COORD')).toBe(false);
        // ...and the machine ledger was never the target.
        expect(readBudgetLedger(machineDir)?.entries.map((e) => e.itemId)).toEqual(['WL-MACHINE']);
      } finally {
        rmSync(coordDir, { recursive: true, force: true });
      }
    });
  });

  it('a non-existent placeholder root never resolves to the machine ledger (WL-0MXPECNEM001ZNG8)', () => {
    // Legacy/unpinned harness: `/repo` does not exist on disk, so it is not a
    // production worklog root — resolveEffectiveDir keeps it sandboxed to
    // itself instead of resolving the live machine ledger (where a fake-clock
    // tick swept real entries and wrote 1970-dated reconcile-sweep rows).
    expect(resolveEffectiveDir('/repo')).toBe('/repo');
  });

  it('a tmp worker root is sandboxed: the pass reconciles the ROOT ledger, never the machine ledger (test isolation)', async () => {
    // A worker whose cwd is a tmp dir (every `downtime-worker*.test.ts`
    // harness) must NOT reconcile the shared machine ledger at
    // `~/.herdr/downtime`: the real herdr worker and parallel vitest workers
    // contend on its lock (`O_EXCL`, no retry), so a contention/write failure
    // wrote a `host-budget-reconcile-failed` DECISION entry into the test
    // root's coordination log — the 'expected [decision] length 1 but got 2'
    // paced-tick flake (WL-0MWJPVWB6002208H). The same pass also SWEEPS real
    // confirmed ledger entries against the test mocks' empty pane list. The
    // coordination FILE already sandboxes tmp roots (`resolveEffectiveDir`);
    // the budget ledger must resolve through the SAME policy.
    const root = mkdtempSync(join(tmpdir(), 'reconcile-root-sandbox-'));
    try {
      writeBudgetLedger(root, [makeBudgetEntry({ itemId: 'WL-ROOT', paneId: 'p:root' })]);
      const ctx = makeContext(async () => ({
        ok: true,
        count: 1,
        records: [{ paneId: 'p:other', label: implementPane('WL-EXTRA') }],
      }));
      const tmpCfg = { cwd: root, paneClose: undefined } as unknown as OrchestratorConfig;

      runPaneMaintenance(ctx, tmpCfg, HOST_BUDGET_RECONCILE_INTERVAL_MS);
      await new Promise((resolve) => setTimeout(resolve, 20));

      // The ROOT ledger was reconciled — the confirmed entry's pane `p:root`
      // is not in the live list, so it was swept from the ROOT ledger.
      expect(readBudgetLedger(root)?.entries.some((e) => e.itemId === 'WL-ROOT')).toBe(false);
      // The machine ledger carries no trace of the root entry (and was never
      // the reconciliation target).
      const machine = readBudgetLedger(getMachineCoordinationDir());
      expect((machine?.entries ?? []).some((e) => e.itemId === 'WL-ROOT')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── Finished-session release through the reconcile pass ────────────────
// (WL-0MXP8W0Q5004MTSW / parent AC3). Mirrors `reconcileHostBudgetPass`: the
// finished set is derived from the raw pane records via the shared
// `finishedSessionPaneIds`, the live feed excludes those panes, and the raw
// presence set keeps the still-open pane out of the sweep. The tolerant marker
// placement expectations were committed RED as `it.fails(...)` (repo TDD
// pattern used by WL-0MXP8VWB1004QOFR); implementation child
// WL-0MXP8W67C002WS2P flipped them to plain `it(...)`.

const TOLERANT_FINISHED_TEXT =
  '## Summary\n\nWork complete.\n\n</end_session>\n\nWL-FIN: finished the task';

function reconcilePaneRecord(
  paneId: string,
  itemId: string,
  agentStatus: string,
  sessionPath: string,
): HerdrPaneRecord {
  return {
    paneId,
    label: implementPane(itemId),
    agent: 'pi',
    agentStatus,
    agentSession: { agent: 'pi', kind: 'path', value: sessionPath },
  };
}

function reconcileFromRecords(
  dir: string,
  records: readonly HerdrPaneRecord[],
  readFinalText: (sessionPath: string) => string,
) {
  const finishedPaneIds = finishedSessionPaneIds(records, readFinalText);
  const livePanes = liveBudgetPanesFromRecords(records, finishedPaneIds);
  const presentPaneIds = new Set(records.map((record) => record.paneId));
  return reconcileBudgetLedger(livePanes, { dir, now: NOW }, finishedPaneIds, presentPaneIds);
}

describe('finished-session release — marker-finished panes (parent AC3)', () => {
  it('releases a marker-finished entry at `session-finished` and never a genuinely live pane', async () => {
    await withMachineDir((dir) => {
      writeBudgetLedger(dir, [
        makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:fin' }),
        makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'p:live' }),
      ]);
      const records = [
        reconcilePaneRecord('p:fin', 'WL-FIN', 'idle', '/sessions/fin.jsonl'),
        reconcilePaneRecord('p:live', 'WL-LIVE', 'working', '/sessions/live.jsonl'),
      ];
      const outcome = reconcileFromRecords(dir, records, (sessionPath) =>
        sessionPath === '/sessions/fin.jsonl'
          ? 'All done.\n\n</end_session>'
          : 'Still working on it…',
      );

      expect(outcome).toMatchObject({ ran: true, swept: 0, released: 1, failures: [] });
      expect(readBudgetLedger(dir)?.entries.map((entry) => entry.itemId)).toEqual(['WL-LIVE']);
      // The release trail names the `session-finished` reason for the finished
      // entry, not the live one.
      const releaseLines = readBudgetAuditTrail(dir).filter((line) => line.op === 'release');
      expect(releaseLines).toHaveLength(1);
      expect(releaseLines[0]).toMatchObject({
        itemId: 'WL-FIN',
        paneId: 'p:fin',
        reason: 'session-finished',
      });
    });
  });

  it(
    'releases a pane entry finished by the marker plus a trailing closing summary, keeping a live pane',
    async () => {
      await withMachineDir((dir) => {
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-FIN', paneId: 'p:fin' }),
          makeBudgetEntry({ itemId: 'WL-LIVE', paneId: 'p:live' }),
        ]);
        const records = [
          reconcilePaneRecord('p:fin', 'WL-FIN', 'idle', '/sessions/fin.jsonl'),
          reconcilePaneRecord('p:live', 'WL-LIVE', 'working', '/sessions/live.jsonl'),
        ];
        const outcome = reconcileFromRecords(dir, records, (sessionPath) =>
          sessionPath === '/sessions/fin.jsonl' ? TOLERANT_FINISHED_TEXT : 'Still working on it…',
        );

        expect(outcome.released, 'tolerant marker pane entry released').toBe(1);
        expect(readBudgetLedger(dir)?.entries.map((entry) => entry.itemId)).toEqual(['WL-LIVE']);
        expect(readBudgetAuditTrail(dir).filter((line) => line.op === 'release')).toMatchObject([
          { itemId: 'WL-FIN', paneId: 'p:fin', reason: 'session-finished' },
        ]);
      });
    },
  );
});

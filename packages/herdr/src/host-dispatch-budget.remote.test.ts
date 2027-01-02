/**
 * packages/herdr/src/host-dispatch-budget.remote.test.ts — remote-model
 * sessions stop counting against the host dispatch budget
 * (WL-0MY7IEXX50099YJB).
 *
 * Covers the acceptance criteria:
 *  - a live dispatch session that has had a response on a remote route
 *    (`remote:<provider>`, via `isRemoteRoute`) is marked remote from the route
 *    log, even when a later entry reports `local` (a session is local only
 *    until it has had a remote response);
 *  - the exclusion applies on every counting surface (admission, the
 *    interactive over-quota gate and the header counter) for every capped kind;
 *  - it is persisted for the session lifetime (still excluded after a later
 *    `local` route or an unreadable log) and released when the pane closes or
 *    the entry is released;
 *  - fail-open: unknown/no route, an unreadable log and an unknown pane list
 *    keep counting the session;
 *  - uncapped kinds stay uncapped and the audit proxy verdict is untouched.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  HOST_BUDGET_CONFIG_FILE,
  HOST_BUDGET_KINDS,
  release,
  type HostBudgetKind,
  type HostBudgetLivePane,
} from './host-dispatch-budget.js';
import { admitHostDispatch, type HostBudgetAdmission } from './host-dispatch-budget.admission.js';
import { readHostBudgetLiveWork } from './host-dispatch-budget.counting.js';
import {
  HOST_BUDGET_REMOTE_SESSIONS_FILE,
  readRemoteSessionMarks,
  remoteSessionsPath,
} from './host-dispatch-budget.remote.js';
import { prepareInteractiveAgentDispatch } from './host-dispatch-budget.interactive.js';
import { readHostBudgetStatus } from './host-budget-status.js';
import {
  makeBudgetEntry,
  makeLivePaneList,
  withMachineDir,
  writeBudgetLedger,
} from './host-dispatch-budget.fixtures.js';
import {
  isRemoteRoute,
  observedRemoteResponseForSession,
  readLocalRouteLogEntriesSync,
} from './downtime-worker.route-outcome.js';

const NOW = Date.parse('2026-11-13T22:00:00.000Z');

/** A temp worklog root whose `.worklog/local-route.log` can be written. */
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'herdr-budget-remote-root-'));
  mkdirSync(join(root, '.worklog'), { recursive: true });
  return root;
}

/** Write the project route log (JSONL). */
function writeRouteLog(
  root: string,
  lines: readonly { sessionId?: string; route?: string; at?: string }[],
): void {
  writeFileSync(
    join(root, '.worklog', 'local-route.log'),
    lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length > 0 ? '\n' : ''),
    'utf8',
  );
}

/** Write the machine `budget.json` caps. */
function writeCaps(dir: string, caps: Partial<Record<HostBudgetKind, number>>): void {
  writeFileSync(join(dir, HOST_BUDGET_CONFIG_FILE), JSON.stringify(caps) + '\n', 'utf8');
}

/** Dispatcher pane title for any kind (the real decodeable form). */
function paneTitle(kind: HostBudgetKind, itemId: string): string {
  return `Downtime triggered ${kind} Do it - ${itemId}`;
}

/** One live pane joined to its session/root route-log keys. */
function pane(
  kind: HostBudgetKind,
  itemId: string,
  sessionId: string,
  root: string,
  paneId = 'p:1',
): HostBudgetLivePane {
  return { paneId, title: paneTitle(kind, itemId), sessionId, root };
}

describe('route-log remote-response helper', () => {
  it('returns the observed remote response for the session (ignoring other sessions, refused and deferred entries)', () => {
    const entries = [
      { sessionId: 's1', route: 'local' },
      { sessionId: 's2', route: 'remote:other' },
      { sessionId: 's1', route: 'remote' },
      { sessionId: 's1', route: 'local' },
      { sessionId: 's1', route: 'refused' },
      { sessionId: 's1' },
      { sessionId: 's1', route: 'remote:opencode-go' },
    ];
    const observed = observedRemoteResponseForSession(entries, 's1');
    expect(observed).toBe('remote:opencode-go');
    expect(isRemoteRoute(observed)).toBe(true);
    expect(observedRemoteResponseForSession(entries, 's2')).toBe('remote:other');
    expect(observedRemoteResponseForSession(entries, 'missing')).toBeUndefined();
  });

  it('returns undefined when the session has not yet had a remote response', () => {
    const entries = [
      { sessionId: 's1', route: 'local' },
      { sessionId: 's1', route: 'refused' },
      { sessionId: 's1' },
    ];
    expect(observedRemoteResponseForSession(entries, 's1')).toBeUndefined();
  });

  it('sync reader is fail-safe on a missing or unreadable route log', () => {
    const root = makeRoot();
    expect(readLocalRouteLogEntriesSync(root)).toEqual([]);
    writeRouteLog(root, [{ sessionId: 's1', route: 'remote:opencode-go' }]);
    expect(readLocalRouteLogEntriesSync(root)).toHaveLength(1);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('remote marking from the route log (WL-0MY7IEXX50099YJB)', () => {
  it('marks a live session remote and excludes it from the live count and persists the mark', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'remote:opencode-go' }]);
        const entry = makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-1',
          paneId: 'p:1',
          root,
        });
        writeBudgetLedger(dir, [entry]);

        const work = readHostBudgetLiveWork(
          'implement',
          [pane('implement', 'WL-1', 'sess-1', root)],
          { dir, root, now: NOW },
        );

        expect(work.ok && work.live).toBe(0);
        expect(readRemoteSessionMarks(dir).map((m) => m.sessionId)).toEqual(['sess-1']);
        expect(readRemoteSessionMarks(dir)[0]?.paneId).toBe('p:1');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('marks a session that has had a remote response even when a later entry reports local', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [
          { sessionId: 'sess-1', route: 'remote' },
          { sessionId: 'sess-1', route: 'local' },
          { sessionId: 'sess-1', route: 'refused' },
          { sessionId: 'sess-1' },
        ]);
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        const work = readHostBudgetLiveWork(
          'implement',
          [pane('implement', 'WL-1', 'sess-1', root)],
          { dir, root, now: NOW },
        );
        expect(work.ok && work.live).toBe(0);
        expect(readRemoteSessionMarks(dir).map((m) => m.sessionId)).toEqual(['sess-1']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('does not mark a session observed only on local (or with no remote response yet)', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [
          { sessionId: 'sess-1', route: 'local' },
          { sessionId: 'sess-1', route: 'refused' },
          { sessionId: 'sess-1' },
        ]);
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        const work = readHostBudgetLiveWork(
          'implement',
          [pane('implement', 'WL-1', 'sess-1', root)],
          { dir, root, now: NOW },
        );
        expect(work.ok && work.live).toBe(1);
        expect(readRemoteSessionMarks(dir)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));
});

describe('persisted exclusion on every counting surface, every capped kind', () => {
  const cases: HostBudgetKind[] = [...HOST_BUDGET_KINDS];

  for (const kind of cases) {
    it(`${kind}: admission, interactive gate and header counter all exclude a remote session`, () =>
      withMachineDir(async (dir) => {
        const root = makeRoot();
        try {
          writeCaps(dir, { [kind]: 1 });
          writeRouteLog(root, [{ sessionId: `sess-${kind}`, route: 'remote:provider-x' }]);
          const entry = makeBudgetEntry({
            kind,
            itemId: 'WL-REMOTE',
            paneId: 'p:remote',
            root,
          });
          const livePanes = [pane(kind, 'WL-REMOTE', `sess-${kind}`, root, 'p:remote')];

          // Header counter: the remote dispatch does not show as consuming.
          writeBudgetLedger(dir, [entry]);
          const status = readHostBudgetStatus({ dir, root, livePanes, now: NOW });
          expect(status?.[kind]).toEqual({ live: 0, max: 1 });

          // Admission: the slot is free, so a second dispatch of the kind is admitted.
          writeBudgetLedger(dir, [entry]);
          const admission: HostBudgetAdmission = admitHostDispatch(
            {
              kind,
              itemId: 'WL-NEXT',
              instanceId: 'inst-1',
              root,
            },
            {
              dir,
              root,
              livePanes,
              now: NOW,
              env:
                kind === 'audit'
                  ? { ...process.env, HERDR_AUDIT_LOCAL_BUDGET: '1' }
                  : {},
            },
          );
          expect(admission.admitted).toBe(true);
          expect(admission.live).toBe(0);

          // Interactive over-quota gate: below cap ⇒ no dialog, claim proceeds.
          writeBudgetLedger(dir, [entry]);
          const confirm = vi.fn(async () => 'cancel' as const);
          const notify = vi.fn();
          const claim = vi.fn(async () => {});
          const prepared = await prepareInteractiveAgentDispatch(
            `/skill:${kind} WL-NEXT`,
            {
              confirm,
              notify,
              claim,
              readLivePanes: async () => ({ ok: true, panes: livePanes }),
              root,
              instanceId: 'inst-1',
              budget: { dir, root, now: NOW, env: {} },
            },
          );
          expect(prepared.proceed).toBe(true);
          expect(confirm).not.toHaveBeenCalled();
          expect(claim).toHaveBeenCalledTimes(1);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }));
  }

  it('audit proxy verdict is respected unchanged (remote local ledger cannot admit a saturated proxy)', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeCaps(dir, { audit: 1 });
        writeRouteLog(root, [{ sessionId: 'sess-audit', route: 'remote:provider-x' }]);
        // First observe the remote mark via the header.
        writeBudgetLedger(dir, [
          makeBudgetEntry({ kind: 'audit', itemId: 'WL-A', paneId: 'p:a', root }),
        ]);
        const livePanes = [pane('audit', 'WL-A', 'sess-audit', root, 'p:a')];
        expect(readHostBudgetStatus({ dir, root, livePanes, now: NOW })?.audit?.live).toBe(0);
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);

        const admission = admitHostDispatch(
          { kind: 'audit', itemId: 'WL-B', instanceId: 'inst-1', root },
          {
            dir,
            root,
            livePanes,
            now: NOW,
            env: {},
            auditAvailability: {
              status: 'ok',
              availability: { cap: 1, live: 1, available: false },
            },
          },
        );
        expect(admission.admitted).toBe(false);
        expect(admission.reason).toBe('audit-budget-saturated');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('uncapped kinds stay uncapped', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        // Only implement is capped; plan is absent ⇒ unlimited.
        writeCaps(dir, { implement: 1 });
        writeBudgetLedger(dir, []);
        const admission = admitHostDispatch(
          { kind: 'plan', itemId: 'WL-PLAN', instanceId: 'inst-1', root },
          { dir, root, livePanes: [], now: NOW, env: {} },
        );
        expect(admission).toMatchObject({ admitted: true, capped: false });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));
});

describe('lifetime semantics and release', () => {
  it('stays excluded after a later local route or an unreadable log; released when the pane closes', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'remote:provider-x' }]);
        const entry = makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root });
        writeBudgetLedger(dir, [entry]);

        // First observation marks it remote.
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);

        // A later LOCAL route does not re-count it (persisted lifetime mark).
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'local' }]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });

        // An unreadable/missing route log does not re-count it either.
        rmSync(join(root, '.worklog', 'local-route.log'));
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });

        // The pane closes (trusted live list no longer names it) ⇒ mark released.
        expect(
          readHostBudgetLiveWork('implement', [], { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);

        // A fresh local session on the same pane now counts normally.
        writeBudgetLedger(dir, [entry]);
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'local' }]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('a normal release path frees the entry and its remote mark', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'remote:provider-x' }]);
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);

        const released = release(
          { itemId: 'WL-1', kind: 'implement', paneId: 'p:1' },
          { dir, root, now: NOW },
        );
        expect(released).toMatchObject({ ok: true, removed: true, refused: false });
        expect(readRemoteSessionMarks(dir)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));
});

describe('fail-open on unknown route and unknown panes', () => {
  it('counts a session with no route-log entry, a missing log or refused-only entries', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        const entry = makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root });
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];

        // No route log at all.
        writeBudgetLedger(dir, [entry]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);

        // Route log with ONLY refused entries for this session (a deferred
        // attempt says nothing about the route) ⇒ unknown, still counted.
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'refused' }]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('a corrupt marker file fails open (no persisted exclusion ⇒ counted)', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];
        const entry = makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root });
        writeBudgetLedger(dir, [entry]);
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'remote:provider-x' }]);

        // Mark it remote, then corrupt the marker file and make the route log
        // unreadable: an unreadable marker must not exclude the session.
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        writeFileSync(remoteSessionsPath(dir), '{ not json', 'utf8');
        rmSync(join(root, '.worklog', 'local-route.log'));
        expect(readRemoteSessionMarks(dir)).toEqual([]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('an unknown pane list never releases a persisted remote mark', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'remote:provider-x' }]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);

        // Unknown pane liveness keeps the persisted mark (and its exclusion).
        expect(
          readHostBudgetLiveWork('implement', undefined, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('unreadable route log (a directory at the path) counts the session as active', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        // A directory where the log file belongs makes the read throw.
        mkdirSync(join(root, '.worklog', 'local-route.log'));
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        const work = readHostBudgetLiveWork(
          'implement',
          [pane('implement', 'WL-1', 'sess-1', root)],
          { dir, root, now: NOW },
        );
        expect(work).toMatchObject({ ok: true, live: 1 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('a live pane without a sessionId stays counted (fail-open)', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'remote:provider-x' }]);
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        const panes = makeLivePaneList([
          { paneId: 'p:1', title: paneTitle('implement', 'WL-1'), root },
        ]);
        const work = readHostBudgetLiveWork('implement', panes, { dir, root, now: NOW });
        expect(work).toMatchObject({ ok: true, live: 1 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));
});

describe('marker file location', () => {
  it('is a distinct file in the machine coordination dir (never the ledger)', () => {
    expect(remoteSessionsPath('/tmp/x')).toBe(join('/tmp/x', HOST_BUDGET_REMOTE_SESSIONS_FILE));
    expect(HOST_BUDGET_REMOTE_SESSIONS_FILE).not.toBe('dispatch-budget.json');
  });
});

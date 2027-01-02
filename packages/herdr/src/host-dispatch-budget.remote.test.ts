/**
 * packages/herdr/src/host-dispatch-budget.remote.test.ts — remote-model
 * sessions stop counting against the host dispatch budget
 * (WL-0MY7IEXX50099YJB).
 *
 * Covers the acceptance criteria:
 *  - a live dispatch session is currently remote when its latest classifiable
 *    route-log responses (`local` / `remote:<provider>`, `refused` and
 *    route-less deferred attempts ignored) end in at least
 *    {@link REMOTE_SESSION_CONFIRMATION_RESPONSES} consecutive remote
 *    responses — a single transient fallback does not release its slot;
 *  - a session whose latest classifiable response is `local` counts as active,
 *    even when it has earlier remote responses (the 2027-01-02 regression: 13
 *    remote fallbacks then a local response must count);
 *  - the exclusion applies on every counting surface (admission, the
 *    interactive over-quota gate and the header counter) for every capped kind;
 *  - current-route semantics: returning to `local`, an unreadable route log, a
 *    corrupt marker file and a released-then-local session all re-count;
 *  - fail-open: unknown/no route, an unreadable log and an unknown pane list
 *    never exclude a session;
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
  REMOTE_SESSION_CONFIRMATION_RESPONSES,
  classifySessionRoute,
  isRemoteRoute,
  readLocalRouteLogEntriesSync,
} from './downtime-worker.route-outcome.js';

const NOW = Date.parse('2026-11-13T22:00:00.000Z');

/** The remote confirmation threshold is 2 (one transient fallback never excludes). */
const REMOTE_CONFIRMATION = REMOTE_SESSION_CONFIRMATION_RESPONSES;

/** A temp worklog root whose `.worklog/local-route.log` can be written. */
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'herdr-budget-remote-root-'));
  mkdirSync(join(root, '.worklog'), { recursive: true });
  return root;
}

/** One route-log line (only the fields the classification reads). */
type RouteLine = { sessionId?: string; route?: string; deferred?: boolean; at?: string };

/** Write the project route log (JSONL). */
function writeRouteLog(root: string, lines: readonly RouteLine[]): void {
  writeFileSync(
    join(root, '.worklog', 'local-route.log'),
    lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length > 0 ? '\n' : ''),
    'utf8',
  );
}

/** n identical local responses for a session. */
function localLines(sessionId: string, n: number): RouteLine[] {
  return Array.from({ length: n }, () => ({ sessionId, route: 'local' }));
}

/** n identical remote responses for a session. */
function remoteLines(sessionId: string, n: number): RouteLine[] {
  return Array.from({ length: n }, () => ({ sessionId, route: 'remote:opencode-go' }));
}

/** Write the machine `budget.json` caps. */
function writeCaps(dir: string, caps: Partial<Record<HostBudgetKind, number>>): void {
  writeFileSync(join(dir, HOST_BUDGET_CONFIG_FILE), JSON.stringify(caps) + '\n', 'utf8');
}

/** Write a stale persisted marker claiming these sessions are remote. */
function writeMarker(
  dir: string,
  marks: readonly {
    sessionId: string;
    paneId?: string;
    root?: string;
    route?: string;
    markedAt?: string;
  }[],
): void {
  writeFileSync(
    remoteSessionsPath(dir),
    JSON.stringify({
      version: 1,
      sessions: marks.map((mark) => ({
        ...mark,
        route: mark.route ?? 'remote:opencode-go',
        markedAt: mark.markedAt ?? '2026-11-13T00:00:00.000Z',
      })),
    }) + '\n',
    'utf8',
  );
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

describe('route-log current-route classification helper', () => {
  it('confirms remote only after consecutive remote responses at the tail', () => {
    expect(REMOTE_CONFIRMATION).toBe(2);

    // A single transient fallback mid-turn does not release the slot.
    const singleFallback = classifySessionRoute(
      [
        { sessionId: 's1', route: 'local' },
        { sessionId: 's1', route: 'remote' },
      ],
      's1',
    );
    expect(singleFallback).toEqual({
      latestRoute: 'remote',
      consecutiveRemote: 1,
      remote: false,
    });

    // Two consecutive remote responses at the tail confirm remote.
    const confirmed = classifySessionRoute(
      [
        { sessionId: 's1', route: 'local' },
        { sessionId: 's1', route: 'remote' },
        { sessionId: 's1', route: 'remote:opencode-go' },
      ],
      's1',
    );
    expect(confirmed).toEqual({
      latestRoute: 'remote:opencode-go',
      consecutiveRemote: 2,
      remote: true,
    });
    expect(isRemoteRoute(confirmed.latestRoute)).toBe(true);

    // Returning to local re-counts immediately (latest classifiable is local).
    const returnedLocal = classifySessionRoute(
      [
        { sessionId: 's1', route: 'remote' },
        { sessionId: 's1', route: 'remote' },
        { sessionId: 's1', route: 'local' },
      ],
      's1',
    );
    expect(returnedLocal).toEqual({
      latestRoute: 'local',
      consecutiveRemote: 0,
      remote: false,
    });
  });

  it('ignores refused, route-less deferred and other-session entries', () => {
    const entries: RouteLine[] = [
      { sessionId: 's1', route: 'remote' },
      { sessionId: 's1', route: 'refused' },
      { sessionId: 's1', deferred: true },
      { sessionId: 's2', route: 'remote:other' },
    ];
    // One classifiable remote response, the rest say nothing about the route.
    expect(classifySessionRoute(entries, 's1')).toMatchObject({
      consecutiveRemote: 1,
      remote: false,
    });

    // Refused/deferred entries between responses neither count nor reset.
    const withTwoRemote = classifySessionRoute(
      [
        { sessionId: 's1', route: 'remote' },
        { sessionId: 's1', route: 'refused' },
        { sessionId: 's1', deferred: true },
        { sessionId: 's1', route: 'remote:opencode-go' },
      ],
      's1',
    );
    expect(withTwoRemote).toMatchObject({
      latestRoute: 'remote:opencode-go',
      consecutiveRemote: 2,
      remote: true,
    });
  });

  it('the repro shape (remote fallbacks then a latest local response) counts as local', () => {
    // herdr-1798875607-4076136-9811 had 36 local, 13 remote, latest local.
    const entries: RouteLine[] = [
      ...localLines('s1', 36),
      ...remoteLines('s1', 13),
      { sessionId: 's1', route: 'local' },
    ];
    expect(classifySessionRoute(entries, 's1')).toEqual({
      latestRoute: 'local',
      consecutiveRemote: 0,
      remote: false,
    });
  });

  it('a genuinely remote-dominated session (56 remote responses) is remote', () => {
    const entries = remoteLines('s1', 56);
    expect(classifySessionRoute(entries, 's1')).toEqual({
      latestRoute: 'remote:opencode-go',
      consecutiveRemote: 56,
      remote: true,
    });
  });

  it('returns not-remote for a session with no classifiable response', () => {
    for (const entries of [
      [] as RouteLine[],
      [{ sessionId: 's1', route: 'refused' }] as RouteLine[],
      [{ sessionId: 's1', deferred: true }] as RouteLine[],
      [{ sessionId: 's2', route: 'remote:opencode-go' }] as RouteLine[],
    ]) {
      expect(classifySessionRoute(entries, 's1').remote).toBe(false);
    }
    expect(classifySessionRoute([{ sessionId: 's1', route: 'local' }], '').remote).toBe(false);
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
        writeRouteLog(root, remoteLines('sess-1', 2));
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
        expect(readRemoteSessionMarks(dir)[0]?.route).toBe('remote:opencode-go');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('does not mark a session observed only on local, refused or deferred attempts', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [
          { sessionId: 'sess-1', route: 'local' },
          { sessionId: 'sess-1', route: 'local' },
          { sessionId: 'sess-1', route: 'refused' },
          { sessionId: 'sess-1', deferred: true },
        ]);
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

  it('a single transient remote fallback does not release the slot (hysteresis)', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [
          ...localLines('sess-1', 5),
          { sessionId: 'sess-1', route: 'remote:opencode-go', fallbackReason: 'too_large' },
        ]);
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

  it('the 2027-01-02 regression repro (remote fallbacks then latest local) counts as active', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [
          ...localLines('sess-1', 36),
          ...remoteLines('sess-1', 13),
          { sessionId: 'sess-1', route: 'local' },
        ]);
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

  it('a stale persisted mark for a session that has returned to local re-counts and is cleared', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, [
          ...remoteLines('sess-1', 5),
          { sessionId: 'sess-1', route: 'local' },
        ]);
        writeMarker(dir, [{ sessionId: 'sess-1', paneId: 'p:1', root }]);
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

  it('a genuinely remote-dominated session (56 remote responses) is excluded', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        writeRouteLog(root, remoteLines('sess-1', 56));
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        const work = readHostBudgetLiveWork(
          'implement',
          [pane('implement', 'WL-1', 'sess-1', root)],
          { dir, root, now: NOW },
        );
        expect(work).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));
});

describe('exclusion on every counting surface, every capped kind', () => {
  const cases: HostBudgetKind[] = [...HOST_BUDGET_KINDS];

  for (const kind of cases) {
    it(`${kind}: admission, interactive gate and header counter all exclude a remote session`, () =>
      withMachineDir(async (dir) => {
        const root = makeRoot();
        try {
          writeCaps(dir, { [kind]: 1 });
          writeRouteLog(root, remoteLines(`sess-${kind}`, 2));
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
        writeRouteLog(root, remoteLines('sess-audit', 2));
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

describe('current-route semantics and release', () => {
  it('returning to local re-counts, an unreadable log re-counts and a closed pane releases', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];
        writeRouteLog(root, remoteLines('sess-1', 2));
        const entry = makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root });
        writeBudgetLedger(dir, [entry]);

        // Initially remote: excluded and persisted (diagnostic).
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);

        // Returning to LOCAL re-counts on the next read and clears the mark.
        writeRouteLog(root, [
          ...remoteLines('sess-1', 2),
          { sessionId: 'sess-1', route: 'local' },
        ]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);

        // Re-confirm remote, then make the route log unreadable: fail-open.
        writeRouteLog(root, remoteLines('sess-1', 2));
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        rmSync(join(root, '.worklog', 'local-route.log'));
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);

        // Pane closes (trusted live list no longer names it) ⇒ state released.
        writeRouteLog(root, remoteLines('sess-1', 2));
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);
        expect(
          readHostBudgetLiveWork('implement', [], { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);

        // A released-then-local session on the same pane re-counts.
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
        writeRouteLog(root, remoteLines('sess-1', 2));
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

  it('an unknown pane list re-validates the persisted mark against the current route', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];
        writeBudgetLedger(dir, [
          makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root }),
        ]);
        writeRouteLog(root, remoteLines('sess-1', 2));
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        expect(readRemoteSessionMarks(dir)).toHaveLength(1);

        // Still remote ⇒ still excluded with an unknown pane list.
        expect(
          readHostBudgetLiveWork('implement', undefined, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });

        // Now the route log says local ⇒ counts active (no stale exclusion).
        writeRouteLog(root, [
          ...remoteLines('sess-1', 2),
          { sessionId: 'sess-1', route: 'local' },
        ]);
        expect(
          readHostBudgetLiveWork('implement', undefined, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });

        // And with the route log unreadable it counts active too.
        writeRouteLog(root, remoteLines('sess-1', 2));
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 0 });
        rmSync(join(root, '.worklog', 'local-route.log'));
        expect(
          readHostBudgetLiveWork('implement', undefined, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));
});

describe('fail-open on unknown route and unknown panes', () => {
  it('counts a session with no route-log entry, a missing log or refused/deferred-only entries', () =>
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

        // Route log with ONLY refused/deferred entries for this session (a
        // deferred attempt says nothing about the route) ⇒ unknown, still counted.
        writeRouteLog(root, [
          { sessionId: 'sess-1', route: 'refused' },
          { sessionId: 'sess-1', deferred: true },
        ]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
        expect(readRemoteSessionMarks(dir)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('a corrupt marker file never excludes a session', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        const livePanes = [pane('implement', 'WL-1', 'sess-1', root)];
        const entry = makeBudgetEntry({ itemId: 'WL-1', paneId: 'p:1', root });
        writeBudgetLedger(dir, [entry]);
        writeRouteLog(root, [{ sessionId: 'sess-1', route: 'local' }]);
        writeFileSync(remoteSessionsPath(dir), '{ not json', 'utf8');
        expect(readRemoteSessionMarks(dir)).toEqual([]);
        expect(
          readHostBudgetLiveWork('implement', livePanes, { dir, root, now: NOW }),
        ).toMatchObject({ ok: true, live: 1 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }));

  it('an unreadable route log (a directory at the path) counts the session as active', () =>
    withMachineDir((dir) => {
      const root = makeRoot();
      try {
        // A directory where the log file belongs makes the read throw.
        mkdirSync(join(root, '.worklog', 'local-route.log'));
        writeMarker(dir, [{ sessionId: 'sess-1', paneId: 'p:1', root }]);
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
        writeRouteLog(root, remoteLines('sess-1', 2));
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

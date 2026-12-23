/**
 * packages/herdr/src/downtime-watchdog.snapshot.test.ts — read-only snapshot
 * collector tests for the machine-level downtime-dispatch watchdog
 * (WL-0MXZCT4BD0088C25).
 *
 * Pins:
 *  - every observed source is read through the injected `WatchdogDeps`
 *    boundary and mapped into the snapshot shape (lease, coordination entries,
 *    check-in liveness, cursor, budget ledger/caps, dispatch logs, rotated
 *    coordination logs, offered-item re-reads, panes, proxy status, audit
 *    availability, host CPU, holds);
 *  - leader-root resolution matches the lease `leaderId` to the newest
 *    `instanceId` decision row across roots;
 *  - the collector is strictly read-only: zero `writeCursor` calls and every
 *    `exec` argv is on the read-only allow-list;
 *  - fail-open: empty/unreadable sources degrade to absent evidence, never a
 *    throw, and still classify to a single verdict.
 */

import { describe, expect, it } from 'vitest';

import { makeRecordingWatchdogDeps, type RecordingWatchdogDeps } from './downtime-watchdog.fixtures.js';
import { runWatchdog } from './downtime-watchdog.js';
import {
  collectWatchdogSnapshot,
  deriveOfferGateHold,
  isReadOnlyWatchdogExecArgv,
  parseBudgetEvidence,
  parseCodeFreezeStatusText,
  parseCoordinationFile,
  parseCursorSnapshot,
  parseDecisionRows,
  parseDispatchLogText,
  parseLeaderLease,
} from './downtime-watchdog.snapshot.js';
import type { WatchdogDeps, WatchdogExecResult, WatchdogHttpResponse } from './downtime-watchdog.deps.js';

const COORD_DIR = '/coord';
const ALPHA = '/p/alpha';
const BETA = '/p/beta';
const NOW = '2026-12-22T14:00:00.000Z';

// ── A fake read-only world behind the boundary ────────────────────────

interface FakeWorld {
  files: Record<string, string>;
  exec: Array<{ argv: readonly string[]; result: WatchdogExecResult }>;
  http: Array<{ url: string; response: WatchdogHttpResponse }>;
}

function ok(stdout: string): WatchdogExecResult {
  return { ok: true, stdout, stderr: '', exitCode: 0 };
}

function failExec(): WatchdogExecResult {
  return { ok: false, stdout: '', stderr: 'simulated exec failure', exitCode: 1 };
}

function makeWorld(): FakeWorld {
  return {
    files: {
      [`${COORD_DIR}/downtime-leader-lease.json`]: JSON.stringify({
        leaderId: 'inst-a',
        acquiredAt: '2026-12-22T13:59:00.000Z',
        ttlSeconds: 300,
      }),
      [`${COORD_DIR}/downtime-coordination.json`]: JSON.stringify({
        version: 2,
        entries: [
          {
            instanceId: 'inst-a',
            worklogRoot: ALPHA,
            directory: ALPHA,
            assignedAt: '2026-12-21T13:00:00.000Z',
            lastUpdated: '2026-12-22T13:58:00.000Z',
            offers: [
              { kind: 'implement', workItemId: 'ALPHA-1' },
              { kind: 'audit', workItemId: 'ALPHA-2' },
            ],
          },
          {
            instanceId: 'inst-b',
            worklogRoot: BETA,
            directory: BETA,
            assignedAt: '2026-12-21T13:00:00.000Z',
            lastUpdated: '2026-12-22T13:57:00.000Z',
            offers: [{ kind: 'prep', workItemId: 'BETA-1' }],
          },
        ],
        leader: {
          instanceId: 'inst-a',
          worklogRoot: ALPHA,
          lastDecisionReason: 'dependency-blocked',
          lastDecisionAt: '2026-12-22T13:59:30.000Z',
          lastUpdated: '2026-12-22T13:59:00.000Z',
        },
      }),
      [`${COORD_DIR}/downtime-round-robin-by-root.json`]: JSON.stringify({
        version: 2,
        roots: { [ALPHA]: { lastServed: '2026-12-22T12:00:00.000Z' } },
        history: [{ root: ALPHA, at: '2026-12-22T12:00:00.000Z' }],
      }),
      [`${COORD_DIR}/dispatch-budget.json`]: JSON.stringify({
        version: 1,
        entries: [
          {
            kind: 'implement',
            itemId: 'ALPHA-1',
            instanceId: 'inst-a',
            root: ALPHA,
            startedAt: '2026-12-22T13:50:00.000Z',
            heartbeatAt: '2026-12-22T13:59:00.000Z',
          },
          {
            // stale entry beyond the 2 h window ⇒ not live
            kind: 'audit',
            itemId: 'ALPHA-OLD',
            instanceId: 'inst-a',
            root: ALPHA,
            startedAt: '2026-12-22T10:00:00.000Z',
            heartbeatAt: '2026-12-22T10:00:00.000Z',
          },
        ],
      }),
      [`${COORD_DIR}/budget.json`]: JSON.stringify({ implement: 3, audit: 1 }),
      [`${ALPHA}/.worklog/downtime-dispatches.log`]: [
        JSON.stringify({
          itemId: 'ALPHA-1',
          kind: 'implement',
          dispatchedAt: '2026-12-22T13:40:00.000Z',
          title: 'Alpha one',
        }),
        // spawn-failed trace is NOT a real dispatch
        JSON.stringify({
          itemId: 'ALPHA-2',
          kind: 'audit',
          dispatchedAt: '2026-12-22T13:55:00.000Z',
          outcome: 'spawn-failed',
          error: 'boom',
        }),
        JSON.stringify({
          cwd: ALPHA,
          at: '2026-12-22T13:56:00.000Z',
          message: '3 consecutive wl CLI errors — pausing dispatch for 3600000ms',
          attempt: 3,
        }),
      ].join('\n'),
      [`${ALPHA}/.worklog/downtime-coordination.log`]: [
        JSON.stringify({
          kind: 'decision',
          at: '2026-12-22T13:58:00.000Z',
          instanceId: 'inst-a',
          outcome: 'no-dispatch',
          selectedRoot: ALPHA,
          reason: 'dependency-blocked',
        }),
        JSON.stringify({
          kind: 'decision',
          at: '2026-12-22T13:59:30.000Z',
          instanceId: 'inst-a',
          outcome: 'no-dispatch',
          selectedRoot: ALPHA,
          reason: 'dependency-blocked',
        }),
        JSON.stringify({
          kind: 'coordination',
          operation: 'checkin',
          instanceId: 'inst-c',
          at: '2026-12-22T13:59:00.000Z',
        }),
      ].join('\n'),
      // older rotated sibling: read BEFORE the current file chronologically
      [`${ALPHA}/.worklog/downtime-coordination.log.1`]: JSON.stringify({
        kind: 'decision',
        at: '2026-12-22T13:00:00.000Z',
        instanceId: 'inst-a',
        outcome: 'no-dispatch',
        selectedRoot: ALPHA,
        reason: 'idle-age-qualified',
      }),
      [`${BETA}/.worklog/downtime-coordination.log`]: JSON.stringify({
        kind: 'decision',
        at: '2026-12-22T13:57:00.000Z',
        instanceId: 'inst-b',
        outcome: 'no-dispatch',
        selectedRoot: BETA,
        reason: 'beta-only-reason',
      }),
      [`${BETA}/.worklog/code-freeze.json`]: JSON.stringify({ active: false }),
      '/proc/loadavg': '1.50 1.00 0.50 1/100 12345\n',
      '/proc/cpuinfo': 'processor\t: 0\nprocessor\t: 1\n',
    },
    exec: [
      {
        argv: ['herdr', 'pane', 'list'],
        result: ok(
          JSON.stringify({
            result: {
              panes: [
                { pane_id: 'pane-1', label: 'Downtime implement ALPHA-9', agent: 'pi', agent_status: 'working' },
                { pane_id: 'pane-2', label: 'Operator shell' },
              ],
            },
          }),
        ),
      },
      {
        argv: ['wl', '--worklog-dir', `${ALPHA}/.worklog`, 'show', 'ALPHA-1', '--json'],
        result: ok(JSON.stringify({ workItem: { id: 'ALPHA-1', status: 'open', stage: 'plan_complete' } })),
      },
      {
        argv: ['wl', '--worklog-dir', `${ALPHA}/.worklog`, 'dep', 'list', 'ALPHA-1', '--json'],
        result: ok(JSON.stringify({ outbound: [] })),
      },
      {
        argv: ['wl', '--worklog-dir', `${ALPHA}/.worklog`, 'show', 'ALPHA-2', '--json'],
        result: ok(
          JSON.stringify({
            workItem: { id: 'ALPHA-2', status: 'open', needsProducerReview: true },
          }),
        ),
      },
      {
        argv: ['wl', '--worklog-dir', `${ALPHA}/.worklog`, 'dep', 'list', 'ALPHA-2', '--json'],
        result: ok(JSON.stringify({ outbound: [] })),
      },
      {
        argv: ['wl', '--worklog-dir', `${BETA}/.worklog`, 'show', 'BETA-1', '--json'],
        result: ok(JSON.stringify({ workItem: { id: 'BETA-1', status: 'open' } })),
      },
      {
        argv: ['wl', '--worklog-dir', `${BETA}/.worklog`, 'dep', 'list', 'BETA-1', '--json'],
        result: ok(
          JSON.stringify({
            outbound: [{ id: 'BLOCK-1', title: 'Blocker', status: 'blocked', direction: 'depends-on' }],
          }),
        ),
      },
    ],
    http: [
      {
        url: 'http://proxy.test:8000/llama/local/status',
        response: {
          ok: true,
          status: 200,
          body: JSON.stringify({
            llama_server_running: true,
            model_switch_in_progress: false,
            local_active_query: false,
            available_slots: 2,
            total_slots: 4,
            capacity_hint: 'idle',
            local_idle_seconds: 900,
          }),
        },
      },
      {
        url: 'http://proxy.test:8000/llama/local/audit/availability',
        response: {
          ok: true,
          status: 200,
          body: JSON.stringify({ cap: 1, live: 0, available: 1 }),
        },
      },
    ],
  };
}

/** Build the recording deps backed by one fake world. */
function makeDepsFor(world: FakeWorld): RecordingWatchdogDeps {
  const overrides: Partial<WatchdogDeps> = {
    async readState(path: string): Promise<string | null> {
      return world.files[path] ?? null;
    },
    async exec(argv: readonly string[]): Promise<WatchdogExecResult> {
      const hit = world.exec.find(
        (candidate) => JSON.stringify(candidate.argv) === JSON.stringify([...argv]),
      );
      return hit !== undefined ? hit.result : failExec();
    },
    async httpGet(url: string): Promise<WatchdogHttpResponse> {
      const hit = world.http.find((candidate) => candidate.url === url);
      return hit !== undefined ? hit.response : { ok: false, status: 0, body: '' };
    },
  };
  return makeRecordingWatchdogDeps(overrides);
}

const COLLECT_OPTIONS = {
  coordinationDir: COORD_DIR,
  proxyUrl: 'http://proxy.test:8000',
  now: NOW,
};

// ── Collection from a populated fake world ────────────────────────────

describe('snapshot collector — reads every source through the boundary', () => {
  it('maps the coordination file, lease, cursor, budget and holds', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);

    expect(snapshot.observedAt).toBe(NOW);
    expect(snapshot.leaderLease).toEqual({
      leaderId: 'inst-a',
      root: ALPHA,
      updatedAt: '2026-12-22T13:59:00.000Z',
      ttlSeconds: 300,
      expiresAt: '2026-12-22T14:04:00.000Z',
    });
    expect(snapshot.coordinationEntries).toHaveLength(2);
    expect(snapshot.cursorFile).toEqual({
      version: 2,
      roots: { [ALPHA]: { lastServed: '2026-12-22T12:00:00.000Z' } },
      history: [{ root: ALPHA, at: '2026-12-22T12:00:00.000Z' }],
    });
    expect(snapshot.budget).toEqual({
      liveByKind: { implement: 1, audit: 0, plan: 0, intake: 0, 'risk-effort': 0 },
      caps: { implement: 3, audit: 1 },
    });
    expect(snapshot.implementCap).toEqual({ cap: 3, inFlight: 1 });
    expect(snapshot.holds).toEqual({
      codeFreeze: 'not-frozen',
      manualDisable: false,
      quietHours: false,
    });
    expect(snapshot.roots).toEqual(expect.arrayContaining([ALPHA, BETA]));
  });

  it('derives per-offer gate holds from wl show / wl dep list re-reads', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    const alpha = snapshot.coordinationEntries.find((entry) => entry.worklogRoot === ALPHA);
    const beta = snapshot.coordinationEntries.find((entry) => entry.worklogRoot === BETA);
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();

    const alphaHolds = alpha?.gateHolds ?? [];
    // ALPHA-1 is admissible (no hold); ALPHA-2 needs producer review.
    expect(alphaHolds.some((hold) => hold.workItemId === 'ALPHA-1')).toBe(false);
    expect(alphaHolds.find((hold) => hold.workItemId === 'ALPHA-2')?.reason).toBe('producer-review');
    // BETA-1 has a live outbound blocker → dependency-blocked with the blocker named.
    const betaHold = beta?.gateHolds.find((hold) => hold.workItemId === 'BETA-1');
    expect(betaHold?.reason).toBe('dependency-blocked');
    expect(betaHold?.detail).toContain('BLOCK-1');

    const execArgvs = recorder.calls.filter((call) => call.seam === 'exec').map((call) => call.args[0]);
    expect(execArgvs).toContainEqual([
      'wl',
      '--worklog-dir',
      `${ALPHA}/.worklog`,
      'show',
      'ALPHA-1',
      '--json',
    ]);
    expect(execArgvs).toContainEqual([
      'wl',
      '--worklog-dir',
      `${ALPHA}/.worklog`,
      'dep',
      'list',
      'ALPHA-1',
      '--json',
    ]);
  });

  it('reads the dispatch logs for last real dispatch, error pause and wl-error evidence', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.lastDispatchByRoot).toEqual({ [ALPHA]: '2026-12-22T13:40:00.000Z' });
    expect(snapshot.errorPause).toEqual({
      at: '2026-12-22T13:56:00.000Z',
      attempt: 3,
      message: '3 consecutive wl CLI errors — pausing dispatch for 3600000ms',
    });
    expect(snapshot.wlErrorCount).toBe(1);
  });

  it('resolves the leader root from the newest instanceId row and reads its rotated log', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    // inst-a (leader) newest row 13:59:30 on ALPHA beats inst-b 13:57 on BETA.
    expect(snapshot.decisionLogExcerpt.map((row) => row.at)).toEqual([
      '2026-12-22T13:00:00.000Z',
      '2026-12-22T13:58:00.000Z',
      '2026-12-22T13:59:30.000Z',
    ]);
    expect(snapshot.decisionLogExcerpt.map((row) => row.reason)).toEqual([
      'idle-age-qualified',
      'dependency-blocked',
      'dependency-blocked',
    ]);
    // The rotated sibling was read through the boundary.
    const readPaths = recorder.calls
      .filter((call) => call.seam === 'readState')
      .map((call) => call.args[0]);
    expect(readPaths).toContain(`${ALPHA}/.worklog/downtime-coordination.log.1`);
    // The leader's root rows only (no beta-only-reason row).
    expect(snapshot.decisionRowCounts).toEqual({
      'idle-age-qualified': 1,
      'dependency-blocked': 2,
    });
  });

  it('collects instances checking in from fresh entries and recent check-in rows', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.instancesCheckingIn).toEqual(
      expect.arrayContaining(['inst-a', 'inst-b', 'inst-c']),
    );
    expect(snapshot.instancesCheckingIn).toHaveLength(3);
  });

  it('maps panes, proxy status, audit availability and host CPU', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.panes).toEqual([
      { paneId: 'pane-1', label: 'Downtime implement ALPHA-9', kind: 'downtime', alive: true },
      { paneId: 'pane-2', label: 'Operator shell', kind: 'operator', alive: false },
    ]);
    expect(snapshot.proxyStatus).toEqual({
      llamaServerRunning: true,
      availableSlots: 2,
      totalSlots: 4,
      capacityHint: 'idle',
      idleAgeSeconds: 900,
    });
    expect(snapshot.auditAvailability).toEqual({ available: true, cap: 1, live: 0 });
    expect(snapshot.hostCpu).toEqual({ load1: 1.5, cores: 2, percent: 75 });
    expect(snapshot.wlErrorCount).toBe(1);
  });

  it('passes --quiet-hours through to the holds evidence', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, {
      ...COLLECT_OPTIONS,
      quietHours: true,
    });
    expect(snapshot.holds.quietHours).toBe(true);
  });
});

// ── Read-only guarantees ──────────────────────────────────────────────

describe('snapshot collector — strictly read-only', () => {
  it('never calls the mutation seam', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(recorder.mutations).toEqual([]);
  });

  it('every exec argv the collector issues is on the read-only allow-list', async () => {
    const world = makeWorld();
    const recorder = makeDepsFor(world);
    await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    const execCalls = recorder.calls.filter((call) => call.seam === 'exec');
    expect(execCalls.length).toBeGreaterThan(0);
    for (const call of execCalls) {
      expect(isReadOnlyWatchdogExecArgv(call.args[0] as string[])).toBe(true);
    }
  });

  it('the allow-list rejects mutating wl/herdr invocations', () => {
    expect(isReadOnlyWatchdogExecArgv(['herdr', 'pane', 'list'])).toBe(true);
    expect(isReadOnlyWatchdogExecArgv(['herdr', 'pane', 'close', 'pane-1'])).toBe(false);
    expect(isReadOnlyWatchdogExecArgv(['herdr', 'pane', 'spawn'])).toBe(false);
    expect(
      isReadOnlyWatchdogExecArgv(['wl', '--worklog-dir', '/p/.worklog', 'show', 'ID', '--json']),
    ).toBe(true);
    expect(
      isReadOnlyWatchdogExecArgv(['wl', '--worklog-dir', '/p/.worklog', 'dep', 'list', 'ID', '--json']),
    ).toBe(true);
    expect(
      isReadOnlyWatchdogExecArgv([
        'wl',
        '--worklog-dir',
        '/p/.worklog',
        'update',
        'ID',
        '--status',
        'completed',
        '--json',
      ]),
    ).toBe(false);
    expect(
      isReadOnlyWatchdogExecArgv(['wl', '--worklog-dir', '/p/.worklog', 'comment', 'add', 'ID']),
    ).toBe(false);
    expect(isReadOnlyWatchdogExecArgv(['git', 'status'])).toBe(false);
  });
});

// ── Fail-open degradation ─────────────────────────────────────────────

describe('snapshot collector — fail-open on missing/unreadable sources', () => {
  it('degrades to absent evidence on an empty world and still yields one verdict', async () => {
    const recorder = makeRecordingWatchdogDeps({
      readState: async () => null,
      exec: async () => failExec(),
      httpGet: async () => ({ ok: false, status: 0, body: '' }),
    });
    const { snapshot, verdict } = await runWatchdog(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.leaderLease).toBeNull();
    expect(snapshot.coordinationEntries).toEqual([]);
    expect(snapshot.instancesCheckingIn).toEqual([]);
    expect(snapshot.panes).toEqual([]);
    expect(snapshot.proxyStatus.llamaServerRunning).toBe(false);
    expect(snapshot.auditAvailability).toBeNull();
    expect(snapshot.hostCpu).toBeNull();
    expect(snapshot.lastDispatchByRoot).toEqual({});
    expect(snapshot.holds).toEqual({
      codeFreeze: 'not-frozen',
      manualDisable: false,
      quietHours: false,
    });
    expect(verdict.faultClass).toBe('no-leader');
    expect(verdict.stall).toBe(false);
    expect(recorder.mutations).toEqual([]);
  });

  it('tolerates a corrupt coordination file without throwing', async () => {
    const world = makeWorld();
    world.files[`${COORD_DIR}/downtime-coordination.json`] = '{not json';
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.coordinationEntries).toEqual([]);
    expect(snapshot.leaderLease).toEqual({
      leaderId: 'inst-a',
      root: '',
      updatedAt: '2026-12-22T13:59:00.000Z',
      ttlSeconds: 300,
      expiresAt: '2026-12-22T14:04:00.000Z',
    });
  });

  it('aggregates an ambiguous/corrupt code-freeze marker across roots', async () => {
    const world = makeWorld();
    world.files[`${ALPHA}/.worklog/code-freeze.json`] = '{broken';
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.holds.codeFreeze).toBe('ambiguous');
  });

  it('detects the manual-disable marker when present on any root', async () => {
    const world = makeWorld();
    world.files[`${BETA}/.herdr-downtime-disabled`] = '';
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.holds.manualDisable).toBe(true);
  });

  it('records a wl-error gate hold when an offered-item re-read fails', async () => {
    const world = makeWorld();
    // Drop ALPHA-1's wl show response → the exec double fails it.
    world.exec = world.exec.filter(
      (entry) => !(entry.argv[3] === 'show' && entry.argv[4] === 'ALPHA-1'),
    );
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    const alpha = snapshot.coordinationEntries.find((entry) => entry.worklogRoot === ALPHA);
    const hold = alpha?.gateHolds.find((candidate) => candidate.workItemId === 'ALPHA-1');
    expect(hold?.reason).toBe('wl-error');
    // One dispatch-log error entry + one failed wl re-read.
    expect(snapshot.wlErrorCount).toBe(2);
  });

  it('reads lastDispatchByRoot only for roots with a real dispatch', async () => {
    const world = makeWorld();
    world.files[`${ALPHA}/.worklog/downtime-dispatches.log`] = JSON.stringify({
      itemId: 'ALPHA-9',
      kind: 'implement',
      dispatchedAt: '2026-12-22T13:55:00.000Z',
      outcome: 'spawn-failed',
    });
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.lastDispatchByRoot).toEqual({});
  });

  it('uses the leader coordination-log rows only when the leader root has a log', async () => {
    const world = makeWorld();
    // Remove every ALPHA coordination-log file → leader root has no rows; the
    // collector does NOT fabricate a decision history from another root.
    delete world.files[`${ALPHA}/.worklog/downtime-coordination.log`];
    delete world.files[`${ALPHA}/.worklog/downtime-coordination.log.1`];
    const recorder = makeDepsFor(world);
    const snapshot = await collectWatchdogSnapshot(recorder.deps, COLLECT_OPTIONS);
    expect(snapshot.decisionLogExcerpt).toEqual([]);
    expect(snapshot.decisionRowCounts).toEqual({});
  });
});

// ── Pure parser unit tests ────────────────────────────────────────────

describe('collector parsers', () => {
  it('parseLeaderLease is tolerant and fail-open', () => {
    expect(parseLeaderLease(null)).toBeNull();
    expect(parseLeaderLease('not-json')).toBeNull();
    expect(parseLeaderLease('{}')).toBeNull();
    expect(parseLeaderLease(JSON.stringify({ leaderId: 'abc', acquiredAt: 't', ttlSeconds: 300 }))).toEqual({
      leaderId: 'abc',
      acquiredAt: 't',
      ttlSeconds: 300,
    });
    expect(parseLeaderLease(JSON.stringify({ leaderId: 'abc', acquiredAt: 't', ttlSeconds: -1 }))).toEqual({
      leaderId: 'abc',
      acquiredAt: 't',
    });
  });

  it('parseCursorSnapshot migrates the legacy flat v1 map and drops malformed records', () => {
    expect(parseCursorSnapshot(null)).toEqual({ version: 2, roots: {}, history: [] });
    expect(parseCursorSnapshot('garbage')).toEqual({ version: 2, roots: {}, history: [] });
    const legacy = parseCursorSnapshot(
      JSON.stringify({ [ALPHA]: '2026-12-20T23:49:00.000Z', junk: 'not-a-date' }),
    );
    expect(legacy.roots).toEqual({ [ALPHA]: { lastServed: '2026-12-20T23:49:00.000Z' } });
    const v2 = parseCursorSnapshot(
      JSON.stringify({
        version: 2,
        roots: { [ALPHA]: { lastServed: '2026-12-20T23:49:00.000Z' }, bad: { lastServed: 'x' } },
        history: [{ root: ALPHA, at: '2026-12-20T23:49:00.000Z' }, { root: ALPHA, at: 'nope' }],
      }),
    );
    expect(v2.roots).toEqual({ [ALPHA]: { lastServed: '2026-12-20T23:49:00.000Z' } });
    expect(v2.history).toEqual([{ root: ALPHA, at: '2026-12-20T23:49:00.000Z' }]);
  });

  it('parseDispatchLogText separates real dispatches, spawn failures and error entries', () => {
    const raw = [
      JSON.stringify({ itemId: 'A', kind: 'implement', dispatchedAt: '2026-12-22T13:00:00.000Z' }),
      JSON.stringify({
        itemId: 'B',
        kind: 'audit',
        dispatchedAt: '2026-12-22T13:30:00.000Z',
        outcome: 'spawn-failed',
      }),
      JSON.stringify({ entryType: 'pane-close', timestamp: '2026-12-22T13:45:00.000Z' }),
      JSON.stringify({ at: '2026-12-22T13:50:00.000Z', message: 'wl failed', attempt: 2 }),
    ].join('\n');
    const parsed = parseDispatchLogText(raw);
    expect(parsed.lastDispatchAt).toBe('2026-12-22T13:00:00.000Z');
    expect(parsed.errorEntries).toEqual([
      { at: '2026-12-22T13:50:00.000Z', message: 'wl failed', attempt: 2 },
    ]);
    expect(parseDispatchLogText(null)).toEqual({ lastDispatchAt: null, errorEntries: [] });
  });

  it('parseCodeFreezeStatusText is tri-state (ambiguous ⇒ frozen)', () => {
    expect(parseCodeFreezeStatusText(null)).toBe('not-frozen');
    expect(parseCodeFreezeStatusText(JSON.stringify({ active: true }))).toBe('frozen');
    expect(parseCodeFreezeStatusText(JSON.stringify({ active: false }))).toBe('not-frozen');
    expect(parseCodeFreezeStatusText('{broken')).toBe('ambiguous');
    expect(parseCodeFreezeStatusText(JSON.stringify({ active: 'yes' }))).toBe('ambiguous');
  });

  it('parseBudgetEvidence counts only fresh entries and merges config caps over defaults', () => {
    const ledger = JSON.stringify({
      version: 1,
      entries: [
        {
          kind: 'implement',
          itemId: 'A',
          instanceId: 'i',
          root: ALPHA,
          startedAt: '2026-12-22T13:50:00.000Z',
          heartbeatAt: '2026-12-22T13:59:00.000Z',
        },
        {
          kind: 'audit',
          itemId: 'B',
          instanceId: 'i',
          root: ALPHA,
          startedAt: '2026-12-22T08:00:00.000Z',
          heartbeatAt: '2026-12-22T08:00:00.000Z',
        },
      ],
    });
    const evidence = parseBudgetEvidence(ledger, JSON.stringify({ implement: 5 }), Date.parse(NOW));
    expect(evidence).toEqual({
      liveByKind: { implement: 1, audit: 0, plan: 0, intake: 0, 'risk-effort': 0 },
      caps: { implement: 5, audit: 1 },
    });
    expect(parseBudgetEvidence(null, null, 0)).toBeNull();
    expect(parseBudgetEvidence('broken', null, 0)).toBeNull();
    expect(parseBudgetEvidence('{"version":1}', null, 0)).toBeNull();
  });

  it('parseCoordinationFile reads entries, offers and the leader block', () => {
    const parsed = parseCoordinationFile(
      JSON.stringify({
        version: 2,
        entries: [
          {
            instanceId: 'i1',
            directory: '/legacy',
            lastUpdated: '2026-12-22T13:59:00.000Z',
            offers: [{ kind: 'audit', workItemId: 'W1' }, { kind: 'bogus', workItemId: 'W2' }],
          },
          { instanceId: 'i2', worklogRoot: '/p', workItemId: 'W3' },
        ],
        leader: { instanceId: 'i1', worklogRoot: '/p' },
      }),
    );
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0].worklogRoot).toBe('/legacy');
    expect(parsed.entries[0].offers).toEqual([{ kind: 'audit', workItemId: 'W1' }]);
    // Legacy v1 entry: one offer, defaulted bucket.
    expect(parsed.entries[1].offers).toEqual([{ kind: 'implement', workItemId: 'W3' }]);
    expect(parsed.leaderRoot).toBe('/p');
  });

  it('parseDecisionRows skips malformed rows and never fabricates a dispatchingRoot', () => {
    const raw = [
      JSON.stringify({ kind: 'decision', at: '2026-12-22T13:00:00.000Z', outcome: 'no-dispatch', selectedRoot: ALPHA, reason: 'dependency-blocked' }),
      JSON.stringify({ kind: 'decision', at: '2026-12-22T13:01:00.000Z', outcome: 'dispatched', selectedRoot: ALPHA, reason: 'dispatched' }),
      JSON.stringify({ kind: 'decision', at: '2026-12-22T13:02:00.000Z', dispatchingRoot: ALPHA, reason: 'dispatched' }),
      JSON.stringify({ kind: 'coordination', operation: 'checkin', at: '2026-12-22T13:03:00.000Z' }),
      JSON.stringify({ kind: 'decision', at: 'not-a-time', outcome: 'no-dispatch', reason: 'x' }),
      JSON.stringify({ kind: 'decision', at: '2026-12-22T13:04:00.000Z', outcome: 'applied', reason: 'registration' }),
    ].join('\n');
    const rows = parseDecisionRows(raw);
    expect(rows).toHaveLength(2);
    expect(rows[0].row).toEqual({
      at: '2026-12-22T13:00:00.000Z',
      outcome: 'no-dispatch',
      selectedRoot: ALPHA,
      reason: 'dependency-blocked',
    });
    expect(rows[1].row).toEqual({
      at: '2026-12-22T13:02:00.000Z',
      outcome: 'dispatched',
      selectedRoot: null,
      dispatchingRoot: ALPHA,
      reason: 'dispatched',
    });
  });

  it('deriveOfferGateHold applies the gate tokens in order (terminal blockers are not live)', () => {
    const nowMs = Date.parse(NOW);
    const base = { id: 'W1', status: 'open' };
    expect(deriveOfferGateHold(base, [], nowMs)).toBeNull();
    expect(deriveOfferGateHold({ ...base, deletedBy: 'me' }, [], nowMs)?.reason).toBe('not-open');
    expect(deriveOfferGateHold({ ...base, status: 'in-progress' }, [], nowMs)?.reason).toBe('not-open');
    expect(deriveOfferGateHold({ ...base, needsProducerReview: true }, [], nowMs)?.reason).toBe('producer-review');
    expect(deriveOfferGateHold({ ...base, assignee: 'Map' }, [], nowMs)?.reason).toBe('scheduling-hold');
    expect(
      deriveOfferGateHold({ ...base, startOn: '2026-12-23T00:00:00.000Z' }, [], nowMs)?.reason,
    ).toBe('not-started');
    expect(
      deriveOfferGateHold(
        base,
        [{ id: 'B1', title: 'b', status: 'blocked' }],
        nowMs,
      )?.reason,
    ).toBe('dependency-blocked');
    expect(
      deriveOfferGateHold(
        base,
        [{ id: 'B2', title: 'b', status: 'completed' }],
        nowMs,
      ),
    ).toBeNull();
  });
});

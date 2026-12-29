/**
 * packages/herdr/src/downtime-cursor-remediation.test.ts — bounded,
 * allow-listed watchdog cursor remediation (WL-0MXZCT5SA005EBU1).
 *
 * Covers the parent AC3/AC4/AC5 remediation contract:
 *  - non-dry-run `root-starvation` charges ONLY the stuck root's fair-share
 *    cursor under the coordination lock, and a simulated next tick selects
 *    another root;
 *  - the mutation surface is exactly the cursor charge (allow-list pinned by
 *    the safety harness);
 *  - rate limit (one action per (fault class, root) per hour), per-episode
 *    suppression, and two-strike stop + escalation state;
 *  - fail-closed on lock contention, unreadable state and insufficient
 *    decision history;
 *  - dry-run default, global kill switch and per-root allow list;
 *  - state persisted in `watchdog-state.json` and bounded `watchdog.log`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  AI_HELL_ROOT,
  CONTEXT_HUB_ROOT,
  SORRAAGENTS_ROOT,
} from './__fixtures__/watchdog-golden-corpus.js';
import { classifyWatchdogSnapshot } from './downtime-watchdog.classifier.js';
import {
  loadGoldenRootStarvationFixture,
  makeRecordingWatchdogDeps,
} from './downtime-watchdog.fixtures.js';
import {
  WATCHDOG_ACTION_RATE_LIMIT_MS,
  WATCHDOG_DISABLED_MARKER_FILE_NAME,
  WATCHDOG_LOG_FILE_NAME,
  WATCHDOG_LOG_MAX_LINES,
  WATCHDOG_STATE_FILE_NAME,
  parseWatchdogRemediationState,
  remediateWatchdogVerdict,
} from './downtime-watchdog.remediation.js';
import type { WatchdogSnapshot, WatchdogVerdict } from './downtime-watchdog.types.js';
import {
  ROUND_ROBIN_BY_ROOT_FILE_NAME,
  advanceRoot,
  loadFairShareState,
  selectFairShareRoot,
} from './downtime-round-robin-by-root.js';
import { tryAcquireCoordLock } from './coordination.js';
import {
  createProductionWatchdogDeps,
  runWatchdogCli,
} from '../../../scripts/downtime-watchdog.js';

const T0 = '2026-12-22T14:00:00.000Z';
const T1 = new Date(Date.parse(T0) + WATCHDOG_ACTION_RATE_LIMIT_MS).toISOString();
const T2 = new Date(Date.parse(T1) + WATCHDOG_ACTION_RATE_LIMIT_MS).toISOString();
const T_HALF = new Date(Date.parse(T0) + WATCHDOG_ACTION_RATE_LIMIT_MS / 2).toISOString();

function goldenVerdict(): WatchdogVerdict {
  return classifyWatchdogSnapshot(loadGoldenRootStarvationFixture() as WatchdogSnapshot);
}

/** In-memory state/log store behind the recording deps double. */
function makeStatefulDeps(overrides: Parameters<typeof makeRecordingWatchdogDeps>[0] = {}) {
  const files = new Map<string, string>();
  const recorder = makeRecordingWatchdogDeps({
    readState: async (p) => files.get(p) ?? null,
    writeState: async (p, content) => {
      files.set(p, content);
      return true;
    },
    appendLog: async (p, line) => {
      const prev = files.get(p) ?? '';
      files.set(p, `${prev}${line}\n`);
      return true;
    },
    ...overrides,
  });
  return { recorder, files };
}

function statePath(dir = '/coord'): string {
  return path.join(dir, WATCHDOG_STATE_FILE_NAME);
}

function logPath(dir = '/coord'): string {
  return path.join(dir, WATCHDOG_LOG_FILE_NAME);
}

describe('watchdog remediation — dry-run default, kill switch and allow list', () => {
  it('dry-run is the default: no mutation, no state write, no log append', async () => {
    const verdict = goldenVerdict();
    const recorder = makeRecordingWatchdogDeps();
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: verdict.observedAt,
    });
    expect(outcome.reason).toBe('dry-run');
    expect(outcome.attempted).toBe(false);
    expect(outcome.applied).toBe(false);
    expect(recorder.mutations).toEqual([]);
    expect(recorder.stateWrites).toEqual([]);
    expect(recorder.logAppends).toEqual([]);
  });

  it('the global kill-switch marker gates remediation even when --apply is set', async () => {
    const verdict = goldenVerdict();
    const recorder = makeRecordingWatchdogDeps({
      readState: async (p) =>
        p.endsWith(WATCHDOG_DISABLED_MARKER_FILE_NAME) ? '' : null,
    });
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: verdict.observedAt,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('kill-switch');
    expect(outcome.attempted).toBe(false);
    expect(recorder.mutations).toEqual([]);
  });

  it('the per-root allow list is fail-closed: an empty list allows nothing', async () => {
    const verdict = goldenVerdict();
    const recorder = makeRecordingWatchdogDeps();
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: verdict.observedAt,
      dryRun: false,
      allowedRoots: [],
    });
    expect(outcome.reason).toBe('root-not-allowed');
    expect(outcome.attempted).toBe(false);
    expect(recorder.mutations).toEqual([]);
  });

  it('a root on the allow list is charged exactly once', async () => {
    const verdict = goldenVerdict();
    const { recorder } = makeStatefulDeps();
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: verdict.observedAt,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('applied');
    expect(outcome.attempted).toBe(true);
    expect(outcome.applied).toBe(true);
    expect(outcome.mutationSeam).toBe('writeCursor');
    expect(recorder.mutations).toHaveLength(1);
    expect(recorder.mutations[0]?.args[0]).toMatchObject({
      coordinationDir: '/coord',
      root: AI_HELL_ROOT,
      now: verdict.observedAt,
    });
  });
});

describe('watchdog remediation — allow-list and fail-closed preconditions', () => {
  it('only root-starvation is remediable; other stall classes are report-only', async () => {
    const verdict = goldenVerdict();
    const recorder = makeRecordingWatchdogDeps();
    const unknownStall: WatchdogVerdict = {
      ...verdict,
      faultClass: 'unknown-stall',
      stall: true,
    };
    const outcome = await remediateWatchdogVerdict(recorder.deps, unknownStall, {
      coordinationDir: '/coord',
      now: verdict.observedAt,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('no-allowlisted-remediation');
    expect(outcome.attempted).toBe(false);
    expect(recorder.mutations).toEqual([]);
  });

  it('lock contention fails closed: reported, no success recorded', async () => {
    const verdict = goldenVerdict();
    const { recorder, files } = makeStatefulDeps({
      writeCursor: async () => ({ ok: false, lockAcquired: false }),
    });
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('lock-contended');
    expect(outcome.applied).toBe(false);
    expect(outcome.lockAcquired).toBe(false);
    expect(outcome.escalated).toBe(false);
    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    expect(state?.lastActionByKey[`root-starvation|${AI_HELL_ROOT}`]).toMatchObject({
      outcome: 'lock-contended',
      ok: false,
      lockAcquired: false,
    });
  });

  it('unreadable state fails closed: no mutation and no state overwrite', async () => {
    const verdict = goldenVerdict();
    const recorder = makeRecordingWatchdogDeps({
      readState: async (p) => (p.endsWith(WATCHDOG_STATE_FILE_NAME) ? '{not json' : null),
    });
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('unreadable-state');
    expect(outcome.attempted).toBe(false);
    expect(recorder.mutations).toEqual([]);
    expect(recorder.stateWrites).toEqual([]);
  });

  it('insufficient decision history fails closed', async () => {
    const verdict = goldenVerdict();
    const recorder = makeRecordingWatchdogDeps();
    const thin: WatchdogVerdict = {
      ...verdict,
      evidence: { ...verdict.evidence, dominantReasonCount: 1 },
    };
    const outcome = await remediateWatchdogVerdict(recorder.deps, thin, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('insufficient-decision-history');
    expect(outcome.attempted).toBe(false);
    expect(recorder.mutations).toEqual([]);
  });

  it('a root-starvation verdict without stuckRoot fails closed', async () => {
    const verdict = goldenVerdict();
    const recorder = makeRecordingWatchdogDeps();
    const noRoot: WatchdogVerdict = {
      ...verdict,
      evidence: { ...verdict.evidence, stuckRoot: undefined },
    };
    const outcome = await remediateWatchdogVerdict(recorder.deps, noRoot, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('insufficient-decision-history');
    expect(recorder.mutations).toEqual([]);
  });
});

describe('watchdog remediation — bounds, suppression and escalation state', () => {
  it('rate-limits to one action per (fault class, root) per hour', async () => {
    const verdict = goldenVerdict();
    const { recorder } = makeStatefulDeps();
    const first = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(first.reason).toBe('applied');
    const suppressed = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T_HALF,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(suppressed.reason).toBe('rate-limited');
    expect(recorder.mutations).toHaveLength(1);
    const nextHour = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T1,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(nextHour.reason).toBe('applied');
    expect(recorder.mutations).toHaveLength(2);
  });

  it('stops after two consecutive failed actions and records escalation state', async () => {
    const verdict = goldenVerdict();
    const { recorder, files } = makeStatefulDeps({
      writeCursor: async () => ({ ok: false, lockAcquired: false }),
    });
    const first = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(first.reason).toBe('lock-contended');
    expect(first.escalated).toBe(false);
    const second = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T1,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(second.reason).toBe('lock-contended');
    expect(second.escalated).toBe(true);
    expect(recorder.mutations).toHaveLength(2);
    const third = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T2,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(third.reason).toBe('escalated');
    expect(recorder.mutations).toHaveLength(2);
    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    expect(state?.episodes[`root-starvation|${AI_HELL_ROOT}`]?.escalated).toBe(true);
    expect(state?.lastEscalationByClass['root-starvation']).toMatchObject({
      root: AI_HELL_ROOT,
    });
  });

  it('stops after two consecutive applied actions that did not resolve the stall', async () => {
    const verdict = goldenVerdict();
    const { recorder } = makeStatefulDeps();
    const first = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(first.reason).toBe('applied');
    expect(first.escalated).toBe(false);
    const second = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T1,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(second.reason).toBe('applied');
    expect(second.escalated).toBe(false);
    const third = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T2,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(third.reason).toBe('escalated');
    expect(third.escalated).toBe(true);
    expect(recorder.mutations).toHaveLength(2);
  });

  it('closes an episode when the fault clears and starts a new episode id on recurrence', async () => {
    const verdict = goldenVerdict();
    const { recorder, files } = makeStatefulDeps();
    const first = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(first.reason).toBe('applied');
    const healthy: WatchdogVerdict = { ...verdict, faultClass: 'none', stall: false };
    const closed = await remediateWatchdogVerdict(recorder.deps, healthy, {
      coordinationDir: '/coord',
      now: T_HALF,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(closed.reason).toBe('no-allowlisted-remediation');
    const stateAfterClose = parseWatchdogRemediationState(files.get(statePath()) as string);
    expect(stateAfterClose?.episodes[`root-starvation|${AI_HELL_ROOT}`]?.active).toBe(false);
    const second = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T2,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(second.reason).toBe('applied');
    expect(second.episodeId).not.toBe(first.episodeId);
  });

  it('persists state and appends a bounded log line for every non-dry-run evaluation', async () => {
    const verdict = goldenVerdict();
    const { recorder, files } = makeStatefulDeps();
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coord',
      now: T0,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.statePersisted).toBe(true);
    expect(outcome.logAppended).toBe(true);
    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    expect(state).not.toBeNull();
    expect(state?.lastActionByKey[`root-starvation|${AI_HELL_ROOT}`]).toMatchObject({
      outcome: 'applied',
      ok: true,
      lockAcquired: true,
      episodeId: outcome.episodeId,
    });
    expect(state?.episodes[`root-starvation|${AI_HELL_ROOT}`]?.id).toBe(outcome.episodeId);
    const log = files.get(logPath()) as string;
    expect(log).toContain('applied');
    expect(log).toContain(`root=${AI_HELL_ROOT}`);
    expect(log.trim().split('\n')).toHaveLength(1);
  });

  it('rejects malformed persisted state shapes', () => {
    expect(parseWatchdogRemediationState('not json')).toBeNull();
    expect(parseWatchdogRemediationState('{"version":2,"episodes":{},"lastActionByKey":{}}')).toBeNull();
    expect(
      parseWatchdogRemediationState(
        '{"version":1,"episodes":{"k":{"id":"x"}},"lastActionByKey":{}}',
      ),
    ).toBeNull();
  });
});

describe('watchdog remediation — production cursor charge and simulated next tick', () => {
  it('charges the stuck root via advanceRoot under the lock and the next tick selects another root', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-cursor-'));
    try {
      const cursor = {
        version: 2,
        roots: {
          [AI_HELL_ROOT]: { lastServed: '2026-12-20T00:00:00.000Z' },
          [SORRAAGENTS_ROOT]: { lastServed: '2026-12-21T00:00:00.000Z' },
          [CONTEXT_HUB_ROOT]: { lastServed: '2026-12-22T00:00:00.000Z' },
        },
        history: [
          { root: AI_HELL_ROOT, at: '2026-12-20T00:00:00.000Z' },
          { root: SORRAAGENTS_ROOT, at: '2026-12-21T00:00:00.000Z' },
          { root: SORRAAGENTS_ROOT, at: '2026-12-21T01:00:00.000Z' },
          { root: CONTEXT_HUB_ROOT, at: '2026-12-22T00:00:00.000Z' },
          { root: CONTEXT_HUB_ROOT, at: '2026-12-22T01:00:00.000Z' },
        ],
      };
      fs.writeFileSync(
        path.join(dir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
        JSON.stringify(cursor),
      );
      const roots = [AI_HELL_ROOT, SORRAAGENTS_ROOT, CONTEXT_HUB_ROOT];
      expect(selectFairShareRoot(dir, roots)).toBe(AI_HELL_ROOT);

      const deps = createProductionWatchdogDeps({ timeoutMs: 100 });
      const result = await deps.writeCursor({
        coordinationDir: dir,
        root: AI_HELL_ROOT,
        now: T0,
      });
      expect(result).toEqual({ ok: true, lockAcquired: true });
      const state = loadFairShareState(dir);
      expect(state.roots[AI_HELL_ROOT]?.lastServed).toBe(T0);
      expect(state.history[state.history.length - 1]).toEqual({ root: AI_HELL_ROOT, at: T0 });
      expect(selectFairShareRoot(dir, roots)).not.toBe(AI_HELL_ROOT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('production writeCursor fails closed under coordination-lock contention', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-lock-'));
    try {
      const release = tryAcquireCoordLock(dir);
      expect(release).not.toBeNull();
      const deps = createProductionWatchdogDeps({ timeoutMs: 100 });
      const result = await deps.writeCursor({
        coordinationDir: dir,
        root: AI_HELL_ROOT,
        now: T0,
      });
      expect(result).toEqual({ ok: false, lockAcquired: false });
      release?.();
      expect(fs.existsSync(path.join(dir, ROUND_ROBIN_BY_ROOT_FILE_NAME))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('advanceRoot reports lock acquisition status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-advance-'));
    try {
      expect(advanceRoot(dir, AI_HELL_ROOT, Date.parse(T0))).toEqual({
        ok: true,
        lockAcquired: true,
      });
      expect(advanceRoot(dir, '', Date.parse(T0))).toEqual({
        ok: false,
        lockAcquired: false,
      });
      const release = tryAcquireCoordLock(dir);
      expect(release).not.toBeNull();
      expect(advanceRoot(dir, AI_HELL_ROOT, Date.parse(T1))).toEqual({
        ok: false,
        lockAcquired: false,
      });
      release?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('production writeState writes atomically and appendLog keeps the last N lines', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-state-'));
    try {
      const deps = createProductionWatchdogDeps({ timeoutMs: 100 });
      const sp = path.join(dir, WATCHDOG_STATE_FILE_NAME);
      expect(await deps.writeState(sp, '{"ok":true}')).toBe(true);
      expect(fs.readFileSync(sp, 'utf8')).toBe('{"ok":true}');

      const lp = path.join(dir, WATCHDOG_LOG_FILE_NAME);
      const seeded = Array.from(
        { length: WATCHDOG_LOG_MAX_LINES },
        (_, i) => `line-${i}`,
      ).join('\n');
      fs.writeFileSync(lp, `${seeded}\n`, 'utf8');
      expect(await deps.appendLog(lp, 'line-new')).toBe(true);
      const lines = fs.readFileSync(lp, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(WATCHDOG_LOG_MAX_LINES);
      expect(lines[0]).toBe('line-1');
      expect(lines[lines.length - 1]).toBe('line-new');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('watchdog remediation — CLI wiring', () => {
  it('defaults to dry-run and reports the remediation outcome in JSON', async () => {
    const recorder = makeRecordingWatchdogDeps({
      readState: async () => null,
      exec: async () => ({ ok: false, stdout: '', stderr: 'absent', exitCode: 1 }),
      httpGet: async () => ({ ok: false, status: 0, body: '' }),
    });
    const result = await runWatchdogCli(
      ['--json', '--coordination-dir', '/coord', '--now', T0],
      recorder.deps,
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as { remediation: { reason: string } };
    expect(parsed.remediation.reason).toBe('dry-run');
    expect(recorder.mutations).toEqual([]);
  });

  it('--apply with --allow-root wires remediation options through the CLI', async () => {
    const recorder = makeRecordingWatchdogDeps({
      readState: async () => null,
      exec: async () => ({ ok: false, stdout: '', stderr: 'absent', exitCode: 1 }),
      httpGet: async () => ({ ok: false, status: 0, body: '' }),
    });
    const result = await runWatchdogCli(
      [
        '--json',
        '--apply',
        '--allow-root',
        AI_HELL_ROOT,
        '--coordination-dir',
        '/coord',
        '--now',
        T0,
      ],
      recorder.deps,
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as { remediation: { reason: string } };
    // The empty world classifies as no-leader, which has no allow-listed remediation.
    expect(parsed.remediation.reason).toBe('no-allowlisted-remediation');
    expect(recorder.mutations).toEqual([]);
  });
});

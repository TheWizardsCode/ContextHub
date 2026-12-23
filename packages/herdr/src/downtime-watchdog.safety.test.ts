/**
 * packages/herdr/src/downtime-watchdog.safety.test.ts — the watchdog safety
 * harness (WL-0MXZCT2TT004XTPJ, parent AC3/AC4, test-first: the harness
 * lands BEFORE any production watchdog code exists so the seam and the
 * allow-list are the contract from day one).
 *
 * Three pins:
 *
 *   1. SEAM ENUMERATION — `watchdogDepsSurface()` enumerates the boundary's
 *      actual method surface; every seam must be classified exactly once as
 *      read-only or mutation, and the registry must match the interface.
 *   2. ALLOW-LIST PINNING — the remediation allow-list is the ONLY mutation
 *      surface: an empty allow-list rejects the cursor charge, the initial
 *      allow-list contains exactly the fair-share cursor charge, and any
 *      mutation seam outside the allow-list is a violation.
 *   3. NO BYPASS — a static scan of the whole watchdog module family proves
 *      no module reaches for a subprocess, network or filesystem-mutation
 *      primitive directly, so every external call MUST go through the
 *      injected boundary; a runtime simulation shows the recording double
 *      captures exactly one allow-listed mutation for the golden
 *      root-starvation remediation.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { AI_HELL_ROOT } from './__fixtures__/watchdog-golden-corpus.js';
import {
  WATCHDOG_BOOKKEEPING_SEAMS,
  WATCHDOG_DEPS_SEAMS,
  WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST,
  WATCHDOG_MUTATION_SEAMS,
  WATCHDOG_NOTIFICATION_SEAMS,
  WATCHDOG_READ_ONLY_SEAMS,
  checkRemediationAllowlist,
  isWatchdogBookkeepingSeam,
  isWatchdogMutationSeam,
  isWatchdogNotificationSeam,
  isWatchdogReadOnlySeam,
  watchdogDepsSurface,
} from './downtime-watchdog.deps.js';
import { classifyWatchdogSnapshot } from './downtime-watchdog.classifier.js';
import { loadGoldenRootStarvationFixture, makeRecordingWatchdogDeps } from './downtime-watchdog.fixtures.js';
import { remediateWatchdogVerdict } from './downtime-watchdog.remediation.js';
import type { WatchdogSnapshot } from './downtime-watchdog.types.js';

// ── 1. Seam enumeration ────────────────────────────────────────────────

describe('WatchdogDeps boundary — seam enumeration', () => {
  it('the surface object exposes exactly the registered seams', () => {
    const surface = Object.keys(watchdogDepsSurface());
    expect([...surface].sort()).toEqual([...WATCHDOG_DEPS_SEAMS].sort());
  });

  it('every seam is classified exactly once as read-only, mutation, bookkeeping or notification', () => {
    for (const seam of WATCHDOG_DEPS_SEAMS) {
      const categories = [
        isWatchdogReadOnlySeam(seam),
        isWatchdogMutationSeam(seam),
        isWatchdogBookkeepingSeam(seam),
        isWatchdogNotificationSeam(seam),
      ].filter(Boolean).length;
      expect(categories, seam).toBe(1);
    }
  });

  it('the read-only, mutation, bookkeeping and notification registries partition the seam set', () => {
    expect(
      [
        ...WATCHDOG_READ_ONLY_SEAMS,
        ...WATCHDOG_MUTATION_SEAMS,
        ...WATCHDOG_BOOKKEEPING_SEAMS,
        ...WATCHDOG_NOTIFICATION_SEAMS,
      ].sort(),
    ).toEqual([...WATCHDOG_DEPS_SEAMS].sort());
  });

  it('bookkeeping seams are NOT remediation mutations and are outside the allow-list', () => {
    for (const seam of WATCHDOG_BOOKKEEPING_SEAMS) {
      expect(isWatchdogMutationSeam(seam), seam).toBe(false);
      expect(WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST).not.toContain(seam);
    }
  });

  it('notification seams are NOT remediation mutations and are outside the allow-list', () => {
    for (const seam of WATCHDOG_NOTIFICATION_SEAMS) {
      expect(isWatchdogMutationSeam(seam), seam).toBe(false);
      expect(WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST).not.toContain(seam);
    }
  });

  it('the surface object carries no seam beyond the mutation registry', () => {
    const surfaceSeams = Object.keys(watchdogDepsSurface());
    const mutationSeams = surfaceSeams.filter(isWatchdogMutationSeam);
    expect(mutationSeams).toEqual([...WATCHDOG_MUTATION_SEAMS]);
  });
});

// ── 2. Allow-list pinning ──────────────────────────────────────────────

describe('remediation allow-list pinning', () => {
  it('an EMPTY allow-list rejects the fair-share cursor charge', () => {
    const verdict = checkRemediationAllowlist(['writeCursor'], []);
    expect(verdict.ok).toBe(false);
    expect(verdict.violations).toEqual(['writeCursor']);
  });

  it('the initial allow-list is EXACTLY the fair-share cursor charge', () => {
    expect([...WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST]).toEqual(['writeCursor']);
  });

  it('the initial allow-list covers every mutation seam the boundary exposes', () => {
    const verdict = checkRemediationAllowlist([...WATCHDOG_MUTATION_SEAMS], WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST);
    expect(verdict.ok).toBe(true);
    expect(verdict.violations).toEqual([]);
  });

  it('the allow-list holds no stale entry that is not a mutation seam', () => {
    for (const entry of WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST) {
      expect(isWatchdogMutationSeam(entry), String(entry)).toBe(true);
    }
  });

  it('a hypothetical future mutation seam outside the allow-list is a violation', () => {
    // Simulates a future seam (e.g. a pane close) being added to the mutation
    // registry without a deliberate allow-list widening: the check fails.
    const verdict = checkRemediationAllowlist(
      [...WATCHDOG_MUTATION_SEAMS, 'hypothetical-pane-close'],
      WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST,
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.violations).toEqual(['hypothetical-pane-close']);
  });

  it('the check is defined over MUTATION seams — read seams fed to it are flagged, so callers filter through the registry first', () => {
    const verdict = checkRemediationAllowlist([...WATCHDOG_READ_ONLY_SEAMS], []);
    // The check is defined over MUTATION seams; passing read seams through a
    // The registry makes the filtering unambiguous: no read seam is a mutation.
    for (const seam of WATCHDOG_READ_ONLY_SEAMS) {
      expect(isWatchdogMutationSeam(seam)).toBe(false);
    }
    expect(verdict.violations).toEqual([...WATCHDOG_READ_ONLY_SEAMS]);
  });
});

// ── 3. No bypass: static scan + runtime simulation ─────────────────────

/**
 * Primitives that would let a module bypass the injected boundary. A
 * watchdog module containing ANY of these tokens fails the scan — the fix is
 * to route the capability through `WatchdogDeps` (widening the seam and the
 * allow-list deliberately), never to weaken the scan.
 */
const FORBIDDEN_BYPASS_TOKENS: readonly string[] = [
  'node:child_process',
  'child_process',
  'node:net',
  'node:dgram',
  'node:http',
  'node:https',
  'node:tls',
  'node:fs',
  'fetch(',
  'XMLHttpRequest',
  'WebSocket',
  'execSync',
  'spawnSync',
  'execFile',
  'writeFileSync',
  'appendFileSync',
  'mkdirSync',
  'mkdtempSync',
  'rmSync',
  'unlinkSync',
  'renameSync',
  'copyFileSync',
  'cpSync',
  'createWriteStream',
];

/** Recursively collect every `*watchdog*.ts` file under `dir`. */
function collectWatchdogFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectWatchdogFiles(full));
    } else if (/\.ts$/.test(entry.name) && /watchdog/i.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

describe('no-bypass enforcement (static scan of the watchdog module family)', () => {
  it('scans a non-empty watchdog family (the guard cannot pass vacuously)', () => {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    const files = collectWatchdogFiles(srcDir);
    expect(files.length).toBeGreaterThanOrEqual(4);
  });

  it('no watchdog module imports or calls a bypass primitive', () => {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const files = collectWatchdogFiles(srcDir);
    for (const file of files) {
      if (path.resolve(file) === selfPath) continue; // this scanner legitimately imports node:fs
      const source = fs.readFileSync(file, 'utf8');
      for (const token of FORBIDDEN_BYPASS_TOKENS) {
        expect(source.includes(token), `${path.basename(file)} contains forbidden bypass token "${token}"`).toBe(false);
      }
    }
  });
});

describe('no-bypass enforcement (runtime simulation through the injected boundary)', () => {
  it('the real remediation flow on the golden fixture touches exactly ONE allow-listed mutation', async () => {
    const golden = loadGoldenRootStarvationFixture();
    const verdict = classifyWatchdogSnapshot(golden as WatchdogSnapshot);
    const recorder = makeRecordingWatchdogDeps();
    const outcome = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: '/coordination/simulated',
      now: golden.observedAt,
      dryRun: false,
      allowedRoots: [AI_HELL_ROOT],
    });
    expect(outcome.reason).toBe('applied');
    expect(outcome.applied).toBe(true);
    expect(recorder.mutations).toHaveLength(1);
    expect(recorder.mutations[0]?.seam).toBe('writeCursor');
    expect(recorder.mutations[0]?.args[0]).toMatchObject({
      root: AI_HELL_ROOT,
      now: golden.observedAt,
    });
    const allowlist = checkRemediationAllowlist(
      recorder.mutations.map((call) => call.seam),
      WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST,
    );
    expect(allowlist.ok).toBe(true);
    // Bookkeeping writes are the watchdog's own state/log, never remediation.
    expect(recorder.stateWrites).toHaveLength(1);
    expect(recorder.logAppends).toHaveLength(1);
    expect(recorder.calls.filter((call) => call.seam === 'exec')).toEqual([]);
  });

  it('the golden root-starvation remediation touches exactly ONE allow-listed mutation', async () => {
    const golden = loadGoldenRootStarvationFixture();
    const recorder = makeRecordingWatchdogDeps();

    // A future classifier reading the golden fixture produces this verdict;
    // the remediation step is the allow-listed cursor charge and nothing else.
    const usedMutationSeams: string[] = [];
    if (golden.expectation.faultClass === 'root-starvation') {
      usedMutationSeams.push('writeCursor');
      const result = await recorder.deps.writeCursor({
        coordinationDir: '/coordination/simulated',
        root: AI_HELL_ROOT,
        now: golden.observedAt,
      });
      expect(result.ok).toBe(true);
      expect(result.lockAcquired).toBe(true);
    }

    expect(recorder.mutations).toHaveLength(1);
    expect(recorder.mutations[0]?.seam).toBe('writeCursor');
    expect(recorder.mutations[0]?.args[0]).toMatchObject({ root: AI_HELL_ROOT, now: golden.observedAt });

    const verdict = checkRemediationAllowlist(
      recorder.mutations.map((call) => call.seam),
      WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST,
    );
    expect(verdict.ok).toBe(true);
    expect(usedMutationSeams).toEqual(['writeCursor']);
  });

  it('read seams are recorded but never count as mutations', async () => {
    const recorder = makeRecordingWatchdogDeps();
    await recorder.deps.exec(['herdr', 'pane', 'list']);
    await recorder.deps.httpGet('http://127.0.0.1:0/llama/local/status');
    await recorder.deps.readState('/state/downtime-leader-lease.json');
    expect(recorder.calls).toHaveLength(3);
    expect(recorder.mutations).toHaveLength(0);
  });

  it('a fail-open cursor charge (lock contention) is recorded and reported honestly', async () => {
    const recorder = makeRecordingWatchdogDeps({
      writeCursor: async () => ({ ok: true, lockAcquired: false }),
    });
    const result = await recorder.deps.writeCursor({
      coordinationDir: '/coordination/simulated',
      root: AI_HELL_ROOT,
      now: '2026-12-22T10:36:00.000Z',
    });
    expect(result.lockAcquired).toBe(false);
    expect(recorder.mutations).toHaveLength(1);
  });

  it('the surface witness throws when a seam is called without injection', () => {
    const surface = watchdogDepsSurface();
    expect(() => surface.writeCursor({ coordinationDir: '/x', root: '/y', now: '2026-12-22T00:00:00.000Z' })).toThrow(/must be injected/);
  });
});
/**
 * packages/herdr/src/host-dispatch-budget.audit-leak.test.ts — the leaked
 * audit-slot detector and its persisted grace window
 * (WL-0MX1V0KT00086GWB, parent WL-0MX1QOWNX003CO98).
 *
 * The observed incident: the proxy kept reporting ONE live audit while the
 * local ledger held ZERO, so every audit offer was refused at the
 * `audit-budget` gate for hours. The divergence log already fired on every
 * admission, but with no persistence signal the disagreement looked identical
 * to a genuinely busy proxy. This suite pins the detector that makes the
 * difference observable:
 *
 *  - a disagreement is only a LEAK once it has persisted for the documented
 *    grace window (AC1), measured from a first-seen timestamp that survives a
 *    restart (the marker under the machine coordination dir);
 *  - the marker is fail-safe (missing/corrupt ⇒ a fresh observation) and is
 *    cleared on recovery, so a restart cannot re-arm the window forever;
 *  - the enriched `audit-budget-divergence` entry names the proxy live count,
 *    the local observation time and the lease/item ids the proxy believes are
 *    live — ONCE per episode, with the existing entry shape preserved;
 *  - a genuinely live proxy audit (a lease whose expiry is still in the
 *    future) never counts as a leak, and the proxy stays authoritative: the
 *    detector NEVER admits a dispatch (AC4).
 *
 * The grace window is injected through an explicit `now` everywhere, and the
 * admission-level cases run against the isolated machine coordination dir from
 * `host-dispatch-budget.fixtures.ts`, so nothing touches `~/.herdr/downtime`.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  AUDIT_LEAK_MARKER_FILE,
  auditLeakMarkerPath,
  clearAuditLeakMarker,
  detectAuditLeak,
  isAuditLeakCandidate,
  observeAuditLeak,
  readAuditLeakMarker,
  withAuditLeakEvidence,
  writeAuditLeakMarker,
} from './host-dispatch-budget.audit-leak.js';
import {
  admitHostDispatch,
  decideAuditAvailability,
  detectAuditDivergence,
  type AuditBudgetLogEvent,
} from './host-dispatch-budget.admission.js';
import {
  AUDIT_LEAK_GRACE_WINDOW_ENV,
  DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS,
  resolveAuditLeakGraceWindowMs,
} from './downtime-worker.constants.js';
import type { AuditAvailability } from './downtime-worker.audit-availability.contract.js';
import type { AuditAvailabilityOutcome } from './downtime-worker.audit-availability.js';
import type { AuditBudgetLocalEvidence } from './downtime-log-budget.js';
import { withMachineDir } from './host-dispatch-budget.fixtures.js';

/** The proxy's leaked-slot verdict: one live audit, nothing available. */
const PROXY_LEAKED: AuditAvailability = { cap: 1, live: 1, available: false };
/** A genuinely idle proxy. */
const PROXY_IDLE: AuditAvailability = { cap: 1, live: 0, available: true };
/** The local ledger side: zero live audits under a `maxAudit: 1` cap. */
const LOCAL_EMPTY: AuditBudgetLocalEvidence = { live: 0, maxAudit: 1 };
/** A fixed anchor so every arithmetic assertion is exact. */
const T0 = 1_800_000_000_000;
/** The documented grace window (10 minutes). */
const WINDOW = DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS;

/** Temp dirs created by a test body, removed afterwards. */
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-audit-leak-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** Write `bytes` verbatim as the marker file (corruption scenarios). */
function writeRawMarker(dir: string, bytes: string): void {
  writeFileSync(auditLeakMarkerPath(dir), bytes, 'utf8');
}

describe('the grace window constant and its env override (AC1)', () => {
  it('documents a 10-minute default — longer than a release race, shorter than the 2 h local stale window', () => {
    expect(DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS).toBe(10 * 60 * 1000);
    // Longer than a dispatch/release race, shorter than the local staleness
    // window that reaps the ledger: the leak must be provable, not a blip.
    expect(DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS).toBeGreaterThan(60_000);
    expect(DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS).toBeLessThan(2 * 60 * 60 * 1000);
  });

  it('reads the env override beside the constant, falling back on absent/blank/invalid values', () => {
    expect(AUDIT_LEAK_GRACE_WINDOW_ENV).toBe('HERDR_AUDIT_LEAK_GRACE_WINDOW_MS');
    expect(resolveAuditLeakGraceWindowMs({})).toBe(DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS);
    expect(resolveAuditLeakGraceWindowMs({ [AUDIT_LEAK_GRACE_WINDOW_ENV]: '30000' })).toBe(30_000);
    expect(resolveAuditLeakGraceWindowMs({ [AUDIT_LEAK_GRACE_WINDOW_ENV]: '  45000 ' })).toBe(45_000);
    for (const invalid of ['', '   ', 'abc', '-1', '0', 'NaN']) {
      expect(
        resolveAuditLeakGraceWindowMs({ [AUDIT_LEAK_GRACE_WINDOW_ENV]: invalid }),
        `override ${JSON.stringify(invalid)} must fall back to the default`,
      ).toBe(DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS);
    }
  });
});

describe('isAuditLeakCandidate — the disagreement shape only (AC1/AC4)', () => {
  it('is a candidate when the proxy reports a live audit while the local ledger holds zero', () => {
    expect(isAuditLeakCandidate(PROXY_LEAKED, LOCAL_EMPTY, T0)).toBe(true);
  });

  it('is never a candidate when the two sides agree', () => {
    expect(isAuditLeakCandidate(PROXY_IDLE, LOCAL_EMPTY, T0)).toBe(false);
    expect(isAuditLeakCandidate(PROXY_LEAKED, { live: 1, maxAudit: 1 }, T0)).toBe(false);
  });

  it('is never a candidate without both sides observable (no fabricated evidence)', () => {
    expect(isAuditLeakCandidate(undefined, LOCAL_EMPTY, T0)).toBe(false);
    expect(isAuditLeakCandidate(PROXY_LEAKED, null, T0)).toBe(false);
  });

  it('is never a candidate while the proxy serves a lease whose expiry is still in the future (AC4)', () => {
    const genuinelyLive: AuditAvailability = {
      ...PROXY_LEAKED,
      leases: [{ id: 'herdr-audit-WL-LIVE', expiresAt: T0 + 5 * 60_000 }],
    };
    expect(isAuditLeakCandidate(genuinelyLive, LOCAL_EMPTY, T0)).toBe(false);
  });

  it('treats an expired lease as stale evidence, not a genuinely live audit', () => {
    const expired: AuditAvailability = {
      ...PROXY_LEAKED,
      leases: [{ id: 'herdr-audit-WL-STUCK', expiresAt: T0 - 60_000 }],
    };
    expect(isAuditLeakCandidate(expired, LOCAL_EMPTY, T0)).toBe(true);
  });
});

describe('detectAuditLeak — the pure grace-window decision (AC1)', () => {
  it('starts a fresh observation at `now` and does not call it a leak yet', () => {
    const observation = detectAuditLeak(PROXY_LEAKED, LOCAL_EMPTY, null, T0);
    expect(observation).not.toBeNull();
    expect(observation).toMatchObject({
      leaking: false,
      announce: false,
      persistedMs: 0,
      observedAt: T0,
      graceWindowMs: WINDOW,
      persisted: { firstSeenAt: T0, announced: false },
    });
  });

  it('does not leak one millisecond before the window and leaks exactly at it', () => {
    const persisted = { firstSeenAt: T0, announced: false };
    const before = detectAuditLeak(PROXY_LEAKED, LOCAL_EMPTY, persisted, T0 + WINDOW - 1);
    expect(before?.leaking).toBe(false);
    expect(before?.persistedMs).toBe(WINDOW - 1);
    expect(before?.announce).toBe(false);

    const at = detectAuditLeak(PROXY_LEAKED, LOCAL_EMPTY, persisted, T0 + WINDOW);
    expect(at?.leaking).toBe(true);
    expect(at?.persistedMs).toBe(WINDOW);
    // First crossing of the window ⇒ this is the one enriched entry.
    expect(at?.announce).toBe(true);
    expect(at?.persisted).toEqual({ firstSeenAt: T0, announced: true });
  });

  it('announces an episode once and never again until recovery clears the marker', () => {
    const announced = detectAuditLeak(
      PROXY_LEAKED,
      LOCAL_EMPTY,
      { firstSeenAt: T0, announced: true },
      T0 + WINDOW + 5 * 60_000,
    );
    expect(announced?.leaking).toBe(true);
    expect(announced?.announce).toBe(false);
    expect(announced?.persistedMs).toBe(WINDOW + 5 * 60_000);
  });

  it('honours an injected grace window (the env override path)', () => {
    const persisted = { firstSeenAt: T0, announced: false };
    expect(detectAuditLeak(PROXY_LEAKED, LOCAL_EMPTY, persisted, T0 + 29_999, 30_000)?.leaking).toBe(false);
    expect(detectAuditLeak(PROXY_LEAKED, LOCAL_EMPTY, persisted, T0 + 30_000, 30_000)?.leaking).toBe(true);
  });

  it('restarts the clock rather than trusting a first-seen timestamp in the future', () => {
    const observation = detectAuditLeak(
      PROXY_LEAKED,
      LOCAL_EMPTY,
      { firstSeenAt: T0 + 60 * 60_000, announced: true },
      T0,
    );
    expect(observation).toMatchObject({
      leaking: false,
      persistedMs: 0,
      persisted: { firstSeenAt: T0, announced: false },
    });
  });

  it('records the lease ids the proxy believes live and derives their item ids', () => {
    const proxy: AuditAvailability = {
      ...PROXY_LEAKED,
      leases: [
        { id: 'herdr-audit-WL-0MX0HTUAO0023VIJ', expiresAt: T0 - 3_600_000 },
        { id: 'herdr-audit-WL-0MX0HTUAO0023VIJ', expiresAt: T0 - 3_600_000 },
        { id: 'some-foreign-lease', expiresAt: T0 - 3_600_000 },
      ],
    };
    const observation = detectAuditLeak(proxy, LOCAL_EMPTY, { firstSeenAt: T0, announced: false }, T0 + WINDOW);
    expect(observation?.leaseIds).toEqual([
      'herdr-audit-WL-0MX0HTUAO0023VIJ',
      'herdr-audit-WL-0MX0HTUAO0023VIJ',
      'some-foreign-lease',
    ]);
    // Only ids following the `herdr-audit-<itemId>` discipline yield an item.
    expect(observation?.itemIds).toEqual(['WL-0MX0HTUAO0023VIJ']);
  });

  it('tolerates a payload with no leases array (id-less evidence)', () => {
    const observation = detectAuditLeak(PROXY_LEAKED, LOCAL_EMPTY, null, T0);
    expect(observation?.leaseIds).toEqual([]);
    expect(observation?.itemIds).toEqual([]);
  });

  it('returns null for every agreeing or unobservable state', () => {
    expect(detectAuditLeak(PROXY_IDLE, LOCAL_EMPTY, null, T0)).toBeNull();
    expect(detectAuditLeak(PROXY_LEAKED, { live: 1, maxAudit: 1 }, null, T0)).toBeNull();
    expect(detectAuditLeak(undefined, LOCAL_EMPTY, null, T0)).toBeNull();
    expect(detectAuditLeak(PROXY_LEAKED, null, null, T0)).toBeNull();
    const genuinelyLive: AuditAvailability = {
      ...PROXY_LEAKED,
      leases: [{ id: 'herdr-audit-WL-LIVE', expiresAt: T0 + 60_000 }],
    };
    expect(detectAuditLeak(genuinelyLive, LOCAL_EMPTY, null, T0)).toBeNull();
  });
});

describe('the first-seen marker is fail-safe and restart-proof (AC1)', () => {
  it('is an absent marker for a missing file', () => {
    const dir = makeTempDir();
    expect(readAuditLeakMarker(dir)).toBeNull();
    expect(readAuditLeakMarker(null)).toBeNull();
  });

  it('treats corrupt or invalid bytes as a fresh observation', () => {
    const dir = makeTempDir();
    for (const bytes of ['', 'not json', '{}', '{"firstSeenAt":"soon"}', '{"firstSeenAt":-5}', '[]']) {
      writeRawMarker(dir, bytes);
      expect(readAuditLeakMarker(dir), `bytes ${JSON.stringify(bytes)}`).toBeNull();
    }
    // A fresh observation then writes a valid marker over the corrupt bytes.
    const observation = observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0, WINDOW);
    expect(observation?.persistedMs).toBe(0);
    expect(readAuditLeakMarker(dir)).toEqual({ firstSeenAt: T0, announced: false });
  });

  it('round-trips and is idempotent: the first observation keeps the original first-seen time', () => {
    const dir = makeTempDir();
    const file = auditLeakMarkerPath(dir);
    expect(file).toBe(join(dir, AUDIT_LEAK_MARKER_FILE));
    expect(writeAuditLeakMarker(dir, { firstSeenAt: T0, announced: false })).toBe(true);
    expect(readAuditLeakMarker(dir)).toEqual({ firstSeenAt: T0, announced: false });

    // Later observations advance `now` but never the first-seen timestamp.
    const observation = observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0 + 60_000, WINDOW);
    expect(observation?.persistedMs).toBe(60_000);
    expect(readAuditLeakMarker(dir)).toEqual({ firstSeenAt: T0, announced: false });
    // Idempotent re-write of identical state is a no-op that still holds.
    expect(writeAuditLeakMarker(dir, { firstSeenAt: T0, announced: false })).toBe(true);
    expect(readAuditLeakMarker(dir)).toEqual({ firstSeenAt: T0, announced: false });
  });

  it('persists the announcement, so a restart cannot repeat the enriched entry mid-episode', () => {
    const dir = makeTempDir();
    observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0, WINDOW);
    const announced = observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0 + WINDOW, WINDOW);
    expect(announced?.announce).toBe(true);

    // "Restart": a fresh call reads the persisted state, window still elapsed.
    const afterRestart = observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0 + WINDOW + 1_000, WINDOW);
    expect(afterRestart?.leaking).toBe(true);
    expect(afterRestart?.announce).toBe(false);
  });

  it('clears the marker on recovery so a later episode re-announces once', () => {
    const dir = makeTempDir();
    observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0, WINDOW);
    expect(observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0 + WINDOW, WINDOW)?.announce).toBe(true);
    expect(existsSync(auditLeakMarkerPath(dir))).toBe(true);

    // Recovery: the proxy stops reporting a live audit (or the local ledger
    // sees its own audit) ⇒ nothing leaking and the marker is cleared.
    expect(observeAuditLeak(dir, PROXY_IDLE, LOCAL_EMPTY, T0 + WINDOW + 1, WINDOW)).toBeNull();
    expect(existsSync(auditLeakMarkerPath(dir))).toBe(false);

    // A fresh episode starts its own clock and announces once at the window.
    const restarted = observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0 + WINDOW + 2, WINDOW);
    expect(restarted?.leaking).toBe(false);
    expect(observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0 + 2 * WINDOW + 2, WINDOW)?.announce).toBe(true);
  });

  it('never treats a genuinely live lease as a leak, and clears any partial episode', () => {
    const dir = makeTempDir();
    observeAuditLeak(dir, PROXY_LEAKED, LOCAL_EMPTY, T0, WINDOW);
    expect(existsSync(auditLeakMarkerPath(dir))).toBe(true);

    const genuinelyLive: AuditAvailability = {
      ...PROXY_LEAKED,
      leases: [{ id: 'herdr-audit-WL-LIVE', expiresAt: T0 + WINDOW + 60_000 }],
    };
    expect(observeAuditLeak(dir, genuinelyLive, LOCAL_EMPTY, T0 + WINDOW, WINDOW)).toBeNull();
    expect(existsSync(auditLeakMarkerPath(dir))).toBe(false);
  });

  it('clears best-effort without throwing when the marker directory is unresolvable', () => {
    expect(() => clearAuditLeakMarker(null)).not.toThrow();
    expect(() => clearAuditLeakMarker(join(makeTempDir(), 'missing-subdir'))).not.toThrow();
  });

  it('fails open on an unwritable marker dir: observation still reported, no crash', () => {
    // A FILE where the directory should be: mkdir fails, the observation is
    // still returned (logging/evidence is never a gate).
    const fileAsDir = join(makeTempDir(), 'not-a-dir');
    writeFileSync(fileAsDir, 'x', 'utf8');
    const observation = observeAuditLeak(fileAsDir, PROXY_LEAKED, LOCAL_EMPTY, T0, WINDOW);
    expect(observation?.leaking).toBe(false);
  });
});

describe('additive divergence evidence (AC1)', () => {
  it('keeps the existing divergence shape and adds `leak` only when supplied', () => {
    const outcome: AuditAvailabilityOutcome = { status: 'ok', availability: PROXY_LEAKED };
    const base = detectAuditDivergence(outcome, LOCAL_EMPTY, decideAuditAvailability(outcome));
    expect(base).toEqual({
      proxy: { live: 1, cap: 1, available: false },
      local: { live: 0, maxAudit: 1 },
    });
    expect(base).not.toHaveProperty('leak');

    const observation = detectAuditLeak(PROXY_LEAKED, LOCAL_EMPTY, { firstSeenAt: T0, announced: false }, T0 + WINDOW);
    const enriched = withAuditLeakEvidence(base!, observation);
    expect(enriched).toMatchObject({
      proxy: { live: 1, cap: 1, available: false },
      local: { live: 0, maxAudit: 1 },
      leak: {
        proxyLive: 1,
        localObservedAt: T0 + WINDOW,
        leaseIds: [],
        itemIds: [],
        persistedMs: WINDOW,
        graceWindowMs: WINDOW,
      },
    });
    // A null observation leaves the entry untouched (pre-window admissions).
    expect(withAuditLeakEvidence(base!, null)).toEqual(base);
    // So does a still-accumulating observation: no leak claim before the window.
    const accumulating = detectAuditLeak(
      PROXY_LEAKED,
      LOCAL_EMPTY,
      { firstSeenAt: T0, announced: false },
      T0 + WINDOW - 1,
    );
    expect(accumulating?.leaking).toBe(false);
    expect(withAuditLeakEvidence(base!, accumulating)).toEqual(base);
  });
});

describe('admission integration — ONE enriched entry per leak episode, never an admission (AC1/AC4)', () => {
  /** Call admission for an audit with the leaked proxy verdict and a stub sink. */
  function auditAdmit(
    dir: string,
    now: number,
    availability: AuditAvailability,
    events: AuditBudgetLogEvent[],
  ) {
    const outcome: AuditAvailabilityOutcome = { status: 'ok', availability };
    return admitHostDispatch(
      { kind: 'audit', itemId: 'WL-AUD-LEAK', instanceId: 'instance-a', root: '/repo/test' },
      {
        dir,
        now,
        env: {},
        livePanes: [],
        auditAvailability: outcome,
        onAuditBudgetEvent: (event) => events.push(event),
      },
    );
  }

  it('emits the plain divergence before the window, ONE enriched entry at the window, then silence', () =>
    withMachineDir((dir) => {
      const events: AuditBudgetLogEvent[] = [];

      // Pre-window: existing behaviour — evidence, no leak claim, still refused.
      const before = auditAdmit(dir, T0, PROXY_LEAKED, events);
      expect(before.admitted).toBe(false);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ event: 'divergence' });
      expect(events[0]).not.toHaveProperty('divergence.leak');

      events.length = 0;
      expect(auditAdmit(dir, T0 + WINDOW - 1, PROXY_LEAKED, events).admitted).toBe(false);
      expect(events).toHaveLength(1);
      expect(events[0]).not.toHaveProperty('divergence.leak');

      // At the window the ONE enriched entry names the evidence (AC1).
      events.length = 0;
      expect(auditAdmit(dir, T0 + WINDOW, PROXY_LEAKED, events).admitted).toBe(false);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        event: 'divergence',
        divergence: {
          proxy: { live: 1, cap: 1, available: false },
          local: { live: 0, maxAudit: 1 },
          leak: {
            proxyLive: 1,
            localObservedAt: T0 + WINDOW,
            persistedMs: WINDOW,
            graceWindowMs: WINDOW,
          },
        },
      });

      // Still leaking: no second entry (no per-admission flooding).
      events.length = 0;
      expect(auditAdmit(dir, T0 + WINDOW + 60_000, PROXY_LEAKED, events).admitted).toBe(false);
      expect(events).toEqual([]);
    }));

  it('a genuinely live lease across the window never yields leak evidence and never admits (AC4)', () =>
    withMachineDir((dir) => {
      const events: AuditBudgetLogEvent[] = [];
      const genuinelyLive: AuditAvailability = {
        ...PROXY_LEAKED,
        leases: [{ id: 'herdr-audit-WL-LIVE', expiresAt: T0 + 3 * WINDOW }],
      };

      for (const now of [T0, T0 + WINDOW, T0 + 2 * WINDOW]) {
        events.length = 0;
        const admission = auditAdmit(dir, now, genuinelyLive, events);
        expect(admission.admitted).toBe(false);
        expect(admission.reason).toBe('audit-budget-saturated');
        for (const event of events) {
          expect(event).not.toHaveProperty('divergence.leak');
        }
      }
      // No leak episode was ever opened.
      expect(existsSync(auditLeakMarkerPath(dir))).toBe(false);
    }));

  it('starts a new episode after recovery and announces once more', () =>
    withMachineDir((dir) => {
      const events: AuditBudgetLogEvent[] = [];
      auditAdmit(dir, T0, PROXY_LEAKED, events);
      events.length = 0;
      auditAdmit(dir, T0 + WINDOW, PROXY_LEAKED, events);
      expect(events[0]).toHaveProperty('divergence.leak');

      // Recovery: the proxy's live count clears (local ledger still empty).
      events.length = 0;
      const recovered = auditAdmit(dir, T0 + WINDOW + 1, PROXY_IDLE, events);
      expect(recovered.admitted).toBe(false); // no lease seam ⇒ fail closed
      expect(existsSync(auditLeakMarkerPath(dir))).toBe(false);

      // A new episode announces exactly once at its own window.
      events.length = 0;
      auditAdmit(dir, T0 + WINDOW + 2, PROXY_LEAKED, events);
      events.length = 0;
      auditAdmit(dir, T0 + 2 * WINDOW + 2, PROXY_LEAKED, events);
      expect(events).toHaveLength(1);
      expect(events[0]).toHaveProperty('divergence.leak');
    }));

  it('records the marker inside the machine coordination dir (restart-proof state)', () =>
    withMachineDir((dir) => {
      const events: AuditBudgetLogEvent[] = [];
      auditAdmit(dir, T0, PROXY_LEAKED, events);
      const marker = JSON.parse(readFileSync(join(dir, AUDIT_LEAK_MARKER_FILE), 'utf8')) as {
        version: number;
        firstSeenAt: number;
        announced: boolean;
      };
      expect(marker).toMatchObject({ version: 1, firstSeenAt: T0, announced: false });
    }));
});

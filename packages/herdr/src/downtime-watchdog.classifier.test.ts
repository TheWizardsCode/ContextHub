/**
 * packages/herdr/src/downtime-watchdog.classifier.test.ts — classifier tests
 * for the machine-level downtime-dispatch watchdog (WL-0MXZCT4BD0088C25).
 *
 * Pins:
 *  - the whole golden fixture corpus classifies to its expected fault class
 *    and stall flag (positive 2026-12-21/22 AI_Hell root-starvation + the five
 *    legitimate negative shapes);
 *  - the golden `root-starvation` evidence (stuck root, dominant reason token,
 *    last dispatch age);
 *  - the precedence-ordered fault-class table, including multi-condition
 *    snapshots where only the earlier class may win;
 *  - the opportunity precondition (a stall is only reported with free slots,
 *    an admissible offer and no cap/hold/cooldown).
 */

import { describe, expect, it } from 'vitest';

import {
  AI_HELL_ROOT,
  GOLDEN_LAST_DISPATCH,
  GOLDEN_LAST_HISTORY_ENTRY,
  NEGATIVE_ALL_OFFERS_GATED,
  WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS,
} from './__fixtures__/watchdog-golden-corpus.js';
import type { WatchdogSnapshotFixture } from './__fixtures__/watchdog-golden-corpus.js';
import { classifyWatchdogSnapshot } from './downtime-watchdog.classifier.js';
import { loadGoldenRootStarvationFixture, loadWatchdogCorpus } from './downtime-watchdog.fixtures.js';
import type { WatchdogSnapshot } from './downtime-watchdog.types.js';

/** Clone the golden fixture as a production snapshot. */
function cloneGolden(): WatchdogSnapshotFixture {
  return loadGoldenRootStarvationFixture();
}

/** Classify one fixture/snapshot. */
function classify(snapshot: WatchdogSnapshot | WatchdogSnapshotFixture) {
  return classifyWatchdogSnapshot(snapshot as WatchdogSnapshot);
}

describe('classifier — golden fixture corpus', () => {
  it('classifies every corpus fixture to its expected fault class and stall flag', () => {
    const corpus = loadWatchdogCorpus();
    expect(corpus).toHaveLength(6);
    for (const fixture of corpus) {
      const verdict = classify(fixture);
      expect(verdict.faultClass, fixture.name).toBe(fixture.expectation.faultClass);
      expect(verdict.stall, fixture.name).toBe(fixture.expectation.stall);
      expect(verdict.observedAt, fixture.name).toBe(fixture.observedAt);
      expect(verdict.summary.length, fixture.name).toBeGreaterThan(0);
    }
  });

  it('the idle-age threshold matches the golden corpus constant', () => {
    expect(WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS).toBe(600);
  });
});

describe('classifier — positive golden root-starvation evidence', () => {
  const verdict = classify(loadGoldenRootStarvationFixture());

  it('reports a root-starvation stall with the stuck root', () => {
    expect(verdict.faultClass).toBe('root-starvation');
    expect(verdict.stall).toBe(true);
    expect(verdict.evidence.stuckRoot).toBe(AI_HELL_ROOT);
    expect(verdict.evidence.dominantSelectedRoot).toBe(AI_HELL_ROOT);
    expect(verdict.evidence.dominantSelectedRootCount).toBe(24);
  });

  it('names the dominant reason token (dependency-blocked, 915 in the full window)', () => {
    expect(verdict.evidence.dominantReason).toBe('dependency-blocked');
    expect(verdict.evidence.dominantReasonCount).toBe(915);
  });

  it('reports the last dispatch age (no root dispatched in the window)', () => {
    expect(verdict.evidence.lastDispatchAt).toBe(GOLDEN_LAST_DISPATCH);
    expect(verdict.evidence.dispatchRowCount).toBe(0);
    // 2026-12-20T23:49Z → 2026-12-22T10:36Z = 125220 s.
    expect(verdict.evidence.lastDispatchAgeSeconds).toBe(125220);
    expect(verdict.evidence.dispatchOverdue).toBe(true);
  });

  it('reports the opportunity evidence (free slots, admissible offers, no cap)', () => {
    expect(verdict.evidence.freeSlots).toBe(3);
    expect(verdict.evidence.totalSlots).toBe(4);
    expect(verdict.evidence.implementCap).toEqual({ cap: 2, inFlight: 0, full: false });
    expect(verdict.evidence.admissibleOfferCount).toBe(4);
    expect(verdict.evidence.totalOfferCount).toBe(6);
    expect(verdict.evidence.gatedOfferCount).toBe(2);
    expect(verdict.evidence.inFlightPanes).toBe(0);
    expect(verdict.evidence.activeHolds).toEqual([]);
  });

  it('reports the cursor never charged during the stall and the leader/instances liveness', () => {
    expect(verdict.evidence.cursorLastChargedAt).toBe(GOLDEN_LAST_HISTORY_ENTRY);
    expect(verdict.evidence.leaseValid).toBe(true);
    expect(verdict.evidence.instancesCheckingIn).toBe(6);
    expect(verdict.evidence.decisionWindowRowCount).toBe(24);
  });
});

describe('classifier — opportunity precondition', () => {
  it('a full implement cap with a live pane is NOT a stall (no opportunity)', () => {
    const snapshot = cloneGolden();
    snapshot.implementCap = { cap: 2, inFlight: 2 };
    snapshot.panes = [
      { paneId: 'pane-1', label: 'Downtime implement AH-0MXWEX0X8003VDAR', kind: 'downtime', alive: true },
    ];
    const verdict = classify(snapshot);
    expect(verdict.stall).toBe(false);
    expect(verdict.faultClass).toBe('none');
    expect(verdict.evidence.implementCap.full).toBe(true);
    expect(verdict.evidence.inFlightPanes).toBe(1);
  });

  it('suppresses a stall when every offer is gated (no admissible offer)', () => {
    const snapshot = cloneGolden();
    for (const entry of snapshot.coordinationEntries) {
      for (const offer of entry.offers) {
        entry.gateHolds.push({ workItemId: offer.workItemId, reason: 'non-terminal-cooldown' });
      }
    }
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('all-offers-gated');
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.admissibleOfferCount).toBe(0);
    expect(verdict.evidence.gatedOfferCount).toBe(6);
  });

  it('suppresses a stall while a no-candidate cooldown row is present', () => {
    const snapshot = cloneGolden();
    snapshot.decisionLogExcerpt.push({
      at: snapshot.observedAt,
      outcome: 'no-dispatch',
      selectedRoot: AI_HELL_ROOT,
      reason: 'no-candidate',
    });
    const verdict = classify(snapshot);
    expect(verdict.stall).toBe(false);
    expect(verdict.faultClass).toBe('none');
    expect(verdict.evidence.cooldownActive).toBe(true);
  });

  it('suppresses a stall when the proxy idle age is below the threshold', () => {
    const snapshot = cloneGolden();
    snapshot.proxyStatus.idleAgeSeconds = WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS - 1;
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('proxy-not-idle');
    expect(verdict.stall).toBe(false);
  });

  it('suppresses a stall for an active hold (code freeze, manual disable, quiet hours)', () => {
    const frozen = cloneGolden();
    frozen.holds.codeFreeze = 'frozen';
    expect(classify(frozen)).toMatchObject({ faultClass: 'expected-hold', stall: false });

    const ambiguous = cloneGolden();
    ambiguous.holds.codeFreeze = 'ambiguous';
    const ambiguousVerdict = classify(ambiguous);
    expect(ambiguousVerdict).toMatchObject({ faultClass: 'expected-hold', stall: false });
    expect(ambiguousVerdict.evidence.activeHolds).toContain('code-freeze-ambiguous');

    const disabled = cloneGolden();
    disabled.holds.manualDisable = true;
    expect(classify(disabled)).toMatchObject({ faultClass: 'expected-hold', stall: false });

    const quiet = cloneGolden();
    quiet.holds.quietHours = true;
    const quietVerdict = classify(quiet);
    expect(quietVerdict).toMatchObject({ faultClass: 'expected-hold', stall: false });
    expect(quietVerdict.evidence.activeHolds).toContain('quiet-hours');
  });

  it('does not report a stall when a dispatch happened inside the threshold window', () => {
    const snapshot = cloneGolden();
    snapshot.lastDispatchByRoot[AI_HELL_ROOT] = '2026-12-22T10:30:00.000Z'; // 6 min before observedAt
    const verdict = classify(snapshot);
    expect(verdict.stall).toBe(false);
    expect(verdict.faultClass).toBe('none');
    expect(verdict.evidence.dispatchOverdue).toBe(false);
    expect(verdict.evidence.lastDispatchAgeSeconds).toBe(360);
  });
});

describe('classifier — precedence-ordered fault-class table', () => {
  it('no-leader wins over every later condition and stalls with opportunity', () => {
    const snapshot = cloneGolden();
    snapshot.leaderLease = null;
    snapshot.holds.codeFreeze = 'frozen'; // expected-hold would apply later
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('no-leader');
    // The expected hold removes opportunity, so the stall flag is false.
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.leaseValid).toBe(false);
    expect(verdict.evidence.leaderId).toBeNull();
  });

  it('no-leader stalls when the opportunity precondition holds', () => {
    const snapshot = cloneGolden();
    snapshot.leaderLease = null;
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('no-leader');
    expect(verdict.stall).toBe(true);
  });

  it('expired leader lease is no-leader', () => {
    const snapshot = cloneGolden();
    snapshot.leaderLease = {
      leaderId: 'stale-leader',
      root: '/p/leader',
      updatedAt: '2026-12-22T09:00:00.000Z', // 96 min old, TTL 5 min
    };
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('no-leader');
    expect(verdict.evidence.leaseValid).toBe(false);
  });

  it('an explicit lease expiry instant is honoured', () => {
    const snapshot = cloneGolden();
    snapshot.leaderLease = {
      leaderId: 'inst-golden',
      root: '/p/leader',
      updatedAt: '2026-12-22T10:35:00.000Z',
      ttlSeconds: 60,
      expiresAt: '2026-12-22T10:35:30.000Z', // expired before observedAt 10:36
    };
    expect(classify(snapshot).faultClass).toBe('no-leader');
  });

  it('instances-down wins over expected-hold', () => {
    const snapshot = cloneGolden();
    snapshot.instancesCheckingIn = [];
    snapshot.holds.manualDisable = true;
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('instances-down');
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.instancesCheckingIn).toBe(0);
  });

  it('instances-down stalls when there is opportunity', () => {
    const snapshot = cloneGolden();
    snapshot.instancesCheckingIn = [];
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('instances-down');
    expect(verdict.stall).toBe(true);
  });

  it('paused-errors (recent three-strike pause) precedes expected-hold', () => {
    const snapshot = cloneGolden();
    snapshot.errorPause = {
      at: '2026-12-22T10:30:00.000Z',
      attempt: 3,
      message: '3 consecutive wl CLI errors — pausing dispatch',
    };
    snapshot.holds.codeFreeze = 'frozen';
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('paused-errors');
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.errorPause?.attempt).toBe(3);
  });

  it('paused-errors stalls with opportunity and an old pause is not active', () => {
    const withOpportunity = cloneGolden();
    withOpportunity.errorPause = { at: '2026-12-22T10:30:00.000Z', attempt: 3 };
    expect(classify(withOpportunity)).toMatchObject({ faultClass: 'paused-errors', stall: true });

    const oldPause = cloneGolden();
    oldPause.errorPause = { at: '2026-12-22T08:00:00.000Z', attempt: 3 }; // > 60 min old
    expect(classify(oldPause).faultClass).toBe('root-starvation');
  });

  it('proxy-unavailable precedes budget and all-offers-gated', () => {
    const snapshot = cloneGolden();
    snapshot.proxyStatus = {
      llamaServerRunning: false,
      availableSlots: 0,
      totalSlots: 0,
      capacityHint: 'busy',
      idleAgeSeconds: 0,
    };
    snapshot.auditAvailability = { available: false, cap: 1, live: 1, reason: 'audit-budget-saturated' };
    for (const entry of snapshot.coordinationEntries) {
      for (const offer of entry.offers) {
        entry.gateHolds.push({ workItemId: offer.workItemId, reason: 'producer-review' });
      }
    }
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('proxy-unavailable');
    // Every offer gated ⇒ no admissible offer ⇒ no opportunity caught here.
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.freeSlots).toBeNull();
    expect(verdict.evidence.proxy.running).toBe(false);
  });

  it('proxy-unavailable stalls when demand exists and the last dispatch is overdue', () => {
    const snapshot = cloneGolden();
    snapshot.proxyStatus = {
      llamaServerRunning: false,
      availableSlots: 0,
      totalSlots: 0,
      capacityHint: 'busy',
      idleAgeSeconds: 0,
    };
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('proxy-unavailable');
    expect(verdict.stall).toBe(true);
    expect(verdict.evidence.admissibleOfferCount).toBe(4);
  });

  it('proxy-unavailable is not a stall when the host budget is also full (capped)', () => {
    const snapshot = cloneGolden();
    snapshot.proxyStatus = {
      llamaServerRunning: false,
      availableSlots: 0,
      totalSlots: 0,
      capacityHint: 'busy',
      idleAgeSeconds: 0,
    };
    snapshot.budget = { liveByKind: { implement: 2 }, caps: { implement: 2 } };
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('proxy-unavailable');
    expect(verdict.stall).toBe(false);
  });

  it('unreachable proxy read (totalSlots 0) is proxy-unavailable', () => {
    const snapshot = cloneGolden();
    snapshot.proxyStatus = {
      llamaServerRunning: true,
      availableSlots: 0,
      totalSlots: 0,
      capacityHint: 'idle',
      idleAgeSeconds: 900,
    };
    expect(classify(snapshot).faultClass).toBe('proxy-unavailable');
  });

  it('proxy-not-idle (busy hint) is a legitimate non-stall', () => {
    const snapshot = cloneGolden();
    snapshot.proxyStatus.capacityHint = 'busy';
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('proxy-not-idle');
    expect(verdict.stall).toBe(false);
  });

  it('budget-full precedes audit-budget-saturated and all-offers-gated', () => {
    const snapshot = cloneGolden();
    snapshot.budget = { liveByKind: { implement: 2, audit: 1 }, caps: { implement: 2, audit: 1 } };
    snapshot.auditAvailability = { available: false, cap: 1, live: 1, reason: 'audit-budget-saturated' };
    for (const entry of snapshot.coordinationEntries) {
      for (const offer of entry.offers) {
        entry.gateHolds.push({ workItemId: offer.workItemId, reason: 'producer-review' });
      }
    }
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('budget-full');
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.budget).toEqual(snapshot.budget);
  });

  it('audit-budget-saturated precedes all-offers-gated', () => {
    const snapshot = cloneGolden();
    snapshot.auditAvailability = { available: false, cap: 1, live: 1, reason: 'audit-budget-saturated' };
    for (const entry of snapshot.coordinationEntries) {
      for (const offer of entry.offers) {
        entry.gateHolds.push({ workItemId: offer.workItemId, reason: 'producer-review' });
      }
    }
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('audit-budget-saturated');
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.auditAvailability?.available).toBe(false);
  });

  it('a healthy zero-cap budget is not budget-full', () => {
    const snapshot = cloneGolden();
    snapshot.budget = { liveByKind: { implement: 0, audit: 0 }, caps: { implement: 0, audit: 1 } };
    expect(classify(snapshot).faultClass).toBe('root-starvation');
  });

  it('all-offers-gated precedes root-starvation', () => {
    expect(classify(NEGATIVE_ALL_OFFERS_GATED)).toMatchObject({
      faultClass: 'all-offers-gated',
      stall: false,
    });
  });

  it('root-starvation precedes wl-error', () => {
    const snapshot = cloneGolden();
    snapshot.wlErrorCount = 4;
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('root-starvation');
    expect(verdict.evidence.wlErrorCount).toBe(4);
  });

  it('wl-error precedes unknown-stall when wl errors exist', () => {
    const snapshot = cloneGolden();
    snapshot.decisionLogExcerpt = [];
    snapshot.decisionRowCounts = {};
    snapshot.wlErrorCount = 2;
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('wl-error');
    expect(verdict.stall).toBe(true);
    expect(verdict.evidence.wlErrorCount).toBe(2);
  });

  it('wl-error rows in the decision window count as wl-error evidence', () => {
    const snapshot = cloneGolden();
    snapshot.decisionLogExcerpt = [
      {
        at: '2026-12-22T10:30:00.000Z',
        outcome: 'no-dispatch',
        selectedRoot: AI_HELL_ROOT,
        reason: 'wl-error',
      },
    ];
    snapshot.decisionRowCounts = {};
    snapshot.wlErrorCount = undefined;
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('wl-error');
    expect(verdict.evidence.wlErrorCount).toBe(1);
    // Opportunity holds and the last dispatch is overdue, so this is a stall.
    expect(verdict.stall).toBe(true);
  });

  it('unknown-stall when opportunity holds, dispatch is overdue and no cause fits', () => {
    const snapshot = cloneGolden();
    snapshot.decisionLogExcerpt = [];
    snapshot.decisionRowCounts = {};
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('unknown-stall');
    expect(verdict.stall).toBe(true);
  });

  it('none when there is no demand at all (no offers)', () => {
    const snapshot = cloneGolden();
    snapshot.coordinationEntries = [];
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('none');
    expect(verdict.stall).toBe(false);
    expect(verdict.evidence.totalOfferCount).toBe(0);
  });

  it('single no-dispatch row (no repeated root/reason) is unknown-stall, not root-starvation', () => {
    const snapshot = cloneGolden();
    snapshot.decisionLogExcerpt = [
      {
        at: '2026-12-22T10:35:00.000Z',
        outcome: 'no-dispatch',
        selectedRoot: AI_HELL_ROOT,
        reason: 'dependency-blocked',
      },
    ];
    snapshot.decisionRowCounts = { 'dependency-blocked': 1 };
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('unknown-stall');
    expect(verdict.evidence.stuckRoot).toBeUndefined();
  });

  it('a dispatched row in the window breaks the root-starvation evidence', () => {
    const snapshot = cloneGolden();
    snapshot.decisionLogExcerpt.push({
      at: '2026-12-22T10:35:30.000Z',
      outcome: 'dispatched',
      selectedRoot: AI_HELL_ROOT,
      dispatchingRoot: AI_HELL_ROOT,
      reason: 'dispatched',
    });
    const verdict = classify(snapshot);
    expect(verdict.faultClass).toBe('unknown-stall');
    expect(verdict.evidence.dispatchRowCount).toBe(1);
  });
});

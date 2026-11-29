/**
 * packages/herdr/src/host-dispatch-budget.audit-leak-heal.test.ts — the bounded,
 * idempotent audit-lease self-heal and its distinct escalation/heal tokens
 * (WL-0MX1V0QWV001ZOMY, parent WL-0MX1QOWNX003CO98 AC2/AC3/AC4).
 *
 * The incident: the proxy kept serving ONE live audit while the local ledger
 * held ZERO, so audits were refused for hours. The detector (WL-0MX1V0KT00086GWB)
 * makes the disagreement observable; this suite pins the bounded recovery:
 *
 *  - `decideAuditLeakHeal` is the PURE decision — it releases ONLY the same
 *    stale lease the episode observed, NEVER a genuinely live one (future
 *    expiry), and escalates (fail closed) when the wire contract cannot
 *    identify a releasable lease (AC2/AC4);
 *  - `performAuditLeakHeal` releases at most the eligible stale lease via the
 *    shared DELETE seam, mapping `ok`/`not-found` to `healed` and everything
 *    else to `escalated` — never to an admission (AC2);
 *  - the persisted marker's `healAttempted` bit makes the attempt IDEMPOTENT:
 *    a repeated tick neither releases again nor re-escalates, and recovery
 *    clears the whole marker (AC2/AC3).
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  auditLeakMarkerPath,
  clearAuditLeakMarker,
  detectAuditLeak,
  markAuditLeakHealAttempt,
  observeAuditLeak,
  readAuditLeakMarker,
  writeAuditLeakMarker,
  type AuditLeakObservation,
} from './host-dispatch-budget.audit-leak.js';
import {
  decideAuditLeakHeal,
  performAuditLeakHeal,
} from './host-dispatch-budget.audit-leak-heal.js';
import { auditLeaseSessionId } from './downtime-worker.audit-lease.js';
import { DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS } from './downtime-worker.constants.js';
import type {
  AuditAvailability,
  AuditAvailabilityOutcome,
} from './downtime-worker.audit-availability.contract.js';
import type { AuditBudgetLocalEvidence } from './downtime-log-budget.js';

const T0 = 1_800_000_000_000;
const WINDOW = DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS;
const ITEM_ID = 'WL-0MX0HTUAO0023VIJ';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-audit-heal-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const LOCAL_EMPTY: AuditBudgetLocalEvidence = { live: 0, maxAudit: 1 };

/** A stale (already-expired) proxy lease for `ITEM_ID`. */
function staleLease(id: string = auditLeaseSessionId(ITEM_ID)) {
  return { id, expiresAt: T0 - 60_000 };
}

/** The leaked proxy verdict the episode observed: one stale live lease. */
function leakedAvailability(leases = [staleLease()]): AuditAvailability {
  return { cap: 1, live: 1, available: false, leases };
}

/** An `ok` availability outcome wrapping `availability`. */
function okOutcome(availability: AuditAvailability): AuditAvailabilityOutcome {
  return { status: 'ok', availability };
}

/** A CONFIRMED leak observation past the grace window. */
function confirmedObservation(
  overrides: Partial<AuditLeakObservation> = {},
): AuditLeakObservation {
  const observation = detectAuditLeak(
    leakedAvailability(),
    LOCAL_EMPTY,
    { firstSeenAt: T0 - WINDOW - 1_000, announced: false },
    T0,
    WINDOW,
  );
  if (observation === null) throw new Error('expected a confirmed leak observation');
  return { ...observation, ...overrides };
}

describe('decideAuditLeakHeal — the pure bounded decision (AC2/AC4)', () => {
  it('skips when there is no observation or the window has not elapsed', () => {
    expect(decideAuditLeakHeal(null, okOutcome(leakedAvailability()), T0)).toEqual({
      action: 'skip',
      reason: 'not-leaking',
    });
    const accumulating = detectAuditLeak(
      leakedAvailability(),
      LOCAL_EMPTY,
      { firstSeenAt: T0, announced: false },
      T0 + WINDOW - 1,
      WINDOW,
    );
    expect(decideAuditLeakHeal(accumulating, okOutcome(leakedAvailability()), T0)).toEqual({
      action: 'skip',
      reason: 'not-leaking',
    });
  });

  it('skips an episode whose heal/escalation was already attempted (idempotence)', () => {
    const observation = confirmedObservation({ healAttempted: true });
    expect(decideAuditLeakHeal(observation, okOutcome(leakedAvailability()), T0)).toEqual({
      action: 'skip',
      reason: 'already-attempted',
    });
  });

  it('escalates (fail closed) when the re-query is unavailable or unusable', () => {
    const observation = confirmedObservation();
    for (const reQueried of [
      undefined,
      { status: 'unreachable', reason: 'timeout' } as AuditAvailabilityOutcome,
      { status: 'unparsable', reason: 'bad-body' } as AuditAvailabilityOutcome,
    ]) {
      expect(decideAuditLeakHeal(observation, reQueried, T0)).toEqual({
        action: 'escalate',
        reason: 're-query-unavailable',
      });
    }
  });

  it('skips a recovered proxy — never releasing a genuinely live lease (AC4)', () => {
    const observation = confirmedObservation();
    // Recovery: the proxy now reports availability.
    expect(
      decideAuditLeakHeal(observation, okOutcome({ cap: 1, live: 0, available: true }), T0),
    ).toEqual({ action: 'skip', reason: 'recovered' });
    // A renewed lease (expiry still in the FUTURE) must never be released.
    const renewed = leakedAvailability([{ id: auditLeaseSessionId(ITEM_ID), expiresAt: T0 + 60_000 }]);
    expect(decideAuditLeakHeal(observation, okOutcome(renewed), T0)).toEqual({
      action: 'skip',
      reason: 'recovered',
    });
  });

  it('releases the SAME stale lease the episode observed, by item-derived session id', () => {
    const observation = confirmedObservation();
    const plan = decideAuditLeakHeal(observation, okOutcome(leakedAvailability()), T0);
    expect(plan).toEqual({
      action: 'release',
      itemIds: [ITEM_ID],
      sessionIds: [auditLeaseSessionId(ITEM_ID)],
    });
    expect(plan.action === 'release' && plan.sessionIds[0]).toBe(`herdr-audit-${ITEM_ID}`);
  });

  it('never releases a lease that is not the observed identity', () => {
    const observation = confirmedObservation();
    // The proxy now serves a DIFFERENT stale lease: the observed one is gone,
    // so a different lease is not this episode's to release.
    const different = leakedAvailability([staleLease(auditLeaseSessionId('WL-OTHER'))]);
    expect(decideAuditLeakHeal(observation, okOutcome(different), T0)).toEqual({
      action: 'escalate',
      reason: 'identity-unsupported',
    });
  });

  it('escalates when the wire contract cannot identify a releasable lease', () => {
    const observation = confirmedObservation();
    // A foreign id that does not follow the `herdr-audit-<itemId>` discipline.
    const foreign = leakedAvailability([staleLease('some-foreign-lease')]);
    expect(decideAuditLeakHeal(observation, okOutcome(foreign), T0)).toEqual({
      action: 'escalate',
      reason: 'identity-unsupported',
    });
    // A payload that serves no leases at all.
    expect(
      decideAuditLeakHeal(observation, okOutcome({ cap: 1, live: 1, available: false }), T0),
    ).toEqual({ action: 'escalate', reason: 'identity-unsupported' });
  });
});

describe('performAuditLeakHeal — the bounded executor (AC2)', () => {
  it('heals on a released lease (200) and on an already-gone lease (404)', async () => {
    for (const status of ['ok', 'not-found'] as const) {
      const release = vi.fn(async () => ({ status }) as never);
      const outcome = await performAuditLeakHeal(confirmedObservation(), {
        reQuery: async () => okOutcome(leakedAvailability()),
        release,
        now: T0,
      });
      expect(outcome).toEqual({ outcome: 'healed', itemIds: [ITEM_ID] });
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(auditLeaseSessionId(ITEM_ID));
    }
  });

  it('escalates (fail closed) on an unreachable/unparsable release or a throw', async () => {
    for (const release of [
      vi.fn(async () => ({ status: 'unreachable', reason: 'timeout' }) as never),
      vi.fn(async () => ({ status: 'unparsable', reason: 'bad-body' }) as never),
      vi.fn(async () => {
        throw new Error('boom');
      }),
    ]) {
      const outcome = await performAuditLeakHeal(confirmedObservation(), {
        reQuery: async () => okOutcome(leakedAvailability()),
        release,
        now: T0,
      });
      expect(outcome).toEqual({
        outcome: 'escalated',
        reason: 'release-failed',
        itemIds: [ITEM_ID],
      });
    }
  });

  it('escalates when the release seam is absent (the wire contract cannot heal)', async () => {
    const outcome = await performAuditLeakHeal(confirmedObservation(), {
      reQuery: async () => okOutcome(leakedAvailability()),
      now: T0,
    });
    expect(outcome).toEqual({
      outcome: 'escalated',
      reason: 'release-failed',
      itemIds: [ITEM_ID],
    });
  });

  it('escalates when the re-query throws or is unavailable', async () => {
    const release = vi.fn(async () => ({ status: 'ok' }) as never);
    const thrown = await performAuditLeakHeal(confirmedObservation(), {
      reQuery: async () => {
        throw new Error('proxy down');
      },
      release,
      now: T0,
    });
    expect(thrown).toEqual({
      outcome: 'escalated',
      reason: 're-query-unavailable',
      itemIds: [ITEM_ID],
    });
    // A failed re-query NEVER releases blind.
    expect(release).not.toHaveBeenCalled();
  });

  it('short-circuits a non-actionable episode without touching the seams', async () => {
    const reQuery = vi.fn(async () => okOutcome(leakedAvailability()));
    const release = vi.fn(async () => ({ status: 'ok' }) as never);
    for (const [observation, reason] of [
      [null, 'not-leaking'],
      [confirmedObservation({ leaking: false }), 'not-leaking'],
      [confirmedObservation({ healAttempted: true }), 'already-attempted'],
    ] as const) {
      const outcome = await performAuditLeakHeal(observation, { reQuery, release, now: T0 });
      expect(outcome).toEqual({ outcome: 'skipped', reason });
    }
    expect(reQuery).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('releases each eligible stale lease exactly once (bounded release)', async () => {
    const other = 'WL-0MX0HTUAO00999999';
    const observation = confirmedObservation({
      leaseIds: [auditLeaseSessionId(ITEM_ID), auditLeaseSessionId(other)],
      itemIds: [ITEM_ID, other],
    });
    const release = vi.fn(async () => ({ status: 'ok' }) as never);
    const outcome = await performAuditLeakHeal(observation, {
      reQuery: async () =>
        okOutcome(
          leakedAvailability([staleLease(auditLeaseSessionId(ITEM_ID)), staleLease(auditLeaseSessionId(other))]),
        ),
      release,
      now: T0,
    });
    expect(outcome).toEqual({ outcome: 'healed', itemIds: [ITEM_ID, other] });
    expect(release.mock.calls.map(([id]) => id)).toEqual([
      auditLeaseSessionId(ITEM_ID),
      auditLeaseSessionId(other),
    ]);
  });
});

describe('the persisted healAttempted bit makes the heal idempotent (AC2/AC3)', () => {
  it('reads a pre-self-heal marker as "no attempt yet" (historical shape preserved)', () => {
    const dir = makeTempDir();
    writeAuditLeakMarker(dir, { firstSeenAt: T0, announced: false });
    expect(readAuditLeakMarker(dir)).toEqual({ firstSeenAt: T0, announced: false });
  });

  it('round-trips the healAttempted bit and preserves firstSeenAt/announced', () => {
    const dir = makeTempDir();
    expect(writeAuditLeakMarker(dir, { firstSeenAt: T0, announced: true, healAttempted: true })).toBe(true);
    expect(readAuditLeakMarker(dir)).toEqual({
      firstSeenAt: T0,
      announced: true,
      healAttempted: true,
    });
  });

  it('detectAuditLeak carries the bit so a repeated tick skips the heal', () => {
    const first = detectAuditLeak(
      leakedAvailability(),
      LOCAL_EMPTY,
      { firstSeenAt: T0 - WINDOW - 1_000, announced: true, healAttempted: true },
      T0,
      WINDOW,
    );
    expect(first?.healAttempted).toBe(true);
    expect(first?.persisted).toMatchObject({ healAttempted: true });
    // A reset (future/corrupt) first-seen drops the bit with the episode.
    const reset = detectAuditLeak(
      leakedAvailability(),
      LOCAL_EMPTY,
      { firstSeenAt: T0 + 60_000, announced: true, healAttempted: true },
      T0,
      WINDOW,
    );
    expect(reset?.healAttempted).toBe(false);
    expect(reset?.persisted).not.toHaveProperty('healAttempted');
  });

  it('markAuditLeakHealAttempt records the bit without moving the episode clock', () => {
    const dir = makeTempDir();
    writeAuditLeakMarker(dir, { firstSeenAt: T0, announced: true });
    const observation = detectAuditLeak(
      leakedAvailability(),
      LOCAL_EMPTY,
      { firstSeenAt: T0, announced: true },
      T0 + WINDOW,
      WINDOW,
    );
    expect(observation).not.toBeNull();
    expect(markAuditLeakHealAttempt(dir, observation!)).toBe(true);
    expect(readAuditLeakMarker(dir)).toEqual({
      firstSeenAt: T0,
      announced: true,
      healAttempted: true,
    });
    // An already-attempted episode keeps skipping on every later tick.
    const later = observeAuditLeak(dir, leakedAvailability(), LOCAL_EMPTY, T0 + 2 * WINDOW, WINDOW);
    expect(later?.healAttempted).toBe(true);
    // Recovery clears the whole marker, ending the episode (and its bit).
    expect(observeAuditLeak(dir, { cap: 1, live: 0, available: true }, LOCAL_EMPTY, T0 + 3 * WINDOW, WINDOW)).toBeNull();
    expect(existsSync(auditLeakMarkerPath(dir))).toBe(false);
    expect(readAuditLeakMarker(dir)).toBeNull();
  });

  it('clearAuditLeakMarker is a no-op for an absent marker', () => {
    const dir = makeTempDir();
    expect(() => clearAuditLeakMarker(dir)).not.toThrow();
    expect(readAuditLeakMarker(dir)).toBeNull();
  });
});

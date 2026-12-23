/**
 * packages/herdr/src/downtime-watchdog.corpus.test.ts — corpus-integrity
 * tests for the watchdog golden fixtures (WL-0MXZCT2TT004XTPJ, parent
 * AC2/AC4 witness set, test-first: the corpus is the contract every later
 * watchdog classifier is tested against).
 *
 * The suite pins:
 *   - corpus composition (one positive + five negative, unique names);
 *   - the positive fixture's incident shape (the 2026-12-21/22 AI_Hell
 *     root-starvation livelock — WL-0MXYKKJGH000TMMS);
 *   - each negative fixture carries exactly the signal that makes its
 *     legitimate shape a non-stall;
 *   - determinism/replayability: loaders are pure, clones are isolated,
 *     fixtures JSON-round-trip byte-identically.
 */

import { describe, expect, it } from 'vitest';

import {
  AI_HELL_ROOT,
  CONTEXT_HUB_ROOT,
  GOLDEN_AI_HELL_LAST_SERVED,
  GOLDEN_DECISION_ROW_COUNTS,
  GOLDEN_ITEM_AUDIT,
  GOLDEN_ITEM_BLOCKER,
  GOLDEN_ITEM_IMPLEMENT,
  GOLDEN_ITEM_PREP,
  GOLDEN_LAST_DISPATCH,
  GOLDEN_LAST_HISTORY_ENTRY,
  GOLDEN_PROXY_IDLE_AGE_SECONDS,
  GOLDEN_STALL_WINDOW_START,
  SORRAAGENTS_ROOT,
  TCE_ROOT,
  WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS,
} from './__fixtures__/watchdog-golden-corpus.js';
import type { WatchdogSnapshotFixture } from './__fixtures__/watchdog-golden-corpus.js';
import {
  loadGoldenRootStarvationFixture,
  loadNegativeWatchdogFixtures,
  loadWatchdogCorpus,
  validateWatchdogFixture,
} from './downtime-watchdog.fixtures.js';

function byName(corpus: WatchdogSnapshotFixture[], name: string): WatchdogSnapshotFixture {
  const fixture = corpus.find((candidate) => candidate.name === name);
  if (!fixture) throw new Error(`fixture "${name}" missing from corpus`);
  return fixture;
}

describe('watchdog corpus composition', () => {
  it('carries exactly one positive and five negative fixtures with unique names', () => {
    const corpus = loadWatchdogCorpus();
    expect(corpus).toHaveLength(6);
    const positives = corpus.filter((fixture) => fixture.expectation.stall);
    const negatives = corpus.filter((fixture) => !fixture.expectation.stall);
    expect(positives).toHaveLength(1);
    expect(negatives).toHaveLength(5);
    expect(new Set(corpus.map((fixture) => fixture.name)).size).toBe(6);
    expect(positives[0]?.name).toBe('root-starvation-livelock-2026-12-21');
  });

  it('passes structural validation for every fixture', () => {
    for (const fixture of loadWatchdogCorpus()) {
      expect(validateWatchdogFixture(fixture), `fixture ${fixture.name}`).toEqual([]);
    }
  });
});

describe('positive golden fixture — the 2026-12-21/22 AI_Hell root-starvation livelock', () => {
  const golden = loadGoldenRootStarvationFixture();

  it('is expected to classify as a root-starvation stall', () => {
    expect(golden.expectation.stall).toBe(true);
    expect(golden.expectation.faultClass).toBe('root-starvation');
  });

  it('records the incident window and the last real dispatch', () => {
    expect(golden.observedAt).toBe('2026-12-22T10:36:00.000Z');
    expect(golden.lastDispatchByRoot[CONTEXT_HUB_ROOT]).toBe(GOLDEN_LAST_DISPATCH);
    // No root dispatched after the stall window opened.
    for (const at of Object.values(golden.lastDispatchByRoot)) {
      expect(Date.parse(at)).toBeLessThan(Date.parse(golden.observedAt));
    }
  });

  it('pins the incident decision-log shape: terminal dependency-blocked selections of AI_Hell, never a dispatchingRoot', () => {
    const rows = golden.decisionLogExcerpt;
    expect(rows.length).toBeGreaterThan(0);
    const blocked = rows.filter((row) => row.reason === 'dependency-blocked');
    expect(blocked.length).toBeGreaterThan(0);
    for (const row of blocked) {
      expect(row.selectedRoot).toBe(AI_HELL_ROOT);
      expect(row.outcome).toBe('no-dispatch');
      // The incident's evidence-loss shape: no itemId, no dispatchingRoot.
      expect(row.itemId).toBeUndefined();
      expect(row.dispatchingRoot).toBeUndefined();
    }
    expect(rows.some((row) => row.reason === 'idle-age-qualified')).toBe(true);
    expect(rows.every((row) => row.outcome === 'no-dispatch')).toBe(true);
  });

  it('records the full-window evidence counts (915 blocked decisions, 911 idle-age markers)', () => {
    expect(golden.decisionRowCounts).toEqual(GOLDEN_DECISION_ROW_COUNTS);
  });

  it('shows opportunity everywhere the livelock denied it: idle proxy, admissible peer offers, healthy leader', () => {
    expect(golden.proxyStatus.capacityHint).toBe('idle');
    expect(golden.proxyStatus.availableSlots).toBe(3);
    expect(golden.proxyStatus.totalSlots).toBe(4);
    expect(golden.proxyStatus.idleAgeSeconds).toBe(GOLDEN_PROXY_IDLE_AGE_SECONDS);
    expect(golden.leaderLease).not.toBeNull();
    expect(golden.instancesCheckingIn).toHaveLength(6);
    // Peer roots advertise offers with NO gate holds; only AI_Hell is held.
    const aiHell = golden.coordinationEntries.find((entry) => entry.worklogRoot === AI_HELL_ROOT);
    expect(aiHell).toBeDefined();
    for (const entry of golden.coordinationEntries) {
      if (entry.worklogRoot === AI_HELL_ROOT) continue;
      expect(entry.offers.length, entry.worklogRoot).toBeGreaterThan(0);
      expect(entry.gateHolds.length, entry.worklogRoot).toBe(0);
    }
  });

  it('names the incident offers and gates verbatim (review-queue hold, admissible audit, dependency-blocked prep)', () => {
    const aiHell = golden.coordinationEntries.find((entry) => entry.worklogRoot === AI_HELL_ROOT);
    const offerIds = new Set(aiHell?.offers.map((offer) => offer.workItemId));
    expect(offerIds).toContain(GOLDEN_ITEM_IMPLEMENT);
    expect(offerIds).toContain(GOLDEN_ITEM_AUDIT);
    expect(offerIds).toContain(GOLDEN_ITEM_PREP);
    const holdFor = (itemId: string): string | undefined =>
      aiHell?.gateHolds.find((hold) => hold.workItemId === itemId)?.reason;
    expect(holdFor(GOLDEN_ITEM_IMPLEMENT)).toBe('review-queue-hold');
    expect(holdFor(GOLDEN_ITEM_PREP)).toBe('dependency-blocked');
    expect(aiHell?.gateHolds.find((hold) => hold.workItemId === GOLDEN_ITEM_PREP)?.detail).toContain(GOLDEN_ITEM_BLOCKER);
    // The audit offer is admissible — the gate holds name only the other two.
    expect(holdFor(GOLDEN_ITEM_AUDIT)).toBeUndefined();
  });

  it('shows the cursor never charged during the stall (AI_Hell sorted first on in-window dispatch count; history ends 2026-12-21T11:14Z)', () => {
    const cursor = golden.cursorFile;
    expect(cursor.version).toBe(2);
    expect(cursor.roots[AI_HELL_ROOT]?.lastServed).toBe(GOLDEN_AI_HELL_LAST_SERVED);
    // Per the RCA, fair-share put AI_Hell first on the in-window dispatch
    // COUNT (12); lastServed is only the tie-break. Pin that AI_Hell's
    // lastServed still precedes the stall window, and that the cursor
    // history's final charge is the livelock's last cursor write.
    expect(Date.parse(GOLDEN_AI_HELL_LAST_SERVED)).toBeLessThan(Date.parse(GOLDEN_STALL_WINDOW_START));
    const lastHistory = cursor.history[cursor.history.length - 1];
    expect(lastHistory?.at).toBe(GOLDEN_LAST_HISTORY_ENTRY);
    expect(lastHistory?.root).toBe(TCE_ROOT);
    expect(Date.parse(GOLDEN_LAST_HISTORY_ENTRY)).toBeLessThan(Date.parse(GOLDEN_STALL_WINDOW_START));
    expect(cursor.roots[TCE_ROOT]?.lastServed).toBe(GOLDEN_LAST_HISTORY_ENTRY);
    // No charge was written for AI_Hell during the whole livelock window.
    expect(cursor.history.some((charge) => Date.parse(charge.at) >= Date.parse(GOLDEN_STALL_WINDOW_START))).toBe(false);
    expect(cursor.history.some((charge) => charge.root === AI_HELL_ROOT && Date.parse(charge.at) > Date.parse(GOLDEN_AI_HELL_LAST_SERVED))).toBe(false);
  });

  it('carries no holds — the stall was not an expected hold of any kind', () => {
    expect(golden.holds).toEqual({ codeFreeze: 'not-frozen', manualDisable: false, quietHours: false });
  });
});

describe('negative fixtures — legitimate "not dispatching" shapes', () => {
  const negatives = loadNegativeWatchdogFixtures();

  it('none of the five is expected to classify as a stall', () => {
    expect(negatives).toHaveLength(5);
    for (const fixture of negatives) {
      expect(fixture.expectation.stall, fixture.name).toBe(false);
      expect(fixture.expectation.faultClass, fixture.name).not.toBe('root-starvation');
    }
  });

  it('full implement cap with a live pane: cap full, pane alive, offer admissible — no opportunity, no stall', () => {
    const fixture = byName(negatives, 'full-implement-cap-live-pane');
    expect(fixture.expectation.faultClass).toBe('none');
    expect(fixture.implementCap).toEqual({ cap: 2, inFlight: 2 });
    expect(fixture.panes.some((pane) => pane.kind === 'downtime' && pane.alive)).toBe(true);
    // The offer itself is admissible — the cap, not a gate, is the reason.
    const entry = fixture.coordinationEntries[0];
    expect(entry.offers.length).toBeGreaterThan(0);
    expect(entry.gateHolds).toHaveLength(0);
  });

  it('idle-age-pending: proxy idle UNDER the threshold — legitimate wait, no stall', () => {
    const fixture = byName(negatives, 'idle-age-pending');
    expect(fixture.expectation.faultClass).toBe('proxy-not-idle');
    expect(fixture.proxyStatus.idleAgeSeconds).toBeLessThan(WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS);
    expect(fixture.decisionLogExcerpt.some((row) => row.reason === 'idle-age-pending')).toBe(true);
  });

  it('all offers gated: every advertised offer carries a gate hold — legitimate, no stall', () => {
    const fixture = byName(negatives, 'all-offers-gated');
    expect(fixture.expectation.faultClass).toBe('all-offers-gated');
    for (const entry of fixture.coordinationEntries) {
      expect(entry.offers.length, entry.worklogRoot).toBeGreaterThan(0);
      const heldIds = new Set(entry.gateHolds.map((hold) => hold.workItemId));
      for (const offer of entry.offers) {
        expect(heldIds.has(offer.workItemId), `${entry.worklogRoot}/${offer.workItemId} ungated`).toBe(true);
      }
    }
  });

  it('code freeze: the freeze marker is frozen — expected hold, no stall', () => {
    const fixture = byName(negatives, 'code-freeze');
    expect(fixture.expectation.faultClass).toBe('expected-hold');
    expect(fixture.holds.codeFreeze).toBe('frozen');
    expect(fixture.holds.manualDisable).toBe(false);
  });

  it('manual disable: the disable marker is present — expected hold, no stall', () => {
    const fixture = byName(negatives, 'manual-disable-marker');
    expect(fixture.expectation.faultClass).toBe('expected-hold');
    expect(fixture.holds.manualDisable).toBe(true);
    expect(fixture.holds.codeFreeze).toBe('not-frozen');
  });
});

describe('determinism and replayability', () => {
  it('loaders are pure: two loads are byte-identical after JSON round-trip', () => {
    const first = JSON.stringify(loadWatchdogCorpus());
    const second = JSON.stringify(loadWatchdogCorpus());
    expect(second).toBe(first);
    // Round-trip is lossless: no functions, no undefined-valued keys, no Date objects.
    expect(JSON.parse(first)).toEqual(loadWatchdogCorpus());
  });

  it('loaders return isolated clones: mutating one load cannot poison the corpus', () => {
    const a = loadGoldenRootStarvationFixture();
    const b = loadGoldenRootStarvationFixture();
    expect(a).toEqual(b);
    a.cursorFile.roots[AI_HELL_ROOT] = { lastServed: '1999-01-01T00:00:00.000Z' };
    a.decisionLogExcerpt.push({ at: a.observedAt, outcome: 'no-dispatch', selectedRoot: SORRAAGENTS_ROOT, reason: 'tampered' });
    const fresh = loadGoldenRootStarvationFixture();
    expect(fresh.cursorFile.roots[AI_HELL_ROOT]?.lastServed).toBe(GOLDEN_AI_HELL_LAST_SERVED);
    expect(fresh.decisionLogExcerpt.some((row) => row.reason === 'tampered')).toBe(false);
    expect(b.cursorFile.roots[AI_HELL_ROOT]?.lastServed).toBe(GOLDEN_AI_HELL_LAST_SERVED);
  });

  it('every fixture is deep-freezable: the corpus is plain data, replayable forever', () => {
    const deepFreeze = (value: unknown): unknown => {
      if (value && typeof value === 'object') {
        for (const child of Object.values(value)) deepFreeze(child);
        Object.freeze(value);
      }
      return value;
    };
    expect(() => deepFreeze(loadWatchdogCorpus())).not.toThrow();
    // And the corpus still validates after freezing (loaders clone before returning).
    for (const fixture of loadWatchdogCorpus()) {
      expect(validateWatchdogFixture(fixture), fixture.name).toEqual([]);
    }
  });
});

describe('peer-root coverage of the golden fixture', () => {
  const golden = loadGoldenRootStarvationFixture();

  it('names every incident root as an offer-bearing candidate', () => {
    const roots = golden.coordinationEntries.map((entry) => entry.worklogRoot);
    expect(roots).toContain(AI_HELL_ROOT);
    expect(roots).toContain(SORRAAGENTS_ROOT);
    expect(roots).toContain(CONTEXT_HUB_ROOT);
    expect(roots).toContain(TCE_ROOT);
  });
});
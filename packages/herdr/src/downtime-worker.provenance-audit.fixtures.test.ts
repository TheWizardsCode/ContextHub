/**
 * packages/herdr/src/downtime-worker.provenance-audit.fixtures.test.ts — shape
 * and literalness tests for the provenance-audit fixture corpus
 * (WL-0MWU74TXN000L77Z, child 1 of WL-0MWTWQSN8005FK5P).
 *
 * These tests are deliberately **test-first**: they exist before the read seam,
 * the assembly and the CLI, and they pin the corpus those slices must satisfy.
 * They assert three things:
 *
 *  1. the corpus is well-formed (unique names, every expected hold token is a
 *     known literal from the documented vocabulary);
 *  2. every shape named by the child AC is present, with its expected holds
 *     written as literals — including the inbound-`depended-on-by`-is-not-a-hold
 *     case that motivated the parent work item;
 *  3. the fixture inputs really carry the shape they claim, checked against the
 *     EXISTING `parseDepListBlockersOutput` predicate (the one source of truth
 *     the assembly will reuse), never against a second copy of the rule.
 */

import { describe, expect, it } from 'vitest';
import { parseDepListBlockersOutput } from './downtime-worker.parsers.js';
import {
  PROVENANCE_AUDIT_FIXTURES,
  PROVENANCE_FIXTURE_NOW,
  PROVENANCE_HOLD_TOKENS,
  provenanceAuditFixture,
  type ProvenanceAuditFixture,
  type ProvenanceFixtureEdge,
} from './downtime-worker.provenance-audit.fixtures.js';

const NAMES = PROVENANCE_AUDIT_FIXTURES.map((fixture) => fixture.name);

/** Build a `wl dep list <id> --json` payload from the fixture's own edges. */
function depListPayload(fixture: ProvenanceAuditFixture): string {
  const outbound = fixture.edges.map((edge: ProvenanceFixtureEdge) => ({
    id: edge.id,
    title: edge.id,
    direction: edge.direction,
    status: edge.status,
  }));
  // Only outbound edges appear in `wl dep list`'s `outbound` array in the real
  // CLI; include every edge so the test proves the predicate filters direction.
  return JSON.stringify({ outbound });
}

describe('PROVENANCE_AUDIT_FIXTURES well-formedness', () => {
  it('has a unique, non-empty name for every fixture', () => {
    expect(NAMES.length).toBeGreaterThan(0);
    expect(new Set(NAMES).size).toBe(NAMES.length);
    for (const fixture of PROVENANCE_AUDIT_FIXTURES) {
      expect(fixture.name.length).toBeGreaterThan(0);
      expect(fixture.description.length).toBeGreaterThan(0);
    }
  });

  it('carries expected holds as literal data from the documented vocabulary', () => {
    const vocabulary = new Set<string>(PROVENANCE_HOLD_TOKENS);
    for (const fixture of PROVENANCE_AUDIT_FIXTURES) {
      expect(Array.isArray(fixture.expectedHolds)).toBe(true);
      expect(typeof fixture.expectedHolds).not.toBe('function');
      for (const token of fixture.expectedHolds) {
        expect(typeof token).toBe('string');
        expect(vocabulary.has(token)).toBe(true);
      }
      // No duplicated expectation within one fixture.
      expect(new Set(fixture.expectedHolds).size).toBe(fixture.expectedHolds.length);
    }
  });

  it('freezes the corpus and its expected-hold lines so they cannot be mutated in place', () => {
    expect(Object.isFrozen(PROVENANCE_AUDIT_FIXTURES)).toBe(true);
    for (const fixture of PROVENANCE_AUDIT_FIXTURES) {
      expect(Object.isFrozen(fixture.edges)).toBe(true);
      expect(Object.isFrozen(fixture.expectedHolds)).toBe(true);
    }
  });

  it('resolves a fixture by name and rejects an unknown name', () => {
    expect(provenanceAuditFixture('inbound-edges-are-not-dependencies').item.id).toBe(
      'AH-0MWLLPA1Q0006U2P',
    );
    expect(() => provenanceAuditFixture('nope')).toThrow(/unknown provenance-audit fixture/);
  });
});

describe('every hold shape named by the child AC is present', () => {
  it('pins the 2026-11-23 inbound-edge bug shape (six inbound, one terminal outbound, no hold)', () => {
    const fixture = provenanceAuditFixture('inbound-edges-are-not-dependencies');
    const inbound = fixture.edges.filter((edge) => edge.direction === 'depended-on-by');
    const outbound = fixture.edges.filter((edge) => edge.direction === 'depends-on');
    expect(inbound).toHaveLength(6);
    expect(outbound).toHaveLength(1);
    expect(outbound[0].status).toBe('completed');
    expect(fixture.expectedHolds).toEqual([]);
  });

  it('pins a non-terminal outbound dependency as the dependency hold', () => {
    const fixture = provenanceAuditFixture('outbound-non-terminal-dependency');
    expect(fixture.edges).toHaveLength(1);
    expect(fixture.edges[0].direction).toBe('depends-on');
    expect(fixture.edges[0].status).toBe('open');
    expect(fixture.expectedHolds).toEqual(['dependency']);
  });

  it('pins terminal (completed/deleted) outbound blockers as no hold', () => {
    const fixture = provenanceAuditFixture('outbound-terminal-dependencies');
    const statuses = fixture.edges.map((edge) => edge.status).sort();
    expect(statuses).toEqual(['completed', 'deleted']);
    expect(fixture.expectedHolds).toEqual([]);
  });

  it('pins an unresolvable blocker status as a fail-closed dependency hold', () => {
    const fixture = provenanceAuditFixture('outbound-unresolvable-blocker');
    expect(fixture.edges).toHaveLength(1);
    expect(fixture.edges[0].direction).toBe('depends-on');
    expect(fixture.edges[0].status).toBeUndefined();
    expect(fixture.expectedHolds).toEqual(['dependency']);
  });

  it('pins the assignee, startOn, attempt-budget, cooldown and dispatch-marker holds', () => {
    expect(provenanceAuditFixture('assignee-hold').expectedHolds).toEqual(['assignee-hold']);
    expect(provenanceAuditFixture('future-startOn').expectedHolds).toEqual(['startOn']);
    expect(provenanceAuditFixture('attempt-budget-exhausted').expectedHolds).toEqual([
      'attempt-budget',
    ]);
    expect(provenanceAuditFixture('active-non-terminal-cooldown').expectedHolds).toEqual([
      'cooldown',
    ]);
    expect(provenanceAuditFixture('outstanding-stage-guard-marker').expectedHolds).toEqual([
      'dispatch-marker',
    ]);
  });
});

describe('fixture inputs really carry the shape they claim', () => {
  it("lets the dispatcher's outbound-only parser drop every inbound edge", () => {
    // The one source of truth for "which edge is a blocker" keeps only
    // `direction === 'depends-on'`. Feeding it the bug fixture's edges must
    // leave exactly the single outbound edge — the six inbound edges gone.
    const parsed = parseDepListBlockersOutput(
      depListPayload(provenanceAuditFixture('inbound-edges-are-not-dependencies')),
    );
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual([
      { id: 'WL-OUT-1', title: 'WL-OUT-1', status: 'completed', priority: undefined },
    ]);
  });

  it('gives the assignee fixture a non-empty assignee', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    expect(typeof fixture.item.assignee).toBe('string');
    expect((fixture.item.assignee ?? '').length).toBeGreaterThan(0);
  });

  it('sets the startOn fixture after the frozen clock', () => {
    const fixture = provenanceAuditFixture('future-startOn');
    expect(Date.parse(fixture.item.startOn ?? '')).toBeGreaterThan(Date.parse(fixture.now));
    expect(fixture.now).toBe(PROVENANCE_FIXTURE_NOW);
  });

  it('records the attempt cap and enough current-stage attempts to exhaust it', () => {
    const fixture = provenanceAuditFixture('attempt-budget-exhausted');
    const attempts = fixture.logEntries.filter(
      (entry) =>
        entry.entryType === undefined &&
        entry.enrichment !== true &&
        entry.outcome !== 'spawn-failed' &&
        entry.itemId === fixture.item.id &&
        entry.stage === fixture.item.stage,
    );
    expect(fixture.maxAttempts).toBeGreaterThanOrEqual(1);
    expect(attempts.length).toBeGreaterThanOrEqual(fixture.maxAttempts);
  });

  it('records a recent NON-terminal pane close inside the cooldown window', () => {
    const fixture = provenanceAuditFixture('active-non-terminal-cooldown');
    const close = fixture.logEntries.find((entry) => entry.entryType === 'pane-close');
    expect(close).toBeDefined();
    if (close === undefined) return;
    // No reasonCode means NON-terminal (fail-closed) — a terminal close would
    // not hold.
    expect(close.reasonCode).toBeUndefined();
    expect(close.itemId).toBe(fixture.item.id);
    expect(close.stage).toBe(fixture.item.stage);
    const age = Date.parse(fixture.now) - Date.parse(close.timestamp ?? '');
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(fixture.cooldownMs);
  });

  it('records a fresh dispatch marker at the current stage for the marker hold', () => {
    const fixture = provenanceAuditFixture('outstanding-stage-guard-marker');
    const marker = fixture.logEntries.find(
      (entry) => entry.entryType === undefined && entry.dispatchedAt !== undefined,
    );
    expect(marker).toBeDefined();
    if (marker === undefined) return;
    expect(marker.itemId).toBe(fixture.item.id);
    expect(marker.stage).toBe(fixture.item.stage);
    const age = Date.parse(fixture.now) - Date.parse(marker.dispatchedAt ?? '');
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(fixture.markerStalenessMs);
  });
});

/**
 * packages/herdr/src/downtime-worker.provenance-audit.fixtures.ts — the
 * plain-data fixture corpus for the producer-review provenance audit hold
 * contract (WL-0MWU74TXN000L77Z, child 1 of WL-0MWTWQSN8005FK5P).
 *
 * ## Why this module exists
 *
 * The provenance audit answers "which prep items are producer-review flagged,
 * what holds them, and which can be cleared now?". The read side that answers
 * it is many lines of collection code, and the one failure that motivated the
 * audit packages item (WL-0MWTWQSN8005FK5P) was a read bug: the recorded
 * 2026-11-23 audit treated six **inbound** `depended-on-by` edges as
 * dependencies for `AH-0MWLLPA1Q0006U2P` (whose only outbound `depends-on`
 * edge pointed at a `completed` item), so the live re-run regraded the row.
 *
 * This module pins that shape — and every other hold shape the dispatcher
 * recognises — as a fixture corpus **before** the read seam, the assembly and
 * the CLI exist, so those slices cannot pass by defining their own
 * expectations. It is deliberately test-first (see child AC6): the fixtures
 * arrive first; the code that consumes them follows.
 *
 * ## Plain data only (child AC2)
 *
 * Every fixture is a plain object literal and each fixture carries its
 * expected hold tokens as a **literal array** (`expectedHolds: ['dependency']`).
 * Nothing here computes an expectation: there is no `expectedHolds()` helper
 * and no call to a dispatcher predicate. A second copy of a predicate is the
 * drift this corpus exists to prevent, so the corpus states the answer and the
 * implementation slices must reproduce it using the real, single-source-of-truth
 * predicates (`parseDepListBlockersOutput`, `classifyItemForDispatchDetail`,
 * `isAttemptBudgetExhausted`, `isNonTerminalCooldownActive`,
 * `markerStillExcludes`).
 *
 * ## Hold vocabulary
 *
 * The tokens are the dispatcher/gate holds named in the parent work item:
 * `dependency`, `assignee-hold`, `startOn`, `attempt-budget`, `cooldown`,
 * `dispatch-marker`. A fixture with no hold carries `expectedHolds: []`.
 *
 * ## Read-only
 *
 * No `wl` call, no subprocess, no filesystem, no mutation. The corpus is
 * frozen data, imported by the fixture tests (and, later, by the assembly
 * slice's tests).
 */

import type { DowntimeLogEntry } from './downtime-log-entries.js';
import {
  DEFAULT_DOWNTIME_MAX_ATTEMPTS,
  DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
  DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
} from './downtime-worker.constants.js';

/**
 * The stable hold tokens the audit reports. A hold is named here only as the
 * output vocabulary; the derivation is the dispatcher's own predicates (see the
 * module header), never a copy kept beside this list.
 */
export const PROVENANCE_HOLD_TOKENS = [
  'dependency',
  'assignee-hold',
  'startOn',
  'attempt-budget',
  'cooldown',
  'dispatch-marker',
] as const;

export type ProvenanceHoldToken = (typeof PROVENANCE_HOLD_TOKENS)[number];

/**
 * The direction of a recorded dependency edge. `depends-on` is the edge from
 * the item to a blocker it waits on (the only direction that can hold it);
 * `depended-on-by` is the INBOUND edge of items waiting on this one and is
 * never a hold.
 */
export type ProvenanceFixtureEdgeDirection = 'depends-on' | 'depended-on-by';

/** One dependency edge as `wl dep list --json` reports it (both directions). */
export interface ProvenanceFixtureEdge {
  /** The id on the far end of the edge. */
  id: string;
  direction: ProvenanceFixtureEdgeDirection;
  /**
   * The far end's status. Absent means the status could not be resolved, which
   * the dispatcher treats as UNMET (fail-closed → `dependency`).
   */
  status?: string;
}

/** The item under audit (only the fields the hold derivation reads). */
export interface ProvenanceFixtureItem {
  id: string;
  stage: string;
  status: string;
  assignee?: string;
  startOn?: string;
  createdAt?: string;
}

/**
 * One plain-data fixture: the inputs a live read would hand the assembly, plus
 * the literal hold tokens the assembly must reproduce for it.
 */
export interface ProvenanceAuditFixture {
  /** Stable fixture name (used as the test table key). */
  name: string;
  /** One-line description of the shape this fixture pins. */
  description: string;
  /** The flagged prep item under audit. */
  item: ProvenanceFixtureItem;
  /** Dependency edges as `wl dep list --json` reports them (both directions). */
  edges: ReadonlyArray<ProvenanceFixtureEdge>;
  /** The root's rolling dispatch-log entries (markers, pane closes, attempts). */
  logEntries: ReadonlyArray<DowntimeLogEntry>;
  /** Frozen evaluation instant (ISO-8601) the hold derivation is measured at. */
  now: string;
  /** Per-item, per-kind attempt cap (the dispatcher's own default). */
  maxAttempts: number;
  /** Marker staleness window used for the `dispatch-marker` hold (ms). */
  markerStalenessMs: number;
  /** Non-terminal pane-close cooldown used for the `cooldown` hold (ms). */
  cooldownMs: number;
  /** Literal expected hold tokens — NEVER computed (child AC2). */
  expectedHolds: ReadonlyArray<ProvenanceHoldToken>;
}

/** The frozen evaluation instant shared by every fixture in the corpus. */
export const PROVENANCE_FIXTURE_NOW = '2026-11-23T12:00:00.000Z';

/** Recursively freeze a fixture so a later slice cannot mutate the corpus. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

const NOW_MS = Date.parse(PROVENANCE_FIXTURE_NOW);
const MINUTE_MS = 60 * 1000;
/** An ISO instant a given number of minutes before the fixture clock. */
function minutesBefore(minutes: number): string {
  return new Date(NOW_MS - minutes * MINUTE_MS).toISOString();
}
/** An ISO instant a given number of minutes after the fixture clock. */
function minutesAfter(minutes: number): string {
  return new Date(NOW_MS + minutes * MINUTE_MS).toISOString();
}

/**
 * The dispatcher kind a prep-stage item is offered as
 * (`intake_complete` → `plan`). Repeated here as fixture data so a marker or
 * cooldown entry names the kind the item would actually be dispatched under;
 * the assembly resolves the real kind from the stage.
 */
const PREP_KIND = 'plan';
const PREP_STAGE = 'intake_complete';

/** The six inbound edges + one terminal outbound edge from the 2026-11-23 bug. */
const INBOUND_EDGES: ReadonlyArray<ProvenanceFixtureEdge> = Object.freeze([
  { id: 'WL-IN-1', direction: 'depended-on-by', status: 'open' },
  { id: 'WL-IN-2', direction: 'depended-on-by', status: 'in-progress' },
  { id: 'WL-IN-3', direction: 'depended-on-by', status: 'blocked' },
  { id: 'WL-IN-4', direction: 'depended-on-by', status: 'plan_complete' },
  { id: 'WL-IN-5', direction: 'depended-on-by', status: 'open' },
  { id: 'WL-IN-6', direction: 'depended-on-by', status: 'completed' },
  { id: 'WL-OUT-1', direction: 'depends-on', status: 'completed' },
]);

/**
 * The fixture corpus. Every case named by child AC1 is present, in a stable
 * order, with its expected holds written as literals.
 */
const PROVENANCE_AUDIT_CORPUS: ProvenanceAuditFixture[] = [
  {
    name: 'inbound-edges-are-not-dependencies',
    description:
      'Six inbound depended-on-by edges plus one terminal outbound depends-on edge: no hold (the 2026-11-23 AH-0MWLLPA1Q0006U2P bug shape).',
    item: { id: 'AH-0MWLLPA1Q0006U2P', stage: PREP_STAGE, status: 'open' },
    edges: INBOUND_EDGES,
    logEntries: [],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: [],
  },
  {
    name: 'outbound-non-terminal-dependency',
    description:
      'One outbound depends-on edge to a non-terminal blocker: the dependency hold.',
    item: { id: 'WL-DEP-OPEN', stage: PREP_STAGE, status: 'open' },
    edges: [{ id: 'WL-BLOCKER-OPEN', direction: 'depends-on', status: 'open' }],
    logEntries: [],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: ['dependency'],
  },
  {
    name: 'outbound-terminal-dependencies',
    description:
      'One outbound edge to a completed blocker and one to a deleted blocker: terminal blockers are not holds.',
    item: { id: 'WL-DEP-TERMINAL', stage: PREP_STAGE, status: 'open' },
    edges: [
      { id: 'WL-BLOCKER-COMPLETED', direction: 'depends-on', status: 'completed' },
      { id: 'WL-BLOCKER-DELETED', direction: 'depends-on', status: 'deleted' },
    ],
    logEntries: [],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: [],
  },
  {
    name: 'outbound-unresolvable-blocker',
    description:
      'One outbound depends-on edge whose blocker status cannot be resolved: fail-closed dependency hold.',
    item: { id: 'WL-DEP-UNRESOLVED', stage: PREP_STAGE, status: 'open' },
    edges: [{ id: 'WL-BLOCKER-UNKNOWN', direction: 'depends-on' }],
    logEntries: [],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: ['dependency'],
  },
  {
    name: 'assignee-hold',
    description: 'A non-empty assignee holds the item at any tier.',
    item: { id: 'WL-ASSIGNEE', stage: PREP_STAGE, status: 'open', assignee: 'Map' },
    edges: [],
    logEntries: [],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: ['assignee-hold'],
  },
  {
    name: 'future-startOn',
    description: 'A startOn instant in the future holds the item until it arrives.',
    item: {
      id: 'WL-STARTON',
      stage: PREP_STAGE,
      status: 'open',
      startOn: minutesAfter(7 * 24 * 60),
    },
    edges: [],
    logEntries: [],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: ['startOn'],
  },
  {
    name: 'attempt-budget-exhausted',
    description:
      'The per-item/per-kind attempt cap is reached at the current stage: the attempt-budget hold.',
    item: { id: 'WL-ATTEMPTS', stage: PREP_STAGE, status: 'open' },
    edges: [],
    logEntries: Array.from({ length: DEFAULT_DOWNTIME_MAX_ATTEMPTS }, (_unused, index) => ({
      itemId: 'WL-ATTEMPTS',
      kind: PREP_KIND,
      stage: PREP_STAGE,
      dispatchedAt: minutesBefore(60 - index * 10),
    })),
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: ['attempt-budget'],
  },
  {
    name: 'active-non-terminal-cooldown',
    description:
      'A recent NON-terminal pane close is still inside the cooldown window: the cooldown hold.',
    item: { id: 'WL-COOLDOWN', stage: PREP_STAGE, status: 'open' },
    edges: [],
    logEntries: [
      {
        entryType: 'pane-close',
        itemId: 'WL-COOLDOWN',
        itemTitle: 'Cooling down',
        paneId: 'w1:p1',
        kind: 'plan',
        outcome: 'requires-attention',
        timestamp: minutesBefore(10),
        stage: PREP_STAGE,
      },
    ],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: ['cooldown'],
  },
  {
    name: 'outstanding-stage-guard-marker',
    description:
      'A fresh dispatch marker at the current stage still excludes the item: the dispatch-marker hold.',
    item: { id: 'WL-MARKER', stage: PREP_STAGE, status: 'open' },
    edges: [],
    logEntries: [
      {
        itemId: 'WL-MARKER',
        kind: PREP_KIND,
        stage: PREP_STAGE,
        dispatchedAt: minutesBefore(5),
      },
    ],
    now: PROVENANCE_FIXTURE_NOW,
    maxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    markerStalenessMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    cooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    expectedHolds: ['dispatch-marker'],
  },
];

/** The frozen, deep-frozen corpus consumed by the fixture and implementation tests. */
export const PROVENANCE_AUDIT_FIXTURES: ReadonlyArray<ProvenanceAuditFixture> =
  deepFreeze(PROVENANCE_AUDIT_CORPUS);

/** Look a fixture up by name (fails loudly so a typo cannot pass silently). */
export function provenanceAuditFixture(name: string): ProvenanceAuditFixture {
  const fixture = PROVENANCE_AUDIT_FIXTURES.find((entry) => entry.name === name);
  if (fixture === undefined) {
    throw new Error(`unknown provenance-audit fixture: ${name}`);
  }
  return fixture;
}

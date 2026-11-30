/**
 * packages/herdr/src/downtime-worker.provenance-audit.test.ts — AC regressions
 * for the pure provenance-audit ASSEMBLY (WL-0MWU737BA004ZBUB, child 2 of
 * WL-0MWTWQSN8005FK5P).
 *
 * The corpus (child 1) states every hold expectation as literal data; these
 * tests make the assembly reproduce those literals using the dispatcher's own
 * predicates, and pin the four contracts the assembly owns:
 *
 *  1. one row per prep-stage flagged item per root, carrying its root, source,
 *     deciding evidence reference, flag age, open question, holds and group;
 *  2. rows come from `classifyProducerReviewProvenance` + grouped by
 *     `assembleProducerReviewProvenance`, with a `null` age rendered `unknown`;
 *  3. holds are additive dispatcher gate tokens — never an exclusive bucket —
 *     so an item can report several at once;
 *  4. inbound `depended-on-by` edges are never a hold, while an outbound
 *     non-terminal `depends-on` edge is (the 2026-11-23 regression), plus
 *     deterministic ordering and structural read-only-ness.
 *
 * Tests are deliberately written before the module body (TDD): they import
 * only the fixtures, the read seam's types and the existing predicates.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDepListBlockersOutput } from './downtime-worker.parsers.js';
import type { DowntimeLogEntry } from './downtime-log-entries.js';
import {
  PROVENANCE_AUDIT_FIXTURES,
  PROVENANCE_HOLD_TOKENS,
  provenanceAuditFixture,
  type ProvenanceAuditFixture,
} from './downtime-worker.provenance-audit.fixtures.js';
import type {
  ProvenanceAuditItemRead,
  ProvenanceAuditRootRead,
  ProvenanceAuditRootResult,
} from './downtime-worker.provenance-audit-source.js';
import {
  PROVENANCE_AUDIT_REPORT_SCHEMA_VERSION,
  buildProvenanceAuditReport,
  deriveProvenanceHolds,
  renderProvenanceAuditReportJson,
  renderProvenanceAuditReportTable,
  type ProvenanceAuditOptions,
  type ProvenanceAuditRow,
} from './downtime-worker.provenance-audit.js';

/**
 * The outbound blockers exactly as the read seam supplies them: the recorded
 * edges go through the EXISTING `parseDepListBlockersOutput` direction filter,
 * so an inbound `depended-on-by` edge can never reach the assembly.
 */
function blockersFor(fixture: ProvenanceAuditFixture): ProvenanceAuditItemRead['blockers'] {
  const payload = JSON.stringify({
    outbound: fixture.edges.map((edge) => ({
      id: edge.id,
      title: edge.id,
      direction: edge.direction,
      status: edge.status,
    })),
  });
  const parsed = parseDepListBlockersOutput(payload);
  if (parsed === null) throw new Error(`unparseable fixture payload: ${fixture.name}`);
  return parsed.map((blocker) => ({ id: blocker.id, status: blocker.status }));
}

function optionsFor(fixture: ProvenanceAuditFixture): ProvenanceAuditOptions {
  return {
    now: Date.parse(fixture.now),
    maxAttempts: fixture.maxAttempts,
    markerStalenessMs: fixture.markerStalenessMs,
    cooldownMs: fixture.cooldownMs,
  };
}

function itemReadFor(fixture: ProvenanceAuditFixture): ProvenanceAuditItemRead {
  return {
    item: { ...fixture.item, needsProducerReview: true },
    comments: [],
    audit: null,
    blockers: blockersFor(fixture),
  };
}

function rootResultFor(
  fixture: ProvenanceAuditFixture,
  root = `/repo/${fixture.name}`,
): ProvenanceAuditRootResult {
  const read: ProvenanceAuditRootRead = {
    items: [itemReadFor(fixture)],
    logEntries: fixture.logEntries,
  };
  return { root, read };
}

function logEntry(partial: DowntimeLogEntry): DowntimeLogEntry {
  return { ...partial };
}

describe('buildProvenanceAuditReport — AC1 rows', () => {
  it('emits one row per prep-stage flagged item per root, carrying every row field', () => {
    const fixture = provenanceAuditFixture('outbound-non-terminal-dependency');
    const root = '/repo/root-a';
    const report = buildProvenanceAuditReport([rootResultFor(fixture, root)], optionsFor(fixture));

    expect(report.roots).toHaveLength(1);
    expect(report.roots[0].root).toBe(root);
    expect(report.roots[0].total).toBe(1);
    expect(report.total).toBe(1);

    const row = report.roots[0].rows[0];
    expect(row).toBeDefined();
    expect(row.root).toBe(root);
    expect(row.id).toBe(fixture.item.id);
    expect(typeof row.source).toBe('string');
    expect(typeof row.evidence.reference).toBe('string');
    expect(row.evidence.reference.length).toBeGreaterThan(0);
    expect(row.flagAgeMs === null || typeof row.flagAgeMs === 'number').toBe(true);
    expect(typeof row.openQuestion).toBe('boolean');
    expect(row.holds).toEqual(['dependency']);
    expect(['can-clear-now', 'needs-producer-input']).toContain(row.group);
    expect(report.roots[0].groups[row.group]).toContain(row.id);
  });

  it('emits one row per item when a root holds several flagged items', () => {
    const fixture = provenanceAuditFixture('inbound-edges-are-not-dependencies');
    const options: ProvenanceAuditOptions = { now: Date.parse(fixture.now) };
    const read: ProvenanceAuditRootRead = {
      items: [
        { ...itemReadFor(fixture), item: { ...fixture.item, id: 'WL-B' } },
        { ...itemReadFor(fixture), item: { ...fixture.item, id: 'WL-A' } },
      ],
      logEntries: [],
    };
    const report = buildProvenanceAuditReport([{ root: '/repo/r', read }], options);
    expect(report.roots[0].rows.map((row) => row.id)).toEqual(['WL-A', 'WL-B']);
  });

  it('reports a root read failure without suppressing the readable roots', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const ok = rootResultFor(fixture, '/repo/ok');
    const error = 'wl list failed for /repo/broken';
    const report = buildProvenanceAuditReport(
      [{ root: '/repo/broken', error }, ok],
      optionsFor(fixture),
    );

    expect(report.roots.map((entry) => entry.root)).toEqual(['/repo/broken', '/repo/ok']);
    const broken = report.roots[0];
    expect(broken.error).toBe(error);
    expect(broken.rows).toEqual([]);
    expect(broken.total).toBe(0);
    expect(report.errors).toEqual([{ root: '/repo/broken', error }]);
    expect(report.roots[1].rows).toHaveLength(1);
  });
});

describe('buildProvenanceAuditReport — AC2 rule reuse, groups and age rendering', () => {
  it('reuses classifyProducerReviewProvenance for the deciding evidence and age', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const generatedAt = '2026-11-22T09:00:00.000Z';
    const read: ProvenanceAuditRootRead = {
      items: [
        {
          item: { ...fixture.item, needsProducerReview: true },
          comments: [],
          audit: { readyToClose: false, generatedAt },
          blockers: [],
        },
      ],
      logEntries: [],
    };
    const now = Date.parse('2026-11-23T09:30:00.000Z');
    const report = buildProvenanceAuditReport([{ root: '/repo/r', read }], { now });
    const row = report.roots[0].rows[0];

    expect(row.source).toBe('audit-reject');
    expect(row.evidence.kind).toBe('audit');
    expect(row.evidence.reference).toBe(`audit:${generatedAt}`);
    expect(row.flagAgeMs).toBe(24.5 * 60 * 60 * 1000);
    expect(row.holds).toEqual(['assignee-hold']);
  });

  it('groups rows through assembleProducerReviewProvenance into both groups', () => {
    const clearable = provenanceAuditFixture('assignee-hold');
    const needsInput = provenanceAuditFixture('outbound-non-terminal-dependency');
    const now = Date.parse('2026-11-23T12:00:00.000Z');
    const read: ProvenanceAuditRootRead = {
      items: [
        // Ambiguous provenance but independently held → the fail-closed rule
        // permits `can-clear-now` because clearing cannot cause a dispatch.
        { ...itemReadFor(clearable), item: { ...clearable.item, id: 'WL-CLEAR' } },
        // No holds and no evidence → needs producer input.
        {
          item: {
            id: 'WL-INPUT',
            stage: 'intake_complete',
            status: 'open',
            needsProducerReview: true,
          },
          comments: [],
          audit: null,
          blockers: [],
        },
      ],
      logEntries: [],
    };
    const report = buildProvenanceAuditReport([{ root: '/repo/r', read }], { now });
    const root = report.roots[0];

    expect(root.groups['can-clear-now']).toEqual(['WL-CLEAR']);
    expect(root.groups['needs-producer-input']).toEqual(['WL-INPUT']);
    expect(root.counts['can-clear-now']).toBe(1);
    expect(root.counts['needs-producer-input']).toBe(1);
    expect(report.counts).toEqual({ 'can-clear-now': 1, 'needs-producer-input': 1 });
  });

  it('renders a null flag age as `unknown`, never a fabricated age', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const read: ProvenanceAuditRootRead = {
      items: [
        {
          item: {
            ...fixture.item,
            needsProducerReview: true,
            description: '## OPEN QUESTION\n\nWhich root should this live in?',
          },
          comments: [],
          audit: null,
          blockers: [],
        },
      ],
      logEntries: [],
    };
    const report = buildProvenanceAuditReport([{ root: '/repo/r', read }], {
      now: Date.parse('2026-11-23T12:00:00.000Z'),
    });
    const row = report.roots[0].rows[0];

    expect(row.source).toBe('question-loop');
    expect(row.flagAgeMs).toBeNull();
    expect(row.openQuestion).toBe(true);
    expect(renderProvenanceAuditReportTable(report)).toContain('| unknown |');
  });
});

describe('deriveProvenanceHolds — AC3 dispatcher predicates, additive holds', () => {
  it('reproduces every fixture expectation using the dispatcher predicates', () => {
    for (const fixture of PROVENANCE_AUDIT_FIXTURES) {
      const itemRead = itemReadFor(fixture);
      const holds = deriveProvenanceHolds(itemRead.item, {
        now: Date.parse(fixture.now),
        logEntries: fixture.logEntries,
        blockers: itemRead.blockers,
        maxAttempts: fixture.maxAttempts,
        markerStalenessMs: fixture.markerStalenessMs,
        cooldownMs: fixture.cooldownMs,
      });
      expect([fixture.name, holds]).toEqual([fixture.name, [...fixture.expectedHolds]]);
    }
  });

  it('masks the producer-review flag so assignee and startOn holds are observable', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const holds = deriveProvenanceHolds(fixture.item, {
      now: Date.parse(fixture.now),
      logEntries: [],
      blockers: [],
      maxAttempts: fixture.maxAttempts,
      markerStalenessMs: fixture.markerStalenessMs,
      cooldownMs: fixture.cooldownMs,
    });
    // The item is flagged AND assigned; the flag must not mask the hold.
    expect(holds).toEqual(['assignee-hold']);
  });

  it('reports every applicable hold additively, in the documented vocabulary order', () => {
    const fixture = provenanceAuditFixture('future-startOn');
    const now = Date.parse(fixture.now);
    const marker = logEntry({
      itemId: 'WL-ALL',
      kind: 'plan',
      stage: 'intake_complete',
      dispatchedAt: '2026-11-23T11:55:00.000Z',
    });
    const paneClose = logEntry({
      entryType: 'pane-close',
      itemId: 'WL-ALL',
      kind: 'plan',
      outcome: 'requires-attention',
      timestamp: '2026-11-23T11:50:00.000Z',
      stage: 'intake_complete',
    });
    const item = {
      id: 'WL-ALL',
      stage: 'intake_complete',
      status: 'open',
      assignee: 'Map',
      startOn: '2026-11-30T12:00:00.000Z',
      needsProducerReview: true,
    };
    const holdsFor = (logEntries: DowntimeLogEntry[], maxAttempts: number) =>
      deriveProvenanceHolds(item, {
        now,
        logEntries,
        blockers: [{ id: 'WL-BLOCKER', status: 'open' }],
        maxAttempts,
        markerStalenessMs: fixture.markerStalenessMs,
        cooldownMs: fixture.cooldownMs,
      });

    // Budget NOT exhausted: the marker is its own hold alongside every other.
    const additive = holdsFor([marker, paneClose], 3);
    expect(additive).toEqual([
      'dependency',
      'assignee-hold',
      'startOn',
      'cooldown',
      'dispatch-marker',
    ]);
    // The vocabulary is the fixture corpus's published ordering, not a copy.
    expect(additive).toEqual(PROVENANCE_HOLD_TOKENS.filter((token) => additive.includes(token)));

    // Budget exhausted: the markers are the attempts, so the same evidence is
    // reported once, as the budget (never both).
    const budget = holdsFor(
      [
        marker,
        logEntry({ ...marker, dispatchedAt: '2026-11-23T11:20:00.000Z' }),
        logEntry({ ...marker, dispatchedAt: '2026-11-23T11:10:00.000Z' }),
        paneClose,
      ],
      3,
    );
    expect(budget).toEqual([
      'dependency',
      'assignee-hold',
      'startOn',
      'attempt-budget',
      'cooldown',
    ]);
  });

  it('does not derive kind-scoped holds for a non-prep stage', () => {
    const holds = deriveProvenanceHolds(
      { id: 'WL-IMPL', stage: 'plan_complete', status: 'open' },
      {
        now: Date.parse('2026-11-23T12:00:00.000Z'),
        logEntries: [
          logEntry({ itemId: 'WL-IMPL', kind: 'implement', stage: 'plan_complete', dispatchedAt: '2026-11-23T11:59:00.000Z' }),
        ],
        blockers: [],
      },
    );
    expect(holds).toEqual([]);
  });
});

describe('deriveProvenanceHolds — AC2 the inbound-edge pin', () => {
  it('never treats the six inbound depended-on-by edges of the 2026-11-23 bug as a hold', () => {
    const fixture = provenanceAuditFixture('inbound-edges-are-not-dependencies');
    // Guard the fixture shape itself: six inbound edges, one terminal outbound.
    expect(fixture.edges.filter((edge) => edge.direction === 'depended-on-by')).toHaveLength(6);
    expect(fixture.edges.filter((edge) => edge.direction === 'depends-on')).toHaveLength(1);

    const blockers = blockersFor(fixture);
    expect(blockers).toEqual([{ id: 'WL-OUT-1', status: 'completed' }]);

    const holds = deriveProvenanceHolds(itemReadFor(fixture).item, {
      now: Date.parse(fixture.now),
      logEntries: [],
      blockers,
      maxAttempts: fixture.maxAttempts,
      markerStalenessMs: fixture.markerStalenessMs,
      cooldownMs: fixture.cooldownMs,
    });
    expect(holds).toEqual([]);
  });

  it('holds on an outbound non-terminal edge and releases completed/deleted blockers', () => {
    const now = Date.parse('2026-11-23T12:00:00.000Z');
    const item = { id: 'WL-EDGE', stage: 'intake_complete', status: 'open' };
    const holdsFor = (blockers: ProvenanceAuditItemRead['blockers']) =>
      deriveProvenanceHolds(item, { now, logEntries: [], blockers });

    expect(holdsFor([{ id: 'WL-OPEN', status: 'open' }])).toEqual(['dependency']);
    expect(holdsFor([{ id: 'WL-UNRESOLVED', status: '' }])).toEqual(['dependency']);
    expect(holdsFor([{ id: 'WL-DONE', status: 'completed' }])).toEqual([]);
    expect(holdsFor([{ id: 'WL-GONE', status: 'deleted' }])).toEqual([]);
  });
});

describe('buildProvenanceAuditReport — AC4 deterministic output', () => {
  it('is byte-identical for shuffled inputs and sorts roots by path and rows by id', () => {
    const a = provenanceAuditFixture('inbound-edges-are-not-dependencies');
    const b = provenanceAuditFixture('assignee-hold');
    const c = provenanceAuditFixture('attempt-budget-exhausted');

    const withIds = (fixture: ProvenanceAuditFixture, ids: string[]): ProvenanceAuditRootResult => {
      const read = rootResultFor(fixture).read as ProvenanceAuditRootRead;
      return {
        root: `/repo/${fixture.name}`,
        read: {
          items: ids.map((id) => ({ ...read.items[0], item: { ...read.items[0].item, id } })),
          logEntries: read.logEntries,
        },
      };
    };

    const first = buildProvenanceAuditReport(
      [withIds(a, ['WL-Z', 'WL-A']), withIds(b, ['WL-B']), withIds(c, ['WL-C'])],
      { now: Date.parse(a.now) },
    );
    const second = buildProvenanceAuditReport(
      [withIds(c, ['WL-C']), withIds(a, ['WL-A', 'WL-Z']), withIds(b, ['WL-B'])],
      { now: Date.parse(a.now) },
    );

    expect(renderProvenanceAuditReportJson(first)).toBe(renderProvenanceAuditReportJson(second));
    expect(first.roots.map((root) => root.root)).toEqual([
      `/repo/${b.name}`,
      `/repo/${c.name}`,
      `/repo/${a.name}`,
    ]);
    expect(first.roots[2].rows.map((row) => row.id)).toEqual(['WL-A', 'WL-Z']);
    expect(renderProvenanceAuditReportTable(first)).toBe(renderProvenanceAuditReportTable(second));
  });

  it('includes a stable schema version and the frozen instant in the payload', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const now = Date.parse('2026-11-23T12:00:00.000Z');
    const report = buildProvenanceAuditReport([rootResultFor(fixture)], { now });
    expect(report.schemaVersion).toBe(PROVENANCE_AUDIT_REPORT_SCHEMA_VERSION);
    expect(report.now).toBe('2026-11-23T12:00:00.000Z');
  });
});

describe('buildProvenanceAuditReport — AC6 structural read-only-ness', () => {
  it('imports no filesystem, subprocess or spawn seam', () => {
    const source = readFileSync(new URL('./downtime-worker.provenance-audit.ts', import.meta.url), 'utf8');
    const importSpecifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    expect(importSpecifiers.length).toBeGreaterThan(0);
    for (const specifier of importSpecifiers) {
      expect(specifier).not.toMatch(/^node:/);
      expect(specifier).not.toMatch(/^(fs|child_process|http|net)$/);
    }
    expect(source).not.toMatch(/\bspawn\s*\(/);
    expect(source).not.toMatch(/\bexecFile\s*\(/);
  });

  it('does not mutate frozen inputs', () => {
    const fixture = provenanceAuditFixture('outbound-non-terminal-dependency');
    const result = rootResultFor(fixture);
    const deepFreeze = <T,>(value: T): T => {
      if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
      }
      return value;
    };
    const frozen = deepFreeze(result);
    const options = Object.freeze(optionsFor(fixture));

    expect(() => buildProvenanceAuditReport([frozen], options)).not.toThrow();
    expect(frozen).toEqual(result);
  });
});

describe('renderProvenanceAuditReportTable', () => {
  it('renders the human table columns for each row', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const report = buildProvenanceAuditReport([rootResultFor(fixture, '/repo/one')], optionsFor(fixture));
    const table = renderProvenanceAuditReportTable(report);

    expect(table).toContain('| id | source | evidence | age | open question | holds | group |');
    expect(table).toContain('| WL-ASSIGNEE |');
    expect(table).toContain('| assignee-hold |');
    expect(table).toContain('## /repo/one');
  });

  it('names a failed root rather than rendering it as healthy', () => {
    const report = buildProvenanceAuditReport([{ root: '/repo/broken', error: 'boom' }], {
      now: Date.parse('2026-11-23T12:00:00.000Z'),
    });
    const table = renderProvenanceAuditReportTable(report);
    expect(table).toContain('ERROR boom');
  });
});

describe('row typing', () => {
  it('exposes root as the only added row field beyond the rule verdict', () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const row: ProvenanceAuditRow =
      buildProvenanceAuditReport([rootResultFor(fixture, '/repo/one')], optionsFor(fixture)).roots[0]
        .rows[0];
    expect(Object.keys(row)).toContain('root');
    for (const key of ['id', 'source', 'evidence', 'flagAgeMs', 'openQuestion', 'holds', 'group']) {
      expect(Object.keys(row)).toContain(key);
    }
  });
});

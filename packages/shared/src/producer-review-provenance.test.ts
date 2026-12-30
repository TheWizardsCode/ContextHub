/**
 * packages/shared/src/producer-review-provenance.test.ts — the shared pin for
 * the producer-review provenance rule (SA-0MY36817D0022LQD, child of
 * SA-0MXV4BN2J004P5HD).
 *
 * The rule lives in `@worklog/shared` so the `wl` CLI and the batched herdr
 * interview consume ONE rule. The herdr suite
 * (`downtime-worker.producer-review-provenance.test.ts`) pins the full
 * fixture-driven behaviour through the herdr re-export; this suite owns the
 * shared copy's own contract:
 *
 * 1. The AC1 export surface exists with the documented source order.
 * 2. The fail-closed paths (AC5): no evidence at all, an untimeable evidence
 *    timestamp, a passing-only audit history, and evidence that postdates the
 *    evaluation instant — each groups `needs-producer-input` unless an
 *    independent hold proves clearing cannot cause a dispatch.
 * 3. The rule is read-only: the input is never mutated.
 * 4. AC2: the module imports nothing from `packages/herdr`; the attempt cap
 *    default is the shared constant `PRODUCER_REVIEW_DEFAULT_MAX_ATTEMPTS`.
 *
 * Run: npx vitest run packages/shared/src/producer-review-provenance.test.ts
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PRODUCER_REVIEW_DEFAULT_MAX_ATTEMPTS,
  PRODUCER_REVIEW_GROUPS,
  PRODUCER_REVIEW_SOURCES,
  assembleProducerReviewProvenance,
  buildProducerReviewProvenancePayload,
  classifyProducerReviewProvenance,
  formatProducerReviewAge,
  isProducerReviewAnswer,
  isProducerReviewQuestion,
  type ProducerReviewProvenanceInput,
} from './producer-review-provenance.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');

/** Frozen evaluation instant for every fixture. */
const NOW = Date.parse('2026-11-23T12:00:00.000Z');

const HOUR = 60 * 60 * 1000;

function itemInput(overrides: Partial<ProducerReviewProvenanceInput> = {}): ProducerReviewProvenanceInput {
  return {
    item: { id: 'WL-TEST00000000000', title: 'Test item', stage: 'plan_complete' },
    now: NOW,
    ...overrides,
  };
}

describe('the AC1 export surface', () => {
  it('exports the flag sources in authority order', () => {
    expect([...PRODUCER_REVIEW_SOURCES]).toEqual([
      'audit-reject',
      'attempt-budget-exhaustion',
      'question-loop',
      'ship-escalation',
      'manual',
    ]);
  });

  it('exports exactly the two documented groups', () => {
    expect([...PRODUCER_REVIEW_GROUPS]).toEqual(['can-clear-now', 'needs-producer-input']);
  });

  it('exports the shared attempt-cap default (3, mirroring the dispatcher)', () => {
    expect(PRODUCER_REVIEW_DEFAULT_MAX_ATTEMPTS).toBe(3);
  });
});

describe('fail-closed: no evidence at all', () => {
  it('groups needs-producer-input with an unknown age and no hold', () => {
    const verdict = classifyProducerReviewProvenance(itemInput());
    expect(verdict.source).toBe('manual');
    expect(verdict.flagAgeMs).toBeNull();
    expect(verdict.openQuestion).toBe(false);
    expect(verdict.group).toBe('needs-producer-input');
    expect(verdict.reason).toContain('not provably safe');
  });

  it('groups can-clear-now when an independent hold proves clearing is safe', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({ holds: ['dependency'] }),
    );
    expect(verdict.group).toBe('can-clear-now');
    expect(verdict.holds).toEqual(['dependency']);
    expect(verdict.reason).toContain('dependency');
  });

  it('never mutates the input', () => {
    const input = itemInput({
      comments: [{ id: 'c1', comment: 'please confirm the scope', createdAt: '2026-11-23T10:00:00.000Z' }],
      holds: ['assignee-hold'],
    });
    const snapshot = JSON.parse(JSON.stringify(input));
    classifyProducerReviewProvenance(input);
    expect(JSON.parse(JSON.stringify(input))).toEqual(snapshot);
  });
});

describe('fail-closed: untimeable evidence timestamp', () => {
  it('marks a description-only question ambiguous-free but ageless and open', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({ item: { id: 'WL-TEST00000000001', description: '## OPEN QUESTION\nWhich colour?' } }),
    );
    expect(verdict.source).toBe('question-loop');
    expect(verdict.evidence.kind).toBe('description');
    expect(verdict.flagAgeMs).toBeNull();
    expect(verdict.openQuestion).toBe(true);
    expect(verdict.group).toBe('needs-producer-input');
  });

  it('groups ambiguous (untimestamped) evidence as needs-producer-input without a hold', () => {
    // A manual flag comment whose createdAt is unparseable: newest evidence,
    // but its age and ordering are unprovable.
    const verdict = classifyProducerReviewProvenance(
      itemInput({
        comments: [{ id: 'c-untimed', comment: 'wl reviewed WL-TEST00000000000 true', createdAt: 'not-a-date' }],
      }),
    );
    expect(verdict.source).toBe('ambiguous');
    expect(verdict.flagAgeMs).toBeNull();
    expect(verdict.group).toBe('needs-producer-input');
    expect(verdict.reason).toContain('no timestamp');
  });

  it('names the hold when ambiguous evidence sits on an independently held item', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({
        comments: [{ id: 'c-untimed', comment: 'wl reviewed WL-TEST00000000000 true', createdAt: 'not-a-date' }],
        holds: ['startOn'],
      }),
    );
    expect(verdict.source).toBe('ambiguous');
    expect(verdict.group).toBe('can-clear-now');
  });

  it('fails closed on an untimeable QUESTION even with a hold (it is unanswered)', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({
        comments: [{ id: 'c-untimed-q', comment: 'Questions for producer: ship it?', createdAt: 'not-a-date' }],
        holds: ['startOn'],
      }),
    );
    expect(verdict.source).toBe('ambiguous');
    expect(verdict.openQuestion).toBe(true);
    expect(verdict.group).toBe('needs-producer-input');
  });
});

describe('fail-closed: passing-only audit history', () => {
  it('never claims a flag source from a passing audit', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({ audit: { readyToClose: true, generatedAt: '2026-11-23T11:00:00.000Z' } }),
    );
    expect(verdict.source).toBe('manual');
    expect(verdict.evidence.kind).toBe('none');
    expect(verdict.flagAgeMs).toBeNull();
    expect(verdict.group).toBe('needs-producer-input');
  });

  it('claims audit-reject when the stored record failed', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({ audit: { readyToClose: false, generatedAt: '2026-11-23T11:00:00.000Z' } }),
    );
    expect(verdict.source).toBe('audit-reject');
    expect(verdict.flagAgeMs).toBe(HOUR);
    expect(verdict.group).toBe('can-clear-now');
  });
});

describe('fail-closed: evidence postdating the evaluation instant', () => {
  it('is ambiguous and grouped needs-producer-input', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({
        comments: [
          { id: 'c-future', comment: 'wl reviewed WL-TEST00000000000 true', createdAt: '2026-11-23T13:00:00.000Z' },
        ],
      }),
    );
    expect(verdict.source).toBe('ambiguous');
    expect(verdict.group).toBe('needs-producer-input');
    expect(verdict.reason).toContain('postdates');
  });
});

describe('the attempt-cap default comes from the shared constant', () => {
  const attempts = Array.from({ length: 3 }, (_, i) => ({
    kind: 'implement',
    stage: 'plan_complete',
    dispatchedAt: new Date(NOW - (3 - i) * HOUR).toISOString(),
  }));

  it('exhausts at the shared default cap of 3 without an explicit maxAttempts', () => {
    const verdict = classifyProducerReviewProvenance(itemInput({ attempts }));
    expect(verdict.source).toBe('attempt-budget-exhaustion');
    expect(verdict.group).toBe('can-clear-now');
  });

  it('does not exhaust below the cap', () => {
    const verdict = classifyProducerReviewProvenance(itemInput({ attempts: attempts.slice(0, 2) }));
    expect(verdict.source).not.toBe('attempt-budget-exhaustion');
  });

  it('honours an explicit caller-supplied cap', () => {
    const verdict = classifyProducerReviewProvenance(itemInput({ attempts: attempts.slice(0, 2), maxAttempts: 2 }));
    expect(verdict.source).toBe('attempt-budget-exhaustion');
  });
});

describe('an unanswered question always groups needs-producer-input', () => {
  it('holds even when an independent hold would otherwise allow clearing', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({
        comments: [{ id: 'c-q', comment: 'please confirm the scope', createdAt: '2026-11-23T10:00:00.000Z' }],
        holds: ['cooldown'],
      }),
    );
    expect(verdict.openQuestion).toBe(true);
    expect(verdict.group).toBe('needs-producer-input');
  });

  it('closes when a later answer is on record', () => {
    const verdict = classifyProducerReviewProvenance(
      itemInput({
        comments: [
          { id: 'c-q', comment: 'please confirm the scope', createdAt: '2026-11-23T10:00:00.000Z' },
          { id: 'c-a', comment: 'Answer: confirmed, ship it.', createdAt: '2026-11-23T11:00:00.000Z' },
        ],
      }),
    );
    expect(verdict.openQuestion).toBe(false);
    expect(verdict.source).toBe('question-loop');
    expect(verdict.reason).toContain('answered');
  });
});

describe('question/answer markers and age rendering', () => {
  it('recognises the documented question markers', () => {
    expect(isProducerReviewQuestion('Questions for producer: A or B?')).toBe(true);
    expect(isProducerReviewQuestion('OPEN QUESTIONS remain below')).toBe(true);
    expect(isProducerReviewQuestion('awaiting producer input')).toBe(true);
    expect(isProducerReviewQuestion('nothing to see here')).toBe(false);
    expect(isProducerReviewQuestion('')).toBe(false);
  });

  it('recognises the documented answer markers', () => {
    expect(isProducerReviewAnswer('Answer: confirmed')).toBe(true);
    expect(isProducerReviewAnswer('**Answer (producer):** confirmed')).toBe(true);
    expect(isProducerReviewAnswer('answered by Map on the call')).toBe(true);
    expect(isProducerReviewAnswer('a recommendation, not an answer')).toBe(false);
    expect(isProducerReviewAnswer('')).toBe(false);
  });

  it('renders measurable ages and unknown for unmeasurable ones', () => {
    expect(formatProducerReviewAge(null)).toBe('unknown');
    expect(formatProducerReviewAge(-1)).toBe('unknown');
    expect(formatProducerReviewAge(25 * HOUR)).toBe('1d 1h');
    expect(formatProducerReviewAge(30 * 60 * 1000)).toBe('0d 0h');
  });
});

describe('assembleProducerReviewProvenance', () => {
  it('sorts rows by id and groups them deterministically', () => {
    const rows = [
      classifyProducerReviewProvenance(itemInput({ item: { id: 'WL-B' } })),
      classifyProducerReviewProvenance(itemInput({ item: { id: 'WL-A' }, holds: ['dependency'] })),
      classifyProducerReviewProvenance(
        itemInput({
          item: { id: 'WL-C' },
          comments: [{ id: 'c-q', comment: 'please confirm', createdAt: '2026-11-23T10:00:00.000Z' }],
        }),
      ),
    ];
    const table = assembleProducerReviewProvenance(rows);
    expect(table.rows.map((row) => row.id)).toEqual(['WL-A', 'WL-B', 'WL-C']);
    expect(table.groups['can-clear-now']).toEqual(['WL-A']);
    expect(table.groups['needs-producer-input']).toEqual(['WL-B', 'WL-C']);
    expect(table.counts).toEqual({ 'can-clear-now': 1, 'needs-producer-input': 2 });
    expect(table.total).toBe(3);
  });
});

describe('buildProducerReviewProvenancePayload (structured provenance)', () => {
  it('returns the structured fields for an audit-reject flag', () => {
    const auditedAt = new Date(NOW - (2 * 24 + 3) * HOUR).toISOString();
    const payload = buildProducerReviewProvenancePayload(
      itemInput({ audit: { readyToClose: false, auditedAt } }),
    );
    expect(payload).toEqual({
      source: 'audit-reject',
      flagAgeMs: (2 * 24 + 3) * HOUR,
      flagAge: '2d 3h',
      evidenceKind: 'audit',
      evidenceReference: `audit:${auditedAt}`,
      clearingCommand: 'wl reviewed WL-TEST00000000000 false',
    });
  });

  it('fails closed for a no-evidence flag (manual/none, unknown age)', () => {
    const payload = buildProducerReviewProvenancePayload(itemInput());
    expect(payload).toEqual({
      source: 'manual',
      flagAgeMs: null,
      flagAge: 'unknown',
      evidenceKind: 'none',
      evidenceReference: 'none',
      clearingCommand: 'wl reviewed WL-TEST00000000000 false',
    });
  });

  it('fails closed for an ambiguous (untimeable) verdict', () => {
    const payload = buildProducerReviewProvenancePayload(
      itemInput({ audit: { readyToClose: false, auditedAt: null } }),
    );
    expect(payload).toEqual({
      source: 'ambiguous',
      flagAgeMs: null,
      flagAge: 'unknown',
      evidenceKind: 'audit',
      evidenceReference: 'audit:(no timestamp)',
      clearingCommand: 'wl reviewed WL-TEST00000000000 false',
    });
  });
});

describe('AC2: no herdr import in the shared module', () => {
  it('packages/shared/src never imports from packages/herdr', () => {
    const offenders = fs
      .readdirSync(path.join(REPO_ROOT, 'packages/shared/src'))
      .filter((name) => name.endsWith('.ts'))
      .filter((name) => {
        const body = fs.readFileSync(path.join(REPO_ROOT, 'packages/shared/src', name), 'utf-8');
        return /packages[\\/]herdr|from ['"]@worklog[\\/]herdr|herdr/.test(body) &&
          /from\s+['"][^'"]*herdr|import\(['"][^'"]*herdr/.test(body);
      });
    expect(offenders).toEqual([]);
  });
});
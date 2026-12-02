/**
 * Documentation contract for the Pi Durable migration evaluation
 * (WL-0MWXBZEYH001GFBX).
 *
 * The deliverable of this work item is a decision document, so the documented
 * contract IS the deliverable. These assertions pin the facts a producer or
 * maintainer must be able to find without re-deriving them from the mapping:
 *
 *  - `docs/dev/pi-durable-migration-evaluation.md` exists and carries the four
 *    required sections (overview table, non-mapping section, recommendation,
 *    risks) from the acceptance criteria;
 *  - the overview table enumerates every one of the fourteen required feature
 *    areas, each with a fit verdict;
 *  - the non-mapping section names the features that do not map well;
 *  - the recommendation is an explicit verdict and records the experimental
 *    status of Pi Durable as a port risk;
 *  - the document is linked from the repository's documentation index
 *    (`README.md`);
 *  - the prose is in UK English.
 *
 * Link integrity is covered separately by `tests/docs/dev-link-check.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC_PATH = path.join(REPO_ROOT, 'docs', 'dev', 'pi-durable-migration-evaluation.md');
const README_PATH = path.join(REPO_ROOT, 'README.md');

const doc = fs.readFileSync(DOC_PATH, 'utf8');
const readme = fs.readFileSync(README_PATH, 'utf8');

/** Feature-area labels as written in the overview table's `**…**` column. */
const FEATURE_AREAS = [
  '**Issue-tracker core**',
  '**SQLite/JSONL persistence and migrations**',
  '**Git-backed sync, multi-project and cross-repo dependencies**',
  '**GitHub Issues mirroring**',
  '**CLI, REST API and shell completion**',
  '**Plugin system**',
  '**Audit/review/claim lifecycle**',
  '**Herdr worklist UI**',
  '**Agent dispatch/orchestration**',
  '**Pi extension modules**',
  '**Maintenance routines**',
  '**Interview / local-LLM**',
  '**Doctor/repair**',
  'workflow integration**',
];

describe('evaluation document structure', () => {
  it('exists at the documented path', () => {
    expect(fs.existsSync(DOC_PATH)).toBe(true);
  });

  it('carries the required sections', () => {
    for (const heading of [
      '## 1. Framing',
      '## 2. Feature-by-feature overview',
      '## 3. Does not map well',
      '## 4. Recommendation',
      '## 5. Top risks and unknowns',
      '## 6. Sources and traceability',
    ]) {
      expect(doc, `missing section '${heading}'`).toContain(heading);
    }
  });

  it('states what ContextHub, Pi Durable and a port are', () => {
    expect(doc).toContain('### What ContextHub is');
    expect(doc).toContain('### What Pi Durable is');
    expect(doc).toContain('### What "port" could mean');
  });
});

describe('overview table covers every major feature area', () => {
  it('names all fourteen feature areas', () => {
    for (const area of FEATURE_AREAS) {
      expect(doc, `missing feature area '${area}'`).toContain(area);
    }
  });

  it('assigns every feature area a fit verdict from the legend', () => {
    const verdicts = doc.match(/\*\*(No home|Rewrite(?: \(partial\))?|Wrapper(?: \(timer only\))?)\*\*/g) ?? [];
    // Fourteen rows, at least one verdict each.
    expect(verdicts.length).toBeGreaterThanOrEqual(FEATURE_AREAS.length);
  });

  it('describes a re-implementation for every row', () => {
    // Each row has a non-empty re-implementation cell; the marker proves the
    // column exists and is populated rather than merely headed.
    const dataRows = doc.split('\n').filter((line) => /^\| \d+ \|/.test(line));
    expect(dataRows).toHaveLength(FEATURE_AREAS.length);
    for (const row of dataRows) {
      const cells = row.split('|').map((cell) => cell.trim());
      // #, feature, today, re-implementation, fit (leading/trailing empties).
      expect(cells.length).toBeGreaterThanOrEqual(7);
      expect(cells[3].length, `empty re-implementation in row: ${cells[2]}`).toBeGreaterThan(40);
    }
  });
});

describe('non-mapping section flags the poor fits', () => {
  it('separates "no home" from "rewrite" rationales', () => {
    expect(doc).toContain('**No home**');
    expect(doc).toContain('**Rewrite (semantics rebuilt on generic primitives)**');
  });

  it('gives each flagged feature a rationale', () => {
    for (const flagged of [
      'Issue-tracker core',
      'SQLite/JSONL persistence',
      'Git-backed sync and multi-project/cross-repo',
      'GitHub Issues mirroring',
      'CLI, REST API and completion',
      'Plugin system',
      'Herdr worklist UI',
      'Pi extension modules',
      'Doctor/repair',
      'AGENTS.md',
      'Audit/review/claim lifecycle',
      'Agent dispatch/orchestration',
      'Interview / local-LLM',
    ]) {
      expect(doc, `feature '${flagged}' not flagged`).toContain(flagged);
    }
  });
});

describe('recommendation and risks', () => {
  it('gives an explicit verdict tied to the mapping', () => {
    expect(doc).toContain('**Do not port.**');
    expect(doc).toContain('narrow partial re-platform');
  });

  it('records the experimental status as a port risk', () => {
    expect(doc.toLowerCase()).toContain('experimental');
    expect(doc).toContain('changes without notice between releases');
    expect(doc).toContain('R1');
  });

  it('names the remaining top risks and unknowns', () => {
    for (const risk of ['R2', 'R3', 'R4', 'R5', 'R6', 'U1', 'U2', 'U3']) {
      expect(doc, `missing risk/unknown '${risk}'`).toContain(risk);
    }
  });

  it('traces each row to a ContextHub and a Pi Durable source', () => {
    expect(doc).toContain('## 6. Sources and traceability');
    expect(doc).toContain('SRC-2026-11-26-006');
    expect(doc).toContain('earendil-works/pi/blob/main/packages/durable/README.md');
  });
});

describe('discoverability and language', () => {
  it('is linked from the README documentation index', () => {
    expect(readme).toContain(
      '[docs/dev/pi-durable-migration-evaluation.md](docs/dev/pi-durable-migration-evaluation.md)',
    );
  });

  it('is cross-referenced from the downtime dispatcher deep-dive', () => {
    const dispatcherDoc = fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'dev', 'downtime-dispatcher.md'),
      'utf8',
    );
    expect(dispatcherDoc).toContain(
      '[pi-durable-migration-evaluation.md](./pi-durable-migration-evaluation.md)',
    );
  });

  it('uses UK English spelling', () => {
    const americanSpellings = [
      /\bbehavior\b/i,
      /\borganiz\w*/i,
      /\bprioritiz\w*/i,
      /\banalyz\w*/i,
      /\bcustomiz\w*/i,
      /\bcentraliz\w*/i,
      /\brecogniz\w*/i,
      /\boptimiz\w*/i,
      /\bsummariz\w*/i,
      /\butiliz\w*/i,
      /\bcolor\b/i,
      /\bfavor\w*/i,
    ];
    for (const pattern of americanSpellings) {
      expect(doc, `American spelling matched: ${pattern}`).not.toMatch(pattern);
    }
  });
});

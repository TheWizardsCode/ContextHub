/**
 * R1 ≥7-day quiet-hour analysis documentation tests (WL-0MXP29HVV009D883 AC1).
 *
 * The AC1 artefact (`docs/dev/quiet-hour-gate-dispatch-r1-2026-12-28.md`) is the
 * delivered evidence for the epic's AC1 — "a ≥7-day quiet-hour analysis (R1)
 * exists from enabled hosts, quantifying gate-open time vs actual dispatch
 * rate and the no-dispatch reason mix". This work item is documentation-only,
 * so the documented contract IS the behaviour under test:
 *
 *  - the generated window spans at least 7 days of wall clock and at least 7
 *    distinct UTC days of retained coverage;
 *  - the quiet-hour section quantifies gate-open share, dispatch count and the
 *    no-dispatch reason mix (reasons and constraint families);
 *  - the artefact names its generator, host filter, window bounds and the
 *    earlier waived-bar report it supersedes.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

const R1_7DAY_DOC_REL = 'docs/dev/quiet-hour-gate-dispatch-r1-2026-12-28.md';
const doc = fs.readFileSync(path.join(REPO_ROOT, R1_7DAY_DOC_REL), 'utf8');

describe('R1 ≥7-day quiet-hour analysis artefact (AC1)', () => {
  it('documents a generated window of at least 7 days over at least 7 distinct UTC days', () => {
    const span = doc.match(
      /Window:\s+\*\*[^*]+\*\*\s+→\s+\*\*[^*]+\*\*\s+\(([\d.]+) days of wall clock/,
    );
    expect(span, 'generated Window line not found').not.toBeNull();
    expect(Number(span![1])).toBeGreaterThanOrEqual(7);

    const daysCovered = doc.match(/(\d+) distinct UTC day\(s\)/);
    expect(daysCovered, 'distinct UTC day count not found').not.toBeNull();
    expect(Number(daysCovered![1])).toBeGreaterThanOrEqual(7);
  });

  it('quantifies gate-open share, dispatch count and the quiet-hour no-dispatch reason mix', () => {
    const quietHeading = '## Quiet hour (00:00–07:00) no-dispatch mix';
    const start = doc.indexOf(quietHeading);
    expect(start, 'quiet-hour section missing').toBeGreaterThanOrEqual(0);
    const nextHeading = doc.indexOf('\n## ', start + 1);
    const quiet = nextHeading === -1 ? doc.slice(start) : doc.slice(start, nextHeading);

    expect(quiet).toMatch(/gate-open share \*\*\d+(\.\d+)?%\*\*/);
    expect(quiet).toMatch(/Dispatch events \*\*\d+\*\*/);
    expect(quiet).toContain('| Constraint family | Count | Share |');
    expect(quiet).toContain('| Decision reason | Count |');
  });

  it('names its generator script, host filter, window bounds and the earlier waived-bar report', () => {
    expect(doc).toContain('scripts/quiet-hour-gate-report.ts');
    expect(doc).toContain('--host rgardler-ai-laptop');
    expect(doc).toContain('--from 2026-12-18T00:00:00Z --to 2026-12-28T18:00:00Z');
    expect(doc).toContain('docs/dev/quiet-hour-gate-dispatch-r1-2026-12-19.md');
  });
});

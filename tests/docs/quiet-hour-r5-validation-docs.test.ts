/**
 * R5 before/after validation documentation tests (WL-0MXP29HVV009D883 AC5,
 * child WL-0MXP2ANE4009UY08).
 *
 * The R5 artefact (`docs/dev/quiet-hour-before-after-r5-2026-12-19.md`) is the
 * delivered evidence for the epic's AC5 — "a before/after validation using
 * existing decision-log fields confirms or rolls back each lever". This work
 * item is documentation-only, so the documented contract IS the behaviour
 * under test. The assertions pin the artefact to the shipped lever catalogue
 * (`LEVER_CATALOGUE`) so the two cannot drift:
 *
 *  - the artefact carries an after-window validation section, dated, with the
 *    reproducible validator command (`--after-from` / `--after-to`, host
 *    filter) and the generated before/after comparison table;
 *  - every catalogue lever has a disposition row naming the lever id, its
 *    config key, its documented default and an explicit keep/rollback verdict;
 *  - the artefact no longer states that the after window is pending.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { LEVER_CATALOGUE } from '../../packages/herdr/src/quiet-hour-lever-validation.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

const R5_DOC_REL = 'docs/dev/quiet-hour-before-after-r5-2026-12-19.md';
const doc = fs.readFileSync(path.join(REPO_ROOT, R5_DOC_REL), 'utf8');

/** Body of the per-lever disposition table, as data rows. */
function dispositionRows(): string[] {
  const headingIndex = doc.indexOf('### Per-lever disposition');
  expect(headingIndex).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(headingIndex);
  const nextHeading = rest.indexOf('\n## ', 1);
  const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
  return section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.trim());
}

describe('R5 before/after validation artefact (AC5)', () => {
  it('records a dated after-window validation run with the reproducible command', () => {
    expect(doc).toMatch(/## After-window validation \(run at \d{4}-\d{2}-\d{2}T/);
    const section = doc.slice(doc.indexOf('## After-window validation'));
    expect(section).toContain('scripts/quiet-hour-lever-validation-report.ts');
    expect(section).toContain('--baseline-from');
    expect(section).toContain('--baseline-to');
    expect(section).toContain('--after-from');
    expect(section).toContain('--after-to');
    expect(section).toContain('--host rgardler-ai-laptop');
  });

  it('attaches the generated before/after comparison table', () => {
    const index = doc.indexOf('### Before/after comparison');
    expect(index).toBeGreaterThanOrEqual(0);
    const table = doc.slice(index, index + 1200);
    expect(table).toContain('| Metric | Baseline | After | Delta |');
    expect(table).toContain('| Quiet dispatch rate (events/1000 samples) |');
    expect(table).toContain('| Quiet decision samples |');
  });

  it('dispositions every catalogue lever with its default and an explicit verdict', () => {
    const rows = dispositionRows();
    for (const lever of LEVER_CATALOGUE) {
      const row = rows.find((line) => line.startsWith(`| \`${lever.id}\` |`));
      expect(row, `missing disposition row for lever "${lever.id}"`).toBeDefined();
      expect(row).toContain(lever.configKey);
      expect(row).toContain(lever.documentedDefault);
      expect(row).toMatch(/\b(KEEP|ROLLBACK)\b/);
    }
  });

  it('no longer records the after window as pending', () => {
    expect(doc).not.toContain('After-window pending');
    expect(doc).not.toMatch(/4\. \*\*After-window pending\*\*/);
  });
});

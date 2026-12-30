/**
 * Documentation contract for the finding-identity docs slice
 * (WL-0MYA7RAAN007IO56, parent WL-0MY632TU8006N7W7 AC7/AC8).
 *
 * This slice is documentation-only, so the documented contract IS the
 * deliverable. Each assertion pins a fact an operator or maintainer must be
 * able to read without re-deriving it from source:
 *
 *  - `CLI.md`: `--finding-key` on `create` (with the `""` leave-unset form),
 *    on `update` (with the `""` clear form), and as a `list` filter (with the
 *    `""` unkeyed-items form); the accepted content-based shape and the three
 *    rejected shapes; the indexed-lookup note; and the explicit statement that
 *    the work-item `findingKey` is a **finding identity** and **not** the audit
 *    `fingerprint` freshness digest (cross-referencing WL-0MUBVH5S0008NQ9K);
 *  - `DATA_FORMAT.md`: the stored field, its nullable/legacy semantics and a
 *    link to the migration guide;
 *  - `docs/migrations/finding_key.md`: the column/index and the same
 *    fingerprint distinction;
 *  - `docs/dev/audit-fingerprint.md`: the freshness digest disambiguated from
 *    the finding identity.
 *
 * The behaviour behind these claims is asserted by
 * `tests/unit/finding-key-data-model.test.ts`,
 * `tests/cli/finding-key*.test.ts` and
 * `packages/shared/src/database/*finding-key*.test.ts`; this suite keeps the
 * prose in step with them.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

const cliDoc = read('CLI.md');
const dataFormatDoc = read('DATA_FORMAT.md');
const migrationDoc = read('docs/migrations/finding_key.md');
const fingerprintDoc = read('docs/dev/audit-fingerprint.md');

/**
 * Slice a Markdown section: the heading matching `headingPattern` up to
 * (excluding) the next heading of the same or a higher level. Fenced code
 * blocks never end a section, so a `# comment` in an example cannot.
 */
function markdownSection(markdown: string, headingPattern: RegExp): string {
  const lines = markdown.split('\n');
  const start = lines.findIndex(line => headingPattern.test(line));
  if (start === -1) return '';
  const level = (lines[start].match(/^#+/) as RegExpMatchArray)[0].length;
  let end = lines.length;
  let inFence = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = lines[i].match(/^(#+)\s/);
    if (heading && heading[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

const createSection = markdownSection(cliDoc, /^###\s+`create`/);
const updateSection = markdownSection(cliDoc, /^###\s+`update`/);
const listSection = markdownSection(cliDoc, /^###\s+`list`/);

describe('CLI.md documents --finding-key on create', () => {
  it('lists the flag in the create options', () => {
    expect(createSection).toContain('--finding-key');
  });

  it('documents the accepted content-based form', () => {
    expect(createSection).toContain('<rule-or-smell-code>:<repository-relative-path>');
    expect(createSection).toContain('complexity:src/foo.ts');
  });

  it('names the three rejected shapes', () => {
    expect(createSection).toContain('absolute path');
    expect(createSection).toContain('.worklog/worktrees/');
    expect(createSection).toContain('<line>');
  });

  it('documents the "" leave-unset form', () => {
    expect(createSection).toContain('--finding-key ""');
  });
});

describe('CLI.md documents --finding-key on update', () => {
  it('lists the flag in the update options', () => {
    expect(updateSection).toContain('--finding-key');
  });

  it('documents the "" clear form', () => {
    expect(updateSection).toContain('--finding-key ""');
  });

  it('states the write-time rejection error', () => {
    expect(updateSection).toContain('invalid-finding-key');
  });
});

describe('CLI.md documents --finding-key as a list filter', () => {
  it('lists the filter in the list options', () => {
    expect(listSection).toContain('--finding-key');
  });

  it('documents the exact-match semantics and the "" unkeyed form', () => {
    expect(listSection.toLowerCase()).toContain('exact');
    expect(listSection).toContain('--finding-key ""');
  });

  it('records that the lookup is indexed, not a description scan', () => {
    expect(listSection).toContain('idx_workitems_findingKey');
  });
});

describe('CLI.md separates the finding identity from the audit fingerprint', () => {
  const distinction = markdownSection(cliDoc, /^###\s+Finding identity/);

  it('has a dedicated finding-identity section', () => {
    expect(distinction).toContain('findingKey');
  });

  it('states that findingKey is not the audit fingerprint digest', () => {
    expect(distinction).toContain('not the audit');
    expect(distinction).toContain('fingerprint');
  });

  it('cross-references the freshness-gate work item', () => {
    expect(distinction).toContain('WL-0MUBVH5S0008NQ9K');
  });

  it('points at the migration guide', () => {
    expect(distinction).toContain('docs/migrations/finding_key.md');
  });
});

describe('DATA_FORMAT.md documents the stored field', () => {
  it('shows findingKey in the work-item example and the field list', () => {
    expect(dataFormatDoc).toContain('"findingKey"');
    expect(dataFormatDoc).toContain('**findingKey**');
  });

  it('documents the nullable / legacy semantics and the clear form', () => {
    expect(dataFormatDoc).toContain('null');
    expect(dataFormatDoc.toLowerCase()).toContain('legacy');
    expect(dataFormatDoc).toContain('--finding-key');
  });

  it('links the migration guide and carries the fingerprint distinction', () => {
    expect(dataFormatDoc).toContain('docs/migrations/finding_key.md');
    expect(dataFormatDoc).toContain('WL-0MUBVH5S0008NQ9K');
  });
});

describe('migration guide separates the identity from the freshness digest', () => {
  it('names the column, index and schema bump', () => {
    expect(migrationDoc).toContain('20261230-add-finding-key');
    expect(migrationDoc).toContain('idx_workitems_findingKey');
    expect(migrationDoc).toContain('findingKey TEXT');
  });

  it('states the distinction and cross-references the freshness gate', () => {
    expect(migrationDoc).toContain('WL-0MUBVH5S0008NQ9K');
    expect(migrationDoc.toLowerCase()).toContain('finding identity');
    expect(migrationDoc).toContain('docs/dev/audit-fingerprint.md');
  });
});

describe('audit fingerprint document disambiguates the finding identity', () => {
  it('names the finding identity and links the finding-key docs', () => {
    expect(fingerprintDoc).toContain('findingKey');
    expect(fingerprintDoc).toContain('docs/migrations/finding_key.md');
    expect(fingerprintDoc).toContain('WL-0MY632TU8006N7W7');
  });
});
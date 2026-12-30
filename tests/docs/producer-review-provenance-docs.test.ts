/**
 * Documentation contract for the producer-review explanation and provenance
 * cross-references (SA-0MY3684Y0008IXUE).
 *
 * The provenance rule lives once in `@worklog/shared` and is consumed by both
 * the batched herdr interview and `wl interview`. These assertions pin the
 * cross-references so a documentation edit cannot silently drop the shared
 * module path or the `wl interview` consumer, and so the `wl interview` docs
 * keep naming the `--json` provenance fields and the explanation's content.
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

function read(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

function section(doc: string, heading: string): string {
  const start = doc.indexOf(heading);
  expect(start, `missing section heading: ${heading}`).toBeGreaterThan(-1);
  const rest = doc.slice(start + heading.length);
  const end = rest.search(/\n#{2,3} /);
  return end === -1 ? rest : rest.slice(0, end);
}

const cliDoc = read('CLI.md');
const dispatcherDoc = read('docs/dev/downtime-dispatcher.md');
const interviewSection = section(cliDoc, '### `interview` [options] <id>');
const provenanceSection = section(
  dispatcherDoc,
  '### Producer-review provenance',
);

describe('producer-review provenance is documented as one shared rule', () => {
  it('names the module home in @worklog/shared', () => {
    expect(provenanceSection).toContain('packages/shared/src/producer-review-provenance.ts');
    expect(provenanceSection).toContain('@worklog/shared/producer-review-provenance');
  });

  it('names wl interview as a consumer alongside the batched herdr interview', () => {
    expect(provenanceSection).toContain('`wl interview`');
    expect(provenanceSection).toMatch(/batched herdr\s+interview/);
  });
});

describe('CLI.md documents the wl interview provenance fields and explanation content', () => {
  it('names every --json provenance field', () => {
    for (const field of [
      'producerReviewProvenance',
      'source',
      'flagAgeMs',
      'flagAge',
      'evidenceKind',
      'evidenceReference',
      'clearingCommand',
    ]) {
      expect(interviewSection).toContain(field);
    }
  });

  it('documents the explanation content', () => {
    expect(interviewSection).toContain('Flag source');
    expect(interviewSection).toContain('Flag age');
    expect(interviewSection).toContain('Deciding evidence');
    expect(interviewSection).toContain('Clearing command');
    expect(interviewSection.toLowerCase()).toContain('unmet acceptance criteria');
  });
});

/**
 * Two-lock model documentation contract (WL-0MXIHAF9E002E184, parent
 * WL-0MXI995OE0058FIY).
 *
 * This work item is documentation-only, so the documented contract IS the
 * behaviour under test. The assertions pin the facts an operator must be able
 * to find without reading the source — and, above all, the regression the
 * item exists to prevent: the stale "one lock held for the entire sync run"
 * claim staying absent from both docs.
 *
 *  - ARCHITECTURE.md § "Concurrent access & the store mutation lock" names
 *    both locks and their paths, what each protects, the
 *    publishing-before-mutation ordering rule, the per-command split, and the
 *    `--if-idle` / `skipIfLocked` semantics against the publishing lock.
 *  - docs/design/incremental-sync.md § 9 states the same split and no longer
 *    claims the sync holds one lock across fetch → merge → write-back → push.
 *  - Every lock path, helper, error and flag the docs name exists in the
 *    shipped source, so the prose cannot drift onto a renamed helper.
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

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

/** Slice of *doc* from *startHeading* up to (excluding) the next heading. */
function sectionBetween(
  doc: string,
  startHeading: string,
  nextHeading: string,
): string {
  const start = doc.indexOf(startHeading);
  if (start === -1) return '';
  const end = doc.indexOf(nextHeading, start + startHeading.length);
  return doc.slice(start, end === -1 ? undefined : end);
}

const architectureDoc = read('docs/ARCHITECTURE.md');
const architectureSection = sectionBetween(
  architectureDoc,
  '### Concurrent access & the store mutation lock',
  '\n## ',
);

const syncDesignDoc = read('docs/design/incremental-sync.md');
const syncDesignSection = sectionBetween(
  syncDesignDoc,
  '## 9. Concurrency & existing protections',
  '\n## 10.',
);

const moduleHeader = read('src/mutation-lock.ts').split('*/\n')[0];
const fileLockSrc = read('src/file-lock.ts');
const syncCmdSrc = read('src/commands/sync.ts');

/** Lock paths the docs name, checked verbatim. */
const MUTATION_LOCK_PATH = '<store>.jsonl.lock';
const PUBLISHING_LOCK_PATH = '<store>.jsonl.publish.lock';

/** The stale single-lock shapes that must not come back. */
const STALE_SINGLE_LOCK = [
  /for its (entire|whole) fetch/i,
  /held by ?[`']?wl sync[`']? ?for its (entire|whole)/i,
  /holds? the per-store advisory file lock/i,
  /single store mutation lock/i,
  /one lock for the (entire|whole) (run|sync)/i,
];

const PUBLISHING_LOCK_COMMANDS = [
  'wl export',
  'wl github push',
  'wl doctor foreign-items --push',
];

describe('two-lock model: shared contract', () => {
  it('both sections exist where the docs index says they do', () => {
    expect(architectureSection.length).toBeGreaterThan(200);
    expect(syncDesignSection.length).toBeGreaterThan(200);
  });

  it('the mutation-lock module header names both locks and the ordering rule', () => {
    // The docs point at this header for contract detail, so the facts must be
    // there too (owned by the lock-helper child, pinned here as the target).
    expect(moduleHeader).toContain('Mutation lock');
    expect(moduleHeader).toContain('Publishing lock');
    expect(moduleHeader).toMatch(/publishing before mutation, never the reverse/i);
  });

  for (const [name, section] of [
    ['ARCHITECTURE.md', architectureSection],
    ['incremental-sync.md § 9', syncDesignSection],
  ] as const) {
    describe(name, () => {
      it('names both lock paths, helpers and what each protects', () => {
        expect(section).toContain(MUTATION_LOCK_PATH);
        expect(section).toContain(PUBLISHING_LOCK_PATH);
        expect(section).toContain('withStoreMutationLock');
        expect(section).toContain('withStorePublishLock');
        expect(section).toMatch(/fetch\/pull[\s\S]{0,80}export[\s\S]{0,80}push/i);
      });

      it('states the publishing-before-mutation ordering rule', () => {
        expect(section).toMatch(/publishing before mutation, never the reverse/i);
      });

      it('splits the JSONL-transport writers onto the publishing lock', () => {
        for (const command of PUBLISHING_LOCK_COMMANDS) {
          expect(section).toContain(command);
        }
        expect(section).toMatch(/wl sync/);
        expect(section).toMatch(/publishing lock/i);
      });

      it('keeps wl import on the mutation lock and says why', () => {
        expect(section).toMatch(/wl import/);
        expect(section).toMatch(/destroys? (and|or) replaces? the\s+(DB|database)/i);
      });

      it('scopes --if-idle / skipIfLocked to the publishing lock', () => {
        expect(section).toContain('--if-idle');
        expect(section).toContain('skipIfLocked');
        expect(section).toMatch(/--if-idle[^.]{0,300}publishing/i);
        expect(section).toMatch(/skipIfLocked[^.]{0,300}publishing/i);
      });

      it('does not repeat the stale "one lock for the entire run" claim', () => {
        // The section states the negated fact explicitly ...
        expect(section).toMatch(/does \*\*not\*\*[^.]{0,120}lock/i);
        // ... and none of the old single-lock shapes survives it.
        for (const stale of STALE_SINGLE_LOCK) {
          expect(section).not.toMatch(stale);
        }
        // ...and the stale phrasing is gone from the whole doc, not just the
        // section (the doc-contract half of AC4).
        const wholeDoc =
          name === 'ARCHITECTURE.md' ? architectureDoc : syncDesignDoc;
        expect(wholeDoc).not.toMatch(/for its (entire|whole) fetch/i);
        expect(wholeDoc).not.toMatch(/one lock for the (entire|whole) (run|sync)/i);
      });
    });
  }

  it('points at the module header, the design doc and the concurrency test', () => {
    expect(architectureSection).toContain('src/mutation-lock.ts');
    expect(architectureSection).toMatch(/module header/i);
    expect(architectureSection).toContain('tests/cli/sync-vs-mutation.test.ts');
    expect(syncDesignSection).toContain('src/mutation-lock.ts');
    expect(syncDesignSection).toContain('tests/cli/sync-vs-mutation.test.ts');
  });
});

describe('two-lock model: the docs match the shipped source', () => {
  it('the documented lock paths are what getLockPathFor* derive', () => {
    const fnBody = (fn: string): string => {
      const start = fileLockSrc.indexOf(`export function ${fn}`);
      expect(start).toBeGreaterThan(-1);
      return fileLockSrc.slice(start, start + 400);
    };
    // The data file is `<store>.jsonl`, so `<jsonlPath>.lock` derives the
    // documented `<store>.jsonl.lock` (and the `.publish` variant its twin).
    expect(fnBody('getLockPathForJsonl')).toContain('`${jsonlPath}.lock`');
    expect(fnBody('getLockPathForPublish')).toContain('`${jsonlPath}.publish.lock`');
  });

  it('the ordering guard the docs describe exists and names the rule', () => {
    const lockModule = read('src/mutation-lock.ts');
    expect(lockModule).toContain('class LockOrderError');
    expect(lockModule).toMatch(/publishing before mutation, never the reverse/i);
  });

  it('the --if-idle guard really follows the publishing lock', () => {
    expect(syncCmdSrc).toContain("'--if-idle'");
    // The CLI wrapper pairs withStorePublishLock with the skipIfLocked option.
    expect(syncCmdSrc).toMatch(
      /withStorePublishLock\([\s\S]{0,700}?skipIfLocked: true/,
    );
  });
});

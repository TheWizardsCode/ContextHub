/**
 * Shared AC-source resolver for the audit content fingerprint
 * (WL-0MXJ4XM3Q000C46J).
 *
 * The schema-3 payload hashes the same AC rows the audit runner hashes: the
 * item's `acceptance_criteria` table rows when present, otherwise the criteria
 * parsed out of the description's `## Acceptance Criteria` prose
 * (`audit_runner._fingerprint_ac_rows` over
 * `shared.tree_coverage.fetch_acceptance_criteria`). Every `wl` fingerprint
 * call site must go through `resolveFingerprintAcceptanceCriteria` — passing
 * raw table rows or dropping the description reintroduces the zero-row skew
 * this resolver fixes.
 *
 * These tests pin all three branches (rows, prose, empty), the byte-identical
 * digest for row-backed items, the `wl list` and `wl doctor` consumers, the
 * I/O-freedom of the resolver, and a source guard over every call site:
 *
 * * each `computeContentFingerprint({...})` call site binds
 *   `acceptanceCriteria` to the resolver;
 * * each resolver invocation threads the item description (so the prose
 *   fallback is reachable);
 * * no call site passes raw rows (`db.getAcceptanceCriteria(...)`,
 *   `acceptanceCriteriaFor(...)`) straight through.
 *
 * The end-to-end `wl audit-set` parity with the Python runner is pinned in
 * `tests/unit/audit-fingerprint-parity.test.ts` (the description-only block
 * self-activates when `src/audit-fingerprint.ts` imports the shared parser).
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  computeContentFingerprint,
  resolveFingerprintAcceptanceCriteria,
} from '../../src/audit-fingerprint.js';
import { createListEnricher } from '../../src/list-enrichment.js';
import { computeStaleFingerprintWave } from '../../src/doctor/audit-fingerprint-stale-wave.js';
import type { AcceptanceCriterion, WorkItem } from '../../src/types.js';

const SRC_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'src',
);

/** Marker coverage mirrors the parity fixture: dot, paren, dash and plus. */
const PROSE_DESCRIPTION = [
  '# Prose fixture',
  '',
  'Intro text that is not a criterion.',
  '',
  '## Key Files',
  '',
  '- `src/audit-fingerprint.ts`',
  '',
  '## Acceptance Criteria',
  '',
  '1. First prose criterion.',
  '1) Second prose criterion.',
  '- Third prose criterion.',
  '   - Nested detail that must not become a criterion.',
  '+ Fourth prose criterion.',
].join('\n');

const PROSE_ROWS = [
  { id: null, position: 0, text: 'First prose criterion.', status: null },
  { id: null, position: 1, text: 'Second prose criterion.', status: null },
  { id: null, position: 2, text: 'Third prose criterion.', status: null },
  { id: null, position: 3, text: 'Fourth prose criterion.', status: null },
];

const TABLE_ROWS: AcceptanceCriterion[] = [
  {
    id: 'TEST-A000000000001',
    workItemId: 'TEST-1',
    position: 0,
    text: 'Stored first criterion',
    status: 'met',
    originalText: null,
    modificationJustification: null,
  },
  {
    id: 'TEST-A000000000002',
    workItemId: 'TEST-1',
    position: 1,
    text: 'Stored second criterion',
    status: 'unmet',
    originalText: null,
    modificationJustification: null,
  },
];

function digest(rows: Parameters<typeof computeContentFingerprint>[0]): string {
  const value = computeContentFingerprint(rows);
  if (value === null) throw new Error('fixture digest must not be null');
  return value;
}

describe('resolveFingerprintAcceptanceCriteria', () => {
  it('returns the table rows verbatim when the item has any (table first)', () => {
    // The description deliberately carries different prose criteria: a row-less
    // fallback here would move the digest and break row-backed items.
    expect(
      resolveFingerprintAcceptanceCriteria({
        acceptanceCriteria: TABLE_ROWS,
        description: PROSE_DESCRIPTION,
      }),
    ).toEqual(TABLE_ROWS);
  });

  it('falls back to the parsed description prose with null id/status and zero-based positions', () => {
    expect(
      resolveFingerprintAcceptanceCriteria({
        acceptanceCriteria: [],
        description: PROSE_DESCRIPTION,
      }),
    ).toEqual(PROSE_ROWS);
    // A missing/undefined row list is exactly as empty as `[]`.
    expect(
      resolveFingerprintAcceptanceCriteria({ description: PROSE_DESCRIPTION }),
    ).toEqual(PROSE_ROWS);
  });

  it('returns the empty list when the item has neither rows nor a criteria section', () => {
    expect(resolveFingerprintAcceptanceCriteria({})).toEqual([]);
    expect(
      resolveFingerprintAcceptanceCriteria({ acceptanceCriteria: [], description: 'Body only' }),
    ).toEqual([]);
    expect(resolveFingerprintAcceptanceCriteria({ description: null })).toEqual([]);
  });

  it('keeps row-backed digests byte-identical to the raw-row digest', () => {
    const title = 'A work item';
    const description = 'Body text';
    const withoutResolver = digest({
      title,
      description,
      acceptanceCriteria: TABLE_ROWS,
    });
    const withResolver = digest({
      title,
      description,
      acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
        acceptanceCriteria: TABLE_ROWS,
        description,
      }),
    });
    expect(withResolver).toBe(withoutResolver);
  });

  it('hashes a description-only item as its prose rows, not the empty list', () => {
    const title = 'Description-only item';
    const proseDigest = digest({
      title,
      description: PROSE_DESCRIPTION,
      acceptanceCriteria: resolveFingerprintAcceptanceCriteria({ description: PROSE_DESCRIPTION }),
    });
    const emptyDigest = digest({
      title,
      description: PROSE_DESCRIPTION,
      acceptanceCriteria: [],
    });
    const rawProseDigest = digest({
      title,
      description: PROSE_DESCRIPTION,
      acceptanceCriteria: PROSE_ROWS,
    });
    expect(proseDigest).toBe(rawProseDigest);
    // The pre-fix zero-row digest is a different value — this is the skew.
    expect(proseDigest).not.toBe(emptyDigest);
  });

  it('is pure: repeated calls agree and the resolver body performs no I/O', () => {
    expect(
      resolveFingerprintAcceptanceCriteria({ description: PROSE_DESCRIPTION }),
    ).toEqual(
      resolveFingerprintAcceptanceCriteria({ description: PROSE_DESCRIPTION }),
    );

    // Structural guard for the "no git invocation, no I/O" contract: the
    // resolver body must stay a plain string parse. Comments are stripped so
    // the prose above cannot trip the guard.
    const moduleSource = fs.readFileSync(path.join(SRC_ROOT, 'audit-fingerprint.ts'), 'utf8');
    const body = extractFunctionBody(moduleSource, 'resolveFingerprintAcceptanceCriteria');
    expect(body).toBeTruthy();
    expect(body).not.toMatch(/\bexecFileSync\b|\bcreateGitRunner\b|\brunGit\b|\bchild_process\b/);
    expect(body).not.toMatch(/\bfs\.|\brequire\(/);
  });
});

describe('fingerprint call sites obtain their rows through the resolver', () => {
  /** Every `src` module that computes a content fingerprint, by path. */
  const EXPECTED_CALL_SITE_FILES = [
    'api.ts',
    'commands/audit-result.ts',
    'commands/create.ts',
    'commands/update.ts',
    'doctor/audit-fingerprint-stale-wave.ts',
    'list-enrichment.ts',
  ];

  const sourceFiles = collectTsFiles(SRC_ROOT);
  const relative = (file: string): string =>
    path.relative(SRC_ROOT, file).split(path.sep).join('/');

  it('lists exactly the expected call-site modules', () => {
    const discovered = sourceFiles
      .filter(file => /computeContentFingerprint\s*\(\s*\{/.test(fs.readFileSync(file, 'utf8')))
      .map(relative)
      .sort();
    expect(discovered).toEqual(EXPECTED_CALL_SITE_FILES);
  });

  it('binds acceptanceCriteria to the resolver at every call site (never raw rows)', () => {
    for (const relativeFile of EXPECTED_CALL_SITE_FILES) {
      const file = path.join(SRC_ROOT, relativeFile);
      const source = fs.readFileSync(file, 'utf8');

      const callBlocks = extractCallBlocks(source, 'computeContentFingerprint({');
      expect(
        callBlocks.length,
        `${relativeFile} must call computeContentFingerprint`,
      ).toBeGreaterThan(0);

      for (const block of callBlocks) {
        // A raw table-row binding (`db.getAcceptanceCriteria(...)`,
        // `acceptanceCriteriaFor(...)`, a ternary) is the defect this test
        // exists to catch; the only accepted binding is the resolver call.
        const bindings = topLevelPropertyValues(block, 'acceptanceCriteria');
        expect(
          bindings,
          `${relativeFile}: fingerprint call must bind acceptanceCriteria exactly once`,
        ).toHaveLength(1);
        expect(
          bindings[0].startsWith('resolveFingerprintAcceptanceCriteria({'),
          `${relativeFile}: acceptanceCriteria must come from the resolver, found "${bindings[0]}"`,
        ).toBe(true);

        // The description hash needs the description, and so does the prose
        // fallback; a call site that drops it is the other half of the defect.
        expect(
          topLevelPropertyValues(block, 'description').length,
          `${relativeFile}: fingerprint call must thread the item description`,
        ).toBeGreaterThan(0);
      }

      // The resolver is only useful if it receives the description to fall
      // back on: assert every resolver invocation threads one.
      const resolverCalls = extractCallBlocks(
        source,
        'resolveFingerprintAcceptanceCriteria({',
      );
      expect(resolverCalls).toHaveLength(callBlocks.length);
      for (const block of resolverCalls) {
        expect(
          topLevelPropertyValues(block, 'description').length,
          `${relativeFile}: resolver invocation must thread the item description`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it('uses the shared acceptance-criteria parser rather than a second one', () => {
    const source = fs.readFileSync(path.join(SRC_ROOT, 'audit-fingerprint.ts'), 'utf8');
    expect(source).toMatch(
      /import\s*\{\s*extractAcceptanceCriteria\s*\}\s*from\s*'@worklog\/shared\/acceptance-criteria'/,
    );
  });
});

describe('wl list read path (createListEnricher)', () => {
  function item(description: string): WorkItem {
    return {
      id: 'TEST-1',
      title: 'Listed item',
      description,
    } as WorkItem;
  }

  function enricherFor(
    rows: AcceptanceCriterion[],
    storedFingerprint: string,
  ) {
    return createListEnricher({
      getAllAuditResults: () => [
        {
          workItemId: 'TEST-1',
          readyToClose: true,
          auditedAt: '2026-01-01T00:00:00.000Z',
          fingerprint: storedFingerprint,
        },
      ],
      getAcceptanceCriteria: () => rows,
      getChildCounts: () => new Map<string, number>(),
    });
  }

  it('computes a description-only item from its prose rows', () => {
    const proseDigest = digest({
      title: 'Listed item',
      description: PROSE_DESCRIPTION,
      acceptanceCriteria: PROSE_ROWS,
    });
    const enriched = enricherFor([], proseDigest).enrich([item(PROSE_DESCRIPTION)]);
    expect(enriched[0].currentFingerprint).toBe(proseDigest);
  });

  it('keeps a row-backed item on its table rows', () => {
    const rowsDigest = digest({
      title: 'Listed item',
      description: 'Body text',
      acceptanceCriteria: TABLE_ROWS,
    });
    const enriched = enricherFor(TABLE_ROWS, rowsDigest).enrich([item('Body text')]);
    expect(enriched[0].currentFingerprint).toBe(rowsDigest);
  });
});

describe('wl doctor stale-wave read path', () => {
  const listed = {
    id: 'TEST-1',
    title: 'Description-only item',
    description: PROSE_DESCRIPTION,
  };

  it('treats a prose-resolved digest as fresh and the pre-fix empty-row digest as stale', () => {
    const proseDigest = digest({
      title: listed.title,
      description: listed.description,
      acceptanceCriteria: PROSE_ROWS,
    });
    const emptyRowDigest = digest({
      title: listed.title,
      description: listed.description,
      acceptanceCriteria: [],
    });

    const fresh = computeStaleFingerprintWave(
      [listed],
      [{ workItemId: listed.id, fingerprint: proseDigest }],
      () => [],
    );
    expect(fresh.staleFingerprints).toBe(0);

    const stale = computeStaleFingerprintWave(
      [listed],
      [{ workItemId: listed.id, fingerprint: emptyRowDigest }],
      () => [],
    );
    expect(stale.staleItemIds).toEqual([listed.id]);
  });
});

// ── Source-inspection helpers ──────────────────────────────────────────

/** Recursively collect every `.ts` file under *dir*. */
function collectTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, acc);
    else if (entry.name.endsWith('.ts')) acc.push(full);
  }
  return acc;
}

/** Number of non-overlapping matches of a global regular expression. */
function countMatches(source: string, re: RegExp): number {
  return [...source.matchAll(re)].length;
}

/**
 * Values of the *top-level* `property: value` / `property,` entries in a
 * brace-matched argument block.
 *
 * Depth-tracked so a nested object's property (for example the
 * `acceptanceCriteria` input inside a
 * `resolveFingerprintAcceptanceCriteria({...})` call) is not mistaken for the
 * fingerprint call's own binding. Shorthand properties (`description,`) yield
 * an empty value; their presence is still counted.
 */
function topLevelPropertyValues(block: string, property: string): string[] {
  const values: string[] = [];
  let depth = 0;
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i];
    if (ch === '{' || ch === '(' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      depth -= 1;
      continue;
    }
    if (depth !== 0 || !block.startsWith(property, i)) continue;
    const before = i === 0 || /[\s,{]/.test(block[i - 1]);
    // The block excludes its own outer braces, so a shorthand property that
    // ends the block is terminated by end-of-string instead of `}`.
    const after = /^\s*([:,}]|$)/.exec(block.slice(i + property.length));
    if (!before || !after) continue;
    const value =
      after[1] === ':'
        ? block
            .slice(i + property.length + 1)
            .trimStart()
            .split('\n')[0]
            .trim()
        : '';
    values.push(value);
  }
  return values;
}

/**
 * Extract every `callee({...})` argument block from *source*, brace-matched.
 *
 * The call sites are small, brace-balanced literals with no braces inside
 * string literals, so plain depth counting suffices for a source guard.
 */
function extractCallBlocks(source: string, callee: string): string[] {
  const blocks: string[] = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(callee, from);
    if (start === -1) return blocks;
    const open = source.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) return blocks;
    blocks.push(source.slice(open + 1, end));
    from = end + 1;
  }
}

/**
 * Extract a top-level `export function <name>(...) { ... }` body.
 *
 * Used for the resolver's I/O-freedom guard; returns `null` when the function
 * cannot be found so the guard fails loudly instead of passing vacuously.
 */
function extractFunctionBody(source: string, name: string): string | null {
  const declaration = source.indexOf(`export function ${name}(`);
  if (declaration === -1) return null;
  const open = source.indexOf('{', declaration);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return stripComments(source.slice(open, i + 1));
    }
  }
  return null;
}

/** Strip `//` and block comments so guard assertions inspect code only. */
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

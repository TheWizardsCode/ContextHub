/**
 * Canonical audit content fingerprint (TypeScript port) — unit tests
 * (WL-0MUN7QWFP0010EQC, schema 2 in WL-0MVK5SWZE00254Y7, schema 3 over the
 * ordered acceptance-criteria rows in WL-0MWXJH6GF004A7KF).
 *
 * These tests pin the pure pieces (Python-compatible canonical JSON, the
 * schema-3 digest over the item's OWN title/description + ordered AC rows,
 * the legacy schema-2 payload, and the retained path helpers) and the failure
 * modes. Byte-for-byte equivalence with the canonical Python implementation is
 * covered separately in `audit-fingerprint-parity.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  AUDIT_CONTENT_FINGERPRINT_SCHEMA,
  canonicalJson,
  computeContentFingerprint,
  computePathFingerprints,
  extractKeyFiles,
  normaliseRepoPath,
  parsePorcelainPath,
  resolveTouchedFiles,
  sha256Hex,
  type GitResult,
  type GitRunner,
} from '../../src/audit-fingerprint.js';

/** A git runner that answers from fixed fixture outputs. */
function fixtureRunner(opts: {
  allLog?: string;
  logAllOk?: boolean;
  status?: string;
  statusOk?: boolean;
  diff?: string;
  diffOk?: boolean;
  heads?: Record<string, string | null>; // null → not at HEAD (fall back to log -1)
  singleLog?: string;
  singleLogOk?: boolean;
} = {}): GitRunner {
  return (args: string[]): GitResult => {
    if (args[0] === 'log' && args.includes('--all')) {
      return { ok: opts.logAllOk ?? true, stdout: opts.allLog ?? '' };
    }
    if (args[0] === 'status') {
      return { ok: opts.statusOk ?? true, stdout: opts.status ?? '' };
    }
    if (args[0] === 'diff') {
      return { ok: opts.diffOk ?? true, stdout: opts.diff ?? '' };
    }
    if (args[0] === 'rev-parse') {
      const path = args[1].slice('HEAD:'.length);
      const head = opts.heads?.[path];
      if (head === undefined || head === null) return { ok: false, stdout: '' };
      return { ok: true, stdout: `${head}\n` };
    }
    if (args[0] === 'log') {
      return { ok: opts.singleLogOk ?? true, stdout: opts.singleLog ?? '' };
    }
    return { ok: true, stdout: '' };
  };
}

describe('canonicalJson (Python json.dumps(sort_keys=True) compatibility)', () => {
  it('sorts object keys recursively and uses Python separators', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a": 2, "b": 1}');
    expect(canonicalJson({ z: { b: 'x', a: 'y' }, a: [] })).toBe(
      '{"a": [], "z": {"a": "y", "b": "x"}}',
    );
  });

  it('preserves array order', () => {
    expect(canonicalJson(['b', 'a'])).toBe('["b", "a"]');
  });

  it('escapes non-ASCII as \\uXXXX (ensure_ascii) including surrogate pairs', () => {
    expect(canonicalJson('café')).toBe('"caf\\u00e9"');
    expect(canonicalJson('😀')).toBe('"\\ud83d\\ude00"');
  });

  it('escapes control characters but leaves DEL (U+007F) and "/" literal', () => {
    expect(canonicalJson('a\nb')).toBe('"a\\nb"');
    expect(canonicalJson('a/b')).toBe('"a/b"');
    expect(canonicalJson('\u007f')).toBe('"\u007f"');
  });

  it('escapes quotes and backslashes', () => {
    expect(canonicalJson('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
});

describe('extractKeyFiles', () => {
  it('returns backtick-quoted paths under a Key Files heading', () => {
    const desc = [
      '## Summary',
      'text',
      '## Key Files',
      '- `src/a.ts` — the A helper',
      '- `src/b.ts`',
      '',
      '## Notes',
      '- `ignored.ts`',
    ].join('\n');
    expect(extractKeyFiles(desc)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('supports heading variants and the bullet fallback', () => {
    const desc = ['### Key Files (predicted)', '- src/plain.ts', ''].join('\n');
    expect(extractKeyFiles(desc)).toEqual(['src/plain.ts']);
  });

  it('returns an empty list when there is no Key Files section', () => {
    expect(extractKeyFiles('## Summary\nno files here')).toEqual([]);
    expect(extractKeyFiles('')).toEqual([]);
  });
});

describe('normaliseRepoPath', () => {
  it('strips backticks, quotes and a leading ./', () => {
    expect(normaliseRepoPath('`src/a.ts`')).toBe('src/a.ts');
    expect(normaliseRepoPath('"./src/a.ts"')).toBe('src/a.ts');
    expect(normaliseRepoPath('  ./src/a.ts  ')).toBe('src/a.ts');
  });
});

describe('parsePorcelainPath', () => {
  it('parses plain and rename entries', () => {
    expect(parsePorcelainPath(' M src/a.ts')).toBe('src/a.ts');
    expect(parsePorcelainPath('?? src/new.ts')).toBe('src/new.ts');
    expect(parsePorcelainPath('R  old.ts -> new.ts')).toBe('new.ts');
    expect(parsePorcelainPath('XY')).toBe('');
  });
});

describe('resolveTouchedFiles', () => {
  it('unions commit-referenced files and Key Files, sorted and de-duplicated', () => {
    const runner = fixtureRunner({
      allLog: [
        '__WL_COMMIT__abc',
        'src/b.ts',
        'src/a.ts',
        '__WL_COMMIT__def',
        'src/a.ts',
        '',
      ].join('\n'),
    });
    const desc = '## Key Files\n- `src/c.ts`';
    expect(resolveTouchedFiles('CFP-1', desc, runner)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
  });

  it('returns null when the git log probe fails (fail-safe)', () => {
    const runner = fixtureRunner({ logAllOk: false });
    expect(resolveTouchedFiles('CFP-1', '## Key Files\n- `src/a.ts`', runner)).toBeNull();
  });

  it('returns null when no paths are recorded', () => {
    const runner = fixtureRunner();
    expect(resolveTouchedFiles('CFP-1', 'no key files', runner)).toBeNull();
  });
});

describe('computePathFingerprints', () => {
  it('records HEAD blob state and the narrowed working-tree state', () => {
    const runner = fixtureRunner({
      heads: { 'src/a.ts': 'blobhash', 'src/b.ts': 'blobhash2' },
      status: ' M src/a.ts',
      diff: 'src/b.ts',
    });
    const states = computePathFingerprints(['src/a.ts', 'src/b.ts'], runner);
    expect(states).toEqual({
      'src/a.ts': { head: 'blobhash', worktree: 'M src/a.ts' },
      'src/b.ts': { head: 'blobhash2', worktree: 'src/b.ts' },
    });
  });

  it('falls back to the latest commit when the path is not at HEAD', () => {
    const runner = fixtureRunner({ heads: { 'src/a.ts': null }, singleLog: 'deadbeef\n' });
    const states = computePathFingerprints(['src/a.ts'], runner);
    expect(states).toEqual({ 'src/a.ts': { head: 'deadbeef', worktree: '' } });
  });

  it('returns null when a required git probe fails', () => {
    const runner = fixtureRunner({ statusOk: false });
    expect(computePathFingerprints(['src/a.ts'], runner)).toBeNull();
  });
});

describe('computeContentFingerprint', () => {
  it('produces a deterministic 64-hex digest', () => {
    const first = computeContentFingerprint({
      title: 'Item title',
      description: '## Key Files\n- `src/a.ts`',
    });
    const second = computeContentFingerprint({
      title: 'Item title',
      description: '## Key Files\n- `src/a.ts`',
    });
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toBe(second);
  });

  it('hashes exactly the schema-3 payload (title, description and ordered AC rows)', () => {
    const title = 'A work item';
    const description = 'Body text';
    const acceptanceCriteria = [
      { id: 'WIP-A000000000001', position: 0, text: 'First criterion', status: 'met' },
      { id: 'WIP-A000000000002', position: 1, text: 'Second criterion', status: 'unmet' },
    ];
    const expected = sha256Hex(
      canonicalJson({
        schema: AUDIT_CONTENT_FINGERPRINT_SCHEMA,
        title_hash: sha256Hex(title),
        description_hash: sha256Hex(description),
        acceptance_criteria: [
          { id: 'WIP-A000000000001', position: 0, text: 'First criterion', status: 'met' },
          { id: 'WIP-A000000000002', position: 1, text: 'Second criterion', status: 'unmet' },
        ],
      }),
    );
    expect(AUDIT_CONTENT_FINGERPRINT_SCHEMA).toBe(3);
    expect(computeContentFingerprint({ title, description, acceptanceCriteria })).toBe(expected);
  });

  it('hashes an item with no AC rows as the empty list (deterministic)', () => {
    const title = 'A work item';
    const description = 'Body text';
    const withEmpty = computeContentFingerprint({ title, description, acceptanceCriteria: [] });
    const withUndefined = computeContentFingerprint({ title, description });
    const withNull = computeContentFingerprint({ title, description, acceptanceCriteria: null });
    expect(withEmpty).toBe(withUndefined);
    expect(withEmpty).toBe(withNull);
    expect(withEmpty).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reproduces the legacy schema-2 payload byte for byte when schema 2 is requested', () => {
    const title = 'A work item';
    const description = 'Body text';
    const acceptanceCriteria = [
      { id: 'WIP-A000000000001', position: 0, text: 'Ignored under schema 2', status: 'met' },
    ];
    const expected = sha256Hex(
      canonicalJson({
        schema: 2,
        title_hash: sha256Hex(title),
        description_hash: sha256Hex(description),
      }),
    );
    // The AC rows are deliberately absent from the schema-2 payload.
    expect(
      computeContentFingerprint({ title, description, acceptanceCriteria, schema: 2 }),
    ).toBe(expected);
  });

  it('returns null for a schema outside the accepted set (fail open)', () => {
    expect(computeContentFingerprint({ title: 't', description: 'd', schema: 1 })).toBeNull();
    expect(computeContentFingerprint({ title: 't', description: 'd', schema: 4 })).toBeNull();
  });

  it('changes when only a criterion is re-worded, re-statused or re-ordered', () => {
    const base = {
      title: 'title',
      description: 'desc',
      acceptanceCriteria: [
        { id: 'WIP-A1', position: 0, text: 'First criterion', status: 'met' as const },
        { id: 'WIP-A2', position: 1, text: 'Second criterion', status: 'unmet' as const },
      ],
    };
    const baseDigest = computeContentFingerprint(base);

    // Re-worded text.
    expect(
      computeContentFingerprint({
        ...base,
        acceptanceCriteria: [
          { id: 'WIP-A1', position: 0, text: 'First criterion, re-worded', status: 'met' },
          base.acceptanceCriteria[1],
        ],
      }),
    ).not.toBe(baseDigest);

    // Re-statused.
    expect(
      computeContentFingerprint({
        ...base,
        acceptanceCriteria: [
          { id: 'WIP-A1', position: 0, text: 'First criterion', status: 'partial' },
          base.acceptanceCriteria[1],
        ],
      }),
    ).not.toBe(baseDigest);

    // Re-ordered (the payload preserves the caller's row order).
    expect(
      computeContentFingerprint({
        ...base,
        acceptanceCriteria: [base.acceptanceCriteria[1], base.acceptanceCriteria[0]],
      }),
    ).not.toBe(baseDigest);

    // A criterion added or removed.
    expect(
      computeContentFingerprint({
        ...base,
        acceptanceCriteria: [base.acceptanceCriteria[0]],
      }),
    ).not.toBe(baseDigest);
  });

  it('does not move another item\'s digest when one item\'s criteria change', () => {
    const other = {
      title: 'other item',
      description: 'other body',
      acceptanceCriteria: [{ id: 'WIP-A9', position: 0, text: 'Other criterion', status: 'met' }],
    };
    const before = computeContentFingerprint(other);
    // Edit a *different* item's criteria; the untouched item must not move.
    computeContentFingerprint({
      title: 'first item',
      description: 'first body',
      acceptanceCriteria: [{ id: 'WIP-A1', position: 0, text: 'Changed', status: 'partial' }],
    });
    expect(computeContentFingerprint(other)).toBe(before);
  });

  it('changes when the title changes and when the description changes', () => {
    const criteria = [{ id: 'WIP-A1', position: 0, text: 'criterion', status: 'met' as const }];
    const base = computeContentFingerprint({ title: 'title', description: 'desc', acceptanceCriteria: criteria });
    expect(
      computeContentFingerprint({ title: 'title!', description: 'desc', acceptanceCriteria: criteria }),
    ).not.toBe(base);
    expect(
      computeContentFingerprint({ title: 'title', description: 'desc!', acceptanceCriteria: criteria }),
    ).not.toBe(base);
  });

  it('is unaffected by repository state — it takes no git runner at all', () => {
    // The schema-2 call signature carries no `runGit` seam: there is no git
    // state to hash and therefore no way for a commit or a dirty working tree
    // to invalidate an audit (SA-0MVIDI8E00063OOP).
    const input = { title: 'title', description: 'desc' } as Record<string, unknown>;
    expect(
      computeContentFingerprint(input as { title: string; description: string }),
    ).toBe(computeContentFingerprint({ title: 'title', description: 'desc' }));
  });

  it('treats missing title/description as empty strings (deterministic)', () => {
    const expected = computeContentFingerprint({ title: '', description: '' });
    expect(computeContentFingerprint({})).toBe(expected);
    expect(computeContentFingerprint({ title: null, description: null })).toBe(expected);
  });
});

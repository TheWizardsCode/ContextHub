/**
 * Unit tests for the shortcut config code_freeze field (WL-0MSD81VEL009XHWA).
 *
 * Covers:
 *  - parsing `code_freeze: "block" | "allow" | omitted` from shortcuts.json
 *    (invalid values logged and treated as omit)
 *  - registry filtering: lookupChord, lookupChordEntry, getEntriesForStage,
 *    getChordByPrefix, getChordByLeader, getChordEntries exclude entries with
 *    `code_freeze: "block"` when `codeFreezeActive` is true, while `allow` and
 *    omitted entries always remain visible
 *  - the production shortcuts.json marks the implement (`i`) shortcut blocked
 *
 * Run: npx vitest run packages/herdr/src/shortcut-config.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShortcutRegistry, parseShortcutEntry, loadShortcutConfig, formatChordHints } from './shortcut-config.js';
import type { ShortcutEntry } from './shortcut-config.js';

// ── Fixtures ─────────────────────────────────────────────────────────────

const blockedEntry: ShortcutEntry = {
  chord: ['i'],
  command: '/skill:implement <id>',
  view: 'both',
  label: 'implement',
  codeFreeze: 'block',
};

const allowedEntry: ShortcutEntry = {
  chord: ['a'],
  command: '/skill:audit <id>',
  view: 'both',
  label: 'audit',
  codeFreeze: 'allow',
};

const omittedEntry: ShortcutEntry = {
  chord: ['s'],
  command: '!!wl search <search_term>',
  view: 'both',
  label: 'search',
};

// ── parseShortcutEntry ───────────────────────────────────────────────────

describe('parseShortcutEntry — work_item_types field', () => {
  it('parses work_item_types as a string array', () => {
    const entry = parseShortcutEntry({
      chord: ['w'],
      command: '/skill:wiki-podcast-script <id>',
      view: 'both',
      work_item_types: ['podcast'],
    });
    expect(entry?.workItemTypes).toEqual(['podcast']);
  });

  it('treats a missing work_item_types as omit (backward compatible)', () => {
    const entry = parseShortcutEntry({
      chord: ['s'],
      command: '!!wl search <search_term>',
      view: 'both',
    });
    expect(entry?.workItemTypes).toBeUndefined();
  });

  it('logs and treats invalid work_item_types as omit', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases: unknown[] = [
      'podcast',          // not an array
      [],                 // empty array
      ['podcast', 42],    // non-string element
      [''],               // empty string element
    ];
    for (const bad of cases) {
      const entry = parseShortcutEntry({
        chord: ['x'],
        command: '!!wl close <id>',
        view: 'both',
        work_item_types: bad,
      });
      expect(entry?.workItemTypes).toBeUndefined();
    }
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('keeps other fields intact when work_item_types is present', () => {
    const entry = parseShortcutEntry({
      chord: ['w'],
      command: '/skill:wiki-podcast-script <id>',
      view: 'both',
      label: 'write script',
      stages: ['intake_complete'],
      work_item_types: ['podcast'],
    });
    expect(entry).toMatchObject({
      chord: ['w'],
      command: '/skill:wiki-podcast-script <id>',
      view: 'both',
      label: 'write script',
      stages: ['intake_complete'],
      workItemTypes: ['podcast'],
    });
  });
});

// ── loadShortcutConfig ───────────────────────────────────────────────────

describe('loadShortcutConfig — production shortcuts.json', () => {
  it('marks the implement (i) shortcut with code_freeze "block"', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['i'], 'list', undefined, false);
    expect(entry?.codeFreeze).toBe('block');
    expect(entry?.command).toBe('/skill:implement <id>');
  });

  it('restricts the bundled code-workflow chords n/p/i to code and docs issue types', () => {
    const registry = loadShortcutConfig();
    const codeTypes = ['bug', 'docs', 'feature', 'task', 'chore', 'epic'];
    for (const chord of ['n', 'p', 'i']) {
      const entry = registry.lookupChordEntry([chord], 'list');
      expect(entry?.workItemTypes).toEqual(codeTypes);
    }
    // Generic chords stay untyped.
    expect(registry.lookupChordEntry(['r', 'p'], 'list')).toBeUndefined(); // split into r-p-r/r-p-a
    expect(registry.lookupChordEntry(['r', 'p', 'r'], 'list')?.workItemTypes).toBeUndefined();
    expect(registry.lookupChordEntry(['r', 'p', 'a'], 'list')?.workItemTypes).toBeUndefined();
    expect(registry.lookupChordEntry(['c'], 'list')?.workItemTypes).toBeUndefined();
    expect(registry.lookupChordEntry(['a', 'a'], 'list')?.workItemTypes).toBeUndefined();
  });

  it('registers r-p-r (Producer Reject) and r-p-a (Producer Approve) under the r-p prefix, and r-i interview (WL-0MU95SGEB006HQAM, WL-0MW6GBWDA000VWBR)', () => {
    const registry = loadShortcutConfig();

    // The old single-key `r` shortcut is gone — `r` is now a pure chord
    // prefix (axis leader) for the review workflow family.
    expect(registry.lookupChordEntry(['r'], 'list', undefined, false)).toBeUndefined();

    // The old `r-p` chord no longer exists — it has been split into r-p-r and r-p-a.
    expect(registry.lookupChordEntry(['r', 'p'], 'list', undefined, false)).toBeUndefined();

    const producerReject = registry.lookupChordEntry(['r', 'p', 'r'], 'list', undefined, false);
    expect(producerReject).toBeDefined();
    expect(producerReject?.command).toBe(
      "!!wl reviewed <id> && wl comment add <id> --body '<producer_comment>' --author <author>",
    );
    expect(producerReject?.label).toBe('Producer Reject');

    const producerApprove = registry.lookupChordEntry(['r', 'p', 'a'], 'list', undefined, false);
    expect(producerApprove).toBeDefined();
    expect(producerApprove?.command).toBe(
      "!!wl reviewed <id> && wl comment add <id> --body 'LGTM' --author producer",
    );
    expect(producerApprove?.label).toBe('Producer Approve');
    expect(producerApprove?.openPane).toBe(false);

    const interview = registry.lookupChordEntry(['r', 'i'], 'list', undefined, false);
    expect(interview).toBeDefined();
    expect(interview?.command).toBe('!!wl interview <id>');
    expect(interview?.label).toBe('interview');
  });

  it('shows the r-p and r-i hints when r is pressed as a prefix (WL-0MU95SGEB006HQAM, WL-0MW6GBWDA000VWBR)', () => {
    const registry = loadShortcutConfig();
    const nextChords = registry.getChordByLeader('r', 'list', false);
    expect(nextChords).toHaveLength(3);

    const hints = formatChordHints(nextChords, ['r']);
    expect(hints).toContain('p:Reject...');
    expect(hints).toContain('i:interview');
  });

  it('shows r-p-r and r-p-a hints when r-p is pressed as a prefix (WL-0MW6GBWDA000VWBR)', () => {
    const registry = loadShortcutConfig();
    const nextChords = registry.getChordByPrefix(['r', 'p'], 'list', undefined, false);
    expect(nextChords).toHaveLength(2);

    const hints = formatChordHints(nextChords, ['r', 'p']);
    expect(hints).toContain('r:Reject');
    expect(hints).toContain('a:Approve');
  });

  it('registers the f s s sprint chord to return to the default view (WL-0MSGSE15000746F7, WL-0MSKC8T46006999S)', () => {
    const registry = loadShortcutConfig();
    // The sprint chord moved under the stage axis: `f s s` (previously the
    // single-key `f s`).
    const entry = registry.lookupChordEntry(['f', 's', 's'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe('/wl');
    expect(entry?.label).toBe('sprint');
  });

  it('registers the stage-axis filter chords f s i|n|p|r (WL-0MSKC8T46006999S)', () => {
    const registry = loadShortcutConfig();
    const expected: Array<[string[], string, string]> = [
      [['f', 's', 'i'], '/wl idea', 'filter stage idea'],
      [['f', 's', 'n'], '/wl intake', 'filter stage intake'],
      [['f', 's', 'p'], '/wl plan', 'filter stage plan'],
      [['f', 's', 'r'], '/wl review', 'filter stage review'],
    ];
    for (const [chord, command, label] of expected) {
      const entry = registry.lookupChordEntry(chord, 'list', undefined, false);
      expect(entry).toBeDefined();
      expect(entry?.command).toBe(command);
      expect(entry?.label).toBe(label);
    }
  });

  it('registers the priority-axis filter chords f p l|m|h|c and the f p s clear chord (WL-0MSKC8T46006999S)', () => {
    const registry = loadShortcutConfig();
    const expected: Array<[string[], string, string]> = [
      [['f', 'p', 'l'], '/wl --priority low', 'filter priority low'],
      [['f', 'p', 'm'], '/wl --priority medium', 'filter priority medium'],
      [['f', 'p', 'h'], '/wl --priority high', 'filter priority high'],
      [['f', 'p', 'c'], '/wl --priority critical', 'filter priority critical'],
      [['f', 'p', 's'], '/wl', 'clear priority'],
    ];
    for (const [chord, command, label] of expected) {
      const entry = registry.lookupChordEntry(chord, 'list', undefined, false);
      expect(entry).toBeDefined();
      expect(entry?.command).toBe(command);
      expect(entry?.label).toBe(label);
    }
  });

  it('registers the f d chord for the recent-dispatches view (WL-0MUL2J15W00277XH)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['f', 'd'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe('/wl dispatches');
    expect(entry?.label).toBe('filter dispatches');
    expect(entry?.view).toBe('both');
    // `f d` is a complete chord, not a prefix — it must resolve directly.
    expect(registry.lookupChordEntry(['f', 'd'], 'both', undefined, false)).toBeDefined();
  });

  it('registers the f f chord for the future view (WL-0MX1T2Q3B008070E)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['f', 'f'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe('/wl --future');
    expect(entry?.label).toBe('filter future');
    expect(entry?.view).toBe('both');
    // `f f` is a complete chord, not a prefix — it must resolve directly.
    expect(registry.lookupChordEntry(['f', 'f'], 'both', undefined, false)).toBeDefined();
  });

  it('no longer registers the old single-key stage filter chords (f i, f n, f p, f r) or the single f s sprint chord (WL-0MSKC8T46006999S)', () => {
    const registry = loadShortcutConfig();
    // The old single-key stage chords must NOT resolve — `f i`/`f n`/`f p`/
    // `f r` previously filtered by stage, and `f s` was the sprint chord.
    // `f s` and `f p` are now pure chord prefixes (axis leaders).
    for (const chord of [['f', 'i'], ['f', 'n'], ['f', 'p'], ['f', 'r'], ['f', 's']]) {
      expect(registry.lookupChordEntry(chord, 'list', undefined, false)).toBeUndefined();
    }
    // The axis leaders are still valid prefixes for the new scheme.
    expect(registry.getChordByPrefix(['f', 's'], 'list', undefined, false).length).toBe(5);
    expect(registry.getChordByPrefix(['f', 'p'], 'list', undefined, false).length).toBe(5);
  });

  it('registers the S ship-it chord to /skill:ship release (WL-0MSGG5N5Z0074TLY)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['S'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe('/skill:ship release');
    expect(entry?.label).toBe('ship it');
    expect(entry?.view).toBe('both');
    // NOT code_freeze-blocked: the ship skill gates itself, so the
    // shortcut stays available during a freeze (confirmed decision).
    expect(entry?.codeFreeze).toBeUndefined();
    // S is distinct from lowercase s (Search) — case-sensitive matching.
    const search = registry.lookupChordEntry(['s'], 'list', undefined, false);
    expect(search?.command).toBe('!!wl search <search_term>');
    expect(registry.lookupChordEntry(['s'], 'list', undefined, false)?.command)
      .not.toBe('/skill:ship release');
  });

  it('keeps the S ship-it chord visible during a Code Freeze', () => {
    const registry = loadShortcutConfig();
    expect(registry.lookupChordEntry(['S'], 'list', undefined, true)).toBeDefined();
    expect(registry.getEntriesForStage(undefined, true).some(e => e.chord[0] === 'S')).toBe(true);
  });

  it('marks the quiet state-change shortcuts with open_pane false (WL-0MSJLD1I70045ZUL)', () => {
    const registry = loadShortcutConfig();
    // Chords deliberately configured to run in the background (no pane):
    // audit approve/reject, assignee/owner updates, producer approve/reject,
    // priority updates, close/delete, and quick create
    // (WL-0MV6J5JXL002D8C4, WL-0MWHV7Y5J0043AIH). Every other bundled
    // shortcut omits the flag (default opens a pane).
    const expectedNoPane = new Set([
      'a,y', // audit approve
      'a,r', // audit reject
      'c,c', // add comment (WL-0MX4IN4ZY001B45I)
      'c,q', // create quick
      'o,a', // assignee agent
      'o,n', // assignee clear
      'o,p', // assignee producer
      'r,p,a', // producer approve (LGTM)
      'r,p,r', // producer reject
      'u,p,l', // update priority low
      'u,p,m', // update priority medium
      'u,p,h', // update priority high
      'u,p,c', // update priority critical
      'x,c', // close done
      'x,d', // close deleted
    ]);
    const noPane: string[] = [];
    for (const entry of registry.getEntries()) {
      const key = entry.chord.join(',');
      if (entry.openPane === false) noPane.push(key);
    }
    expect(new Set(noPane)).toEqual(expectedNoPane);
  });

  it('verifies the a-y audit-approve command text (WL-0MSJLD1I70045ZUL)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['a', 'y'], 'list');
    expect(entry?.openPane).toBe(false);
    expect(entry?.command).toBe(
      "!!wl reviewed <id> false && wl audit-set <id> --ready-to-close yes --summary 'Approved by manual review'",
    );
  });

  it('a-r (audit reject) sets priority to critical so rejected items stay visible (WL-0MX95BX7J002XPQS)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['a', 'r'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toContain('wl reviewed <id> false');
    // Rejection sets critical priority so the item lands in the mandatory set.
    expect(entry?.command).toContain('wl update <id> --priority critical');
    expect(entry?.command).toContain('--status open --stage plan_complete');
    expect(entry?.command).toContain("wl audit-set <id> --ready-to-close no --summary 'Rejected by manual review. <reason>'");
    expect(entry?.label).toBe('audit reject');
    expect(entry?.stages).toEqual(['in_review']);
    expect(entry?.description).toBe('Reject the in_review item, set priority to critical, and reset to open/plan_complete for rework.');
  });

  it('a-y (audit approve) and a-r (audit reject) differ in the audit-set flag and critical priority (WL-0MSM72QXN008GUP2, WL-0MX95BX7J002XPQS)', () => {
    const registry = loadShortcutConfig();
    const approve = registry.lookupChordEntry(['a', 'y'], 'list', undefined, false);
    const reject = registry.lookupChordEntry(['a', 'r'], 'list', undefined, false);
    // Both share the reviewed reset + audit-set chain.
    expect(approve?.command).toContain('wl reviewed <id> false');
    expect(reject?.command).toContain('wl reviewed <id> false');
    // Approve sets ready-to-close yes; reject sets it no plus the reset and critical priority.
    expect(approve?.command).toContain('--ready-to-close yes');
    expect(reject?.command).toContain('--ready-to-close no');
    expect(reject?.command).toContain('--status open --stage plan_complete');
    expect(reject?.command).toContain('--priority critical');
  });

// ── c chord split: c-n (create intake) and c-q (create quick) (WL-0MTCLB50D0026YA7) ──

describe('loadShortcutConfig — c chord split (WL-0MTCLB50D0026YA7)', () => {
  it('no longer registers the old single-key c shortcut', () => {
    const registry = loadShortcutConfig();
    expect(registry.lookupChordEntry(['c'], 'list', undefined, false)).toBeUndefined();
    expect(registry.lookupChordEntry(['c'], 'detail', undefined, false)).toBeUndefined();
    expect(registry.lookupChord(['c'], 'list')).toBeUndefined();
  });

  it('registers [c, n] as create-intake (c-n chord)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['c', 'n'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe("/intake <description> --priority <priority default='medium'>");
    expect(entry?.label).toBe('create intake');
    expect(entry?.view).toBe('both');
    expect(entry?.model).toBe('plan');
    // c-n has the same work_item_types gate as the n shortcut
    expect(entry?.workItemTypes).toEqual(['bug', 'docs', 'feature', 'task', 'chore', 'epic']);
  });

  it('registers [c, q] as create-quick (c-q chord)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['c', 'q'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe("!!wl create -t <title> -d <description> -p <priority default='medium'>");
    expect(entry?.label).toBe('create quick');
    expect(entry?.view).toBe('both');
    // c-q has NO work_item_types gating — it creates a new root item
    expect(entry?.workItemTypes).toBeUndefined();
  });

  it('resolves both c-n and c-q via lookupChord', () => {
    const registry = loadShortcutConfig();
    expect(registry.lookupChord(['c', 'n'], 'list')).toBe("/intake <description> --priority <priority default='medium'>");
    expect(registry.lookupChord(['c', 'q'], 'list')).toBe("!!wl create -t <title> -d <description> -p <priority default='medium'>");
  });

  it('registers [c, c] as add-comment (c-c chord) (WL-0MX4IN4ZY001B45I)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['c', 'c'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe(
      '!!wl comment add <id> --comment <comment> --author producer',
    );
    expect(entry?.label).toBe('comment');
    expect(entry?.view).toBe('both');
    // Background dispatch (no pane) with a list refresh on completion,
    // mirroring `c q` and the producer shortcuts.
    expect(entry?.openPane).toBe(false);
    // Available in both list and detail views.
    expect(registry.lookupChordEntry(['c', 'c'], 'detail', undefined, false)).toBeDefined();
  });

  it('c-n and c-q appear under leader key c in help hints', () => {
    const registry = loadShortcutConfig();
    const nextChords = registry.getChordByLeader('c', 'list', false);
    expect(nextChords).toHaveLength(3);

    const labels = nextChords.map(e => e.label);
    expect(labels).toContain('create intake');
    expect(labels).toContain('create quick');
    expect(labels).toContain('comment');

    const hints = formatChordHints(nextChords, ['c']);
    expect(hints).toContain('n:');
    expect(hints).toContain('q:');
    expect(hints).toContain('c:');
  });

  it('c-n respects work_item_types gating (same as n shortcut)', () => {
    const registry = loadShortcutConfig();
    const codeTypes = ['bug', 'docs', 'feature', 'task', 'chore', 'epic'];
    for (const t of codeTypes) {
      expect(registry.lookupChord(['c', 'n'], 'list', undefined, false, t)).toBeDefined();
    }
    // Hidden on podcast-typed items
    expect(registry.lookupChord(['c', 'n'], 'list', undefined, false, 'podcast')).toBeUndefined();
  });

  it('c-q has no issue-type gating', () => {
    const registry = loadShortcutConfig();
    // Available on every issue type
    for (const t of ['bug', 'docs', 'feature', 'task', 'chore', 'epic', 'podcast']) {
      expect(registry.lookupChord(['c', 'q'], 'list', undefined, false, t)).toBeDefined();
    }
  });

  it('c-n and c-q are visible in both list and detail views', () => {
    const registry = loadShortcutConfig();
    for (const chord of [['c', 'n'], ['c', 'q']]) {
      expect(registry.lookupChordEntry(chord as ['c', 'n'], 'list')).toBeDefined();
      expect(registry.lookupChordEntry(chord as ['c', 'n'], 'detail')).toBeDefined();
    }
  });

  it('c-n and c-q have work_item_types matching the n shortcut', () => {
    const registry = loadShortcutConfig();
    const nEntry = registry.lookupChordEntry(['n'], 'list');
    const cnEntry = registry.lookupChordEntry(['c', 'n'], 'list');
    expect(cnEntry?.workItemTypes).toEqual(nEntry?.workItemTypes);
  });
});

  it('registers the d downtime-toggle chord to /downtime toggle (WL-0MSZ4NSOE007AQEF)', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['d'], 'list', undefined, false);
    expect(entry).toBeDefined();
    expect(entry?.command).toBe('/downtime toggle');
    expect(entry?.label).toBe('downtime toggle');
    expect(entry?.view).toBe('both');
    // Visible in both list and detail views.
    expect(registry.lookupChordEntry(['d'], 'detail', undefined, false)).toBeDefined();
  });
});

// ── parseShortcutEntry ───────────────────────────────────────────────────

describe('parseShortcutEntry — open_pane field (WL-0MSJLD1I70045ZUL)', () => {
  it('parses open_pane: false', () => {
    const entry = parseShortcutEntry({
      chord: ['a', 'y'],
      command: '!!wl reviewed <id> false',
      view: 'both',
      open_pane: false,
    });
    expect(entry?.openPane).toBe(false);
  });

  it('parses open_pane: true', () => {
    const entry = parseShortcutEntry({
      chord: ['a', 'a'],
      command: '/skill:audit <id>',
      view: 'both',
      open_pane: true,
    });
    expect(entry?.openPane).toBe(true);
  });

  it('treats a missing open_pane as omit (backward compatible — pane opens)', () => {
    const entry = parseShortcutEntry({
      chord: ['s'],
      command: '!!wl search <search_term>',
      view: 'both',
    });
    expect(entry?.openPane).toBeUndefined();
  });

  it('logs and treats an invalid open_pane as omit', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases: unknown[] = ['sometimes', 0, 1, null, [], {}];
    for (const bad of cases) {
      const entry = parseShortcutEntry({
        chord: ['x'],
        command: '!!wl close <id>',
        view: 'both',
        open_pane: bad,
      });
      expect(entry?.openPane).toBeUndefined();
    }
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('keeps other fields intact when open_pane is present', () => {
    const entry = parseShortcutEntry({
      chord: ['a', 'y'],
      command: '!!wl reviewed <id> false',
      view: 'both',
      model: 'plan',
      code_freeze: 'allow',
      open_pane: false,
    });
    expect(entry).toMatchObject({
      chord: ['a', 'y'],
      command: '!!wl reviewed <id> false',
      view: 'both',
      model: 'plan',
      codeFreeze: 'allow',
      openPane: false,
    });
  });
});

// ── parseShortcutEntry ───────────────────────────────────────────────────

describe('parseShortcutEntry — code_freeze field', () => {
  it('parses code_freeze: "block"', () => {
    const entry = parseShortcutEntry({
      chord: ['i'],
      command: '/skill:implement <id>',
      view: 'both',
      code_freeze: 'block',
    });
    expect(entry?.codeFreeze).toBe('block');
  });

  it('parses code_freeze: "allow"', () => {
    const entry = parseShortcutEntry({
      chord: ['a'],
      command: '/skill:audit <id>',
      view: 'both',
      code_freeze: 'allow',
    });
    expect(entry?.codeFreeze).toBe('allow');
  });

  it('treats a missing code_freeze as omit (backward compatible)', () => {
    const entry = parseShortcutEntry({
      chord: ['s'],
      command: '!!wl search <search_term>',
      view: 'both',
    });
    expect(entry?.codeFreeze).toBeUndefined();
  });

  it('logs and treats an invalid code_freeze as omit', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const entry = parseShortcutEntry({
      chord: ['x'],
      command: '!!wl close <id>',
      view: 'both',
      code_freeze: 'sometimes',
    });
    expect(entry?.codeFreeze).toBeUndefined();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('keeps other fields intact when code_freeze is present', () => {
    const entry = parseShortcutEntry({
      chord: ['i'],
      command: '/skill:implement <id>',
      view: 'both',
      model: 'code',
      code_freeze: 'block',
    });
    expect(entry).toMatchObject({
      chord: ['i'],
      command: '/skill:implement <id>',
      view: 'both',
      model: 'code',
      codeFreeze: 'block',
    });
  });
});

// ── Registry filtering ───────────────────────────────────────────────────

describe('ShortcutRegistry — codeFreezeActive filtering', () => {
  let registry: ShortcutRegistry;

  beforeEach(() => {
    registry = new ShortcutRegistry([blockedEntry, allowedEntry, omittedEntry]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('lookupChordEntry', () => {
    it('excludes "block" entries when freeze is active', () => {
      expect(registry.lookupChordEntry(['i'], 'list', undefined, true)).toBeUndefined();
    });

    it('includes "block" entries when freeze is inactive', () => {
      expect(registry.lookupChordEntry(['i'], 'list', undefined, false)?.codeFreeze).toBe('block');
    });

    it('includes "block" entries when codeFreezeActive is omitted (default)', () => {
      expect(registry.lookupChordEntry(['i'], 'list')?.codeFreeze).toBe('block');
    });

    it('keeps "allow" entries visible during a freeze', () => {
      expect(registry.lookupChordEntry(['a'], 'list', undefined, true)?.codeFreeze).toBe('allow');
    });

    it('keeps omitted entries visible during a freeze', () => {
      expect(registry.lookupChordEntry(['s'], 'list', undefined, true)?.label).toBe('search');
    });
  });

  describe('lookupChord', () => {
    it('returns undefined for a blocked chord during a freeze', () => {
      expect(registry.lookupChord(['i'], 'list', undefined, true)).toBeUndefined();
    });

    it('returns the command for a blocked chord when not frozen', () => {
      expect(registry.lookupChord(['i'], 'list', undefined, false)).toBe('/skill:implement <id>');
    });

    it('returns commands for allowed and omitted chords during a freeze', () => {
      expect(registry.lookupChord(['a'], 'list', undefined, true)).toBe('/skill:audit <id>');
      expect(registry.lookupChord(['s'], 'list', undefined, true)).toBe('!!wl search <search_term>');
    });
  });

  describe('getEntriesForStage', () => {
    it('omits "block" entries when freeze is active', () => {
      const entries = registry.getEntriesForStage(undefined, true);
      expect(entries.map(e => e.label)).toEqual(['audit', 'search']);
    });

    it('includes "block" entries when freeze is inactive', () => {
      const entries = registry.getEntriesForStage(undefined, false);
      expect(entries.map(e => e.label)).toContain('implement');
    });

    it('includes all entries when codeFreezeActive is omitted', () => {
      const entries = registry.getEntriesForStage();
      expect(entries).toHaveLength(3);
    });
  });

  describe('getChordByPrefix', () => {
    it('omits "block" chords matching the prefix when freeze is active', () => {
      const entries = registry.getChordByPrefix(['i'], 'list', undefined, true);
      expect(entries).toHaveLength(0);
    });

    it('includes "block" chords when freeze is inactive', () => {
      const entries = registry.getChordByPrefix(['i'], 'list', undefined, false);
      expect(entries).toHaveLength(1);
    });

    it('keeps allowed and omitted chords during a freeze', () => {
      const entries = registry.getChordByPrefix(['a'], 'list', undefined, true);
      expect(entries).toHaveLength(1);
      const search = registry.getChordByPrefix(['s'], 'list', undefined, true);
      expect(search).toHaveLength(1);
    });
  });

  describe('getChordByLeader', () => {
    it('omits "block" leaders when freeze is active', () => {
      expect(registry.getChordByLeader('i', 'list', true)).toHaveLength(0);
    });

    it('includes "block" leaders when freeze is inactive', () => {
      expect(registry.getChordByLeader('i', 'list', false)).toHaveLength(1);
    });
  });

  describe('getChordEntries', () => {
    it('omits "block" entries when freeze is active', () => {
      const entries = registry.getChordEntries(true);
      expect(entries.map(e => e.label)).toEqual(['audit', 'search']);
    });

    it('includes all entries when freeze is inactive or omitted', () => {
      expect(registry.getChordEntries(false)).toHaveLength(3);
      expect(registry.getChordEntries()).toHaveLength(3);
    });
  });
});

// ── Issue-type filtering (WL-0MSKH1J0R003BM2M) ─────────────────────────
//
// A shortcut entry carrying a `workItemTypes` allowlist is visible ONLY on
// work items whose issue type is listed. Entries without an allowlist, and
// lookups without a supplied issueType, behave exactly as before.

describe('ShortcutRegistry — issue-type filtering', () => {
  const podcastEntry: ShortcutEntry = {
    chord: ['w'],
    command: '/skill:wiki-podcast-script <id>',
    view: 'both',
    label: 'write script',
    workItemTypes: ['podcast'],
  };

  const codeEntry: ShortcutEntry = {
    chord: ['i'],
    command: '/skill:implement <id>',
    view: 'both',
    label: 'implement',
    workItemTypes: ['bug', 'docs', 'feature', 'task', 'chore', 'epic'],
  };

  const untypedEntry: ShortcutEntry = {
    chord: ['s'],
    command: '!!wl search <search_term>',
    view: 'both',
    label: 'search',
  };

  let registry: ShortcutRegistry;

  beforeEach(() => {
    registry = new ShortcutRegistry([podcastEntry, codeEntry, untypedEntry]);
  });

  it('resolves a podcast-gated chord only for podcast items', () => {
    expect(registry.lookupChord(['w'], 'list', undefined, false, 'podcast')).toBe('/skill:wiki-podcast-script <id>');
    expect(registry.lookupChord(['w'], 'list', undefined, false, 'feature')).toBeUndefined();
    expect(registry.lookupChord(['w'], 'list', undefined, false, 'docs')).toBeUndefined();
  });

  it('resolves a code-gated chord only for code and docs item types', () => {
    for (const t of ['bug', 'docs', 'feature', 'task', 'chore', 'epic']) {
      expect(registry.lookupChord(['i'], 'list', undefined, false, t)).toBe('/skill:implement <id>');
    }
    expect(registry.lookupChord(['i'], 'list', undefined, false, 'podcast')).toBeUndefined();
  });

  it('keeps untyped chords available on every type', () => {
    expect(registry.lookupChord(['s'], 'list', undefined, false, 'podcast')).toBe('!!wl search <search_term>');
    expect(registry.lookupChord(['s'], 'list', undefined, false, 'feature')).toBe('!!wl search <search_term>');
    expect(registry.lookupChord(['s'], 'list', undefined, false, 'docs')).toBe('!!wl search <search_term>');
  });

  it('keeps every chord visible when no issueType is supplied (backward compatible)', () => {
    expect(registry.lookupChord(['w'], 'list')).toBe('/skill:wiki-podcast-script <id>');
    expect(registry.lookupChord(['i'], 'list')).toBe('/skill:implement <id>');
    expect(registry.lookupChord(['s'], 'list')).toBe('!!wl search <search_term>');
    expect(registry.getEntries()).toHaveLength(3);
  });

  it('lookupChordEntry honors the allowlist', () => {
    expect(registry.lookupChordEntry(['w'], 'list', undefined, false, 'podcast')?.label).toBe('write script');
    expect(registry.lookupChordEntry(['w'], 'list', undefined, false, 'task')).toBeUndefined();
  });

  it('getEntriesForStage excludes entries whose allowlist misses the type', () => {
    const forPodcast = registry.getEntriesForStage(undefined, false, 'podcast');
    expect(forPodcast.map(e => e.label)).toEqual(['write script', 'search']);
    const forCode = registry.getEntriesForStage(undefined, false, 'task');
    expect(forCode.map(e => e.label)).toEqual(['implement', 'search']);
  });

  it('getChordByPrefix excludes entries whose allowlist misses the type', () => {
    expect(registry.getChordByPrefix(['w'], 'list', undefined, false, 'podcast')).toHaveLength(1);
    expect(registry.getChordByPrefix(['w'], 'list', undefined, false, 'chore')).toHaveLength(0);
    expect(registry.getChordByPrefix(['i'], 'list', undefined, false, 'podcast')).toHaveLength(0);
    expect(registry.getChordByPrefix(['i'], 'list', undefined, false, 'epic')).toHaveLength(1);
  });

  it('getChordByLeader honors the allowlist', () => {
    expect(registry.getChordByLeader('w', 'list', false, 'podcast')).toHaveLength(1);
    expect(registry.getChordByLeader('w', 'list', false, 'feature')).toHaveLength(0);
  });

  it('getChordEntries honors the allowlist', () => {
    expect(registry.getChordEntries(false, 'podcast').map(e => e.label)).toEqual(['write script', 'search']);
    expect(registry.getChordEntries(false, 'task').map(e => e.label)).toEqual(['implement', 'search']);
  });
});

// ── Project-local overrides (WL-0MSHUMX5C004NC4O) ───────────────────────
//
// Merge contract for a project-local <worklog-root>/shortcuts.json loaded
// over the bundled defaults: local-wins override on chord+view, new local
// chords appended, deterministic and deduplicated, malformed local file
// falls back to bundled-only with a logged error.

describe('loadShortcutConfig — project-local shortcuts.json overrides', () => {
  let tempRoots: string[] = [];

  /** Create a temp worklog root; `files` maps relative path -> content. */
  function makeLocalRoot(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-shortcut-override-'));
    tempRoots.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      writeFileSync(join(dir, rel), content);
    }
    return dir;
  }

  afterEach(() => {
    for (const dir of tempRoots) {
      try { rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    }
    tempRoots = [];
    vi.restoreAllMocks();
  });

  it('is byte-identical to bundled-only when no local file exists', () => {
    const bundled = loadShortcutConfig();
    const root = makeLocalRoot({}); // empty dir — no shortcuts.json
    const registry = loadShortcutConfig(root);
    expect(registry.getEntries()).toEqual(bundled.getEntries());
  });

  it('is byte-identical to bundled-only when worklogRoot is undefined', () => {
    const bundled = loadShortcutConfig();
    expect(loadShortcutConfig(undefined).getEntries()).toEqual(bundled.getEntries());
  });

  it('appends a local entry with a new chord and resolves it via lookupChord', () => {
    const bundled = loadShortcutConfig();
    const root = makeLocalRoot({
      'shortcuts.json': JSON.stringify([
        { chord: ['w'], command: '/prompt:Write a podcast script for <id>', view: 'both', label: 'podcast script' },
      ]),
    });
    const registry = loadShortcutConfig(root);
    const entries = registry.getEntries();
    expect(entries).toHaveLength(bundled.getEntries().length + 1);
    expect(registry.lookupChord(['w'], 'list')).toBe('/prompt:Write a podcast script for <id>');
    // Bundled entries are unchanged.
    expect(registry.lookupChord(['i'], 'list')).toBe(bundled.lookupChord(['i'], 'list'));
  });

  it('replaces a bundled entry when the local file overrides the same chord+view', () => {
    const bundled = loadShortcutConfig();
    const root = makeLocalRoot({
      'shortcuts.json': JSON.stringify([
        { chord: ['i'], command: '/prompt:overridden', view: 'both', label: 'overridden', model: 'author', stages: ['in_review'] },
      ]),
    });
    const registry = loadShortcutConfig(root);
    const entry = registry.lookupChordEntry(['i'], 'list');
    expect(entry?.command).toBe('/prompt:overridden');
    expect(entry?.label).toBe('overridden');
    expect(entry?.model).toBe('author');
    // The local entry's stages replace the bundled stages (full-entry replacement).
    expect(entry?.stages).toEqual(['in_review']);
    // Replaced, not appended: total count unchanged and no duplicate remains.
    expect(registry.getEntries()).toHaveLength(bundled.getEntries().length);
    const matches = registry.getEntries().filter(e => e.chord.join(',') === 'i' && e.view === 'both');
    expect(matches).toHaveLength(1);
  });

  it('falls back to bundled-only and logs an error for a malformed local file', () => {
    const bundled = loadShortcutConfig();
    const cases: Array<[string, string]> = [
      ['invalid JSON', '{ not json'],
      ['non-array', '{"chord": ["x"]}'],
      ['invalid entries', JSON.stringify([{ chord: ['x'], command: '', view: 'both' }])],
    ];
    for (const [name, content] of cases) {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const root = makeLocalRoot({ 'shortcuts.json': content });
      const registry = loadShortcutConfig(root);
      expect(registry.getEntries()).toEqual(bundled.getEntries());
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('deduplicates chord+view within the local file (last wins) deterministically', () => {
    const root = makeLocalRoot({
      'shortcuts.json': JSON.stringify([
        { chord: ['w'], command: '/prompt:first', view: 'both', label: 'first' },
        { chord: ['w'], command: '/prompt:second', view: 'both', label: 'second' },
      ]),
    });
    const a = loadShortcutConfig(root);
    const b = loadShortcutConfig(root);
    const matches = a.getEntries().filter(e => e.chord.join(',') === 'w' && e.view === 'both');
    expect(matches).toHaveLength(1);
    expect(matches[0].command).toBe('/prompt:second');
    // Merge order is stable across runs.
    expect(JSON.stringify(a.getEntries())).toBe(JSON.stringify(b.getEntries()));
  });
});

// ── w chord split: per-sub-chord stage gating (OSL-0MSKVB5K6008XFOQ) ──
// The single-key `w` write-script chord becomes a chord leader with three
// sub-chords: w-r (write review), w-s (write script), w-b (write both).
// w-r/w-b require an existing script, so they are gated to script-bearing
// stages (plan_complete / in_review / done); w-s keeps today's four-stage
// gate. All three stay gated to podcast-typed items.

// ── focus field (WL-0MT70LC6B009TL3Q) ──────────────────────────────────
//
// A per-entry `focus` flag lets a shortcut opt in to *focusing* the newly
// opened pane. The flag is optional:
//   - omitted / false → no-focus (current default)
//   - true            → focus / zoom the new pane
// Invalid values are logged and treated as omitted (no-focus), mirroring
// the `open_pane` pattern.

describe('parseShortcutEntry — focus field (WL-0MT70LC6B009TL3Q)', () => {
  it('parses focus: true', () => {
    const entry = parseShortcutEntry({
      chord: ['P', 'n'],
      command: '/prompt:',
      view: 'both',
      focus: true,
    });
    expect(entry?.focus).toBe(true);
  });

  it('parses focus: false', () => {
    const entry = parseShortcutEntry({
      chord: ['P', 'p'],
      command: '/prompt:<prompt>',
      view: 'both',
      focus: false,
    });
    expect(entry?.focus).toBe(false);
  });

  it('treats a missing focus as omit (backward compatible — no-focus)', () => {
    const entry = parseShortcutEntry({
      chord: ['s'],
      command: '!!wl search <search_term>',
      view: 'both',
    });
    expect(entry?.focus).toBeUndefined();
  });

  it('logs and treats an invalid focus as omit', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases: unknown[] = ['yes', 'true', 0, 1, null, [], {}];
    for (const bad of cases) {
      const entry = parseShortcutEntry({
        chord: ['x'],
        command: '!!wl close <id>',
        view: 'both',
        focus: bad,
      });
      expect(entry?.focus).toBeUndefined();
    }
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('keeps other fields intact when focus is present', () => {
    const entry = parseShortcutEntry({
      chord: ['P', 'n'],
      command: '/prompt:',
      view: 'both',
      label: 'new session',
      model: 'plan',
      focus: true,
    });
    expect(entry).toMatchObject({
      chord: ['P', 'n'],
      command: '/prompt:',
      view: 'both',
      label: 'new session',
      model: 'plan',
      focus: true,
    });
  });
});

describe('loadShortcutConfig — focus: true for P n and r i (WL-0MT70LC6B009TL3Q, WL-0MURJ0LFH002O95I)', () => {
  it('marks the P n blank-session shortcut as focused', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['P', 'n'], 'list');
    expect(entry).toBeDefined();
    expect(entry?.focus).toBe(true);
  });

  it('marks the r i producer-interview shortcut as focused', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['r', 'i'], 'list');
    expect(entry).toBeDefined();
    expect(entry?.focus).toBe(true);
  });

  it('leaves every other bundled shortcut without focus (no-focus default)', () => {
    const registry = loadShortcutConfig();
    // The only bundled shortcuts that intentionally receive focus are the
    // blank-session `P n` (WL-0MT70LC6B009TL3Q) and the producer-interview
    // `r i` (WL-0MURJ0LFH002O95I); every other entry keeps the no-focus
    // default. The `r i` exemption was missed when its focus was added.
    const focusedByDesign = new Set(['P,n', 'r,i']);
    for (const entry of registry.getEntries()) {
      if (!focusedByDesign.has(entry.chord.join(','))) {
        expect(entry?.focus).toBeUndefined();
      }
    }
  });
});

describe('loadShortcutConfig — w chord split stage gating', () => {
  let tempRoots: string[] = [];

  function makeLocalRoot(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-w-chord-'));
    tempRoots.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      writeFileSync(join(dir, rel), content);
    }
    return dir;
  }

  afterEach(() => {
    for (const dir of tempRoots) {
      try { rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    }
    tempRoots = [];
    vi.restoreAllMocks();
  });

  const wEntries = [
    { chord: ['w', 'r'], command: '/skill:wiki-podcast-script --review <podcast-review>', view: 'both', label: 'write review', stages: ['plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
    { chord: ['w', 's'], command: '/skill:wiki-podcast-script <podcast-target>', view: 'both', label: 'write script', stages: ['intake_complete', 'plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
    { chord: ['w', 'b'], command: '/skill:wiki-podcast-script --review-rewrite <podcast-both>', view: 'both', label: 'write both', stages: ['plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
  ];

  it('loads all three w sub-chords and no single-key w', () => {
    const root = makeLocalRoot({ 'shortcuts.json': JSON.stringify(wEntries) });
    const registry = loadShortcutConfig(root);
    expect(registry.lookupChordEntry(['w'], 'list')).toBeUndefined();
    expect(registry.lookupChordEntry(['w', 'r'], 'list')).toBeDefined();
    expect(registry.lookupChordEntry(['w', 's'], 'list')).toBeDefined();
    expect(registry.lookupChordEntry(['w', 'b'], 'list')).toBeDefined();
  });

  it('w-r and w-b are visible only at script-bearing stages (plan_complete, in_review, done)', () => {
    const root = makeLocalRoot({ 'shortcuts.json': JSON.stringify(wEntries) });
    const registry = loadShortcutConfig(root);
    for (const chord of [['w', 'r'], ['w', 'b']]) {
      for (const stage of ['plan_complete', 'in_review', 'done']) {
        expect(registry.lookupChordEntry(chord as ['w', 'r'], 'list', stage)).toBeDefined();
      }
      for (const stage of ['idea', 'intake_complete', 'in_progress']) {
        expect(registry.lookupChordEntry(chord as ['w', 'r'], 'list', stage)).toBeUndefined();
      }
    }
  });

  it('w-s keeps the four-stage gate (intake_complete through done)', () => {
    const root = makeLocalRoot({ 'shortcuts.json': JSON.stringify(wEntries) });
    const registry = loadShortcutConfig(root);
    for (const stage of ['intake_complete', 'plan_complete', 'in_review', 'done']) {
      expect(registry.lookupChordEntry(['w', 's'], 'list', stage)).toBeDefined();
    }
    for (const stage of ['idea', 'in_progress']) {
      expect(registry.lookupChordEntry(['w', 's'], 'list', stage)).toBeUndefined();
    }
  });

  it('all three sub-chords resolve at the script-bearing stages', () => {
    const root = makeLocalRoot({ 'shortcuts.json': JSON.stringify(wEntries) });
    const registry = loadShortcutConfig(root);
    expect(registry.lookupChordEntry(['w', 'r'], 'list', 'plan_complete')?.command)
      .toBe('/skill:wiki-podcast-script --review <podcast-review>');
    expect(registry.lookupChordEntry(['w', 's'], 'list', 'plan_complete')?.command)
      .toBe('/skill:wiki-podcast-script <podcast-target>');
    expect(registry.lookupChordEntry(['w', 'b'], 'list', 'plan_complete')?.command)
      .toBe('/skill:wiki-podcast-script --review-rewrite <podcast-both>');
  });

  it('all three w sub-chords stay gated to podcast-typed items', () => {
    const root = makeLocalRoot({ 'shortcuts.json': JSON.stringify(wEntries) });
    const registry = loadShortcutConfig(root);
    for (const chord of [['w', 'r'], ['w', 's'], ['w', 'b']]) {
      const entry = registry.lookupChordEntry(chord as ['w', 'r'], 'list');
      expect(entry?.workItemTypes).toEqual(['podcast']);
      // Hidden on non-podcast types.
      expect(registry.lookupChordEntry(chord as ['w', 'r'], 'list', undefined, false, 'bug')).toBeUndefined();
    }
  });
});

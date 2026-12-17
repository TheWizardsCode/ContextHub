/**
 * packages/herdr/src/downtime-fair-share-allocator.test.ts — fair-share /
 * deficit allocator over active roots (WL-0MXPE8EC90057W3N, parent R3).
 *
 * Pins:
 *  - served counts in the sliding window beat last-served ordering: a root
 *    skipped while peers dispatch accrues credit and is served before a root
 *    with a higher window count;
 *  - the window is bounded (`FAIR_SHARE_WINDOW_SIZE`), so old dispatches slide
 *    out;
 *  - schema v2 migration: a legacy v1 flat `{ root: ISO }` cursor is readable,
 *    the legacy timestamp field survives on the untouched roots, and the next
 *    charge writes v2 (`roots[root].lastServed` + `history`);
 *  - fail-open: corrupt cursor state degrades to alphabetical ordering and a
 *    write failure never throws or blocks dispatch.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  FAIR_SHARE_WINDOW_SIZE,
  ROUND_ROBIN_BY_ROOT_FILE_NAME,
  advanceRoot,
  fairShareCredit,
  loadFairShareState,
  loadRoundRobinCursor,
  orderRootsFairShare,
  selectFairShareRoot,
} from './downtime-round-robin-by-root';

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fair-share-allocator-'));
}

function cleanupDir(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

describe('fair-share ordering — sliding-window served count and credit', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = mkTmpDir(); });
  afterEach(() => { cleanupDir(tmpDir); });

  it('serves the unserved root before a root already served in the window, regardless of timestamps', () => {
    // beta has the OLDEST last-served timestamp, but alpha was served twice in
    // the sliding window. Fair-share picks the unserved beta first.
    fs.writeFileSync(
      path.join(tmpDir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
      JSON.stringify({
        version: 2,
        roots: {
          '/repo/alpha': { lastServed: '2026-01-03T00:00:00.000Z' },
          '/repo/beta': { lastServed: '2026-01-01T00:00:00.000Z' },
        },
        history: [
          { root: '/repo/alpha', at: '2026-01-02T00:00:00.000Z' },
          { root: '/repo/alpha', at: '2026-01-03T00:00:00.000Z' },
        ],
      }),
      'utf-8',
    );

    expect(orderRootsFairShare(tmpDir, ['/repo/alpha', '/repo/beta'])).toEqual([
      '/repo/beta',
      '/repo/alpha',
    ]);
    expect(selectFairShareRoot(tmpDir, ['/repo/alpha', '/repo/beta'])).toBe('/repo/beta');
  });

  it('accrues credit for a root skipped while a peer dispatches', () => {
    const state = loadFairShareState(tmpDir); // empty state
    const before = fairShareCredit(state, '/repo/held', ['/repo/held', '/repo/busy']);
    advanceRoot(tmpDir, '/repo/busy', Date.UTC(2026, 0, 2));
    const after = fairShareCredit(loadFairShareState(tmpDir), '/repo/held', [
      '/repo/held',
      '/repo/busy',
    ]);
    // The skipped root's credit rises when a peer consumes a dispatch slot.
    expect(after).toBeGreaterThan(before);
  });

  it('keeps every root within twice its even share on an interleaved held/admissible sequence', () => {
    const roots = ['/repo/a', '/repo/b', '/repo/c', '/repo/d'];
    const dispatched: string[] = [];
    let now = Date.UTC(2026, 0, 10);
    for (let tick = 0; tick < 11; tick += 1) {
      // Ticks 0-4: only /repo/b is admissible; ticks 5-10: all are.
      const admissible = tick < 5 ? ['/repo/b'] : roots;
      const chosen = selectFairShareRoot(tmpDir, admissible);
      expect(chosen).not.toBeNull();
      dispatched.push(chosen as string);
      advanceRoot(tmpDir, chosen as string, now);
      now += 60_000;
    }
    const evenShare = dispatched.length / roots.length;
    for (const root of roots) {
      const count = dispatched.filter((served) => served === root).length;
      expect(count).toBeLessThanOrEqual(evenShare * 2);
    }
  });

  it('bounds the sliding window: old dispatches slide out', () => {
    let now = Date.UTC(2026, 0, 1);
    for (let i = 0; i < FAIR_SHARE_WINDOW_SIZE; i += 1) {
      advanceRoot(tmpDir, '/repo/old', now);
      now += 1_000;
    }
    const afterOld = loadFairShareState(tmpDir);
    expect(afterOld.history).toHaveLength(FAIR_SHARE_WINDOW_SIZE);
    // A newer root dispatches once; the oldest window entry is evicted.
    advanceRoot(tmpDir, '/repo/new', now);
    const afterNew = loadFairShareState(tmpDir);
    expect(afterNew.history).toHaveLength(FAIR_SHARE_WINDOW_SIZE);
    expect(afterNew.history[afterNew.history.length - 1].root).toBe('/repo/new');
    const counts = new Map<string, number>();
    for (const entry of afterNew.history) counts.set(entry.root, (counts.get(entry.root) ?? 0) + 1);
    expect(counts.get('/repo/new')).toBe(1);
    expect(counts.get('/repo/old')).toBe(FAIR_SHARE_WINDOW_SIZE - 1);
  });
});

describe('cursor schema v2 migration', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = mkTmpDir(); });
  afterEach(() => { cleanupDir(tmpDir); });

  it('migrates a legacy flat v1 cursor on read and keeps its timestamp readable', () => {
    fs.writeFileSync(
      path.join(tmpDir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
      JSON.stringify({
        '/repo/old': '2026-01-01T00:00:00.000Z',
        '/repo/other': '2026-01-02T00:00:00.000Z',
      }),
      'utf-8',
    );

    // Legacy flat loader stays readable.
    expect(loadRoundRobinCursor(tmpDir)).toEqual({
      '/repo/old': '2026-01-01T00:00:00.000Z',
      '/repo/other': '2026-01-02T00:00:00.000Z',
    });
    // v2 state carries the migrated lastServed field with empty history.
    const state = loadFairShareState(tmpDir);
    expect(state.version).toBe(2);
    expect(state.roots['/repo/old']).toEqual({ lastServed: '2026-01-01T00:00:00.000Z' });
    expect(state.history).toEqual([]);
    // Ordering still matches least-recently-served while counts are all zero.
    expect(orderRootsFairShare(tmpDir, ['/repo/other', '/repo/old'])).toEqual([
      '/repo/old',
      '/repo/other',
    ]);
  });

  it('writes v2 on the next charge while preserving untouched legacy timestamps', () => {
    fs.writeFileSync(
      path.join(tmpDir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
      JSON.stringify({
        '/repo/old': '2026-01-01T00:00:00.000Z',
        '/repo/other': '2026-01-02T00:00:00.000Z',
      }),
      'utf-8',
    );

    const now = Date.UTC(2026, 0, 3);
    advanceRoot(tmpDir, '/repo/other', now);

    const raw = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ROUND_ROBIN_BY_ROOT_FILE_NAME), 'utf-8'),
    ) as {
      version: number;
      roots: Record<string, { lastServed?: string }>;
      history: { root: string; at: string }[];
    };
    expect(raw.version).toBe(2);
    expect(raw.roots['/repo/old'].lastServed).toBe('2026-01-01T00:00:00.000Z');
    expect(raw.roots['/repo/other'].lastServed).toBe(new Date(now).toISOString());
    expect(raw.history).toEqual([{ root: '/repo/other', at: new Date(now).toISOString() }]);
    // The old timestamp field stays readable through the compatibility loader.
    expect(loadRoundRobinCursor(tmpDir)['/repo/old']).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('fair-share allocator fail-open', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = mkTmpDir(); });
  afterEach(() => { cleanupDir(tmpDir); });

  it('degrades to alphabetical order on corrupt cursor state and never throws', () => {
    fs.writeFileSync(
      path.join(tmpDir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
      'not-json{{{',
      'utf-8',
    );
    expect(() => orderRootsFairShare(tmpDir, ['/repo/g', '/repo/a', '/repo/b'])).not.toThrow();
    expect(orderRootsFairShare(tmpDir, ['/repo/g', '/repo/a', '/repo/b'])).toEqual([
      '/repo/a',
      '/repo/b',
      '/repo/g',
    ]);
    expect(loadFairShareState(tmpDir)).toEqual({ version: 2, roots: {}, history: [] });
  });

  it('never throws when the cursor cannot be written', () => {
    // A directory where the cursor file should be makes the write fail.
    const blockedDir = path.join(tmpDir, 'blocked');
    fs.mkdirSync(path.join(blockedDir, ROUND_ROBIN_BY_ROOT_FILE_NAME), { recursive: true });
    expect(() => advanceRoot(blockedDir, '/repo/a', Date.now())).not.toThrow();
    expect(() => orderRootsFairShare(blockedDir, ['/repo/b', '/repo/a'])).not.toThrow();
  });
});

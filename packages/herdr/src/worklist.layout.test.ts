/**
 * packages/herdr/src/worklist.layout.test.ts
 *
 * Unit tests for the horizontal split geometry helper
 * (`computeSideBySideLayout`).
 *
 * Parent: WL-0MX0DTJXK002UGZN — Side-by-side herdr list.
 * Work item: WL-0MX2K0XJG006TENV — Horizontal split geometry and two-column
 * frame (AC5: threshold unit tests).
 *
 * The helper is the single source of truth for the split: the renderer must
 * never re-derive the column widths. These tests pin the arithmetic for both a
 * short header (the left-column floor applies) and a long header, at exactly
 * the threshold, one column below it and well above it.
 *
 * Run: npx vitest run packages/herdr/src/worklist.layout.test.ts
 */

import { describe, it, expect } from 'vitest';
import {
  MIN_LEFT_COLUMN_WIDTH,
  MIN_RIGHT_COLUMN_WIDTH,
  computeSideBySideLayout,
} from './worklist.layout.js';
import type { TermSize } from './worklist.types.js';

/** Header widths used by the renderer's baseline fixtures (see worklist.ts). */
const SHORT_HEADER = 23; // ` Work Items — 1 item(s)`
const LONG_HEADER = 100;

function term(cols: number): TermSize {
  return { rows: 24, cols };
}

describe('side-by-side split constants', () => {
  it('pins the documented minimum column widths', () => {
    expect(MIN_LEFT_COLUMN_WIDTH).toBe(60);
    expect(MIN_RIGHT_COLUMN_WIDTH).toBe(60);
  });
});

describe('computeSideBySideLayout — short header (left-column floor applies)', () => {
  // max(23, 60) + 60 = 120.
  const threshold = MIN_LEFT_COLUMN_WIDTH + MIN_RIGHT_COLUMN_WIDTH;

  it('is side-by-side exactly at the threshold', () => {
    expect(computeSideBySideLayout(SHORT_HEADER, term(threshold))).toEqual({
      sideBySide: true,
      leftWidth: MIN_LEFT_COLUMN_WIDTH,
      rightWidth: MIN_RIGHT_COLUMN_WIDTH,
    });
  });

  it('stays narrow one column below the threshold', () => {
    expect(computeSideBySideLayout(SHORT_HEADER, term(threshold - 1))).toEqual({
      sideBySide: false,
      leftWidth: MIN_LEFT_COLUMN_WIDTH,
      rightWidth: MIN_RIGHT_COLUMN_WIDTH - 1,
    });
  });

  it('gives the remaining width to the right column well above the threshold', () => {
    expect(computeSideBySideLayout(SHORT_HEADER, term(200))).toEqual({
      sideBySide: true,
      leftWidth: MIN_LEFT_COLUMN_WIDTH,
      rightWidth: 140,
    });
  });

  it('floors the left column even for an empty header', () => {
    expect(computeSideBySideLayout(0, term(threshold))).toEqual({
      sideBySide: true,
      leftWidth: MIN_LEFT_COLUMN_WIDTH,
      rightWidth: MIN_RIGHT_COLUMN_WIDTH,
    });
  });
});

describe('computeSideBySideLayout — long header (header width wins over the floor)', () => {
  // max(100, 60) + 60 = 160.
  const threshold = LONG_HEADER + MIN_RIGHT_COLUMN_WIDTH;

  it('is side-by-side exactly at the threshold', () => {
    expect(computeSideBySideLayout(LONG_HEADER, term(threshold))).toEqual({
      sideBySide: true,
      leftWidth: LONG_HEADER,
      rightWidth: MIN_RIGHT_COLUMN_WIDTH,
    });
  });

  it('stays narrow one column below the threshold', () => {
    expect(computeSideBySideLayout(LONG_HEADER, term(threshold - 1))).toEqual({
      sideBySide: false,
      leftWidth: LONG_HEADER,
      rightWidth: MIN_RIGHT_COLUMN_WIDTH - 1,
    });
  });

  it('gives the remaining width to the right column well above the threshold', () => {
    expect(computeSideBySideLayout(LONG_HEADER, term(240))).toEqual({
      sideBySide: true,
      leftWidth: LONG_HEADER,
      rightWidth: 140,
    });
  });

  it('keeps the left column at the header width just above the floor', () => {
    // max(80, 60) + 60 = 140.
    expect(computeSideBySideLayout(80, term(140))).toEqual({
      sideBySide: true,
      leftWidth: 80,
      rightWidth: 60,
    });
  });
});

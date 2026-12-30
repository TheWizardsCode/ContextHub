/**
 * packages/herdr/src/overnight-band.test.ts — direct unit tests for the
 * `overnight-band.ts` leaf (work item WL-0MY1N7Q10006PFZC).
 *
 * The settings-parsing and membership contract lives in
 * `downtime-worker.overnight-band.test.ts`; this suite pins the exported
 * constants and clamps directly so the leaf's own contract is explicit.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_DOWNTIME_OVERNIGHT_AUDIT_ONLY,
  DEFAULT_DOWNTIME_OVERNIGHT_END_HOUR,
  DEFAULT_DOWNTIME_OVERNIGHT_START_HOUR,
  MAX_DOWNTIME_OVERNIGHT_HOUR,
  MIN_DOWNTIME_OVERNIGHT_HOUR,
  clampDowntimeOvernightEndHour,
  clampDowntimeOvernightStartHour,
  isHourInOvernightBand,
} from './overnight-band.js';

describe('overnight-band constants', () => {
  it('documents the enabled-by-default mode and the 00:00–07:00 UTC quiet band', () => {
    expect(DEFAULT_DOWNTIME_OVERNIGHT_AUDIT_ONLY).toBe(true);
    expect(DEFAULT_DOWNTIME_OVERNIGHT_START_HOUR).toBe(0);
    expect(DEFAULT_DOWNTIME_OVERNIGHT_END_HOUR).toBe(7);
    expect(MIN_DOWNTIME_OVERNIGHT_HOUR).toBe(0);
    expect(MAX_DOWNTIME_OVERNIGHT_HOUR).toBe(23);
  });
});

describe('clampDowntimeOvernightStartHour / EndHour', () => {
  it('rounds then clamps into 0–23', () => {
    expect(clampDowntimeOvernightStartHour(3.7)).toBe(4);
    expect(clampDowntimeOvernightEndHour(6.2)).toBe(6);
    expect(clampDowntimeOvernightStartHour(-5)).toBe(0);
    expect(clampDowntimeOvernightEndHour(-1)).toBe(0);
    expect(clampDowntimeOvernightStartHour(99)).toBe(23);
    expect(clampDowntimeOvernightEndHour(42)).toBe(23);
  });

  it('keeps in-range integers unchanged', () => {
    for (let hour = 0; hour <= 23; hour += 1) {
      expect(clampDowntimeOvernightStartHour(hour)).toBe(hour);
      expect(clampDowntimeOvernightEndHour(hour)).toBe(hour);
    }
  });

  it('falls back to the per-key default for non-finite input', () => {
    expect(clampDowntimeOvernightStartHour(Number.NaN)).toBe(0);
    expect(clampDowntimeOvernightStartHour(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampDowntimeOvernightEndHour(Number.NaN)).toBe(7);
    expect(clampDowntimeOvernightEndHour(Number.NEGATIVE_INFINITY)).toBe(7);
  });
});

describe('isHourInOvernightBand exported from the leaf', () => {
  it('admits the default [0, 7) band and rejects invalid hooks', () => {
    const band = { startHour: 0, endHour: 7 };
    expect(isHourInOvernightBand(0, band)).toBe(true);
    expect(isHourInOvernightBand(6, band)).toBe(true);
    expect(isHourInOvernightBand(7, band)).toBe(false);
    expect(isHourInOvernightBand(Number.NaN, band)).toBe(false);
    expect(isHourInOvernightBand(3, { startHour: 0, endHour: Number.NaN })).toBe(false);
  });
});

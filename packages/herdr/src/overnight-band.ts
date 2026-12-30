/**
 * packages/herdr/src/overnight-band.ts — configurable overnight audit-only
 * band: defaults, clamps and the shared membership helper.
 *
 * Leaf module (work item WL-0MY1N7Q10006PFZC, parent WL-0MY1K4TY0004R02W
 * AC4). No dispatch path reads these settings yet; the dispatcher admission
 * gate is a separate child. Kept as its own leaf so `settings.ts` can share
 * the clamps and `isHourInOvernightBand` without turning the analysis module
 * `quiet-hour-gate-report.ts` into a dispatch dependency, and without pushing
 * `downtime-worker.constants.ts` past the 1,000-line split ceiling.
 *
 * The default band (00:00–07:00 UTC) reproduces the documented quiet band
 * from `quiet-hour-gate-report.ts`. Hours are UTC.
 */

/** Whether the overnight audit-only mode is enabled. Default: enabled (AC4). */
export const DEFAULT_DOWNTIME_OVERNIGHT_AUDIT_ONLY = true;

/** Default band start hour (00:00 UTC — inclusive). */
export const DEFAULT_DOWNTIME_OVERNIGHT_START_HOUR = 0;

/** Default band end hour (07:00 UTC — exclusive). */
export const DEFAULT_DOWNTIME_OVERNIGHT_END_HOUR = 7;

/** Inclusive lower bound for an hour setting. */
export const MIN_DOWNTIME_OVERNIGHT_HOUR = 0;

/** Inclusive upper bound for an hour setting (23:00 UTC). */
export const MAX_DOWNTIME_OVERNIGHT_HOUR = 23;

/** A `[startHour, endHour)` UTC hour band; `startHour > endHour` wraps midnight. */
export interface OvernightBand {
  startHour: number;
  endHour: number;
}

/**
 * Clamp an overnight band hour into `[0, 23]`, rounding non-integers
 * (`browseItemCount` pattern). Non-finite input (NaN/±Infinity) falls back
 * to the supplied default.
 */
function clampOvernightHour(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(
    Math.max(Math.round(value), MIN_DOWNTIME_OVERNIGHT_HOUR),
    MAX_DOWNTIME_OVERNIGHT_HOUR,
  );
}

/** Clamp `downtimeOvernightStartHour` to 0–23; non-finite → default 0. */
export function clampDowntimeOvernightStartHour(value: number): number {
  return clampOvernightHour(value, DEFAULT_DOWNTIME_OVERNIGHT_START_HOUR);
}

/** Clamp `downtimeOvernightEndHour` to 0–23; non-finite → default 7. */
export function clampDowntimeOvernightEndHour(value: number): number {
  return clampOvernightHour(value, DEFAULT_DOWNTIME_OVERNIGHT_END_HOUR);
}

/**
 * True when the UTC `hour` lies in the half-open `[startHour, endHour)` band.
 *
 * Supports wrap-around (`startHour > endHour`, e.g. 22 → 6 spans midnight);
 * `startHour === endHour` is an empty band. Fails closed: invalid hours or
 * band bounds (non-integer, out of 0–23, non-finite) return `false`.
 */
export function isHourInOvernightBand(
  hour: number,
  band: OvernightBand,
): boolean {
  if (!Number.isInteger(hour) || hour < MIN_DOWNTIME_OVERNIGHT_HOUR || hour > MAX_DOWNTIME_OVERNIGHT_HOUR) {
    return false;
  }
  const { startHour, endHour } = band;
  if (
    !Number.isInteger(startHour) ||
    !Number.isInteger(endHour) ||
    startHour < MIN_DOWNTIME_OVERNIGHT_HOUR ||
    startHour > MAX_DOWNTIME_OVERNIGHT_HOUR ||
    endHour < MIN_DOWNTIME_OVERNIGHT_HOUR ||
    endHour > MAX_DOWNTIME_OVERNIGHT_HOUR
  ) {
    return false;
  }
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

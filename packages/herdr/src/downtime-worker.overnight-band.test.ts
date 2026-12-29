/**
 * packages/herdr/src/downtime-worker.overnight-band.test.ts — test-first
 * contract for the configurable overnight audit-only band (parent
 * WL-0MY1K4TY0004R02W AC2/AC4, constraints; work item WL-0MY1N0PAV009GVEW).
 *
 * No production behaviour is wired by this suite: it pins the CONFIGURATION
 * layer the dispatch gate will read.
 *
 *  1. Settings parsing — `downtimeOvernightAuditOnly` (boolean, default
 *     `true`), `downtimeOvernightStartHour` / `downtimeOvernightEndHour`
 *     (integers, clamped to 0–23, defaults `0` and `7`), following the
 *     existing `browseItemCount` clamp-on-read pattern exactly: missing /
 *     invalid / non-finite ⇒ default; out-of-range ⇒ clamped; non-integer ⇒
 *     rounded then clamped. The default band is the documented quiet band
 *     00:00–07:00 UTC (`quiet-hour-gate-report.ts`).
 *  2. Band membership — `isHourInOvernightBand(hour, band)` with
 *     `[start, end)` semantics and wrap-around support (`start > end`,
 *     e.g. 22 → 6); `start === end` is an empty band; invalid inputs fail
 *     closed (false).
 *  3. Mode resolution — `resolveOvernightAdmission(items, now, settings)`
 *     returns `{ mode, depth }` and is pure and total:
 *       - `mode` is ON only when the switch is on, the UTC hour of `now` is
 *         inside the band, AND the audit-eligible depth is ≥ 1;
 *       - depth 0 ⇒ OFF with no hold;
 *       - switch off ⇒ OFF at every hour;
 *       - fail-closed: an unresolvable mode read (missing/invalid settings,
 *         unparseable `now`, unresolvable band bounds) NEVER enables a hold.
 *
 * RED-FIRST: none of the three surfaces exists yet, so every test fails
 * against the unmodified production code with a message naming the missing
 * `downtimeOvernight*` setting / `isHourInOvernightBand` helper /
 * `resolveOvernightAdmission` helper.
 *
 * RED WITNESS (repo TDD pattern): every spec here pins missing behaviour, so
 * it is committed under vitest `it.fails(...)` and the suite stays green at
 * the commit gate. Implementation child WL-0MY1N7Q10006PFZC flips each
 * `it.fails` to `it` as the settings, band helper and admission resolver land.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';

import * as gates from './downtime-worker.gates.js';
import { defaultSettings, loadSettings } from './settings.js';
import {
  auditEligibleHerdrItem,
  createTempDirTracker,
  featureWorkHerdrItem,
} from './downtime-worker.fixtures.js';
import type { DowntimeHerdrItem } from './downtime-worker.js';

// ── Contract surfaces that do not exist yet (red-first) ───────────────

interface OvernightBand {
  startHour: number;
  endHour: number;
}

type BandHelper = (hour: number, band: OvernightBand) => boolean;

type OvernightSettings = {
  downtimeOvernightAuditOnly: boolean;
  downtimeOvernightStartHour: number;
  downtimeOvernightEndHour: number;
};

type AdmissionResult = { mode: boolean; depth: number };

type ResolveAdmission = (
  items: DowntimeHerdrItem[],
  now: number,
  settings: OvernightSettings,
) => AdmissionResult;

/**
 * Resolve a contract helper from the permitted homes. `isHourInOvernightBand`
 * may live in a new `overnight-band.ts` leaf or beside the existing
 * `downtime-worker.clamps.ts` clamps; `resolveOvernightAdmission` may live in
 * `downtime-worker.gates.ts` (beside `computeAuditEligibleDepth`) or the new
 * leaf. Paths are non-literal so a missing module fails at RUN time with the
 * named message below instead of breaking file collection.
 */
async function loadHelper<T>(name: string): Promise<T> {
  const fromGates = (gates as Record<string, unknown>)[name];
  if (typeof fromGates === 'function') return fromGates as T;
  for (const modPath of ['./overnight-band.js', './downtime-worker.clamps.js']) {
    try {
      const mod = await import(modPath);
      const fn = (mod as Record<string, unknown>)[name];
      if (typeof fn === 'function') return fn as T;
    } catch {
      // module absent — try the next permitted location
    }
  }
  throw new Error(
    `missing behaviour: ${name} is not exported from overnight-band.ts, ` +
      `downtime-worker.clamps.ts or downtime-worker.gates.ts`,
  );
}

const tracker = createTempDirTracker();

afterEach(() => {
  tracker.cleanup();
});

// ── Settings parsing ──────────────────────────────────────────────────

describe('overnight band settings parsing (settings.ts)', () => {
  function writeConfig(body: Record<string, unknown>): string {
    const dir = tracker.make('herdr-overnight-settings-');
    const path = join(dir, 'worklog-plugin.json');
    writeFileSync(path, JSON.stringify(body), 'utf8');
    return path;
  }

  function writeRawConfig(raw: string): string {
    const dir = tracker.make('herdr-overnight-settings-raw-');
    const path = join(dir, 'worklog-plugin.json');
    writeFileSync(path, raw, 'utf8');
    return path;
  }

  it.fails('exposes the three keys in defaultSettings with the documented defaults (true, 0, 7)', () => {
    const defaults = defaultSettings as unknown as Record<string, unknown>;
    expect(
      defaults.downtimeOvernightAuditOnly,
      'missing setting: defaultSettings.downtimeOvernightAuditOnly must default to true (mode enabled by default)',
    ).toBe(true);
    expect(
      defaults.downtimeOvernightStartHour,
      'missing setting: defaultSettings.downtimeOvernightStartHour must default to 0',
    ).toBe(0);
    expect(
      defaults.downtimeOvernightEndHour,
      'missing setting: defaultSettings.downtimeOvernightEndHour must default to 7',
    ).toBe(7);
  });

  it.fails('the defaults reproduce the documented 00:00–07:00 UTC quiet band', () => {
    const defaults = defaultSettings as unknown as Record<string, unknown>;
    // The band is half-open [start, end): 00:00 in, 07:00 out.
    expect(
      defaults.downtimeOvernightStartHour,
      'missing setting: default band start must be the documented 00:00 UTC quiet-band start',
    ).toBe(0);
    expect(
      defaults.downtimeOvernightEndHour,
      'missing setting: default band end must be the documented 07:00 UTC quiet-band end',
    ).toBe(7);
  });

  it.fails('loadSettings reads valid overnight-band values back', () => {
    const path = writeConfig({
      downtimeOvernightAuditOnly: false,
      downtimeOvernightStartHour: 22,
      downtimeOvernightEndHour: 6,
    });
    const settings = loadSettings(path) as unknown as Record<string, unknown>;
    expect(
      settings.downtimeOvernightAuditOnly,
      'loadSettings did not read downtimeOvernightAuditOnly back from the config file',
    ).toBe(false);
    expect(
      settings.downtimeOvernightStartHour,
      'loadSettings did not read downtimeOvernightStartHour back from the config file',
    ).toBe(22);
    expect(
      settings.downtimeOvernightEndHour,
      'loadSettings did not read downtimeOvernightEndHour back from the config file',
    ).toBe(6);
  });

  it.fails('loadSettings clamps out-of-range and non-integer hours to 0–23 (browseItemCount pattern)', () => {
    const low = writeConfig({ downtimeOvernightStartHour: -5, downtimeOvernightEndHour: -1 });
    const high = writeConfig({ downtimeOvernightStartHour: 99, downtimeOvernightEndHour: 42 });
    const fractional = writeConfig({
      downtimeOvernightStartHour: 3.7,
      downtimeOvernightEndHour: 6.2,
    });
    const lowSettings = loadSettings(low) as unknown as Record<string, unknown>;
    const highSettings = loadSettings(high) as unknown as Record<string, unknown>;
    const fracSettings = loadSettings(fractional) as unknown as Record<string, unknown>;
    expect(
      lowSettings.downtimeOvernightStartHour,
      'downtimeOvernightStartHour -5 must clamp up to 0',
    ).toBe(0);
    expect(
      lowSettings.downtimeOvernightEndHour,
      'downtimeOvernightEndHour -1 must clamp up to 0',
    ).toBe(0);
    expect(
      highSettings.downtimeOvernightStartHour,
      'downtimeOvernightStartHour 99 must clamp down to 23',
    ).toBe(23);
    expect(
      highSettings.downtimeOvernightEndHour,
      'downtimeOvernightEndHour 42 must clamp down to 23',
    ).toBe(23);
    expect(
      fracSettings.downtimeOvernightStartHour,
      'non-integer downtimeOvernightStartHour 3.7 must round to 4 (browseItemCount pattern)',
    ).toBe(4);
    expect(
      fracSettings.downtimeOvernightEndHour,
      'non-integer downtimeOvernightEndHour 6.2 must round to 6 (browseItemCount pattern)',
    ).toBe(6);
  });

  it.fails('loadSettings falls back to the defaults for missing or invalid-typed values', () => {
    const missing = writeConfig({ browseItemCount: 12 });
    const invalid = writeConfig({
      downtimeOvernightAuditOnly: 'false',
      downtimeOvernightStartHour: 'five',
      downtimeOvernightEndHour: null,
    });
    const missingSettings = loadSettings(missing) as unknown as Record<string, unknown>;
    const invalidSettings = loadSettings(invalid) as unknown as Record<string, unknown>;
    expect(
      missingSettings.downtimeOvernightAuditOnly,
      'missing downtimeOvernightAuditOnly must default to true',
    ).toBe(true);
    expect(
      missingSettings.downtimeOvernightStartHour,
      'missing downtimeOvernightStartHour must default to 0',
    ).toBe(0);
    expect(
      missingSettings.downtimeOvernightEndHour,
      'missing downtimeOvernightEndHour must default to 7',
    ).toBe(7);
    // Wrong JSON types are ignored, never coerced (`'false'` is not false).
    expect(
      invalidSettings.downtimeOvernightAuditOnly,
      "string 'false' must not coerce: invalid downtimeOvernightAuditOnly falls back to true",
    ).toBe(true);
    expect(
      invalidSettings.downtimeOvernightStartHour,
      "string 'five' must fall back to the default start hour 0",
    ).toBe(0);
    expect(
      invalidSettings.downtimeOvernightEndHour,
      'null must fall back to the default end hour 7',
    ).toBe(7);
  });

  it.fails('loadSettings falls back to the defaults for non-finite hours (JSON 1e999 ⇒ Infinity)', () => {
    const path = writeRawConfig(
      '{"downtimeOvernightStartHour": 1e999, "downtimeOvernightEndHour": -1e999}',
    );
    const settings = loadSettings(path) as unknown as Record<string, unknown>;
    expect(
      settings.downtimeOvernightStartHour,
      '+Infinity downtimeOvernightStartHour must fall back to the default 0',
    ).toBe(0);
    expect(
      settings.downtimeOvernightEndHour,
      '-Infinity downtimeOvernightEndHour must fall back to the default 7',
    ).toBe(7);
  });
});

// ── Band membership helper ────────────────────────────────────────────

describe('isHourInOvernightBand — [start, end) membership with wrap-around', () => {
  const DEFAULT_BAND: OvernightBand = { startHour: 0, endHour: 7 };

  it.fails('the default band 0 → 7 admits 00:00–06:59 UTC and excludes 07:00', async () => {
    const isInBand = await loadHelper<BandHelper>('isHourInOvernightBand');
    expect(isInBand(0, DEFAULT_BAND)).toBe(true); // start inclusive
    expect(isInBand(3, DEFAULT_BAND)).toBe(true);
    expect(isInBand(6, DEFAULT_BAND)).toBe(true);
    expect(isInBand(7, DEFAULT_BAND)).toBe(false); // end exclusive
    expect(isInBand(12, DEFAULT_BAND)).toBe(false);
    expect(isInBand(23, DEFAULT_BAND)).toBe(false);
  });

  it.fails('wrap-around (start > end, e.g. 22 → 6) spans midnight', async () => {
    const isInBand = await loadHelper<BandHelper>('isHourInOvernightBand');
    const band: OvernightBand = { startHour: 22, endHour: 6 };
    expect(isInBand(22, band)).toBe(true); // start inclusive
    expect(isInBand(23, band)).toBe(true);
    expect(isInBand(0, band)).toBe(true);
    expect(isInBand(5, band)).toBe(true);
    expect(isInBand(6, band)).toBe(false); // end exclusive
    expect(isInBand(21, band)).toBe(false);
    expect(isInBand(12, band)).toBe(false);
  });

  it.fails('start === end is an empty band (no hour is in it)', async () => {
    const isInBand = await loadHelper<BandHelper>('isHourInOvernightBand');
    for (let hour = 0; hour < 24; hour += 1) {
      expect(isInBand(hour, { startHour: 5, endHour: 5 })).toBe(false);
    }
  });

  it.fails('fails closed on invalid inputs (never admits an invalid hour or band)', async () => {
    const isInBand = await loadHelper<BandHelper>('isHourInOvernightBand');
    expect(isInBand(Number.NaN, DEFAULT_BAND)).toBe(false);
    expect(isInBand(24, DEFAULT_BAND)).toBe(false);
    expect(isInBand(-1, DEFAULT_BAND)).toBe(false);
    expect(isInBand(3.5, DEFAULT_BAND)).toBe(false);
    expect(isInBand(3, { startHour: Number.NaN, endHour: 7 })).toBe(false);
    expect(isInBand(3, { startHour: 0, endHour: Number.NaN })).toBe(false);
    expect(isInBand(3, { startHour: -1, endHour: 7 })).toBe(false);
    expect(isInBand(3, { startHour: 0, endHour: 24 })).toBe(false);
  });
});

// ── Mode resolution: resolveOvernightAdmission ────────────────────────

describe('resolveOvernightAdmission — mode = switch ON ∧ hour in band ∧ depth ≥ 1', () => {
  const ON: OvernightSettings = {
    downtimeOvernightAuditOnly: true,
    downtimeOvernightStartHour: 0,
    downtimeOvernightEndHour: 7,
  };
  const atUtcHour = (hour: number): number => Date.UTC(2026, 11, 24, hour, 0, 0);

  const auditItems = (now: number): DowntimeHerdrItem[] => [
    auditEligibleHerdrItem('WL-AUD', {}, now),
    featureWorkHerdrItem('WL-FEAT', 'intake_complete'),
  ];

  it.fails('mode is ON inside the band when at least one audit-eligible item exists', async () => {
    const resolve = await loadHelper<ResolveAdmission>('resolveOvernightAdmission');
    const now = atUtcHour(3);
    expect(resolve(auditItems(now), now, ON)).toEqual({ mode: true, depth: 1 });
  });

  it.fails('mode is OFF with depth 0 when no audit-eligible item exists (fallback, no hold)', async () => {
    const resolve = await loadHelper<ResolveAdmission>('resolveOvernightAdmission');
    const now = atUtcHour(3);
    // No completed/in_review items at all.
    expect(resolve([featureWorkHerdrItem('WL-FEAT', 'intake_complete')], now, ON)).toEqual({
      mode: false,
      depth: 0,
    });
    // Only ineligible completed/in_review items (fresh audit, hold, deleted…).
    const ineligible = auditEligibleHerdrItem(
      'WL-AUD',
      {
        updatedAt: new Date(now - 60_000).toISOString(),
        auditedAt: new Date(now - 60_000).toISOString(),
      },
      now,
    );
    expect(resolve([ineligible, featureWorkHerdrItem('WL-FEAT', 'intake_complete')], now, ON)).toEqual(
      { mode: false, depth: 0 },
    );
  });

  it.fails('mode is OFF outside the band even when audit-eligible depth ≥ 1', async () => {
    const resolve = await loadHelper<ResolveAdmission>('resolveOvernightAdmission');
    const now = atUtcHour(12);
    expect(resolve(auditItems(now), now, ON)).toEqual({ mode: false, depth: 1 });
  });

  it.fails('band boundaries are [start, end): hour 0 is ON, hour 7 is OFF for the default band', async () => {
    const resolve = await loadHelper<ResolveAdmission>('resolveOvernightAdmission');
    const start = atUtcHour(0);
    expect(resolve(auditItems(start), start, ON)).toEqual({ mode: true, depth: 1 });
    const end = atUtcHour(7);
    expect(resolve(auditItems(end), end, ON)).toEqual({ mode: false, depth: 1 });
  });

  it.fails('honours a wrap-around band (22 → 6) through the settings', async () => {
    const resolve = await loadHelper<ResolveAdmission>('resolveOvernightAdmission');
    const wrap: OvernightSettings = {
      downtimeOvernightAuditOnly: true,
      downtimeOvernightStartHour: 22,
      downtimeOvernightEndHour: 6,
    };
    const lateNight = atUtcHour(23);
    expect(resolve(auditItems(lateNight), lateNight, wrap)).toEqual({ mode: true, depth: 1 });
    const earlyMorning = atUtcHour(5);
    expect(resolve(auditItems(earlyMorning), earlyMorning, wrap)).toEqual({ mode: true, depth: 1 });
    const bandEnd = atUtcHour(6);
    expect(resolve(auditItems(bandEnd), bandEnd, wrap)).toEqual({ mode: false, depth: 1 });
    const midday = atUtcHour(12);
    expect(resolve(auditItems(midday), midday, wrap)).toEqual({ mode: false, depth: 1 });
  });

  it.fails('switch off ⇒ mode OFF at every hour, even with audit-eligible depth', async () => {
    const resolve = await loadHelper<ResolveAdmission>('resolveOvernightAdmission');
    const off: OvernightSettings = { ...ON, downtimeOvernightAuditOnly: false };
    for (let hour = 0; hour < 24; hour += 1) {
      const now = atUtcHour(hour);
      expect(resolve(auditItems(now), now, off).mode, `switch off must hold mode OFF at hour ${hour}`).toBe(
        false,
      );
    }
  });

  it.fails('fails closed: an unresolvable mode read never enables a hold (pure and total)', async () => {
    const resolve = await loadHelper<ResolveAdmission>('resolveOvernightAdmission');
    const now = atUtcHour(3);
    const items = auditItems(now);

    // Missing/unusable settings object → no throw, mode OFF.
    expect(resolve(items, now, undefined as unknown as OvernightSettings).mode).toBe(false);
    expect(resolve(items, now, null as unknown as OvernightSettings).mode).toBe(false);
    // Non-boolean switch never coerces to on.
    expect(
      resolve(items, now, { ...ON, downtimeOvernightAuditOnly: 'true' as unknown as boolean }).mode,
    ).toBe(false);
    // Unparseable clock → mode OFF.
    expect(resolve(items, Number.NaN, ON).mode).toBe(false);
    // Unresolvable band bounds → mode OFF.
    expect(resolve(items, now, { ...ON, downtimeOvernightStartHour: Number.NaN }).mode).toBe(false);
    expect(resolve(items, now, { ...ON, downtimeOvernightEndHour: Number.NaN }).mode).toBe(false);
  });
});

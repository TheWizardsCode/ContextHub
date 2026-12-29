/**
 * Tests for the herdr settings system — default browseItemCount and
 * load/merge/clamp behavior.
 *
 * Run: npx vitest run packages/herdr/src/settings.test.ts
 */

import { describe, it, expect } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  defaultSettings,
  loadSettings,
  saveSettings,
  clampBrowseItemCount,
  MIN_BROWSE_ITEM_COUNT,
  MAX_BROWSE_ITEM_COUNT,
  type PluginSettings,
} from './settings.js';
import * as settingsModule from './settings.js';
import {
  clampHydratorClaimGraceMs,
  HYDRATOR_CLAIM_GRACE_MS,
  HYDRATOR_CLAIM_GRACE_FLOOR_MS,
  HYDRATOR_CLAIM_GRACE_MAX_MS,
} from './hydrator.js';
import {
  DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE,
  DEFAULT_DOWNTIME_OFFER_ONLY,
  DEFAULT_DOWNTIME_STALL_SCAN_ENABLED,
  DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
  MIN_DOWNTIME_STALL_THRESHOLD_MS,
  MAX_DOWNTIME_STALL_THRESHOLD_MS,
  clampDowntimeStallThresholdMs,
  clampDowntimeCoordinationEntryStaleMs,
} from './downtime-worker.js';
import {
  DEFAULT_COORDINATION_CHECK_IN_MS,
  DEFAULT_DOWNTIME_COORDINATION_ENTRY_STALE_MS,
  DOWNTIME_COORDINATION_ENTRY_STALE_FLOOR_MS,
  DOWNTIME_COORDINATION_ENTRY_STALE_MAX_MS,
} from './downtime-worker.constants.js';

function tempSettingsPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-settings-test-'));
  return join(dir, 'worklog-plugin.json');
}

describe('defaultSettings', () => {
  it('browseItemCount defaults to 20', () => {
    expect(defaultSettings.browseItemCount).toBe(20);
  });
});

describe('loadSettings', () => {
  it('returns defaults (browseItemCount 20) when no settings file exists', () => {
    const path = tempSettingsPath();
    const settings = loadSettings(path);
    expect(settings.browseItemCount).toBe(20);
    expect(existsSync(path)).toBe(false);
  });

  it('a persisted browseItemCount overrides the default', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, browseItemCount: 30 });
    const settings = loadSettings(path);
    expect(settings.browseItemCount).toBe(30);
  });

  it('clamps an out-of-range persisted browseItemCount into [1, 50]', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, browseItemCount: 999 });
    expect(loadSettings(path).browseItemCount).toBe(MAX_BROWSE_ITEM_COUNT);

    saveSettings(path, { ...defaultSettings, browseItemCount: -5 });
    expect(loadSettings(path).browseItemCount).toBe(MIN_BROWSE_ITEM_COUNT);
  });

  it('falls back to the default browseItemCount when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, browseItemCount: 'many' }), 'utf-8');
    expect(loadSettings(path).browseItemCount).toBe(20);
  });

  it('does not touch the real user config when given a custom path', () => {
    const path = tempSettingsPath();
    const settings = loadSettings(path);
    expect(settings).toBeTruthy();
    rmSync(join(path, '..'), { recursive: true, force: true });
  });
});

describe('clampBrowseItemCount', () => {
  it('keeps in-range values', () => {
    expect(clampBrowseItemCount(20)).toBe(20);
    expect(clampBrowseItemCount(MIN_BROWSE_ITEM_COUNT)).toBe(MIN_BROWSE_ITEM_COUNT);
    expect(clampBrowseItemCount(MAX_BROWSE_ITEM_COUNT)).toBe(MAX_BROWSE_ITEM_COUNT);
  });

  it('clamps below the minimum to 1', () => {
    expect(clampBrowseItemCount(0)).toBe(MIN_BROWSE_ITEM_COUNT);
    expect(clampBrowseItemCount(-10)).toBe(MIN_BROWSE_ITEM_COUNT);
  });

  it('clamps above the maximum to 50', () => {
    expect(clampBrowseItemCount(51)).toBe(MAX_BROWSE_ITEM_COUNT);
  });

  it('rounds fractional values', () => {
    expect(clampBrowseItemCount(20.6)).toBe(21);
    expect(clampBrowseItemCount(20.4)).toBe(20);
  });

  it('returns the default (20) for non-finite input', () => {
    expect(clampBrowseItemCount(NaN)).toBe(20);
    expect(clampBrowseItemCount(Infinity)).toBe(20);
  });
});

describe('downtimeNoCandidateCooldownMs', () => {
  it('defaults to 3_600_000 ms (60 minutes)', () => {
    expect(defaultSettings.downtimeNoCandidateCooldownMs).toBe(3_600_000);
  });

  it('loads a persisted value and clamps below the 60s floor', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, downtimeNoCandidateCooldownMs: 1_000 });
    expect(loadSettings(path).downtimeNoCandidateCooldownMs).toBe(60_000);

    saveSettings(path, { ...defaultSettings, downtimeNoCandidateCooldownMs: 3_600_000 });
    expect(loadSettings(path).downtimeNoCandidateCooldownMs).toBe(3_600_000);
  });

  it('falls back to the default when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeNoCandidateCooldownMs: 'soon' }), 'utf-8');
    expect(loadSettings(path).downtimeNoCandidateCooldownMs).toBe(3_600_000);
  });
});

describe('hydratorClaimGraceMs (parent WL-0MWH56SWX004HSKQ AC5)', () => {
  it('defaults to the single exported constant (120_000 ms)', () => {
    expect(defaultSettings.hydratorClaimGraceMs).toBe(HYDRATOR_CLAIM_GRACE_MS);
    expect(HYDRATOR_CLAIM_GRACE_MS).toBe(120_000);
  });

  it('clamps into the [0, 600_000] range like the neighbouring windows', () => {
    // Below the 0 floor → clamped up to 0 (window disabled — "today's rule").
    expect(clampHydratorClaimGraceMs(-1)).toBe(HYDRATOR_CLAIM_GRACE_MS);
    expect(HYDRATOR_CLAIM_GRACE_FLOOR_MS).toBe(0);
    expect(clampHydratorClaimGraceMs(0)).toBe(0);
    // Above the 10 min ceiling → clamped down.
    expect(HYDRATOR_CLAIM_GRACE_MAX_MS).toBe(600_000);
    expect(clampHydratorClaimGraceMs(3_600_000)).toBe(600_000);
    // In-range preserved.
    expect(clampHydratorClaimGraceMs(90_000)).toBe(90_000);
    // Non-finite → default.
    expect(clampHydratorClaimGraceMs(NaN)).toBe(HYDRATOR_CLAIM_GRACE_MS);
  });

  it('loads a persisted value and falls back to the default for non-numbers', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, hydratorClaimGraceMs: 90_000 });
    expect(loadSettings(path).hydratorClaimGraceMs).toBe(90_000);
    writeFileSync(path, JSON.stringify({ ...defaultSettings, hydratorClaimGraceMs: 'soon' }), 'utf-8');
    expect(loadSettings(path).hydratorClaimGraceMs).toBe(HYDRATOR_CLAIM_GRACE_MS);
  });
});

describe('downtimeMarkerStaleWindowMs (WL-0MU6UL0RJ008IHGT)', () => {
  it('defaults to 86_400_000 ms (24 hours)', () => {
    expect(defaultSettings.downtimeMarkerStaleWindowMs).toBe(24 * 60 * 60 * 1000);
  });

  it('loads a persisted value and clamps into the [1h, 7d] range', () => {
    const path = tempSettingsPath();
    // Below the 1h floor → clamped up.
    saveSettings(path, { ...defaultSettings, downtimeMarkerStaleWindowMs: 30 * 60 * 1000 });
    expect(loadSettings(path).downtimeMarkerStaleWindowMs).toBe(60 * 60 * 1000);
    // Above the 7d ceiling → clamped down.
    saveSettings(path, { ...defaultSettings, downtimeMarkerStaleWindowMs: 8 * 24 * 60 * 60 * 1000 });
    expect(loadSettings(path).downtimeMarkerStaleWindowMs).toBe(7 * 24 * 60 * 60 * 1000);
    // In-range preserved.
    saveSettings(path, { ...defaultSettings, downtimeMarkerStaleWindowMs: 6 * 60 * 60 * 1000 });
    expect(loadSettings(path).downtimeMarkerStaleWindowMs).toBe(6 * 60 * 60 * 1000);
  });

  it('falls back to the default when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeMarkerStaleWindowMs: 'later' }), 'utf-8');
    expect(loadSettings(path).downtimeMarkerStaleWindowMs).toBe(24 * 60 * 60 * 1000);
  });
});

describe('downtimeCoordinationEntryStaleMs (WL-0MWFJTULD005DTQI)', () => {
  it('defaults to 2 × the check-in cadence (10 min), derived — never a hard-coded literal', () => {
    expect(DEFAULT_DOWNTIME_COORDINATION_ENTRY_STALE_MS).toBe(
      2 * DEFAULT_COORDINATION_CHECK_IN_MS,
    );
    expect(defaultSettings.downtimeCoordinationEntryStaleMs).toBe(
      2 * DEFAULT_COORDINATION_CHECK_IN_MS,
    );
  });

  it('clamps the floor to exactly one check-in interval so a cadence-refreshing follower can never be pruned at the floor', () => {
    // The floor IS the check-in cadence: a follower that refreshes every
    // check-in is always younger than or equal to the floor, so the
    // leader's prune (age ≤ window ⇒ keep) can never remove it.
    expect(DOWNTIME_COORDINATION_ENTRY_STALE_FLOOR_MS).toBe(DEFAULT_COORDINATION_CHECK_IN_MS);
    expect(clampDowntimeCoordinationEntryStaleMs(1_000)).toBe(DEFAULT_COORDINATION_CHECK_IN_MS);
    expect(clampDowntimeCoordinationEntryStaleMs(NaN)).toBe(2 * DEFAULT_COORDINATION_CHECK_IN_MS);
  });

  it('loads a persisted value and clamps into the [1 × cadence, 24 h] range', () => {
    const path = tempSettingsPath();
    // Below the floor → clamped up to one check-in interval.
    saveSettings(path, { ...defaultSettings, downtimeCoordinationEntryStaleMs: DEFAULT_COORDINATION_CHECK_IN_MS - 1 });
    expect(loadSettings(path).downtimeCoordinationEntryStaleMs).toBe(DEFAULT_COORDINATION_CHECK_IN_MS);
    // Above the 24 h ceiling → clamped down.
    saveSettings(path, { ...defaultSettings, downtimeCoordinationEntryStaleMs: 48 * 60 * 60 * 1000 });
    expect(loadSettings(path).downtimeCoordinationEntryStaleMs).toBe(24 * 60 * 60 * 1000);
    // In-range preserved.
    saveSettings(path, { ...defaultSettings, downtimeCoordinationEntryStaleMs: 30 * 60 * 1000 });
    expect(loadSettings(path).downtimeCoordinationEntryStaleMs).toBe(30 * 60 * 1000);
  });

  it('falls back to the default when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeCoordinationEntryStaleMs: 'soon' }), 'utf-8');
    expect(loadSettings(path).downtimeCoordinationEntryStaleMs).toBe(2 * DEFAULT_COORDINATION_CHECK_IN_MS);
  });

  it('caps at 24 h (DOWNTIME_COORDINATION_ENTRY_STALE_MAX_MS)', () => {
    expect(DOWNTIME_COORDINATION_ENTRY_STALE_MAX_MS).toBe(24 * 60 * 60 * 1000);
    expect(clampDowntimeCoordinationEntryStaleMs(25 * 60 * 60 * 1000)).toBe(24 * 60 * 60 * 1000);
  });
});

describe('downtimeNonTerminalCooldownMs (WL-0MUKYERLZ006ELL5)', () => {
  it('defaults to 1_800_000 ms (30 minutes)', () => {
    expect(defaultSettings.downtimeNonTerminalCooldownMs).toBe(30 * 60 * 1000);
  });

  it('loads a persisted value and clamps into the [1m, 24h] range', () => {
    const path = tempSettingsPath();
    // Below the 1m floor → clamped up.
    saveSettings(path, { ...defaultSettings, downtimeNonTerminalCooldownMs: 1_000 });
    expect(loadSettings(path).downtimeNonTerminalCooldownMs).toBe(60 * 1000);
    // Above the 24h ceiling → clamped down.
    saveSettings(path, { ...defaultSettings, downtimeNonTerminalCooldownMs: 48 * 60 * 60 * 1000 });
    expect(loadSettings(path).downtimeNonTerminalCooldownMs).toBe(24 * 60 * 60 * 1000);
    // In-range preserved.
    saveSettings(path, { ...defaultSettings, downtimeNonTerminalCooldownMs: 5 * 60 * 1000 });
    expect(loadSettings(path).downtimeNonTerminalCooldownMs).toBe(5 * 60 * 1000);
  });

  it('falls back to the default when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeNonTerminalCooldownMs: 'soon' }), 'utf-8');
    expect(loadSettings(path).downtimeNonTerminalCooldownMs).toBe(30 * 60 * 1000);
  });
});

// ── Retired modeSwitch* keys (WL-0MVF3Q0QQ0001I2P AC3) ─────────────────
//
// The fast/cheap mode-switch worker is retired (parent WL-0MVE1NZ4J000H5NH).
// Settings files written by older herdr versions still carry its three keys;
// they must keep loading (unknown keys ignored, no migration) and must not
// resurface on the parsed object or be re-emitted as defaults.
//
// The absence specs were RED until the key removal landed (WL-0MVF3Q1ZB0038IPA),
// and the removal child (WL-0MVF3Q1ZB0038IPA) flips each expected-failure
// spec to a real assertion now that the keys are gone.

describe('retired modeSwitch* settings keys (WL-0MVF3Q0QQ0001I2P AC3)', () => {
  const RETIRED_KEYS = [
    'modeSwitchEnabled',
    'modeSwitchIdleThresholdMs',
    'modeSwitchPollIntervalMs',
  ] as const;

  function writeRetiredSettingsFile(path: string): void {
    writeFileSync(
      path,
      JSON.stringify({
        browseItemCount: 33,
        modeSwitchEnabled: false,
        modeSwitchIdleThresholdMs: 1_234,
        modeSwitchPollIntervalMs: 4_321,
      }),
      'utf-8',
    );
  }

  it('still loads a settings file that contains the retired keys (no migration needed)', () => {
    const path = tempSettingsPath();
    writeRetiredSettingsFile(path);

    const settings = loadSettings(path);

    // Loading succeeds and live keys keep their persisted values; the retired
    // keys are simply ignored.
    expect(settings.browseItemCount).toBe(33);
  });

  it('does not surface the retired keys on the parsed settings object', () => {
    const path = tempSettingsPath();
    writeRetiredSettingsFile(path);

    const settings = loadSettings(path) as unknown as Record<string, unknown>;
    for (const key of RETIRED_KEYS) {
      expect(settings).not.toHaveProperty(key);
    }
  });

  it('emits no defaults for the retired keys', () => {
    const settings = defaultSettings as unknown as Record<string, unknown>;
    for (const key of RETIRED_KEYS) {
      expect(settings).not.toHaveProperty(key);
    }
  });

  it('does not write the retired keys back to disk on save', () => {
    const path = tempSettingsPath();
    writeRetiredSettingsFile(path);

    saveSettings(path, loadSettings(path));

    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    for (const key of RETIRED_KEYS) {
      expect(persisted).not.toHaveProperty(key);
    }
  });
});

describe('downtimeProxyUrl', () => {
  it('loads a persisted proxy URL', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, downtimeProxyUrl: 'http://example.invalid:8000' });
    expect(loadSettings(path).downtimeProxyUrl).toBe('http://example.invalid:8000');
  });

  it('defaults downtimeProxyUrl when absent', () => {
    const path = tempSettingsPath();
    expect(loadSettings(path).downtimeProxyUrl).toBe('http://192.168.0.199:8000');
  });
});

// ---------------------------------------------------------------------------
// maxSyncStalenessMs (WL-0MTBWK01P000QO90)
// ---------------------------------------------------------------------------

describe('maxSyncStalenessMs', () => {
  it('defaults to 60000 (60 seconds)', () => {
    expect(defaultSettings.maxSyncStalenessMs).toBe(60_000);
  });

  it('loads a persisted value', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, maxSyncStalenessMs: 120_000 });
    expect(loadSettings(path).maxSyncStalenessMs).toBe(120_000);
  });

  it('clamps values below the 1000ms floor up to 1000', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, maxSyncStalenessMs: 500 });
    expect(loadSettings(path).maxSyncStalenessMs).toBe(1_000);

    saveSettings(path, { ...defaultSettings, maxSyncStalenessMs: 0 });
    expect(loadSettings(path).maxSyncStalenessMs).toBe(1_000);

    saveSettings(path, { ...defaultSettings, maxSyncStalenessMs: -5000 });
    expect(loadSettings(path).maxSyncStalenessMs).toBe(1_000);
  });

  it('clamps values above the maximum to 300000 (5 minutes)', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, maxSyncStalenessMs: 600_000 });
    expect(loadSettings(path).maxSyncStalenessMs).toBe(300_000);
  });

  it('falls back to the default (60000) when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, maxSyncStalenessMs: 'fast' }), 'utf-8');
    expect(loadSettings(path).maxSyncStalenessMs).toBe(60_000);
  });

  it('falls back to the default when the persisted value is NaN or Infinity', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, maxSyncStalenessMs: NaN }), 'utf-8');
    expect(loadSettings(path).maxSyncStalenessMs).toBe(60_000);

    writeFileSync(path, JSON.stringify({ ...defaultSettings, maxSyncStalenessMs: Infinity }), 'utf-8');
    expect(loadSettings(path).maxSyncStalenessMs).toBe(60_000);
  });

  it('rounds fractional values', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, maxSyncStalenessMs: 1234.7 });
    expect(loadSettings(path).maxSyncStalenessMs).toBe(1235);
  });
});

// ---------------------------------------------------------------------------
// Removed downtime pane limit (WL-0MU2EP6JL006A1U3)
//
// `downtimeMaxRunningPanes` and its legacy alias
// `downtimeMaxConcurrentDispatches` (both introduced by WL-0MTYZXSLN008HZOW)
// are gone: the downtime dispatcher imposes NO client-side limit on the number
// of live panes — dispatched panes stay open until an operator closes them, so
// a pane count can never be the limiter. The local LLM idle check is the sole
// concurrency authority. Old config files must still load cleanly, and the
// removed keys must have no effect.
// ---------------------------------------------------------------------------

describe('removed downtime pane limit (WL-0MU2EP6JL006A1U3)', () => {
  it('is absent from the default settings', () => {
    expect('downtimeMaxRunningPanes' in defaultSettings).toBe(false);
    expect('downtimeMaxConcurrentDispatches' in defaultSettings).toBe(false);
  });

  it('loads cleanly and ignores a persisted downtimeMaxRunningPanes key', () => {
    const path = tempSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({ ...defaultSettings, downtimeMaxRunningPanes: 2 }),
      'utf-8',
    );
    const loaded = loadSettings(path);
    expect('downtimeMaxRunningPanes' in loaded).toBe(false);
    // The rest of the settings are unaffected — the key is merely ignored.
    expect(loaded.downtimeIdleThresholdMs).toBe(defaultSettings.downtimeIdleThresholdMs);
    expect(loaded.downtimeRequiredFreeSlots).toBe(defaultSettings.downtimeRequiredFreeSlots);
  });

  it('loads cleanly and ignores the legacy downtimeMaxConcurrentDispatches key', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ downtimeMaxConcurrentDispatches: 3 }), 'utf-8');
    const loaded = loadSettings(path);
    expect('downtimeMaxConcurrentDispatches' in loaded).toBe(false);
    expect(loaded.downtimeEnabled).toBe(defaultSettings.downtimeEnabled);
    expect(loaded.downtimeIdleThresholdMs).toBe(defaultSettings.downtimeIdleThresholdMs);
  });
});

describe('paneClose settings (WL-0MUJL1NAH0042GOS)', () => {
  it('defaults to enabled with idle-based close disabled (threshold 0)', () => {
    expect(defaultSettings.paneCloseEnabled).toBe(true);
    expect(defaultSettings.paneCloseIdleThresholdMinutes).toBe(0);
    const path = tempSettingsPath();
    const settings = loadSettings(path);
    expect(settings.paneCloseEnabled).toBe(true);
    expect(settings.paneCloseIdleThresholdMinutes).toBe(0);
  });

  it('accepts a persisted enabled=false', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, paneCloseEnabled: false });
    expect(loadSettings(path).paneCloseEnabled).toBe(false);
  });

  it('accepts a persisted threshold and clamps into [0, 1440] minutes', () => {
    const path = tempSettingsPath();
    // 0 means "never close on idle" and is a valid value (not clamped up to 1).
    saveSettings(path, { ...defaultSettings, paneCloseIdleThresholdMinutes: 0 });
    expect(loadSettings(path).paneCloseIdleThresholdMinutes).toBe(0);

    saveSettings(path, { ...defaultSettings, paneCloseIdleThresholdMinutes: -5 });
    expect(loadSettings(path).paneCloseIdleThresholdMinutes).toBe(0);

    saveSettings(path, { ...defaultSettings, paneCloseIdleThresholdMinutes: 5000 });
    expect(loadSettings(path).paneCloseIdleThresholdMinutes).toBe(1440);

    saveSettings(path, { ...defaultSettings, paneCloseIdleThresholdMinutes: 45 });
    expect(loadSettings(path).paneCloseIdleThresholdMinutes).toBe(45);
  });

  it('falls back to the default when the persisted threshold is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, paneCloseIdleThresholdMinutes: 'later' }), 'utf-8');
    expect(loadSettings(path).paneCloseIdleThresholdMinutes).toBe(0);
  });

  it('defaults the grace period to 5 minutes and clamps into [1, 1440]', () => {
    expect(defaultSettings.paneCloseGracePeriodMinutes).toBe(5);
    const path = tempSettingsPath();
    expect(loadSettings(path).paneCloseGracePeriodMinutes).toBe(5);

    saveSettings(path, { ...defaultSettings, paneCloseGracePeriodMinutes: 0 });
    expect(loadSettings(path).paneCloseGracePeriodMinutes).toBe(1);

    saveSettings(path, { ...defaultSettings, paneCloseGracePeriodMinutes: 5000 });
    expect(loadSettings(path).paneCloseGracePeriodMinutes).toBe(1440);

    saveSettings(path, { ...defaultSettings, paneCloseGracePeriodMinutes: 10 });
    expect(loadSettings(path).paneCloseGracePeriodMinutes).toBe(10);
  });

  it('falls back to the grace-period default when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, paneCloseGracePeriodMinutes: 'soon' }), 'utf-8');
    expect(loadSettings(path).paneCloseGracePeriodMinutes).toBe(5);
  });
});

// ── downtimeMaxAttempts (WL-0MUKYEXMK0033MFK) ─────────────────────────

describe('downtimeMaxAttempts setting (WL-0MUKYEXMK0033MFK)', () => {
  it('defaults to 3', () => {
    expect(defaultSettings.downtimeMaxAttempts).toBe(3);
  });

  it('a persisted value overrides the default', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, downtimeMaxAttempts: 7 });
    expect(loadSettings(path).downtimeMaxAttempts).toBe(7);
  });

  it('clamps an out-of-range persisted value into [1, 10]', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, downtimeMaxAttempts: 999 });
    expect(loadSettings(path).downtimeMaxAttempts).toBe(10);

    saveSettings(path, { ...defaultSettings, downtimeMaxAttempts: 0 });
    expect(loadSettings(path).downtimeMaxAttempts).toBe(1);
  });

  it('falls back to the default when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeMaxAttempts: 'lots' }), 'utf-8');
    expect(loadSettings(path).downtimeMaxAttempts).toBe(3);
  });
});

// ── downtimeStallScanEnabled / downtimeStallThresholdMs (WL-0MUYMBK6H005PY16) ──

describe('downtimeStallScanEnabled / downtimeStallThresholdMs (WL-0MUYMBK6H005PY16)', () => {
  it('defaults the scan on and the threshold to 5 minutes (300000 ms)', () => {
    expect(DEFAULT_DOWNTIME_STALL_SCAN_ENABLED).toBe(true);
    expect(DEFAULT_DOWNTIME_STALL_THRESHOLD_MS).toBe(300_000);
    expect(defaultSettings.downtimeStallScanEnabled).toBe(true);
    expect(defaultSettings.downtimeStallThresholdMs).toBe(300_000);
  });

  it('loads an existing config file without the keys with the defaults', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ autoRefresh: false }), 'utf-8');
    const loaded = loadSettings(path);
    expect(loaded.downtimeStallScanEnabled).toBe(true);
    expect(loaded.downtimeStallThresholdMs).toBe(300_000);
  });

  it('round-trips both fields through save/load', () => {
    const path = tempSettingsPath();
    saveSettings(path, {
      ...defaultSettings,
      downtimeStallScanEnabled: false,
      downtimeStallThresholdMs: 120_000,
    });
    const loaded = loadSettings(path);
    expect(loaded.downtimeStallScanEnabled).toBe(false);
    expect(loaded.downtimeStallThresholdMs).toBe(120_000);
  });

  it('clamps a persisted threshold into [60s, 60min]', () => {
    const path = tempSettingsPath();
    // Below the 60s floor → clamped up.
    saveSettings(path, { ...defaultSettings, downtimeStallThresholdMs: 1_000 });
    expect(loadSettings(path).downtimeStallThresholdMs).toBe(MIN_DOWNTIME_STALL_THRESHOLD_MS);
    // Above the 60min ceiling → clamped down.
    saveSettings(path, { ...defaultSettings, downtimeStallThresholdMs: 120 * 60 * 1000 });
    expect(loadSettings(path).downtimeStallThresholdMs).toBe(MAX_DOWNTIME_STALL_THRESHOLD_MS);
    // In-range preserved.
    saveSettings(path, { ...defaultSettings, downtimeStallThresholdMs: 600_000 });
    expect(loadSettings(path).downtimeStallThresholdMs).toBe(600_000);
  });

  it('falls back to the threshold default when the persisted value is not a number', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeStallThresholdMs: 'soon' }), 'utf-8');
    expect(loadSettings(path).downtimeStallThresholdMs).toBe(DEFAULT_DOWNTIME_STALL_THRESHOLD_MS);
  });

  it('falls back to the scan default when the persisted flag is not a boolean', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeStallScanEnabled: 'yes' }), 'utf-8');
    expect(loadSettings(path).downtimeStallScanEnabled).toBe(true);
  });

  it('clampDowntimeStallThresholdMs clamps bounds and rejects invalid input', () => {
    expect(clampDowntimeStallThresholdMs(DEFAULT_DOWNTIME_STALL_THRESHOLD_MS)).toBe(300_000);
    expect(clampDowntimeStallThresholdMs(1_000)).toBe(MIN_DOWNTIME_STALL_THRESHOLD_MS);
    expect(clampDowntimeStallThresholdMs(120 * 60 * 1000)).toBe(MAX_DOWNTIME_STALL_THRESHOLD_MS);
    expect(clampDowntimeStallThresholdMs(600_000)).toBe(600_000);
    expect(clampDowntimeStallThresholdMs(-1)).toBe(DEFAULT_DOWNTIME_STALL_THRESHOLD_MS);
    expect(clampDowntimeStallThresholdMs(Number.NaN)).toBe(DEFAULT_DOWNTIME_STALL_THRESHOLD_MS);
    expect(clampDowntimeStallThresholdMs(Infinity)).toBe(DEFAULT_DOWNTIME_STALL_THRESHOLD_MS);
  });

  it('rounds a fractional persisted threshold', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, downtimeStallThresholdMs: 120_000.7 });
    expect(loadSettings(path).downtimeStallThresholdMs).toBe(120_001);
  });
});

describe('downtimeLocalPreferenceExplicit — derived explicitness (WL-0MVNUIW77000VYAX AC3)', () => {
  it('defaults to false and never surfaces a persisted value', () => {
    expect(defaultSettings.downtimeLocalPreferenceExplicit).toBe(false);
    const path = tempSettingsPath();
    // Even a file that hand-writes the derived field is not trusted: it is
    // recomputed from the presence of a valid downtimeLocalPreference.
    writeFileSync(path, JSON.stringify({ downtimeLocalPreferenceExplicit: true }), 'utf-8');
    expect(loadSettings(path).downtimeLocalPreferenceExplicit).toBe(false);
  });

  it('is false for a missing file and for an absent key', () => {
    expect(loadSettings(tempSettingsPath()).downtimeLocalPreferenceExplicit).toBe(false);

    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({}), 'utf-8');
    expect(loadSettings(path).downtimeLocalPreferenceExplicit).toBe(false);
  });

  it('is true only when the file persists a valid two-value preference', () => {
    for (const value of ['local-preferred', 'remote-ok'] as const) {
      const path = tempSettingsPath();
      writeFileSync(path, JSON.stringify({ downtimeLocalPreference: value }), 'utf-8');
      const settings = loadSettings(path);
      expect(settings.downtimeLocalPreference).toBe(value);
      expect(settings.downtimeLocalPreferenceExplicit).toBe(true);
    }
  });

  it('is false for out-of-alphabet values (they clamp to the default, not explicit)', () => {
    for (const value of ['auto', '', 42, null, true]) {
      const path = tempSettingsPath();
      writeFileSync(path, JSON.stringify({ downtimeLocalPreference: value }), 'utf-8');
      const settings = loadSettings(path);
      expect(settings.downtimeLocalPreference).toBe('local-preferred');
      expect(settings.downtimeLocalPreferenceExplicit).toBe(false);
    }
  });

  it('saveSettings strips the derived field so it can never become persisted state', () => {
    const path = tempSettingsPath();

    // An explicit operator setting is persisted as the plain two-value knob;
    // the derived field is not written, and re-reading re-derives `true` from
    // the presence of that knob alone.
    saveSettings(path, {
      ...defaultSettings,
      downtimeLocalPreference: 'local-preferred',
      downtimeLocalPreferenceExplicit: true,
    });
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    expect(raw.downtimeLocalPreference).toBe('local-preferred');
    expect('downtimeLocalPreferenceExplicit' in raw).toBe(false);
    expect(loadSettings(path).downtimeLocalPreferenceExplicit).toBe(true);

    // A deployment that was NOT explicit keeps the key absent when saved, so
    // saving settings never silently disables the priority rule.
    saveSettings(path, { ...defaultSettings });
    const reread = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    expect('downtimeLocalPreference' in reread).toBe(false);
    expect('downtimeLocalPreferenceExplicit' in reread).toBe(false);
    expect(loadSettings(path).downtimeLocalPreference).toBe('local-preferred');
    expect(loadSettings(path).downtimeLocalPreferenceExplicit).toBe(false);

    // Re-reading is stable: loading and re-saving preserves the signal.
    expect(loadSettings(path).downtimeLocalPreferenceExplicit).toBe(false);
  });

  it('AC3: a persisted local-only is not explicit, clamps to the default and is dropped on save', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ downtimeLocalPreference: 'local-only' }), 'utf-8');

    const loaded = loadSettings(path);
    expect(loaded.downtimeLocalPreference).toBe('local-preferred');
    expect(loaded.downtimeLocalPreferenceExplicit).toBe(false);

    // A save round-trip leaves the key absent: nothing is persisted for a
    // non-explicit deployment, so the retired value cannot linger.
    saveSettings(path, loaded);
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    expect('downtimeLocalPreference' in raw).toBe(false);
    expect(loadSettings(path).downtimeLocalPreference).toBe('local-preferred');
  });
});

// ── downtimeLeafAuditImmediate — opt-in race-accepting leaf audit
//    (WL-0MVV1F1P1005PO5M, parent WL-0MSORQ8Y4004YT63 AC5) ─────────────

describe('downtimeLeafAuditImmediate (WL-0MVV1F1P1005PO5M)', () => {
  it('defaults OFF — the fail-closed policy is preserved', () => {
    expect(DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE).toBe(false);
    expect(defaultSettings.downtimeLeafAuditImmediate).toBe(false);
  });

  it('loads an existing settings file without the key as OFF', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ autoRefresh: false }), 'utf-8');
    expect(loadSettings(path).downtimeLeafAuditImmediate).toBe(false);
  });

  it('round-trips an explicit ON through save/load', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, downtimeLeafAuditImmediate: true });
    expect(loadSettings(path).downtimeLeafAuditImmediate).toBe(true);

    saveSettings(path, { ...defaultSettings, downtimeLeafAuditImmediate: false });
    expect(loadSettings(path).downtimeLeafAuditImmediate).toBe(false);
  });

  it.each<[string, unknown]>([
    ['a string "true"', 'true'],
    ['a number', 1],
    ['null', null],
    ['an object', { on: true }],
  ])('falls back to OFF when the persisted value is %s', (_name, value) => {
    const path = tempSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({ ...defaultSettings, downtimeLeafAuditImmediate: value }),
      'utf-8',
    );
    expect(loadSettings(path).downtimeLeafAuditImmediate).toBe(false);
  });

  it('does not fall back to ON for a legacy negative word', () => {
    const path = tempSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({ ...defaultSettings, downtimeLeafAuditImmediate: 'yes' }),
      'utf-8',
    );
    expect(loadSettings(path).downtimeLeafAuditImmediate).toBe(false);
  });
});

// ── downtimeOfferOnly — offer-only mode when dispatch is disabled
//    (WL-0MWDDHOK6009GJCC AC1) ───────────────────────────────────────────
//
// The setting lets a dispatch-disabled instance keep checking in and offering
// its root to the fleet leader without ever polling/claiming/spawning. It
// must default OFF (dispatch-disabled ⇒ no check-in, no offer — unchanged)
// and behave like every other boolean downtime knob on load: absent/
// malformed → false, re-read live each tick.

describe('downtimeOfferOnly (WL-0MWDDHOK6009GJCC)', () => {
  it('defaults OFF — a disabled instance stays silent by default', () => {
    expect(DEFAULT_DOWNTIME_OFFER_ONLY).toBe(false);
    expect(defaultSettings.downtimeOfferOnly).toBe(false);
  });

  it('loads an existing settings file without the key as OFF', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ autoRefresh: false }), 'utf-8');
    expect(loadSettings(path).downtimeOfferOnly).toBe(false);
  });

  it('round-trips an explicit ON through save/load', () => {
    const path = tempSettingsPath();
    saveSettings(path, { ...defaultSettings, downtimeOfferOnly: true });
    expect(loadSettings(path).downtimeOfferOnly).toBe(true);

    saveSettings(path, { ...defaultSettings, downtimeOfferOnly: false });
    expect(loadSettings(path).downtimeOfferOnly).toBe(false);
  });

  it.each<[string, unknown]>([
    ['a string "true"', 'true'],
    ['a number', 1],
    ['null', null],
    ['an object', { on: true }],
  ])('falls back to OFF when the persisted value is %s', (_name, value) => {
    const path = tempSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({ ...defaultSettings, downtimeOfferOnly: value }),
      'utf-8',
    );
    expect(loadSettings(path).downtimeOfferOnly).toBe(false);
  });
});

// ── downtimeWorklogRoots — additive registered-root registry
//    (test-first WL-0MW4ZNYSV002LJDZ, parent WL-0MVR8GDJ3008WY3Y AC6/AC9) ──
//
// The leader's candidate universe today is `offerList ∪ ownBacklog(cwd)`.
// `downtimeWorklogRoots` registers EXTRA worklog roots the leader may sweep;
// the setting is strictly additive: absent / empty / wholly unresolvable
// registries must leave the candidate universe byte-for-byte unchanged.
//
// RED WITNESS. Neither the setting nor its validation exists yet, so every
// target spec is committed with `it(...)` — the suite stays GREEN while
// the assertions are RED (the repo's documented TDD pattern, see
// `packages/herdr/src/index.test.ts`, test-first WL-0MVF3PYO3000EVJ3).
// Implementation child WL-0MW4ZOIJE001ROA4 flips each `it.fails` to `it`.
//
// Frozen contract:
//  1. `defaultSettings.downtimeWorklogRoots` is `[]` and every loaded
//     registry array is a FRESH array (never aliased to the defaults).
//  2. Load accepts ONLY entries that resolve (realpath) to a directory whose
//     `.worklog/worklog.db` exists; everything else is dropped per entry.
//     Roots are stored realpath-NORMALISED (parent assumption A1: a symlinked
//     root must never dispatch into an unexpected workspace).
//  3. Only absolute paths are accepted — a relative entry is unresolvable.
//  4. `saveSettings` round-trips the array unchanged (it is a real setting,
//     not a derived field) and persists an explicit empty registry as `[]`.
//  5. `resolveDowntimeWorklogRoots` is the load-time validation seam.

/** The load-time validation seam I1 must add (namespace cast: no export yet). */
const futureSettings = settingsModule as unknown as {
  resolveDowntimeWorklogRoots?: (values: readonly string[]) => string[];
};

/** Settings carrying the (future) registry key. */
function withRegistry(...roots: unknown[]): PluginSettings {
  return { ...defaultSettings, downtimeWorklogRoots: roots } as unknown as PluginSettings;
}

/** Read the (future) registry off a settings object. */
function registryOf(settings: unknown): string[] {
  return (settings as { downtimeWorklogRoots?: string[] }).downtimeWorklogRoots as string[];
}

/** A real directory holding `<root>/.worklog/worklog.db` (a valid worklog root). */
function validWorklogRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-wl-root-')));
  mkdirSync(join(root, '.worklog'), { recursive: true });
  writeFileSync(join(root, '.worklog', 'worklog.db'), '');
  return root;
}

/** A real directory with NO `.worklog/worklog.db` (an invalid worklog root). */
function invalidWorklogRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'herdr-wl-bare-')));
}

function writeSettingsFile(registry: unknown): string {
  const path = tempSettingsPath();
  writeFileSync(path, JSON.stringify({ downtimeWorklogRoots: registry }), 'utf-8');
  return path;
}

describe('downtimeWorklogRoots — fail-safe default (parent AC6)', () => {
  it('defaults to [] so the candidate universe stays offers + own backlog', () => {
    expect(registryOf(defaultSettings)).toEqual([]);
  });

  it('loads an absent registry as []', () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ autoRefresh: true }), 'utf-8');
    expect(registryOf(loadSettings(path))).toEqual([]);
  });

  it('loads an explicit empty registry as []', () => {
    expect(registryOf(loadSettings(writeSettingsFile([])))).toEqual([]);
  });

  it('loads every non-array registry value as [] (never throws)', () => {
    for (const value of ['/repo/a', 42, true, null, { 0: '/repo/a' }]) {
      expect(registryOf(loadSettings(writeSettingsFile(value)))).toEqual([]);
    }
  });

  it('loads a settings file with no registry key at all as []', () => {
    const path = tempSettingsPath();
    writeFileSync(path, '{}', 'utf-8');
    expect(registryOf(loadSettings(path))).toEqual([]);
  });

  it('never aliases a loaded registry to defaultSettings', () => {
    // A shared default array would let one caller's push leak into every
    // later load (the fail-safe would silently stop being empty).
    const first = loadSettings(tempSettingsPath());
    registryOf(first).push('/repo/leaked');
    expect(registryOf(defaultSettings)).toEqual([]);
    expect(registryOf(loadSettings(tempSettingsPath()))).toEqual([]);
  });
});

describe('downtimeWorklogRoots — load-time validation (assumption A1)', () => {
  it('accepts a root whose <root>/.worklog/worklog.db exists', () => {
    const root = validWorklogRoot();
    expect(registryOf(loadSettings(writeSettingsFile([root])))).toEqual([root]);
  });

  it('realpath-normalises a symlinked root to its target', () => {
    const target = validWorklogRoot();
    const link = join(realpathSync(mkdtempSync(join(tmpdir(), 'herdr-wl-link-'))), 'root-link');
    symlinkSync(target, link, 'dir');

    expect(registryOf(loadSettings(writeSettingsFile([link])))).toEqual([target]);
  });

  it('drops a root with no .worklog/worklog.db', () => {
    expect(registryOf(loadSettings(writeSettingsFile([invalidWorklogRoot()])))).toEqual([]);
  });

  it('drops a nonexistent path', () => {
    const missing = join(tmpdir(), 'herdr-wl-does-not-exist-9f3c1a');
    expect(registryOf(loadSettings(writeSettingsFile([missing])))).toEqual([]);
  });

  it('drops an unresolvable (dangling) symlink', () => {
    const dangling = join(
      realpathSync(mkdtempSync(join(tmpdir(), 'herdr-wl-dangling-'))),
      'gone',
    );
    symlinkSync(join(tmpdir(), 'herdr-wl-absent-target-8b2d4e'), dangling, 'dir');
    expect(registryOf(loadSettings(writeSettingsFile([dangling])))).toEqual([]);
  });

  it('drops a relative path (only absolute roots are resolvable)', () => {
    expect(registryOf(loadSettings(writeSettingsFile(['relative/root'])))).toEqual([]);
  });

  it('drops non-string entries carried in the file', () => {
    const root = validWorklogRoot();
    expect(
      registryOf(loadSettings(writeSettingsFile([1, null, {}, '', root]))),
    ).toEqual([root]);
  });

  it('drops invalid entries and keeps the valid ones (per-root fail-open)', () => {
    const rootA = validWorklogRoot();
    const bare = invalidWorklogRoot();
    const rootB = validWorklogRoot();
    expect(
      registryOf(loadSettings(writeSettingsFile([rootA, bare, '/nope/missing', rootB]))),
    ).toEqual([rootA, rootB]);
  });

  it('collapses duplicate roots (same realpath) to one entry', () => {
    const root = validWorklogRoot();
    const link = join(realpathSync(mkdtempSync(join(tmpdir(), 'herdr-wl-dup-'))), 'dup-link');
    symlinkSync(root, link, 'dir');
    expect(registryOf(loadSettings(writeSettingsFile([root, link])))).toEqual([root]);
  });

  it('resolveDowntimeWorklogRoots is the validation seam and fails safe on []', () => {
    const resolve = futureSettings.resolveDowntimeWorklogRoots;
    expect(typeof resolve).toBe('function');
    expect(resolve!([])).toEqual([]);
    expect(resolve!(['/definitely/not/a/worklog/root'])).toEqual([]);
  });
});

describe('downtimeWorklogRoots — saveSettings round-trip (no derived-field stripping)', () => {
  // GREEN today and a real regression guard: `saveSettings` spreads the typed
  // settings object minus the ONE derived key (`downtimeLocalPreferenceExplicit`),
  // so the registry is already persisted verbatim. The implementation must not
  // start stripping it (it is a real setting, not a derived field).
  it('persists the registry unchanged in the settings file', () => {
    const rootA = validWorklogRoot();
    const rootB = validWorklogRoot();
    const path = tempSettingsPath();
    saveSettings(path, withRegistry(rootA, rootB));

    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as {
      downtimeWorklogRoots?: string[];
    };
    expect(persisted.downtimeWorklogRoots).toEqual([rootA, rootB]);
  });

  it('save → load returns the same roots in the same order', () => {
    const rootA = validWorklogRoot();
    const rootB = validWorklogRoot();
    const path = tempSettingsPath();
    saveSettings(path, withRegistry(rootA, rootB));

    expect(registryOf(loadSettings(path))).toEqual([rootA, rootB]);
  });

  it('persists an empty registry as an explicit [] (never stripped)', () => {
    const path = tempSettingsPath();
    saveSettings(path, withRegistry());

    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as {
      downtimeWorklogRoots?: unknown;
    };
    expect(persisted.downtimeWorklogRoots).toEqual([]);
  });

  it('a save/load round-trip leaves the other settings untouched', () => {
    const root = validWorklogRoot();
    const path = tempSettingsPath();
    saveSettings(path, { ...withRegistry(root), autoRefresh: false, browseItemCount: 7 });

    const loaded = loadSettings(path);
    expect(registryOf(loaded)).toEqual([root]);
    expect(loaded.autoRefresh).toBe(false);
    expect(loaded.browseItemCount).toBe(7);
  });
});

describe('downtimeRegistrationReconcileMinutes (WL-0MXH1A2BP002OBCX)', () => {
  it('defaults to 10 minutes', () => {
    expect(defaultSettings.downtimeRegistrationReconcileMinutes).toBe(10);
  });

  it('clamps to [0, 1440] and falls back to the default for non-finite input', () => {
    expect(settingsModule.clampDowntimeRegistrationReconcileMinutes(-5)).toBe(0);
    expect(settingsModule.clampDowntimeRegistrationReconcileMinutes(0)).toBe(0);
    expect(settingsModule.clampDowntimeRegistrationReconcileMinutes(15.4)).toBe(15);
    expect(settingsModule.clampDowntimeRegistrationReconcileMinutes(5000)).toBe(1440);
    expect(settingsModule.clampDowntimeRegistrationReconcileMinutes(Number.NaN)).toBe(10);
  });

  it('loads a persisted value and falls back to the default when missing or invalid', () => {
    const path = tempSettingsPath();
    try {
      saveSettings(path, { ...defaultSettings, downtimeRegistrationReconcileMinutes: 25 });
      expect(loadSettings(path).downtimeRegistrationReconcileMinutes).toBe(25);
      writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeRegistrationReconcileMinutes: 'ten' }), 'utf-8');
      expect(loadSettings(path).downtimeRegistrationReconcileMinutes).toBe(10);
      writeFileSync(path, JSON.stringify({ ...defaultSettings, downtimeRegistrationReconcileMinutes: -1 }), 'utf-8');
      expect(loadSettings(path).downtimeRegistrationReconcileMinutes).toBe(0);
    } finally {
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  });
});

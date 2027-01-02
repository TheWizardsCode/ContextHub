/**
 * tests/herdr/settings.test.ts — Tests for settings config persistence
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  type PluginSettings,
  defaultSettings,
  loadSettings,
  saveSettings,
  clampBrowseItemCount,
} from '../../packages/herdr/src/settings.js';
import { unlinkSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';

// ── Tests ─────────────────────────────────────────────────────────────

describe('defaultSettings', () => {
  it('has autoRefresh enabled by default', () => {
    expect(defaultSettings.autoRefresh).toBe(true);
  });

  it('has 30s refresh interval', () => {
    expect(defaultSettings.refreshIntervalMs).toBe(30000);
  });

  it('has icons enabled by default', () => {
    expect(defaultSettings.showIcons).toBe(true);
  });

  it('has default browseItemCount of 20', () => {
    // Default raised 10 → 20 in WL-0MSHUDQXR009T29L (see packages/herdr/src/settings.ts)
    expect(defaultSettings.browseItemCount).toBe(20);
  });

  it('clamps browseItemCount to the [1, 50] range at load time', () => {
    expect(clampBrowseItemCount(0)).toBe(1);
    expect(clampBrowseItemCount(-5)).toBe(1);
    expect(clampBrowseItemCount(99)).toBe(50);
    expect(clampBrowseItemCount(25)).toBe(25);
    // Non-finite input falls back to the default (20, not 10)
    expect(clampBrowseItemCount(NaN)).toBe(20);
    expect(clampBrowseItemCount(2.7)).toBe(3);
  });

  it('has showHelpText enabled by default', () => {
    expect(defaultSettings.showHelpText).toBe(true);
  });

  it('has syncIntervalMs set to 60000 (60s) by default', () => {
    expect(defaultSettings.syncIntervalMs).toBe(60000);
  });

  it('has syncIntervalMs enabled by default', () => {
    expect(defaultSettings.syncIntervalMs).toBeGreaterThan(0);
  });

  it('has downtimeEnabled enabled by default', () => {
    expect(defaultSettings.downtimeEnabled).toBe(true);
  });

  it('has a 60s idle threshold by default', () => {
    // Re-timed 75 → 60 s in WL-0MX5MQO9V008D6UH (top of the measured
    // 45–60 s knee; see the constant's comment for the hazard table).
    expect(defaultSettings.downtimeIdleThresholdMs).toBe(60000);
  });

  it('has downtimeRequiredFreeSlots 2 (spare-capacity ceiling) by default', () => {
    // The default is a CEILING, resolved against the live pool as
    // `min(configured, N-1)` (parent WL-0MT32F90V008UAD2, WL-0MX4TH1IZ002M5DU):
    // 2-of-4 at the shipped four-slot pool (the ceiling binding below N−1=3),
    // 1-of-2 at N=2, 2-of-3 at N=3. One slot stays reserved for the operator
    // either way.
    expect(defaultSettings.downtimeRequiredFreeSlots).toBe(2);
  });

  it('has a 10s poll interval by default', () => {
    expect(defaultSettings.downtimePollIntervalMs).toBe(10000);
  });

  it('has the llama-proxy URL and plan model by default', () => {
    expect(defaultSettings.downtimeProxyUrl).toBe('http://192.168.0.199:8000');
    expect(defaultSettings.downtimeModel).toBe('plan');
  });

  it('defaults downtimeLocalPreference to local-preferred (WL-0MXNWTM1O000V03P)', () => {
    // Dispatched downtime panes stay on the local model while they fit and
    // defer (a retryable 429) when the local slot is contended; `remote-ok` is
    // the explicit per-deployment opt-out. This supersedes the `remote-ok`
    // default of WL-0MVNUHWH500196K1.
    expect(defaultSettings.downtimeLocalPreference).toBe('local-preferred');
  });
});

describe('loadSettings', () => {
  let tmpDir: string;
  let settingsPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'herdr-settings-'));
    settingsPath = join(tmpDir, 'test-settings.json');
  });

  afterEach(() => {
    try {
      if (existsSync(settingsPath)) unlinkSync(settingsPath);
      if (existsSync(tmpDir)) {
        unlinkSync(tmpDir); // May fail on non-empty dir
        try { unlinkSync(tmpDir); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  });

  it('returns default settings when file does not exist', () => {
    const settings = loadSettings(settingsPath);
    expect(settings.autoRefresh).toBe(true);
    expect(settings.refreshIntervalMs).toBe(30000);
    expect(settings.syncIntervalMs).toBe(60000);
    // An unconfigured deployment dispatches with the `local-preferred` default
    // (WL-0MXNWTM1O000V03P).
    expect(settings.downtimeLocalPreference).toBe('local-preferred');
  });

  it('clamps browseItemCount when loading out-of-range persisted value', () => {
    writeFileSync(settingsPath, JSON.stringify({
      browseItemCount: 999,
    }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.browseItemCount).toBe(50);
  });

  it('clamps downtime settings when loading out-of-range persisted values', () => {
    writeFileSync(settingsPath, JSON.stringify({
      downtimePollIntervalMs: 5000,          // below the 10s floor
      downtimeIdleThresholdMs: -1,           // negative → default
      downtimeRequiredFreeSlots: -2,         // negative → default ceiling 2 (spare-capacity)
      downtimeModel: '',                     // empty → default
    }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.downtimePollIntervalMs).toBe(10000);
    expect(settings.downtimeIdleThresholdMs).toBe(60000);
    expect(settings.downtimeRequiredFreeSlots).toBe(2);
    expect(settings.downtimeModel).toBe('plan');
  });

  it('lets an explicit downtimeIdleThresholdMs override the new default', () => {
    // An operator's persisted 45 s must still win over the 60 s default.
    writeFileSync(settingsPath, JSON.stringify({
      downtimeIdleThresholdMs: 45000,
    }), 'utf-8');
    expect(loadSettings(settingsPath).downtimeIdleThresholdMs).toBe(45000);
  });

  it('accepts both local-preference values and clamps anything else to the default', () => {
    for (const value of ['local-preferred', 'remote-ok']) {
      writeFileSync(settingsPath, JSON.stringify({ downtimeLocalPreference: value }), 'utf-8');
      expect(loadSettings(settingsPath).downtimeLocalPreference).toBe(value);
    }
    // Absent keys and out-of-alphabet values resolve to the current default
    // (WL-0MXNWTM1O000V03P).
    writeFileSync(settingsPath, JSON.stringify({}), 'utf-8');
    expect(loadSettings(settingsPath).downtimeLocalPreference).toBe('local-preferred');
    writeFileSync(settingsPath, JSON.stringify({ downtimeLocalPreference: 'auto' }), 'utf-8');
    expect(loadSettings(settingsPath).downtimeLocalPreference).toBe('local-preferred');
    writeFileSync(settingsPath, JSON.stringify({ downtimeLocalPreference: 42 }), 'utf-8');
    expect(loadSettings(settingsPath).downtimeLocalPreference).toBe('local-preferred');
  });

  it('AC3: a persisted local-only is rejected (clamped to the default), not treated as an alias', () => {
    writeFileSync(settingsPath, JSON.stringify({ downtimeLocalPreference: 'local-only' }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.downtimeLocalPreference).toBe('local-preferred');
    expect(settings.downtimeLocalPreferenceExplicit).toBe(false);
  });

  it('merges partial downtime settings with defaults', () => {
    writeFileSync(settingsPath, JSON.stringify({
      downtimeEnabled: false,
      downtimeProxyUrl: 'http://10.0.0.5:8000',
    }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.downtimeEnabled).toBe(false);
    expect(settings.downtimeProxyUrl).toBe('http://10.0.0.5:8000');
    expect(settings.downtimeIdleThresholdMs).toBe(60000); // from defaults
    expect(settings.downtimePollIntervalMs).toBe(10000); // from defaults
    expect(settings.downtimeRequiredFreeSlots).toBe(2); // default ceiling 2 (spare-capacity)
  });

  it('loads showIcons: false from the config file', () => {
    writeFileSync(settingsPath, JSON.stringify({ showIcons: false }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.showIcons).toBe(false);
  });

  it('defaults showIcons to true when missing from the config', () => {
    writeFileSync(settingsPath, JSON.stringify({ autoRefresh: false }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.showIcons).toBe(true);
  });

  it('loads settings from existing file', () => {
    writeFileSync(settingsPath, JSON.stringify({
      autoRefresh: false,
      refreshIntervalMs: 60000,
      syncIntervalMs: 60000,
      browseItemCount: 25,
      showHelpText: false,
    }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.autoRefresh).toBe(false);
    expect(settings.refreshIntervalMs).toBe(60000);
    expect(settings.syncIntervalMs).toBe(60000);
    expect(settings.browseItemCount).toBe(25);
    expect(settings.showHelpText).toBe(false);
  });

  it('merges partial settings with defaults', () => {
    writeFileSync(settingsPath, JSON.stringify({
      autoRefresh: false,
    }), 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings.autoRefresh).toBe(false);
    expect(settings.refreshIntervalMs).toBe(30000); // from defaults
    expect(settings.syncIntervalMs).toBe(60000); // from defaults
  });

  it('handles malformed JSON', () => {
    writeFileSync(settingsPath, '{invalid', 'utf-8');
    const settings = loadSettings(settingsPath);
    expect(settings).toEqual(defaultSettings);
  });
});

describe('saveSettings', () => {
  let tmpDir: string;
  let settingsPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'herdr-settings-'));
    settingsPath = join(tmpDir, 'test-settings.json');
  });

  afterEach(() => {
    try {
      if (existsSync(settingsPath)) unlinkSync(settingsPath);
    } catch { /* ignore */ }
  });

  it('writes settings to file', () => {
    const settings: PluginSettings = {
      autoRefresh: false,
      refreshIntervalMs: 60000,
      showIcons: false,
      autoSync: false,
      syncIntervalMs: 30000,
      browseItemCount: 25,
      showHelpText: false,
      downtimeEnabled: true,
      downtimeIdleThresholdMs: 60000,
      downtimeRequiredFreeSlots: 0,
      downtimePollIntervalMs: 10000,
      downtimeProxyUrl: 'http://192.168.0.199:8000',
      downtimeModel: 'plan',
    };
    saveSettings(settingsPath, settings);
    expect(existsSync(settingsPath)).toBe(true);
    const loaded = loadSettings(settingsPath);
    expect(loaded.autoRefresh).toBe(false);
  });

  it('creates parent directory if needed', () => {
    const nestedPath = join(tmpDir, 'sub', 'nested', 'settings.json');
    const settings = defaultSettings;
    saveSettings(nestedPath, settings);
    expect(existsSync(nestedPath)).toBe(true);
    const loaded = loadSettings(nestedPath);
    expect(loaded.autoRefresh).toBe(true);
  });
});

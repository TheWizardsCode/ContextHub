/**
 * Tests for the `syncPushTimeoutMs` config knob (WL-0MXI98ZQY000D5VK).
 *
 * Resolution order is config > `WL_SYNC_PUSH_TIMEOUT_MS` > default, mirroring
 * `resolveSyncFetchTimeoutMs`. Invalid values (zero, negative, non-numeric)
 * must never disable the push bound, so a dead uplink cannot hang forever.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import {
  getConfigDir,
  getConfigPath,
  loadConfig,
  resetConfigCache,
  resolveSyncPushTimeoutMs,
} from '../../src/config.js';
import { DEFAULT_SYNC_PUSH_TIMEOUT_MS } from '../../src/sync-defaults.js';
import type { WorklogConfig } from '../../src/types.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

function baseConfig(overrides: Record<string, unknown> = {}): WorklogConfig {
  return { projectName: 'Test', prefix: 'TST', ...overrides } as WorklogConfig;
}

describe('syncPushTimeoutMs', () => {
  let tempDir: string;
  let originalCwd: string;
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tempDir = createTempDir();
    originalCwd = process.cwd();
    process.chdir(tempDir);
    savedEnv = { ...process.env };
    delete process.env.WL_SYNC_PUSH_TIMEOUT_MS;
    resetConfigCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.env = savedEnv;
    resetConfigCache();
    cleanupTempDir(tempDir);
  });

  function writeConfig(body: string[]): void {
    fs.mkdirSync(getConfigDir(), { recursive: true });
    fs.writeFileSync(getConfigPath(), body.join('\n'), 'utf-8');
  }

  it('falls back to the documented generous default when unconfigured', () => {
    expect(resolveSyncPushTimeoutMs(baseConfig())).toBe(DEFAULT_SYNC_PUSH_TIMEOUT_MS);
    // 20 minutes: ~2x the 620 s legitimate push observed in the incident, so
    // an ordinary slow push is untouched while a stall is still cut short.
    expect(DEFAULT_SYNC_PUSH_TIMEOUT_MS).toBe(1_200_000);
  });

  it('reads the WL_SYNC_PUSH_TIMEOUT_MS env override', () => {
    process.env.WL_SYNC_PUSH_TIMEOUT_MS = '1234';
    expect(resolveSyncPushTimeoutMs(baseConfig())).toBe(1234);
  });

  it('gives the config value precedence over the env var', () => {
    process.env.WL_SYNC_PUSH_TIMEOUT_MS = '1234';
    expect(resolveSyncPushTimeoutMs(baseConfig({ syncPushTimeoutMs: 900 }))).toBe(900);
  });

  it('ignores an invalid env value and falls back to the default', () => {
    for (const bad of ['not-a-number', '0', '-5', '']) {
      process.env.WL_SYNC_PUSH_TIMEOUT_MS = bad;
      expect(resolveSyncPushTimeoutMs(baseConfig())).toBe(DEFAULT_SYNC_PUSH_TIMEOUT_MS);
    }
  });

  it('loads a valid config value from config.yaml', () => {
    writeConfig(['projectName: Test', 'prefix: TST', 'syncPushTimeoutMs: 4567']);
    const config = loadConfig();
    expect(config).not.toBeNull();
    expect(resolveSyncPushTimeoutMs(config)).toBe(4567);
  });

  it('rejects a non-positive config value at load time', () => {
    writeConfig(['projectName: Test', 'prefix: TST', 'syncPushTimeoutMs: 0']);
    expect(loadConfig()).toBeNull();
  });

  it('rejects a non-numeric config value at load time', () => {
    writeConfig(['projectName: Test', 'prefix: TST', 'syncPushTimeoutMs: "soon"']);
    expect(loadConfig()).toBeNull();
  });
});

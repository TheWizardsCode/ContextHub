/**
 * Tests for the `syncFetchTimeoutMs` config knob (WL-0MXB2H10H006BYTQ).
 *
 * Resolution order is config > `WL_SYNC_FETCH_TIMEOUT_MS` > default, mirroring
 * `resolveLlmConfig`. Invalid values (zero, negative, non-numeric) must never
 * disable the bound.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  getConfigDir,
  getConfigPath,
  loadConfig,
  resetConfigCache,
  resolveSyncFetchTimeoutMs,
} from '../../src/config.js';
import { DEFAULT_SYNC_FETCH_TIMEOUT_MS } from '../../src/sync-defaults.js';
import type { WorklogConfig } from '../../src/types.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

function baseConfig(overrides: Partial<WorklogConfig> = {}): WorklogConfig {
  return { projectName: 'Test', prefix: 'TST', ...overrides };
}

describe('syncFetchTimeoutMs', () => {
  let tempDir: string;
  let originalCwd: string;
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tempDir = createTempDir();
    originalCwd = process.cwd();
    process.chdir(tempDir);
    savedEnv = { ...process.env };
    delete process.env.WL_SYNC_FETCH_TIMEOUT_MS;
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

  it('falls back to the documented default when unconfigured', () => {
    expect(resolveSyncFetchTimeoutMs(baseConfig())).toBe(DEFAULT_SYNC_FETCH_TIMEOUT_MS);
    expect(DEFAULT_SYNC_FETCH_TIMEOUT_MS).toBe(300_000);
  });

  it('reads the WL_SYNC_FETCH_TIMEOUT_MS env override', () => {
    process.env.WL_SYNC_FETCH_TIMEOUT_MS = '1234';
    expect(resolveSyncFetchTimeoutMs(baseConfig())).toBe(1234);
  });

  it('gives the config value precedence over the env var', () => {
    process.env.WL_SYNC_FETCH_TIMEOUT_MS = '1234';
    expect(resolveSyncFetchTimeoutMs(baseConfig({ syncFetchTimeoutMs: 900 }))).toBe(900);
  });

  it('ignores an invalid env value and falls back to the default', () => {
    for (const bad of ['not-a-number', '0', '-5', '']) {
      process.env.WL_SYNC_FETCH_TIMEOUT_MS = bad;
      expect(resolveSyncFetchTimeoutMs(baseConfig())).toBe(DEFAULT_SYNC_FETCH_TIMEOUT_MS);
    }
  });

  it('loads a valid config value from config.yaml', () => {
    writeConfig(['projectName: Test', 'prefix: TST', 'syncFetchTimeoutMs: 4567']);
    const config = loadConfig();
    expect(config).not.toBeNull();
    expect(resolveSyncFetchTimeoutMs(config)).toBe(4567);
  });

  it('rejects a non-positive config value at load time', () => {
    writeConfig(['projectName: Test', 'prefix: TST', 'syncFetchTimeoutMs: 0']);
    expect(loadConfig()).toBeNull();
  });

  it('rejects a non-numeric config value at load time', () => {
    writeConfig(['projectName: Test', 'prefix: TST', 'syncFetchTimeoutMs: "soon"']);
    expect(loadConfig()).toBeNull();
  });
});

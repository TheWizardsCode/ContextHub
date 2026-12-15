/**
 * `syncMaxConcurrentPushes` config validation (WL-0MXIHZ55M008MNSL case 6,
 * parent WL-0MXI99AT7009BWO3 AC3).
 *
 * The per-remote-host push limit defaults to 1 and is configurable. A
 * non-positive, non-integer, non-number or NaN value must be rejected at
 * config load — never silently coerced into "unlimited" (an unbounded push
 * fan-out is exactly the 2026-12-10 RCA) and never silently defaulted.
 *
 * The "absent ⇒ default 1" half of AC3 is proven behaviourally in
 * `tests/cli/sync-push-single-flight.test.ts` (two stores, no knob, one push):
 * these tests only pin the type/range contract at load time.
 *
 * RED-pinned with `it.fails(...)` by the test-suite item
 * (WL-0MXIHZ55M008MNSL, repo convention e.g. WL-0MWKY0ZQI004UZXR): before the
 * knob existed `loadConfig()` accepted every value (unknown keys are ignored),
 * so the rejection cases failed as expected. WL-0MXIHZX930067DV6 flipped
 * `it.fails(` → `it(` when the validation landed; do not re-weaken them.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import {
  getConfigDir,
  getConfigPath,
  loadConfig,
  resetConfigCache,
  resolveSyncMaxConcurrentPushes,
} from '../../src/config.js';
import { DEFAULT_SYNC_MAX_CONCURRENT_PUSHES } from '../../src/sync-defaults.js';
import type { WorklogConfig } from '../../src/types.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

interface ConfigWithLimit {
  syncMaxConcurrentPushes?: unknown;
}

/** A minimal config the resolver accepts; extra fields are cast in. */
function baseConfig(overrides: Record<string, unknown> = {}): WorklogConfig {
  return { projectName: 'Test', prefix: 'TST', ...overrides } as WorklogConfig;
}

describe('syncMaxConcurrentPushes config validation', () => {
  let tempDir: string;
  let originalCwd: string;
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tempDir = createTempDir();
    originalCwd = process.cwd();
    process.chdir(tempDir);
    savedEnv = { ...process.env };
    delete process.env.WL_SYNC_MAX_CONCURRENT_PUSHES;
    resetConfigCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.env = savedEnv;
    resetConfigCache();
    cleanupTempDir(tempDir);
  });

  function writeConfig(extraLines: string[] = []): void {
    fs.mkdirSync(getConfigDir(), { recursive: true });
    fs.writeFileSync(
      getConfigPath(),
      ['projectName: Test', 'prefix: TST', ...extraLines].join('\n'),
      'utf-8'
    );
  }

  /** Load the config, capturing what the loader reports to stderr. */
  function loadCapturingErrors(): { config: unknown; errors: string } {
    const messages: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      messages.push(args.map(String).join(' '));
    });
    try {
      return { config: loadConfig(), errors: messages.join('\n') };
    } finally {
      spy.mockRestore();
    }
  }

  const invalidValues: Array<[label: string, yaml: string]> = [
    ['0', 'syncMaxConcurrentPushes: 0'],
    ['a negative value', 'syncMaxConcurrentPushes: -1'],
    ['a non-integer value', 'syncMaxConcurrentPushes: 1.5'],
    ['a non-number value', 'syncMaxConcurrentPushes: "two"'],
    ['NaN', 'syncMaxConcurrentPushes: .nan'],
  ];

  for (const [label, line] of invalidValues) {
    it(`rejects ${label} at config load`, () => {
      writeConfig([line]);
      const { config, errors } = loadCapturingErrors();
      expect(config, `a limit of ${label} must be rejected`).toBeNull();
      expect(errors).toMatch(/syncMaxConcurrentPushes/);
    });
  }

  // The limit is accepted when it is a positive integer; the pre-knob tree
  // already carries the key through the YAML parse, so this is a positive
  // control rather than a red-pinned case.
  it('accepts a valid positive integer limit', () => {
    writeConfig(['syncMaxConcurrentPushes: 2']);
    const config = loadConfig();
    expect(config).not.toBeNull();
    expect((config as ConfigWithLimit).syncMaxConcurrentPushes).toBe(2);
  });

  it('treats the limit as optional so the default of 1 applies', () => {
    writeConfig();
    const config = loadConfig();
    expect(config).not.toBeNull();
    expect((config as ConfigWithLimit).syncMaxConcurrentPushes).toBeUndefined();
    expect(resolveSyncMaxConcurrentPushes(config)).toBe(1);
  });
});

describe('syncMaxConcurrentPushes resolution', () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    delete process.env.WL_SYNC_MAX_CONCURRENT_PUSHES;
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  it('defaults to 1 when neither config nor env sets it', () => {
    expect(DEFAULT_SYNC_MAX_CONCURRENT_PUSHES).toBe(1);
    expect(resolveSyncMaxConcurrentPushes(baseConfig())).toBe(1);
    expect(resolveSyncMaxConcurrentPushes(null)).toBe(1);
    expect(resolveSyncMaxConcurrentPushes(undefined)).toBe(1);
  });

  it('honours the configured limit', () => {
    expect(resolveSyncMaxConcurrentPushes(baseConfig({ syncMaxConcurrentPushes: 2 }))).toBe(2);
  });

  it('reads the WL_SYNC_MAX_CONCURRENT_PUSHES env override', () => {
    process.env.WL_SYNC_MAX_CONCURRENT_PUSHES = '3';
    expect(resolveSyncMaxConcurrentPushes(baseConfig())).toBe(3);
  });

  it('prefers the configured limit over the env override', () => {
    process.env.WL_SYNC_MAX_CONCURRENT_PUSHES = '3';
    expect(resolveSyncMaxConcurrentPushes(baseConfig({ syncMaxConcurrentPushes: 2 }))).toBe(2);
  });

  it('ignores an invalid env value so a typo cannot disable the limit', () => {
    for (const bad of ['0', '-2', '1.5', 'two', '', 'NaN', 'Infinity']) {
      process.env.WL_SYNC_MAX_CONCURRENT_PUSHES = bad;
      expect(resolveSyncMaxConcurrentPushes(baseConfig()), `env ${JSON.stringify(bad)}`).toBe(1);
    }
  });

  it('re-checks the config value, since loadConfigRelaxed() skips validation', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, '2']) {
      expect(
        resolveSyncMaxConcurrentPushes(baseConfig({ syncMaxConcurrentPushes: bad })),
        `config ${String(bad)}`,
      ).toBe(1);
    }
  });
});

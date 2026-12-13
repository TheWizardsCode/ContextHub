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
 * RED-pinned with `it.fails(...)` (repo convention, e.g. WL-0MWKY0ZQI004UZXR):
 * before the knob exists `loadConfig()` accepts every value (unknown keys are
 * ignored), so the rejection and acceptance cases fail as expected. The
 * implementation item (WL-0MXIHZX930067DV6) flips `it.fails(` → `it(`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import { getConfigDir, getConfigPath, loadConfig, resetConfigCache } from '../../src/config.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

interface ConfigWithLimit {
  syncMaxConcurrentPushes?: unknown;
}

describe('syncMaxConcurrentPushes config validation', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    tempDir = createTempDir();
    originalCwd = process.cwd();
    process.chdir(tempDir);
    resetConfigCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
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
    it.fails(`rejects ${label} at config load`, () => {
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
  });
});

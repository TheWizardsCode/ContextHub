/**
 * Provisioning parity between the two `wl init` paths.
 *
 * Regression guard for WL-0MW3MIAML005LSV3: the already-initialised and
 * fresh-init flows share one provisioning sequence (`runProvisioning`), so
 * both `--json` payloads must carry the same provisioning result set and the
 * preserved human-mode reporting asymmetry (the existing flow's Summary block)
 * must stay intact. These assertions lock the contract the deduplication was
 * introduced to guarantee.
 */

import { describe, it, expect } from 'vitest';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
} from '../cli-helpers.js';
import { initRepo } from '../git-helpers.js';

/** Standard init flags that skip interactive prompts in both paths. */
const INIT_FLAGS = [
  '--project-name "ParityTest"',
  '--prefix PAR',
  '--auto-export yes',
  '--auto-sync no',
  '--workflow-inline no',
  '--agents-template skip',
  '--stats-plugin-overwrite no',
].join(' ');

/** The provisioning result keys both flows must emit (the dedup contract). */
const PROVISIONING_KEYS = [
  'gitignore',
  'gitHook',
  'postPullHooks',
  'committedHooks',
  'agentTemplate',
  'statsPlugin',
  'scheduledPrompts',
];

/**
 * Extract the first valid JSON object from mixed stdout.
 *
 * The first-init path prints non-JSON headings (from `initConfig`) before its
 * JSON payload, so a plain `JSON.parse` is not sufficient.
 */
function extractJson(raw: string): Record<string, any> {
  const start = raw.indexOf('{');
  if (start < 0) throw new SyntaxError(`No JSON object found in output: ${raw.slice(0, 200)}`);
  let depth = 0;
  for (let i = start; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}') depth--;
    if (depth === 0) {
      return JSON.parse(raw.slice(start, i + 1));
    }
  }
  throw new SyntaxError(`Unmatched braces in JSON output: ${raw.slice(0, 200)}`);
}

describe('wl init provisioning parity', () => {
  it('emits the same provisioning result keys in both JSON paths', async () => {
    const tempState = enterTempDir();
    try {
      process.env.WL_SORRA_AGENTS_OVERRIDE = '0';
      await initRepo(tempState.tempDir);

      const first = extractJson((await execAsync(`tsx ${cliPath} init --json ${INIT_FLAGS}`)).stdout);
      const second = extractJson((await execAsync(`tsx ${cliPath} --json init`)).stdout);

      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      // The two flows differ only in the message they report ...
      expect(first.message).toBe('Configuration initialized');
      expect(second.message).toBe('Configuration already exists');
      // ... not in the provisioning results they expose.
      for (const key of PROVISIONING_KEYS) {
        expect(first, `first init missing ${key}`).toHaveProperty(key);
        expect(second, `re-init missing ${key}`).toHaveProperty(key);
      }
      expect(Object.keys(first).sort()).toEqual(Object.keys(second).sort());
    } finally {
      delete process.env.WL_SORRA_AGENTS_OVERRIDE;
      leaveTempDir(tempState);
    }
  }, 60000);

  it('preserves the existing flow Summary block and the fresh flow inline reporting', async () => {
    const tempState = enterTempDir();
    try {
      process.env.WL_SORRA_AGENTS_OVERRIDE = '0';
      await initRepo(tempState.tempDir);

      const first = await execAsync(`tsx ${cliPath} init ${INIT_FLAGS}`);
      const second = await execAsync(`tsx ${cliPath} init ${INIT_FLAGS}`);

      // Both human-mode flows sync and provision.
      expect(first.stdout).toContain('## Git Sync');
      expect(second.stdout).toContain('## Git Sync');

      // The fresh flow reports each step inline; only the existing flow folds
      // the results into a Summary block (the preserved asymmetry).
      expect(first.stdout).not.toContain('## Summary');
      expect(second.stdout).toContain('## Summary');
      expect(second.stdout).toContain('Note: `wl init` is idempotent');
    } finally {
      delete process.env.WL_SORRA_AGENTS_OVERRIDE;
      leaveTempDir(tempState);
    }
  }, 60000);
});

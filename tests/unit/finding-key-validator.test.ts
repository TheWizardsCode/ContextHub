/**
 * `findingKey` acceptance-shape validator — unit contract
 * (WL-0MYA7R6O3005XA23, parent WL-0MY632TU8006N7W7, AC2).
 *
 * Pins the pure validator module `src/validators/finding-key.ts` (delivered by
 * sibling WL-0MYA7R843005A5A2):
 *
 *  - `FINDING_KEY_FLAG` names the guarded CLI flag (`--finding-key`);
 *  - `FINDING_KEY_EXAMPLE` is itself an accepted key, shown in every rejection;
 *  - `parseFindingKeyOption(raw, flag?)` returns `{ ok: true, value, clear }`
 *    or `{ ok: false, reason, value, message }` (mirroring
 *    `src/validators/start-on.ts`);
 *  - the three forbidden shapes each return a DISTINCT machine-readable
 *    `reason`: `'absolute-path'`, `'worktree-prefix'`, `'line-suffix'`;
 *  - accepted keys are returned byte-identically (no normalisation/re-rooting);
 *  - `''` is the documented clear form, not an error.
 *
 * Test-first: these specs are RED-pinned with `it.fails` until the module
 * lands; the implementation child flips `it.fails(` -> `it(` (never deletes a
 * scenario). The module is loaded dynamically via a variable specifier so this
 * suite collects cleanly while the file does not exist yet.
 */

import { describe, it, expect } from 'vitest';

/** Load the validator module at run time (absent until the sibling lands). */
async function loadValidator(): Promise<any> {
  const specifier = '../../src/validators/' + 'finding-key.js';
  return await import(specifier);
}

/** The three forbidden shapes, each with its distinct rejection reason. */
const FORBIDDEN: Array<{ raw: string; reason: string }> = [
  { raw: 'complexity:/home/user/project/src/foo.ts', reason: 'absolute-path' },
  { raw: 'complexity:.worklog/worktrees/WL-0ABC123/src/foo.ts', reason: 'worktree-prefix' },
  { raw: 'complexity:src/foo.ts:42', reason: 'line-suffix' },
];

/** Accepted stable content-based forms. */
const ACCEPTED: string[] = [
  'complexity:src/foo.ts',
  'sonarjs:cognitive-complexity:src/foo.ts',
  'complexity:src/foo.ts:a1b2c3d4',
  'complexity:src/foo.ts:mySymbol',
];

describe('finding-key validator', () => {
  it.fails('exposes the flag constant and an accepted example', async () => {
    const mod = await loadValidator();
    expect(mod.FINDING_KEY_FLAG).toBe('--finding-key');
    expect(typeof mod.FINDING_KEY_EXAMPLE).toBe('string');
    expect(mod.FINDING_KEY_EXAMPLE.length).toBeGreaterThan(0);

    const parsed = mod.parseFindingKeyOption(mod.FINDING_KEY_EXAMPLE);
    expect(parsed.ok, 'FINDING_KEY_EXAMPLE must itself be an accepted key').toBe(true);
    if (parsed.ok) expect(parsed.value).toBe(mod.FINDING_KEY_EXAMPLE);
  });

  it.fails('accepts plain code:path keys byte-identically', async () => {
    const mod = await loadValidator();
    const result = mod.parseFindingKeyOption(ACCEPTED[0]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.clear).toBe(false);
    expect(Buffer.from(result.value).equals(Buffer.from(ACCEPTED[0]))).toBe(true);
  });

  it.fails('accepts a rule code containing a colon byte-identically', async () => {
    const mod = await loadValidator();
    const key = 'sonarjs:cognitive-complexity:src/foo.ts';
    const result = mod.parseFindingKeyOption(key);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toBe(key);
  });

  it.fails('accepts a normalised digest/symbol suffix byte-identically', async () => {
    const mod = await loadValidator();
    for (const key of ['complexity:src/foo.ts:a1b2c3d4', 'complexity:src/foo.ts:mySymbol']) {
      const result = mod.parseFindingKeyOption(key);
      expect(result.ok, key).toBe(true);
      if (!result.ok) continue;
      expect(result.value, key).toBe(key);
    }
  });

  it.fails('treats the empty string as the documented clear form', async () => {
    const mod = await loadValidator();
    const result = mod.parseFindingKeyOption('');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.clear).toBe(true);
    expect(result.value).toBe('');
  });

  it.fails('rejects each forbidden shape with a distinct machine-readable reason', async () => {
    const mod = await loadValidator();
    const results = [];
    for (const { raw } of FORBIDDEN) {
      results.push({ raw, result: mod.parseFindingKeyOption(raw) });
    }

    const reasonSet = new Set<string>();
    for (const { raw, result } of results) {
      expect(result.ok, raw).toBe(false);
      if (result.ok) continue;
      expect(result.value).toBe(raw);
      expect(typeof result.reason).toBe('string');
      expect(result.message).toContain(mod.FINDING_KEY_FLAG);
      expect(result.message).toContain(raw);
      expect(result.message).toContain(mod.FINDING_KEY_EXAMPLE);
      reasonSet.add(result.reason);
    }
    // Three distinct reasons, not one generic rejection.
    expect(reasonSet.size).toBe(3);
    for (const { raw, reason } of FORBIDDEN) {
      const result = mod.parseFindingKeyOption(raw);
      if (!result.ok) expect(result.reason, raw).toBe(reason);
    }
  });

  it.fails('names a caller-supplied flag in rejection messages', async () => {
    const mod = await loadValidator();
    const result = mod.parseFindingKeyOption('complexity:src/foo.ts:42', '--other-key');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('--other-key');
    expect(result.message).not.toContain(mod.FINDING_KEY_FLAG);
  });
});

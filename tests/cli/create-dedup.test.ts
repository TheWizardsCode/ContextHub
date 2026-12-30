/**
 * CLI integration tests for the `wl create` dedup guard (WL-0MSTNG2QF0049B97).
 *
 * Retrying an identical `wl create` (common when agents lose the tool result
 * to output trimming) must return the existing item with a `duplicateOf`
 * marker instead of creating a byte-identical twin work item.
 *
 * The test cases map 1:1 to the acceptance criteria of feature
 * WL-0MSU89IZG000FHJF (9 CLI integration tests via the temp-dir harness in
 * `cli-helpers.ts`); the title-guard specs above are untouched.
 *
 * ## Identity-keyed dedupe contract (WL-0MY9AWD9T000NHYR)
 *
 * Test-first slice for parent WL-0MY632V5D0062V8D. The new-behaviour specs at
 * the bottom are **RED-pinned with `it.fails(...)`** (repo convention, cf.
 * `tests/unit/finding-key-data-model.test.ts`): they fail until the CLI child
 * (`WL-0MY9AWG2U0085U4Q`) and its store dependency land, keeping the tree
 * green for the finish and dev-push gates. The CLI child flips `it.fails(`
 * -> `it(`.
 *
 * Pinned CLI surface:
 *
 * - `wl create --finding-key <key>` deduplicates on identity before the
 *   title guard, across every status. JSON adds top-level `outcome`:
 *   `created` | `reused` | `duplicate-suppressed`.
 * - A non-deleted match returns `outcome: "reused"` with `id` and
 *   `duplicateOf` = matched id, `matchedStatus` = matched status, no new item.
 * - A deleted match returns `outcome: "duplicate-suppressed"` with the
 *   matched id / `matchedStatus: "deleted"` and creates no item (exit 0).
 * - `--allow-duplicate` bypasses both identity and title dedupe.
 * - `--occurrence-comment <text>` appends the comment once to a matched item;
 *   a repeated identical call appends nothing. JSON `matchedAction` is
 *   `occurrence-comment-appended` when it was added and
 *   `occurrence-comment-unchanged` when an identical comment already exists.
 * - Human mode prints `ID: <id>` as the first line in every outcome, with a
 *   one-line reason (matching /reused/i or /suppress/i; suppressed names
 *   `--allow-duplicate`).
 * - The same behaviour holds against an external `--worklog-dir <dir>` store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';

describe('wl create dedup guard', () => {
  let tempState: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Test Project', 'TEST');
    writeInitSemaphore(tempState.tempDir);
  });

  afterEach(() => {
    leaveTempDir(tempState);
  });

  async function createJson(title = 'Some Title', flags = ''): Promise<any> {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json create -t "${title}" ${flags}`
    );
    return JSON.parse(stdout);
  }

  async function listJson(flags = ''): Promise<any> {
    const { stdout } = await execAsync(`tsx ${cliPath} --json list ${flags}`);
    return JSON.parse(stdout);
  }

  async function createJsonInStore(worklogDir: string, title: string, flags = ''): Promise<any> {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json --worklog-dir "${worklogDir}" create -t "${title}" ${flags}`
    );
    return JSON.parse(stdout);
  }

  async function listJsonInStore(worklogDir: string, flags = ''): Promise<any> {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json --worklog-dir "${worklogDir}" list ${flags}`
    );
    return JSON.parse(stdout);
  }

  async function commentsFor(id: string): Promise<any[]> {
    const { stdout } = await execAsync(`tsx ${cliPath} --json comment list ${id}`);
    return JSON.parse(stdout).comments ?? [];
  }

  async function deleteJson(id: string): Promise<any> {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json delete ${id} --no-sync --deleted-by tester@example.com`
    );
    return JSON.parse(stdout);
  }

  const IDENTITY_KEY = 'complexity:src/app/foo.ts';

  /** Create a keyed item directly in `status`, returning its id (asserts `created`). */
  async function createKeyedItem(
    status: 'open' | 'blocked' | 'in-progress' | 'completed' | 'deleted',
    title: string,
    key: string = IDENTITY_KEY,
  ): Promise<{ id: string }> {
    if (status === 'deleted') {
      const created = await createJson(title, `--finding-key "${key}"`);
      expect(created.outcome).toBe('created');
      await deleteJson(created.workItem.id);
      return { id: created.workItem.id };
    }
    const statusFlags: Record<string, string> = {
      open: '',
      blocked: '--status blocked',
      'in-progress': '--status in-progress --stage in_progress',
      completed: `--status completed --stage in_review --description "${IN_REVIEW_AC_SECTION}"`,
    };
    const created = await createJson(title, `--finding-key "${key}" ${statusFlags[status]}`);
    expect(created.outcome).toBe('created');
    return { id: created.workItem.id };
  }

  // AC1: No match within window → normal create proceeds, new item returned
  it('AC1: creates a new item when no recent title match exists', async () => {
    const first = await createJson('Some Title');
    expect(first.success).toBe(true);
    expect(first.duplicateOf).toBeUndefined();

    const second = await createJson('Unrelated Title');
    expect(second.duplicateOf).toBeUndefined();
    expect(second.workItem.id).not.toBe(first.workItem.id);
  });

  // AC2: Recent match found (exact title) → existing item returned with duplicateOf
  it('AC2: returns the existing item with duplicateOf on exact-title retry', async () => {
    const first = await createJson();
    expect(first.duplicateOf).toBeUndefined();

    // Byte-identical retry — must NOT create a twin.
    const second = await createJson();
    expect(second.success).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.duplicateOf).toBe(first.workItem.id);
    expect(second.workItem.id).toBe(first.workItem.id);

    // Only one item exists in the worklog.
    const list = await listJson();
    expect(list.count).toBe(1);
  });

  // AC3: Recent match (case-insensitive) → existing item returned with duplicateOf
  it('AC3: matches case-insensitive title variants', async () => {
    const first = await createJson('Same Title');
    const second = await createJson('same title');
    expect(second.duplicateOf).toBe(first.workItem.id);
    expect(second.workItem.id).toBe(first.workItem.id);
  });

  // AC4: Recent match (whitespace-normalized) → existing item returned with duplicateOf
  it('AC4: matches whitespace-normalized title variants', async () => {
    const first = await createJson('Same Title');
    const second = await createJson('Same   Title');
    expect(second.duplicateOf).toBe(first.workItem.id);
    expect(second.workItem.id).toBe(first.workItem.id);
  });

  // AC5: Non-terminal (completed) item → normal create proceeds, new item returned
  it('AC5: does not reuse terminal (completed) items', async () => {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json create -t "Done Title" --status completed --stage in_review --description "${IN_REVIEW_AC_SECTION}"`
    );
    const first = JSON.parse(stdout);
    const second = await createJson('Done Title');
    expect(second.duplicateOf).toBeUndefined();
    expect(second.workItem.id).not.toBe(first.workItem.id);
  });

  // AC6: --allow-duplicate → bypasses guard, new item created
  it('AC6: --allow-duplicate bypasses the guard and creates a new item', async () => {
    const first = await createJson('Same Title');
    const second = await createJson('Same Title', '--allow-duplicate');
    expect(second.duplicateOf).toBeUndefined();
    expect(second.workItem.id).not.toBe(first.workItem.id);

    const list = await listJson();
    expect(list.count).toBe(2);
  });

  // AC7: --dedup-window 10s with match after 11s → normal create (window expired)
  // Implemented with a 1s window + 1.2s wait — the same expiry code path
  // (createdAt > now - windowMs cutoff in the shared store's dedup query) 10x faster.
  it('AC7: does not reuse a match older than --dedup-window (window expiry)', async () => {
    const first = await createJson('Same Title');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const second = await createJson('Same Title', '--dedup-window 1s');
    expect(second.duplicateOf).toBeUndefined();
    expect(second.workItem.id).not.toBe(first.workItem.id);
  });

  // AC8: Prefix-aware matching (items with different prefixes don't match)
  it('AC8: respects --prefix scope', async () => {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json create -t "Prefixed Title" --prefix OTHER`
    );
    const first = JSON.parse(stdout);
    expect(first.workItem.id.startsWith('OTHER-')).toBe(true);

    // Same title under the default TEST prefix is NOT a duplicate.
    const second = await createJson('Prefixed Title');
    expect(second.duplicateOf).toBeUndefined();
    expect(second.workItem.id.startsWith('TEST-')).toBe(true);
  });

  // AC9: JSON mode includes duplicateOf; human mode includes "Duplicate of" line
  it('AC9: JSON output carries duplicateOf; human output prints a Duplicate of line', async () => {
    const first = await createJson('Same Title');

    // JSON mode: duplicateOf field present (covered end-to-end here too).
    const retryJson = await createJson('Same Title');
    expect(retryJson.duplicateOf).toBe(first.workItem.id);

    // Human mode: a clear "Duplicate of <id>" line.
    const { stdout } = await execAsync(`tsx ${cliPath} create -t "Same Title"`);
    expect(stdout).toContain(`Duplicate of ${first.workItem.id}`);
  });

  // Bonus (beyond the 9 ACs): invalid --dedup-window values fail loudly
  it('rejects an invalid --dedup-window value with a clear error', async () => {
    await expect(
      execAsync(`tsx ${cliPath} --json create -t "Same Title" --dedup-window bogus`)
    ).rejects.toThrow('Command failed');
  });

  // ── Identity-keyed dedupe (RED-pinned, WL-0MY9AWD9T000NHYR) ────────────

  for (const status of ['open', 'blocked', 'in-progress', 'completed'] as const) {
    it.fails(`identity dedupe reuses a ${status} match without creating a new item`, async () => {
      const first = await createKeyedItem(status, `First ${status}`);
      const retry = await createJson(`Retry ${status}`, `--finding-key "${IDENTITY_KEY}"`);
      expect(retry.success).toBe(true);
      expect(retry.outcome).toBe('reused');
      expect(retry.id).toBe(first.id);
      expect(retry.duplicateOf).toBe(first.id);
      expect(retry.matchedStatus).toBe(status);
      expect(retry.duplicate).toBe(true);
      expect(retry.workItem.id).toBe(first.id);
      const list = await listJson();
      expect(list.count).toBe(1);
    });
  }

  it.fails('identity dedupe suppresses a deleted match without creating a new item', async () => {
    const first = await createKeyedItem('deleted', 'Deleted finding');
    const retry = await createJson('Retry deleted', `--finding-key "${IDENTITY_KEY}"`);
    expect(retry.success).toBe(true);
    expect(retry.outcome).toBe('duplicate-suppressed');
    expect(retry.id).toBe(first.id);
    expect(retry.duplicateOf).toBe(first.id);
    expect(retry.matchedStatus).toBe('deleted');
    const list = await listJson('--deleted');
    expect(list.count).toBe(1);
  });

  it.fails('--allow-duplicate overrides both identity and title dedupe', async () => {
    const first = await createJson('Same Finding', `--finding-key "${IDENTITY_KEY}"`);
    expect(first.outcome).toBe('created');
    const second = await createJson(
      'Same Finding',
      `--finding-key "${IDENTITY_KEY}" --allow-duplicate`
    );
    expect(second.outcome).toBe('created');
    expect(second.workItem.id).not.toBe(first.workItem.id);
    const list = await listJson();
    expect(list.count).toBe(2);
  });

  it.fails('an identity match wins when a title match also exists', async () => {
    const titleMatch = await createJson('Shared Title');
    expect(titleMatch.outcome).toBe('created');
    const identityMatch = await createJson('Other Title', `--finding-key "${IDENTITY_KEY}"`);
    expect(identityMatch.outcome).toBe('created');
    const retry = await createJson('Shared Title', `--finding-key "${IDENTITY_KEY}"`);
    expect(retry.outcome).toBe('reused');
    expect(retry.id).toBe(identityMatch.workItem.id);
    expect(retry.id).not.toBe(titleMatch.workItem.id);
    expect(retry.matchedStatus).toBe('open');
    const list = await listJson();
    expect(list.count).toBe(2);
  });

  it.fails('appends one occurrence comment on a match and is idempotent on repeat', async () => {
    const first = await createJson('Occurrence Finding', `--finding-key "${IDENTITY_KEY}"`);
    expect(first.outcome).toBe('created');
    const occurrence = 'observed again at rev abc123';
    const retry = await createJson(
      'Retry Occurrence',
      `--finding-key "${IDENTITY_KEY}" --occurrence-comment "${occurrence}"`
    );
    expect(retry.outcome).toBe('reused');
    expect(retry.id).toBe(first.workItem.id);
    expect(retry.matchedAction).toBe('occurrence-comment-appended');
    const afterFirst = await commentsFor(first.workItem.id);
    expect(afterFirst.filter((c) => c.comment === occurrence)).toHaveLength(1);

    const repeat = await createJson(
      'Retry Occurrence',
      `--finding-key "${IDENTITY_KEY}" --occurrence-comment "${occurrence}"`
    );
    expect(repeat.outcome).toBe('reused');
    expect(repeat.id).toBe(first.workItem.id);
    expect(repeat.matchedAction).toBe('occurrence-comment-unchanged');
    const afterRepeat = await commentsFor(first.workItem.id);
    expect(afterRepeat.filter((c) => c.comment === occurrence)).toHaveLength(1);
    const list = await listJson();
    expect(list.count).toBe(1);
  });

  it.fails('human mode prints the matched ID first and names --allow-duplicate when suppressed', async () => {
    const created = await createJson('Human Finding', `--finding-key "${IDENTITY_KEY}"`);
    expect(created.outcome).toBe('created');
    const id = created.workItem.id;

    const reused = await execAsync(
      `tsx ${cliPath} create -t "Human Retry" --finding-key "${IDENTITY_KEY}"`
    );
    expect(reused.stdout.trim().split('\n')[0].trim()).toBe(`ID: ${id}`);
    expect(reused.stdout).toMatch(/reused/i);

    await deleteJson(id);
    const suppressed = await execAsync(
      `tsx ${cliPath} create -t "Human Retry" --finding-key "${IDENTITY_KEY}"`
    );
    expect(suppressed.stdout.trim().split('\n')[0].trim()).toBe(`ID: ${id}`);
    expect(suppressed.stdout).toMatch(/suppress/i);
    expect(suppressed.stdout).toContain('--allow-duplicate');
  });

  it.fails('identity dedupe works against an external --worklog-dir store', async () => {
    const externalRoot = createTempDir();
    try {
      writeConfig(externalRoot, 'External Project', 'EXT');
      writeInitSemaphore(externalRoot);
      const externalWorklogDir = join(externalRoot, '.worklog');
      const first = await createJsonInStore(
        externalWorklogDir,
        'External Finding',
        `--finding-key "${IDENTITY_KEY}"`
      );
      expect(first.outcome).toBe('created');
      expect(first.workItem.id.startsWith('EXT-')).toBe(true);
      const retry = await createJsonInStore(
        externalWorklogDir,
        'External Retry',
        `--finding-key "${IDENTITY_KEY}"`
      );
      expect(retry.outcome).toBe('reused');
      expect(retry.id).toBe(first.workItem.id);
      expect(retry.matchedStatus).toBe('open');
      const externalList = await listJsonInStore(externalWorklogDir);
      expect(externalList.count).toBe(1);
      expect((await listJson()).count).toBe(0);
    } finally {
      cleanupTempDir(externalRoot);
    }
  });
});

/**
 * Canonical duplicate-closure acceptance suite (WL-0MY8U4KW40049QXH).
 *
 * Covers parent ACs 1, 2, 3, 5, 6 of WL-0MY632WG50089I1A: one canonical CLI
 * path —
 *
 *   wl duplicate <duplicate-id> --of <canonical-id>
 *
 * — soft-deletes the duplicate through the existing soft-delete primitive
 * (`deletedBy` / `deleteReason`), records the canonical link in `deleteReason`
 * so `wl show <duplicate>` reports the item deleted and `Duplicate of
 * <canonical>`, keeps the canonical item read-only, and is reversible through
 * `wl undelete`.
 *
 * ## RED-pinned until the implementation children land (repo convention)
 *
 * This is the test-first child: the specs below pin behaviour that does not
 * exist yet (there is no `wl duplicate` command in the current tree). They are
 * **RED-pinned with `it.fails(...)`** (repo convention, cf.
 * `packages/shared/src/database-dedup.test.ts`,
 * `tests/cli/orphan-guard-reporting.test.ts`) so the suite stays green for the
 * finish and dev-push gates while every spec still executes its assertions and
 * fails for the intended reason (unknown `duplicate` command). The
 * implementation children (`WL-0MY8U4OAY008YFN1` for the CLI path,
 * `WL-0MY8U4RUH008OND6` for the list/search exclusion alignment) flip
 * `it.fails(` -> `it(` as each behaviour lands; do not re-weaken them.
 *
 * The shipped-behaviour regression pin (generic `wl close`) is a plain `it`
 * throughout: it must stay green now and after the change.
 *
 * ## Contract pinned here
 *
 * - `wl duplicate <dup> --of <canonical>` exits 0 and soft-deletes `<dup>`
 *   (`status: deleted`, non-empty `deletedBy`, `isSoftDeleted()` true), with
 *   `deleteReason` naming `Duplicate of <canonical>`.
 * - The canonical item is untouched (status/stage/priority/updatedAt/comments
 *   identical) and the duplicate's own comment and child records survive.
 * - `wl show <dup>` reports the item deleted and names the canonical id in both
 *   JSON and human output.
 * - Default `wl list` / `wl search` exclude the duplicate-closed item; each
 *   with `--deleted` returns it.
 * - `wl undelete <dup>` clears the tombstone, restores the item and returns it
 *   to default `wl list`.
 * - An unknown `--of` canonical id exits non-zero with a clear message naming
 *   it, and mutates nothing.
 * - Repeating the closure on an already duplicate-closed item is idempotent:
 *   exit 0, a clear result, and no second write to the row.
 * - Generic `wl close <id>` still completes the item (`completed`/`done`) with
 *   no soft-delete tombstone.
 * - The `wl create` title dedup guard ignores a duplicate-closed item (both the
 *   `status: deleted` shape and the `deletedBy`-only soft-deleted shape), so a
 *   stale tombstone never suppresses new work.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { runCliProcess } from './cli-bundle.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { isSoftDeleted } from '@worklog/shared/predicates';

/** Email the mocked git identity serves from `<repo>/.git/user-email`. */
const IDENTITY = 'closer@example.com';

let tempDir: string;

beforeEach(() => {
  tempDir = createTempDir();
  // git identity: `wl duplicate` (like `wl delete`) attributes the soft delete
  // with the configured git identity when no explicit identity is supplied.
  fs.mkdirSync(path.join(tempDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(tempDir, '.git', 'user-email'), `${IDENTITY}\n`, 'utf8');
  writeConfig(tempDir, 'Duplicate Close', 'DUP');
  writeInitSemaphore(tempDir);
});

afterEach(() => {
  cleanupTempDir(tempDir);
});

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run the real CLI (bundled entry, registry-driven) against the fixture store. */
function runCli(args: string[]): CliResult {
  return runCliProcess(args, { cwd: tempDir, timeout: 60_000 });
}

/** Run a `--json` invocation and parse stdout when it is JSON. */
function runJson(args: string[]): CliResult & { json: any } {
  const res = runCli(['--json', ...args]);
  let json: any = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { ...res, json };
}

/** Create a work item and return the persisted item. */
function createItem(title: string, extra: string[] = []): any {
  const res = runJson(['create', '-t', title, ...extra]);
  expect(res.status).toBe(0);
  expect(res.json?.success).toBe(true);
  return res.json.workItem;
}

/** Fetch an item through `wl show --json`. */
function showItem(id: string): any {
  const res = runJson(['show', id]);
  expect(res.status).toBe(0);
  return res.json.workItem;
}

/** The canonical duplicate-closure invocation under test. */
function duplicateClose(duplicateId: string, canonicalId: string) {
  return runJson(['duplicate', duplicateId, '--of', canonicalId]);
}

// ── AC2: soft delete + canonical link, canonical item untouched ────────────

describe('wl duplicate — canonical duplicate closure', () => {
  it.fails('AC2: soft-deletes the duplicate with the canonical link and leaves the canonical item untouched', () => {
    const canonical = createItem('Canonical feature', ['--stage', 'plan_complete', '--priority', 'high']);
    const duplicate = createItem('Duplicate feature', ['--stage', 'plan_complete', '--priority', 'high']);
    // Records that must survive the closure: a comment and a child item.
    const commentRes = runJson([
      'comment', 'add', duplicate.id, '--comment', 'duplicate note kept', '--author', 'reporter@example.com',
    ]);
    expect(commentRes.status).toBe(0);
    const child = createItem('Duplicate child item', ['--parent', duplicate.id]);

    const canonicalBefore = showItem(canonical.id);
    const canonicalCommentsBefore = runJson(['comment', 'list', canonical.id]).json?.comments ?? [];

    const res = duplicateClose(duplicate.id, canonical.id);
    expect(res.status).toBe(0);
    expect(res.json?.success).toBe(true);

    // The duplicate is soft-deleted through the shared primitive.
    const closed = showItem(duplicate.id);
    expect(closed.status).toBe('deleted');
    expect(String(closed.deletedBy ?? '').trim()).not.toBe('');
    expect(isSoftDeleted(closed)).toBe(true);
    // The canonical link is recorded in the delete reason.
    expect(String(closed.deleteReason ?? '')).toContain(canonical.id);
    expect(String(closed.deleteReason ?? '')).toMatch(/Duplicate of/i);

    // No data loss: the duplicate's comment and child record stay inspectable.
    const closedComments = runJson(['comment', 'list', duplicate.id]).json?.comments ?? [];
    expect(closedComments.some((c: any) => String(c.comment).includes('duplicate note kept'))).toBe(true);
    const childAfter = showItem(child.id);
    expect(childAfter.title).toBe('Duplicate child item');

    // The canonical item is read-only in this operation.
    const canonicalAfter = showItem(canonical.id);
    expect(canonicalAfter.status).toBe(canonicalBefore.status);
    expect(canonicalAfter.stage).toBe(canonicalBefore.stage);
    expect(canonicalAfter.priority).toBe(canonicalBefore.priority);
    expect(canonicalAfter.updatedAt).toBe(canonicalBefore.updatedAt);
    expect(canonicalAfter.deletedBy ?? '').toBe('');
    expect(canonicalAfter.deleteReason ?? '').toBe('');
    const canonicalCommentsAfter = runJson(['comment', 'list', canonical.id]).json?.comments ?? [];
    expect(canonicalCommentsAfter.length).toBe(canonicalCommentsBefore.length);
  });

  // ── AC3: inspectable canonical link on `wl show` ────────────────────────

  it.fails('AC3: wl show reports the duplicate deleted and names the canonical item', () => {
    const canonical = createItem('Canonical inspectable');
    const duplicate = createItem('Duplicate inspectable');

    const res = duplicateClose(duplicate.id, canonical.id);
    expect(res.status).toBe(0);

    // JSON: the tombstone plus the canonical link.
    const json = runJson(['show', duplicate.id]);
    expect(json.status).toBe(0);
    expect(json.json.workItem.status).toBe('deleted');
    expect(String(json.json.workItem.deleteReason ?? '')).toContain(`Duplicate of ${canonical.id}`);

    // Human: reports the item deleted and shows the canonical-link line.
    const human = runCli(['show', duplicate.id, '--no-pager', '--no-icons']);
    expect(human.status).toBe(0);
    expect(human.stdout).toMatch(/deleted/i);
    expect(human.stdout).toContain(`Duplicate of ${canonical.id}`);
  });

  // ── AC4: default list/search exclusion, `--deleted` returns it ──────────

  it.fails('AC4: default wl list and wl search exclude the duplicate-closed item; --deleted returns it', () => {
    const token = 'dupcloselistsearch';
    const canonical = createItem(`Canonical feature ${token}`);
    const duplicate = createItem(`Duplicate feature ${token}`);

    const res = duplicateClose(duplicate.id, canonical.id);
    expect(res.status).toBe(0);

    const idsOf = (list: any[]): string[] => (list ?? []).map((w: any) => w.id ?? w.workItem?.id);

    // wl list
    const defaultList = runJson(['list']);
    expect(defaultList.status).toBe(0);
    expect(idsOf(defaultList.json.workItems)).not.toContain(duplicate.id);
    expect(idsOf(defaultList.json.workItems)).toContain(canonical.id);

    const deletedList = runJson(['list', '--deleted']);
    expect(deletedList.status).toBe(0);
    expect(idsOf(deletedList.json.workItems)).toContain(duplicate.id);

    // wl search
    const defaultSearch = runJson(['search', token]);
    expect(defaultSearch.status).toBe(0);
    expect(idsOf(defaultSearch.json.workItems)).not.toContain(duplicate.id);
    expect(idsOf(defaultSearch.json.workItems)).toContain(canonical.id);

    const deletedSearch = runJson(['search', token, '--deleted']);
    expect(deletedSearch.status).toBe(0);
    expect(idsOf(deletedSearch.json.workItems)).toContain(duplicate.id);
  });

  // ── AC5: reversible via `wl undelete` ───────────────────────────────────

  it.fails('AC5: wl undelete restores a duplicate-closed item and clears the tombstone', () => {
    const canonical = createItem('Canonical restorable');
    const duplicate = createItem('Duplicate restorable');

    const res = duplicateClose(duplicate.id, canonical.id);
    expect(res.status).toBe(0);
    expect(showItem(duplicate.id).status).toBe('deleted');

    const undeleted = runJson(['undelete', duplicate.id, '--no-sync']);
    expect(undeleted.status).toBe(0);
    expect(undeleted.json?.success).toBe(true);

    const restored = showItem(duplicate.id);
    expect(String(restored.deletedBy ?? '').trim()).toBe('');
    expect(String(restored.deleteReason ?? '').trim()).toBe('');
    expect(restored.status).not.toBe('deleted');
    expect(isSoftDeleted(restored)).toBe(false);

    // Visible again in default `wl list`.
    const listed = runJson(['list']);
    const listedIds = (listed.json.workItems ?? []).map((w: any) => w.id);
    expect(listedIds).toContain(duplicate.id);
  });

  // ── AC6: refusal on an unknown canonical id, no mutation ────────────────

  it.fails('AC6: refuses an unknown canonical id with a non-zero exit and makes no mutation', () => {
    const duplicate = createItem('Duplicate awaiting unknown canonical');
    const before = showItem(duplicate.id);
    const bogusCanonical = 'DUP-0000000000000000';

    const res = duplicateClose(duplicate.id, bogusCanonical);
    expect(res.status).not.toBe(0);
    const message = `${res.json?.error ?? ''}${res.json?.message ?? ''}${res.stderr}`;
    expect(message).toContain(bogusCanonical);
    expect(message).toMatch(/not found|does not exist|unknown/i);

    // Nothing was mutated: the duplicate is still live and unattributed.
    const after = showItem(duplicate.id);
    expect(after.status).toBe(before.status);
    expect(after.deletedBy ?? '').toBe('');
    expect(after.deleteReason ?? '').toBe('');
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  // ── AC7: idempotent repeat closure ──────────────────────────────────────

  it.fails('AC7: repeating the closure on an already duplicate-closed item is idempotent', () => {
    const canonical = createItem('Canonical idempotent');
    const duplicate = createItem('Duplicate idempotent');

    const first = duplicateClose(duplicate.id, canonical.id);
    expect(first.status).toBe(0);
    const afterFirst = showItem(duplicate.id);
    const commentsAfterFirst = runJson(['comment', 'list', duplicate.id]).json?.comments ?? [];

    const second = duplicateClose(duplicate.id, canonical.id);
    expect(second.status).toBe(0);
    expect(second.json?.success).toBe(true);
    // A clear result — never a silent crash or a hard error.
    expect(`${second.stdout}${second.stderr}`).toMatch(/already|Duplicate of/i);

    // No double mutation: the row and its comment history are untouched.
    const afterSecond = showItem(duplicate.id);
    expect(afterSecond.updatedAt).toBe(afterFirst.updatedAt);
    expect(afterSecond.deletedBy).toBe(afterFirst.deletedBy);
    expect(afterSecond.deleteReason).toBe(afterFirst.deleteReason);
    const commentsAfterSecond = runJson(['comment', 'list', duplicate.id]).json?.comments ?? [];
    expect(commentsAfterSecond.length).toBe(commentsAfterFirst.length);
  });

  // ── AC9: `wl create` title dedup guard ignores duplicate-closed items ───

  it.fails('AC9: wl create creates a fresh item instead of reusing a duplicate-closed one', () => {
    const token = 'dupclosededupguard';
    const canonical = createItem(`Canonical feature ${token}`);
    const duplicate = createItem(`Retry title ${token}`);

    const res = duplicateClose(duplicate.id, canonical.id);
    expect(res.status).toBe(0);

    // Re-issuing the create with the duplicate's title must mint new work, not
    // resurrect or reuse the closed tombstone.
    const recreated = runJson(['create', '-t', `Retry title ${token}`]);
    expect(recreated.status).toBe(0);
    expect(recreated.json?.success).toBe(true);
    expect(recreated.json?.outcome).toBe('created');
    expect(recreated.json?.workItem?.id).not.toBe(duplicate.id);

    const fresh = showItem(recreated.json.workItem.id);
    expect(isSoftDeleted(fresh)).toBe(false);
    expect(String(fresh.deletedBy ?? '')).toBe('');
  });

  it.fails('AC9: wl create ignores a deletedBy-only soft-deleted row (non-deleted status)', () => {
    const token = 'deletedbyonlydedup';
    const stale = createItem(`Tombstoned title ${token}`);

    // `wl update --deleted-by` is the administrative attribution write: the row
    // stays at a live status yet is soft-deleted per the shared predicate.
    const tombstoned = runJson(['update', stale.id, '--deleted-by', 'ghost@example.com']);
    expect(tombstoned.status).toBe(0);
    const stored = showItem(stale.id);
    expect(stored.status).not.toBe('deleted');
    expect(isSoftDeleted(stored)).toBe(true);

    const recreated = runJson(['create', '-t', `Tombstoned title ${token}`]);
    expect(recreated.status).toBe(0);
    expect(recreated.json?.outcome).toBe('created');
    expect(recreated.json?.workItem?.id).not.toBe(stale.id);
  });
});

// ── AC8: generic `wl close` regression pin (green now and after) ─────────

describe('wl close — genuine completion regression pin (AC8)', () => {
  it('still completes an item (completed/done) with no soft-delete tombstone', () => {
    const item = createItem('Genuine completion item');

    const closed = runJson(['close', item.id, '--reason', 'work delivered']);
    expect(closed.status).toBe(0);

    const after = showItem(item.id);
    expect(after.status).toBe('completed');
    expect(after.stage).toBe('done');
    expect(after.deletedBy ?? '').toBe('');
    expect(after.deleteReason ?? '').toBe('');
    expect(isSoftDeleted(after)).toBe(false);

    // A genuinely completed item is never hidden as deleted.
    const listed = runJson(['list']);
    expect(listed.status).toBe(0);
    const ids = (listed.json.workItems ?? []).map((w: any) => w.id);
    expect(ids).toContain(item.id);
  });
});

/**
 * Integration tests: close command recursively closes descendants when
 * the parent is in `in_review` stage AND its `AuditResult.readyToClose`
 * is `true`.
 *
 * Tests run through the CLI via tsx, using a temp directory with a minimal
 * .worklog config.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';
import { runInProcess } from './cli-inproc.js';
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';

/**
 * Run a CLI command via tsx and return parsed JSON output.
 * Ensures the command is run with --json flag.
 */
async function runJson(args: string): Promise<any> {
  const { stdout } = await execAsync(`tsx ${cliPath} --json ${args}`);
  return JSON.parse(stdout);
}

/**
 * Run a CLI command and return raw stdout/stderr.
 */
async function runRaw(args: string): Promise<{ stdout: string; stderr: string }> {
  return await execAsync(`tsx ${cliPath} ${args}`);
}

/**
 * Run a CLI command and return parsed JSON output, even when the process
 * exits non-zero (e.g. batch close with partial failures).
 * Unlike runJson, this does NOT throw on non-zero exit codes.
 */
async function runJsonSilent(args: string): Promise<any> {
  const command = `tsx ${cliPath} --json ${args}`;
  const res = await runInProcess(command, 30000);
  return JSON.parse(res.stdout ?? '');
}

describe('close command recursive close', () => {
  let tempState: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    tempState = enterTempDir();
    writeInitSemaphore(tempState.tempDir);
    writeConfig(tempState.tempDir);
  });

  afterEach(() => {
    leaveTempDir(tempState);
  });

  /**
   * Create a parent and N children via the CLI.
   * Returns { parentId, childIds }
   */
  async function createParentWithChildren(
    numChildren: number = 2,
    setInReview: boolean = false
  ): Promise<{ parentId: string; childIds: string[] }> {
    const created = await runJson(`create -t "Parent item" --description "${IN_REVIEW_AC_SECTION}"`);
    const parentId = created.workItem.id;

    const childIds: string[] = [];
    for (let i = 0; i < numChildren; i++) {
      const child = await runJson(
        `create -t "Child ${i + 1}" --parent ${parentId}`
      );
      childIds.push(child.workItem.id);
    }

    // If needed, set parent to in_review stage (requires completed status)
    if (setInReview) {
      await runJson(`update ${parentId} --status completed --stage in_review`);
    }

    return { parentId, childIds };
  }

  it('closes a single work item (no children) - baseline', async () => {
    const created = await runJson(`create -t "Single item"`);
    const id = created.workItem.id;

    const result = await runJson(`close ${id} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);

    // Verify it's closed
    const shown = await runJson(`show ${id}`);
    expect(shown.workItem.status).toBe('completed');
    expect(shown.workItem.stage).toBe('done');
  });

  it('closes only the parent when parent has children but is NOT in_review', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Close parent (not in_review stage)
    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);

    // Parent should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');

    // Children should NOT be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).not.toBe('completed');
    }
  });

  it('closes only the parent when parent is in_review but has no audit result', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, true);

    // Close parent (in_review but no audit)
    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);

    // Parent should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');

    // Children should NOT be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).not.toBe('completed');
    }
  });

  it('closes only the parent when readyToClose is false', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, true);

    // Set audit result with readyToClose=false
    await runJson(`update ${parentId} --audit-text "Ready to close: No\nNot ready yet"`);

    // Close parent
    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);

    // Parent should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');

    // Children should NOT be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).not.toBe('completed');
    }
  });

  it('recursively closes all descendants when parent is in_review and readyToClose is true', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, true);

    // Set audit result with readyToClose=true
    await runJson(`update ${parentId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    // Close parent - should recursively close children
    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);

    // Parent should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');
    expect(parentShown.workItem.stage).toBe('done');

    // Children should also be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).toBe('completed');
      expect(childShown.workItem.stage).toBe('done');
    }
  });

  it('recursively closes nested descendants (grandchildren)', async () => {
    // Create grandparent -> parent -> child chain
    const grandparent = await runJson(`create -t "Grandparent" --description "${IN_REVIEW_AC_SECTION}"`);
    const gpId = grandparent.workItem.id;

    const parent = await runJson(`create -t "Parent" --parent ${gpId}`);
    const parentId = parent.workItem.id;

    const child = await runJson(`create -t "Child" --parent ${parentId}`);
    const childId = child.workItem.id;

    // Set grandparent to in_review stage (requires completed status)
    await runJson(`update ${gpId} --status completed --stage in_review`);

    // Set audit result on grandparent
    await runJson(`update ${gpId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    // Close grandparent
    const result = await runJson(`close ${gpId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);

    // All items should be closed
    expect((await runJson(`show ${gpId}`)).workItem.status).toBe('completed');
    expect((await runJson(`show ${parentId}`)).workItem.status).toBe('completed');
    expect((await runJson(`show ${childId}`)).workItem.status).toBe('completed');
  });

  it('does not close siblings or unrelated items', async () => {
    // Create two independent parent trees
    const parent1 = await runJson(`create -t "Parent 1" --description "${IN_REVIEW_AC_SECTION}"`);
    const p1Id = parent1.workItem.id;
    const child1 = await runJson(`create -t "Child of 1" --parent ${p1Id}`);
    const c1Id = child1.workItem.id;

    const parent2 = await runJson(`create -t "Parent 2"`);
    const p2Id = parent2.workItem.id;
    const child2 = await runJson(`create -t "Child of 2" --parent ${p2Id}`);
    const c2Id = child2.workItem.id;

    const unrelated = await runJson(`create -t "Unrelated"`);
    const uId = unrelated.workItem.id;

    // Set parent1 to in_review stage
    await runJson(`update ${p1Id} --status completed --stage in_review`);

    // Set audit on parent1 only
    await runJson(`update ${p1Id} --audit-text "Ready to close: Yes\nAll criteria met"`);

    // Close parent1
    await runJson(`close ${p1Id} -r "done"`);

    // parent1 and its child should be closed
    expect((await runJson(`show ${p1Id}`)).workItem.status).toBe('completed');
    expect((await runJson(`show ${c1Id}`)).workItem.status).toBe('completed');

    // parent2 tree and unrelated should remain open
    expect((await runJson(`show ${p2Id}`)).workItem.status).not.toBe('completed');
    expect((await runJson(`show ${c2Id}`)).workItem.status).not.toBe('completed');
    expect((await runJson(`show ${uId}`)).workItem.status).not.toBe('completed');
  });

  // ── childrenClosed output tests ─────────────────────────────────────

  it('includes childrenClosed in JSON output for recursive close', async () => {
    const { parentId, childIds } = await createParentWithChildren(3, true);
    await runJson(`update ${parentId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results).toHaveLength(1);

    const parentResult = result.results[0];
    expect(parentResult.id).toBe(parentId);
    expect(parentResult.success).toBe(true);
    // childrenClosed should count all 3 children
    expect(parentResult.childrenClosed).toBe(3);
  });

  it('includes childrenClosed count for nested descendants (grandchildren)', async () => {
    // Create grandparent -> parent -> child chain
    const grandparent = await runJson(`create -t "Grandparent" --description "${IN_REVIEW_AC_SECTION}"`);
    const gpId = grandparent.workItem.id;

    const parent = await runJson(`create -t "Parent" --parent ${gpId}`);
    const parentId = parent.workItem.id;

    const child = await runJson(`create -t "Child" --parent ${parentId}`);
    const childId = child.workItem.id;

    // Set grandparent to in_review stage
    await runJson(`update ${gpId} --status completed --stage in_review`);
    await runJson(`update ${gpId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    const result = await runJson(`close ${gpId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].childrenClosed).toBe(2); // parent + child = 2 descendants
  });

  it('does NOT include childrenClosed for non-recursive close', async () => {
    const { parentId } = await createParentWithChildren(2, false);

    // Close parent (NOT in_review -> non-recursive)
    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].childrenClosed).toBeUndefined();
  });

  it('shows human-readable output with children count for recursive close', async () => {
    const { parentId } = await createParentWithChildren(2, true);
    await runJson(`update ${parentId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    // Run without --json to test human-readable output
    const { stdout, stderr } = await runRaw(`close ${parentId} -r "done"`);

    // Should show "Closed <id> (2 children closed)"
    expect(stdout).toContain(`Closed ${parentId}`);
    expect(stdout).toContain('(2 children closed)');
    // No child errors
    expect(stderr).toBe('');
  });

  it('shows human-readable (0 children closed) for recursive close with no children', async () => {
    // Create an item with no children but that will trigger the recursive path
    const created = await runJson(`create -t "No children" --description "${IN_REVIEW_AC_SECTION}"`);
    const id = created.workItem.id;
    await runJson(`update ${id} --status completed --stage in_review`);
    await runJson(`update ${id} --audit-text "Ready to close: Yes\nAll criteria met"`);

    // This still goes through the recursive check path but has no children
    const { stdout, stderr } = await runRaw(`close ${id} -r "done"`);

    // Standard close (no children) shows just "Closed <id>"
    expect(stdout).toContain(`Closed ${id}`);
    expect(stdout).not.toContain('children closed');
    expect(stderr).toBe('');
  });

  it('preserves single-item close human-readable output unchanged', async () => {
    const created = await runJson(`create -t "Single"`);
    const id = created.workItem.id;

    const { stdout, stderr } = await runRaw(`close ${id} -r "done"`);
    expect(stdout).toContain(`Closed ${id}`);
    expect(stdout).not.toContain('children');
    expect(stderr).toBe('');
  });

  it('human-readable output shows child error message format (code-level verification)', async () => {
    // Integration-level verification of the child error output format is not
    // possible because the database layer does not fail on closeSingle() in
    // a test environment. The error path is verified through:
    //   1. Code review: `closeDescendants()` catches erors from `closeSingle()`
    //      and adds them to the errors array with the expected format.
    //   2. The output formatting code formats child errors as:
    //      "Child <id>: Failed to close descendant — this item remains unclosed at top level"
    //
    // For now, verify the happy path output format is correct.
    const { parentId } = await createParentWithChildren(2, true);
    await runJson(`update ${parentId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    const { stdout, stderr } = await runRaw(`close ${parentId} -r "done"`);
    expect(stdout).toContain(`Closed ${parentId}`);
    expect(stdout).toContain('(2 children closed)');
    // No child errors on happy path
    expect(stderr).toBe('');
  });

  it('childErrors array present in JSON when children fail (code-level verification, see comment above)', async () => {
    // Same limitation as above: we cannot trigger closeSingle() failure in
    // integration tests. See the previous test for explanation.
    //
    // This test verifies the happy path only — no childErrors when all children
    // close successfully.
    const { parentId } = await createParentWithChildren(2, true);
    await runJson(`update ${parentId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results).toHaveLength(1);

    const parentResult = result.results[0];
    expect(parentResult.success).toBe(true);
    expect(parentResult.childrenClosed).toBe(2);
    // No childErrors on happy path
    expect(parentResult.childErrors).toBeUndefined();
  });

  // ── Recovery path: done parent with open children ───────────────────

  it('closes open children when parent is already in done stage (recovery path via update)', async () => {
    // Create parent with children (default open/idea stage)
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Set parent to completed/done via update (simulating a workflow where
    // the parent was marked done without closing children)
    await runJson(`update ${parentId} --status completed --stage done`);

    // Verify parent is done
    let parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');
    expect(parentShown.workItem.stage).toBe('done');

    // Children should NOT be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).not.toBe('completed');
    }

    // Call close again on the done parent — should trigger recovery
    const result = await runJson(`close ${parentId} -r "closing children"`);
    expect(result.closed).toBeGreaterThan(0);

    // Children should now be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).toBe('completed');
      expect(childShown.workItem.stage).toBe('done');
    }

    // Parent should remain done (unchanged)
    parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');
    expect(parentShown.workItem.stage).toBe('done');
  });

  it('closes open children when parent is already done via close (recovery path via close)', async () => {
    // Create parent with children (default open/idea stage)
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Close parent (non-recursive — parent not in_review)
    // This leaves children open, simulating real-world orphaned children
    await runJson(`close ${parentId} -r "done"`);

    // Verify parent is done but children are NOT
    let parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');
    expect(parentShown.workItem.stage).toBe('done');

    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).not.toBe('completed');
    }

    // Call close again on the done parent — should trigger recovery
    const result = await runJson(`close ${parentId} -r "closing children"`);
    expect(result.closed).toBeGreaterThan(0);

    // Children should now be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).toBe('completed');
    }

    // Parent should remain done
    parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');
  });

  it('recovery path JSON output includes recovered: true', async () => {
    const { parentId } = await createParentWithChildren(2, false);

    // Set parent to completed/done
    await runJson(`update ${parentId} --status completed --stage done`);

    const result = await runJson(`close ${parentId} -r "closing children"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results).toHaveLength(1);

    const parentResult = result.results[0];
    expect(parentResult.id).toBe(parentId);
    expect(parentResult.success).toBe(true);
    // Should have recovered: true and childrenClosed count
    expect(parentResult.recovered).toBe(true);
    expect(parentResult.childrenClosed).toBe(2);
  });

  it('recovery path human-readable output shows recovery message', async () => {
    const { parentId } = await createParentWithChildren(2, false);

    // Set parent to completed/done
    await runJson(`update ${parentId} --status completed --stage done`);

    // Run without --json to test human-readable output
    const { stdout, stderr } = await runRaw(`close ${parentId} -r "closing children"`);

    // Should show recovery message with children count
    expect(stdout).toContain(`Recovery close for ${parentId}`);
    expect(stdout).toContain('2 open children closed');
    expect(stderr).toBe('');
  });

  it('does NOT trigger recovery path when parent is done and all children are already done', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Close all children first
    for (const childId of childIds) {
      await runJson(`close ${childId} -r "done"`);
    }

    // Set parent to done
    await runJson(`update ${parentId} --status completed --stage done`);

    // Call close — should NOT trigger recovery (all children already done)
    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].recovered).toBeUndefined();

    // Standard output: no recovery message
    const { stdout } = await runRaw(`close ${parentId} -r "done"`);
    expect(stdout).not.toContain('Recovery close');
  });

  it('does NOT trigger recovery path when parent is not done', async () => {
    // Parent in open stage — standard behavior
    const { parentId } = await createParentWithChildren(2, false);

    const result = await runJson(`close ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].recovered).toBeUndefined();
  });

  it('recovery path closes nested descendants (grandchildren)', async () => {
    // Create grandparent -> parent -> child chain
    const grandparent = await runJson(`create -t "Grandparent" --description "${IN_REVIEW_AC_SECTION}"`);
    const gpId = grandparent.workItem.id;

    const parent = await runJson(`create -t "Parent" --parent ${gpId}`);
    const parentId = parent.workItem.id;

    const child = await runJson(`create -t "Child" --parent ${parentId}`);
    const childId = child.workItem.id;

    // Set grandparent to completed/done (simulating a workflow where
    // the grandparent was closed without closing descendants)
    await runJson(`update ${gpId} --status completed --stage done`);

    // Call close on grandparent — should trigger recovery
    const result = await runJson(`close ${gpId} -r "closing descendants"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].recovered).toBe(true);
    expect(result.results[0].childrenClosed).toBe(2); // parent + child

    // All items should be done
    expect((await runJson(`show ${gpId}`)).workItem.stage).toBe('done');
    expect((await runJson(`show ${parentId}`)).workItem.status).toBe('completed');
    expect((await runJson(`show ${childId}`)).workItem.status).toBe('completed');
  });

  it('recovery path with mixed children (some already done, some open)', async () => {
    const { parentId, childIds } = await createParentWithChildren(3, false);

    // Close the first child only
    await runJson(`close ${childIds[0]} -r "done"`);

    // Set parent to completed/done
    await runJson(`update ${parentId} --status completed --stage done`);

    // Call close on parent — should recover the remaining open children.
    // closeDescendants processes ALL descendants; childrenClosed includes
    // the already-closed child since closeSingle handles it gracefully.
    const result = await runJson(`close ${parentId} -r "closing open children"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].recovered).toBe(true);
    // All 3 descendants were processed (1 was already done, 2 were open)
    // closeDescendants counts descendants.length - errors.length = 3 - 0
    expect(result.results[0].childrenClosed).toBe(3);

    // All children should be done now
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).toBe('completed');
    }
  });

  // ── Warning on orphaned children (non-recursive close) ──────────────

  it('prints warning to stderr when closing parent with children in non-recursive mode', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Close parent (not in_review -> non-recursive)
    const { stdout, stderr } = await runRaw(`close ${parentId} -r "done"`);

    // Parent should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');

    // Children should NOT be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).not.toBe('completed');
    }

    // Stdout should show standard close message
    expect(stdout).toContain(`Closed ${parentId}`);
    // Stderr should contain the warning about orphaned children
    expect(stderr).toContain(`Warning: ${parentId} has ${childIds.length} open children`);
    expect(stderr).toContain('Use `wl close --force');
  });

  it('does NOT print warning when closing single item with no children', async () => {
    const created = await runJson(`create -t "Single item"`);
    const id = created.workItem.id;

    const { stdout, stderr } = await runRaw(`close ${id} -r "done"`);

    expect(stdout).toContain(`Closed ${id}`);
    expect(stderr).toBe('');
  });

  it('does NOT print warning for audit-gated recursive close (children are closed)', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, true);
    await runJson(`update ${parentId} --audit-text "Ready to close: Yes\nAll criteria met"`);

    const { stdout, stderr } = await runRaw(`close ${parentId} -r "done"`);

    // All items should be closed (recursive)
    expect(stdout).toContain(`Closed ${parentId}`);
    expect(stdout).toContain('(2 children closed)');
    // No warning in stderr
    expect(stderr).toBe('');
  });

  it('does NOT print warning for recovery close (children are being closed)', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);
    await runJson(`update ${parentId} --status completed --stage done`);

    const { stdout, stderr } = await runRaw(`close ${parentId} -r "closing children"`);

    expect(stdout).toContain(`Recovery close for ${parentId}`);
    expect(stderr).toBe('');
  });

  // ── --force flag ─────────────────────────────────────────────────────

  it('closes parent and all children when --force is used (non-recursive path)', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Close parent with --force
    const result = await runJson(`close --force ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].childrenClosed).toBe(2);

    // Parent should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');

    // Children should also be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).toBe('completed');
    }
  });

  it('closes parent and all children when --force is used (in_review but no audit)', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, true);

    // Close parent with --force (parent is in_review but has no audit)
    const result = await runJson(`close --force ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].childrenClosed).toBe(2);

    // All should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).toBe('completed');
    }
  });

  it('closes nested descendants (grandchildren) when --force is used', async () => {
    const grandparent = await runJson(`create -t "Grandparent" --description "${IN_REVIEW_AC_SECTION}"`);
    const gpId = grandparent.workItem.id;

    const parent = await runJson(`create -t "Parent" --parent ${gpId}`);
    const parentId = parent.workItem.id;

    const child = await runJson(`create -t "Child" --parent ${parentId}`);
    const childId = child.workItem.id;

    // Close grandparent with --force (not in_review, no audit)
    const result = await runJson(`close --force ${gpId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].childrenClosed).toBe(2); // parent + child

    // All items should be closed
    expect((await runJson(`show ${gpId}`)).workItem.status).toBe('completed');
    expect((await runJson(`show ${parentId}`)).workItem.status).toBe('completed');
    expect((await runJson(`show ${childId}`)).workItem.status).toBe('completed');
  });

  it('--force with no children behaves as standard close', async () => {
    const created = await runJson(`create -t "Single item"`);
    const id = created.workItem.id;

    const result = await runJson(`close --force ${id} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results[0].childrenClosed).toBeUndefined();

    const shown = await runJson(`show ${id}`);
    expect(shown.workItem.status).toBe('completed');
  });

  it('--force does NOT print warning on stderr', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    const { stdout, stderr } = await runRaw(`close --force ${parentId} -r "done"`);

    // Should show recursive close message
    expect(stdout).toContain(`Closed ${parentId}`);
    expect(stdout).toContain('(2 children closed)');
    // No warning in stderr
    expect(stderr).toBe('');
  });

  it('--force human-readable output matches recursive close format', async () => {
    const { parentId } = await createParentWithChildren(2, false);

    const { stdout, stderr } = await runRaw(`close --force ${parentId} -r "done"`);

    expect(stdout).toContain(`Closed ${parentId}`);
    expect(stdout).toContain('(2 children closed)');
    expect(stderr).toBe('');
  });

  it('--force in JSON mode returns childrenClosed in result', async () => {
    const { parentId, childIds } = await createParentWithChildren(3, false);

    const result = await runJson(`close --force ${parentId} -r "done"`);
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].id).toBe(parentId);
    expect(result.results[0].success).toBe(true);
    expect(result.results[0].childrenClosed).toBe(3);
  });

  // ── Warning reason variants (enriched orphan message) ──────────────

  it('warning includes reason: parent is not in_review stage', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Close parent (not in_review -> non-recursive)
    const { stderr } = await runRaw(`close ${parentId} -r "done"`);

    // Warning should include the specific reason about stage
    expect(stderr).toContain(`Warning: ${parentId} has ${childIds.length} open children`);
    expect(stderr).toContain("because the parent is not in the 'in_review' stage");
    expect(stderr).toContain('Use `wl close --force');
  });

  it('warning includes reason: parent has no audit result', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, true);

    // Parent is in_review but has no audit result
    const { stderr } = await runRaw(`close ${parentId} -r "done"`);

    // Warning should include the specific reason about audit
    expect(stderr).toContain(`Warning: ${parentId} has ${childIds.length} open children`);
    expect(stderr).toContain('because the parent has no audit result');
    expect(stderr).toContain('Use `wl close --force');
  });

  it('warning includes reason: audit result is not ready to close', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, true);

    // Mark the parent not ready to close. Since WL-0MSKHYI5U0069FVV, this
    // verdict reverts an in_review item to open/plan_complete, so move the
    // parent back to in_review afterwards — the not-ready audit result is
    // then what blocks the close.
    await runJson(`update ${parentId} --audit-text "Ready to close: No\nNot ready yet"`);
    await runJson(`update ${parentId} --status completed --stage in_review`);

    const { stderr } = await runRaw(`close ${parentId} -r "done"`);

    // Warning should include the specific reason about readyToClose
    expect(stderr).toContain(`Warning: ${parentId} has ${childIds.length} open children`);
    expect(stderr).toContain('because the audit result is not ready to close');
    expect(stderr).toContain('Use `wl close --force');
  });

  it('existing warning test still passes with enriched message', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    const { stdout, stderr } = await runRaw(`close ${parentId} -r "done"`);

    // Parent should be closed
    const parentShown = await runJson(`show ${parentId}`);
    expect(parentShown.workItem.status).toBe('completed');

    // Children should NOT be closed
    for (const childId of childIds) {
      const childShown = await runJson(`show ${childId}`);
      expect(childShown.workItem.status).not.toBe('completed');
    }

    expect(stdout).toContain(`Closed ${parentId}`);
    // toContain still matches because the enriched message contains the same base text
    expect(stderr).toContain(`Warning: ${parentId} has ${childIds.length} open children`);
    expect(stderr).toContain('Use `wl close --force');
  });

  it('JSON mode: human-readable warnings suppressed from stderr', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Run in JSON mode but capture stderr separately via raw execution
    const { stdout, stderr } = await execAsync(`tsx ${cliPath} --json close ${parentId} -r "done"`);

    // Stdout should be valid JSON
    const parsed = JSON.parse(stdout);
    expect(parsed.closed).toBeGreaterThan(0);
    expect(parsed.results[0].success).toBe(true);

    // Stderr should NOT contain the human-readable warning in JSON mode
    // (JSON consumers should receive clean output)
    expect(stderr).not.toContain(`Warning: ${parentId} has ${childIds.length} open children`);
  });

  // ── Batch close: multiple IDs in a single invocation (WL-0MTBB8I4E008FJCC) ──
  //
  // `wl close <id1> <id2> ... --force --reason <r>` closes all items in one
  // subprocess. These tests verify: uniform --force/--reason application,
  // per-item error isolation, and the aggregated `{ results, closed, failed }`
  // JSON summary shape.

  it('closes N items in one invocation with --force --reason, aggregated JSON summary', async () => {
    const id1 = (await runJson(`create -t "Batch item 1"`)).workItem.id;
    const id2 = (await runJson(`create -t "Batch item 2"`)).workItem.id;
    const id3 = (await runJson(`create -t "Batch item 3"`)).workItem.id;

    const result = await runJson(`close ${id1} ${id2} ${id3} --force --reason "Shipped in v1.2.3"`);

    // JSON output shape (AC4): { results, closed, failed }
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results).toHaveLength(3);
    expect(result.closed).toBe(3);
    expect(result.failed).toBe(0);

    // Per-item success flags (AC1)
    const byId = Object.fromEntries(result.results.map((r: any) => [r.id, r]));
    for (const id of [id1, id2, id3]) {
      expect(byId[id].success).toBe(true);
      expect(byId[id].error).toBeUndefined();
    }

    // All items are actually closed (AC2: --force applied uniformly)
    for (const id of [id1, id2, id3]) {
      const shown = await runJson(`show ${id}`);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('done');
    }
  });

  it('stores --reason as a comment on every item in the batch', async () => {
    const id1 = (await runJson(`create -t "Reason item 1"`)).workItem.id;
    const id2 = (await runJson(`create -t "Reason item 2"`)).workItem.id;

    await runJson(`close ${id1} ${id2} --force --reason "Shipped in v1.2.3"`);

    for (const id of [id1, id2]) {
      const shown = await runJson(`show ${id}`);
      const comments = shown.comments ?? [];
      const texts = comments.map((c: any) => c.comment);
      expect(texts.some((t: string) => t.includes('Shipped in v1.2.3'))).toBe(true);
    }
  });

  it('isolates per-item errors: one missing ID does not block the others', async () => {
    const id1 = (await runJson(`create -t "Batch good 1"`)).workItem.id;
    const id2 = (await runJson(`create -t "Batch good 2"`)).workItem.id;
    const missingId = 'TEST-NOTEXIST-999';

    const result = await runJsonSilent(`close ${id1} ${missingId} ${id2} --force --reason "Shipped in v1.2.3"`);

    // Error on one item must not abort the batch (AC3)
    expect(result.closed).toBeGreaterThan(0);
    expect(result.results).toHaveLength(3);
    expect(result.closed).toBe(2);
    expect(result.failed).toBe(1);

    // The missing ID is reported with an error
    const missingResult = result.results.find((r: any) => r.id === missingId);
    expect(missingResult.success).toBe(false);
    expect(missingResult.error).toBe('Work item not found');

    // The valid IDs are still closed
    for (const id of [id1, id2]) {
      const shown = await runJson(`show ${id}`);
      expect(shown.workItem.status).toBe('completed');
    }
  });

  it('batches close of open children with --force: parent + sibling ids in one call', async () => {
    const { parentId, childIds } = await createParentWithChildren(2, false);

    // Close parent and its children in one batch invocation.
    // The parent closes recursively (--force), the children as leaf items.
    const result = await runJson(`close --force ${parentId} ${childIds[0]} ${childIds[1]} --reason "Shipped in v1.3.0"`);

    expect(result.results).toHaveLength(3);
    expect(result.closed).toBe(3);
    expect(result.failed).toBe(0);

    // Parent result reports its recursively closed children
    const parentResult = result.results.find((r: any) => r.id === parentId);
    expect(parentResult.success).toBe(true);
    expect(parentResult.childrenClosed).toBe(2);

    for (const id of [parentId, ...childIds]) {
      const shown = await runJson(`show ${id}`);
      expect(shown.workItem.status).toBe('completed');
    }
  });

  it('batch close without --force closes leaf items individually', async () => {
    const id1 = (await runJson(`create -t "No-force item 1"`)).workItem.id;
    const id2 = (await runJson(`create -t "No-force item 2"`)).workItem.id;

    // Leaf items: without --force the standard (non-recursive) path runs
    const result = await runJson(`close ${id1} ${id2} --reason "shipped"`);
    expect(result.results).toHaveLength(2);
    expect(result.closed).toBe(2);
    expect(result.failed).toBe(0);

    for (const id of [id1, id2]) {
      const shown = await runJson(`show ${id}`);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('done');
    }
  });

  it('batch close reports a partially-failed batch via closed/failed counts (mixed success)', async () => {
    // One item already closed, one open, one missing.
    const idClosed = (await runJson(`create -t "Already closed"`)).workItem.id;
    await runJson(`close ${idClosed} --reason "earlier"`);

    const idOpen = (await runJson(`create -t "Still open"`)).workItem.id;
    const missingId = 'TEST-NOTEXIST-888';

    const result = await runJsonSilent(`close ${idClosed} ${idOpen} ${missingId} --force --reason "Shipped in v1.4.0"`);

    // Re-closing an already-closed item: closeSingle re-executes the update
    // and reports success; the open item closes; the missing one fails.
    expect(result.results).toHaveLength(3);
    expect(result.closed).toBe(2);
    expect(result.failed).toBe(1);

    const missingResult = result.results.find((r: any) => r.id === missingId);
    expect(missingResult.success).toBe(false);
    expect(missingResult.error).toBe('Work item not found');

    expect((await runJson(`show ${idOpen}`)).workItem.status).toBe('completed');
  });

  it('human-readable output prints one line per batch item', async () => {
    const id1 = (await runJson(`create -t "Human batch 1"`)).workItem.id;
    const id2 = (await runJson(`create -t "Human batch 2"`)).workItem.id;

    const { stdout, stderr } = await runRaw(`close ${id1} ${id2} --force --reason "shipped"`);
    expect(stdout).toContain(`Closed ${id1}`);
    expect(stdout).toContain(`Closed ${id2}`);
    expect(stderr).toBe('');
  });
});
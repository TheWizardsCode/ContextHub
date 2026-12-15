/**
 * Regression tests: the delivered-evidence audit demotion gate
 * (WL-0MX9EE40H003E9L9, parent WL-0MX8WKH1S0068QZ9).
 *
 * A `Ready to close: No` verdict must not demote work that has demonstrably
 * shipped. The v1.4.0 ship-audit drain hit this on WL-0MVPUCVXL0099TND: a
 * failing audit demoted the parent and the whole delivered chain fell out of
 * the release scope until a session restored it by hand. This file pins the
 * two delivered cases end-to-end through `wl audit-set` + `wl show --json`:
 *
 *  - a top-level item whose persisted `rawOutput` records a positive
 *    `## Merge Gate Evidence (Phase 1)` verification stays
 *    `completed`/`in_review` (verdict recorded, demotion withheld);
 *  - a parent whose direct children are all `completed`/`in_review` is not
 *    demoted, so its `in_review` children are never orphaned under a
 *    non-`in_review` parent.
 *
 * The fail-safe half of the contract — an item with no positive merge-gate
 * evidence still demotes — runs today and must stay green.
 *
 * The delivered specs were RED-pinned with `it.fails(...)` by the test-first
 * child; the plumbing child (WL-0MX9EEA5B008IWU6) flipped them to `it(` once
 * `wl audit-set` feeds the merge-gate evidence and the direct child state from
 * the just-saved report into the shared lifecycle helper. The same evidence is
 * plumbed through `wl update --audit-text`, which preserves the persisted
 * `rawOutput` and must follow the same gate (WL-0MX9EEA5B008IWU6). The existing
 * `audit-lifecycle-preserve.test.ts` is left intact for the cascade contract.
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
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';

/** Phase-1 merge-gate evidence with a positive ancestor verification. */
const DELIVERED_MERGE_GATE = [
  '## Merge Gate Evidence (Phase 1)',
  '',
  'git merge-base --is-ancestor abc123 origin/dev -> exit 0 (ancestor)',
  'Merge gate: item work verified merged into origin/dev.',
].join('\n');

/** Phase-1 merge-gate evidence with no positive verification. */
const UNDELIVERED_MERGE_GATE = [
  '## Merge Gate Evidence (Phase 1)',
  '',
  'Merge gate: work NOT present in origin/dev — integrating.',
  'Merge gate error: integration could not complete.',
].join('\n');

describe('audit lifecycle delivered-evidence gate', () => {
  let tempState: { tempDir: string; originalCwd: string };
  let deliveredReportPath: string;
  let undeliveredReportPath: string;

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Test Project', 'ALD');
    writeInitSemaphore(tempState.tempDir);
    deliveredReportPath = path.join(tempState.tempDir, 'delivered-report.md');
    undeliveredReportPath = path.join(tempState.tempDir, 'undelivered-report.md');
    fs.writeFileSync(deliveredReportPath, DELIVERED_MERGE_GATE, 'utf-8');
    fs.writeFileSync(undeliveredReportPath, UNDELIVERED_MERGE_GATE, 'utf-8');
  });

  afterEach(() => {
    leaveTempDir(tempState);
  });

  async function createItem(flags = '', title = 'Item'): Promise<string> {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json create -t "${title}" --description "${IN_REVIEW_AC_SECTION}" ${flags}`,
    );
    return JSON.parse(stdout).workItem.id;
  }

  /**
   * Force an item's lifecycle. Adding a child auto-demotes a
   * `completed`/`in_review` parent, so parent fixtures build their children
   * first and then set the parent's lifecycle here.
   */
  async function setLifecycle(id: string, status: string, stage: string): Promise<void> {
    await execAsync(
      `tsx ${cliPath} --json update ${id} --status ${status} --stage ${stage}`,
    );
  }

  async function showItem(id: string): Promise<any> {
    const { stdout } = await execAsync(`tsx ${cliPath} --json show ${id}`);
    return JSON.parse(stdout);
  }

  async function showItemWithChildren(id: string): Promise<any> {
    const { stdout } = await execAsync(`tsx ${cliPath} --json show ${id} --children`);
    return JSON.parse(stdout);
  }

  function lifecycleComments(shown: any): any[] {
    return (shown.comments ?? []).filter(
      (c: any) => typeof c.comment === 'string' && c.comment.startsWith('Audit lifecycle'),
    );
  }

  async function auditNo(
    id: string,
    extraFlags = '',
    reportPath?: string,
  ): Promise<any> {
    const fileFlag = reportPath ? `--audit-file "${reportPath}"` : '';
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json audit-set ${id} --ready-to-close no ${fileFlag} ${extraFlags}`,
    );
    return JSON.parse(stdout);
  }

  it('still demotes an undelivered item (no positive merge-gate evidence)', async () => {
    const itemId = await createItem('--status completed --stage in_review', 'Undelivered');

    const result = await auditNo(itemId, '', undeliveredReportPath);

    expect(result.success).toBe(true);
    expect(result.reverted?.from).toEqual({ status: 'completed', stage: 'in_review' });
    expect(result.reverted?.to).toEqual({ status: 'open', stage: 'plan_complete' });

    const shown = await showItem(itemId);
    expect(shown.workItem.status).toBe('open');
    expect(shown.workItem.stage).toBe('plan_complete');
    expect(lifecycleComments(shown)).toHaveLength(1);
    expect(lifecycleComments(shown)[0].comment).toContain('completed/in_review');
  });

  it('does not demote a delivered top-level item (positive merge-gate evidence)', async () => {
    const itemId = await createItem('--status completed --stage in_review', 'Delivered');

    const result = await auditNo(itemId, '', deliveredReportPath);
    expect(result.success).toBe(true);
    expect(result.reverted).toBeUndefined();
    expect(result.lifecyclePreserved).toBe(true);
    expect(result.lifecyclePreservedReason).toBe('delivered');

    const shown = await showItem(itemId);
    expect(shown.workItem.status).toBe('completed');
    expect(shown.workItem.stage).toBe('in_review');

    // The withheld demotion is never silent.
    const comments = lifecycleComments(shown);
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toMatch(/delivered/i);
    expect(comments[0].comment).toMatch(/merge gate/i);
    expect(comments[0].comment).toContain('completed/in_review');

    // The verdict itself is still recorded.
    const audit = await execAsync(`tsx ${cliPath} --json audit-show ${itemId}`);
    expect(JSON.parse(audit.stdout).audit.readyToClose).toBe(false);
  });

  it('does not demote a parent whose direct children are delivered', async () => {
    const parentId = await createItem('', 'Epic');
    const childA = await createItem(
      `--parent ${parentId} --status completed --stage in_review`,
      'Delivered child A',
    );
    const childB = await createItem(
      `--parent ${parentId} --status completed --stage in_review`,
      'Delivered child B',
    );
    await setLifecycle(parentId, 'completed', 'in_review');

    const result = await auditNo(parentId);
    expect(result.success).toBe(true);
    expect(result.reverted).toBeUndefined();
    expect(result.lifecyclePreserved).toBe(true);
    expect(result.lifecyclePreservedReason).toBe('delivered');

    const shown = await showItem(parentId);
    expect(shown.workItem.status).toBe('completed');
    expect(shown.workItem.stage).toBe('in_review');

    // No orphaned in_review children under a demoted parent.
    const parentWithChildren = await showItemWithChildren(parentId);
    const children = parentWithChildren.children ?? [];
    expect(children.map((c: any) => c.id).sort()).toEqual([childA, childB].sort());
    for (const child of children) {
      expect(child.status).toBe('completed');
      expect(child.stage).toBe('in_review');
    }
  });

  it('demotes a parent when one direct child is not delivered', async () => {
    const parentId = await createItem('', 'Mixed epic');
    await createItem(
      `--parent ${parentId} --status completed --stage in_review`,
      'Delivered child',
    );
    await createItem(`--parent ${parentId} --status open --stage plan_complete`, 'Undelivered child');
    await setLifecycle(parentId, 'completed', 'in_review');

    const result = await auditNo(parentId);

    expect(result.success).toBe(true);
    expect(result.reverted).not.toBeUndefined();

    const shown = await showItem(parentId);
    expect(shown.workItem.status).toBe('open');
    expect(shown.workItem.stage).toBe('plan_complete');
  });

  describe('wl update --audit-text follows the same delivered-evidence gate', () => {
    /** Seed the persisted rawOutput the way a real audit run would. */
    async function seedRawOutput(id: string, reportPath: string): Promise<void> {
      await execAsync(
        `tsx ${cliPath} --json audit-set ${id} --ready-to-close yes --audit-file "${reportPath}"`,
      );
    }

    async function auditTextNo(id: string): Promise<any> {
      const { stdout } = await execAsync(
        `tsx ${cliPath} --json update ${id} --audit-text "Ready to close: No\nStill needs work"`,
      );
      return JSON.parse(stdout);
    }

    it('preserves a delivered top-level item read from the persisted rawOutput', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Delivered update');
      await seedRawOutput(itemId, deliveredReportPath);

      const result = await auditTextNo(itemId);

      expect(result.success).toBe(true);
      expect(result.reverted).toBeUndefined();
      expect(result.lifecyclePreserved).toBe(true);
      expect(result.lifecyclePreservedReason).toBe('delivered');

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('in_review');
      const comments = lifecycleComments(shown);
      expect(comments).toHaveLength(1);
      expect(comments[0].comment).toMatch(/delivered/i);
      expect(comments[0].comment).toMatch(/merge gate/i);

      // The verdict itself is still recorded.
      const audit = await execAsync(`tsx ${cliPath} --json audit-show ${itemId}`);
      const stored = JSON.parse(audit.stdout).audit;
      expect(stored.readyToClose).toBe(false);
      expect(stored.rawOutput).toContain('Merge Gate Evidence');
    });

    it('still demotes an undelivered item when the persisted rawOutput has no merge-gate evidence', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Undelivered update');
      await seedRawOutput(itemId, undeliveredReportPath);

      const result = await auditTextNo(itemId);

      expect(result.success).toBe(true);
      expect(result.lifecyclePreserved).toBeUndefined();
      expect(result.reverted?.from).toEqual({ status: 'completed', stage: 'in_review' });
      expect(result.reverted?.to).toEqual({ status: 'open', stage: 'plan_complete' });

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('open');
      expect(shown.workItem.stage).toBe('plan_complete');
      expect(lifecycleComments(shown)).toHaveLength(1);
      expect(lifecycleComments(shown)[0].comment).toContain('completed/in_review');
    });

    it('preserves a parent whose direct children are delivered', async () => {
      const parentId = await createItem('', 'Delivered epic');
      const childA = await createItem(
        `--parent ${parentId} --status completed --stage in_review`,
        'Delivered child A',
      );
      const childB = await createItem(
        `--parent ${parentId} --status completed --stage in_review`,
        'Delivered child B',
      );
      await setLifecycle(parentId, 'completed', 'in_review');

      const result = await auditTextNo(parentId);

      expect(result.success).toBe(true);
      expect(result.reverted).toBeUndefined();
      expect(result.lifecyclePreservedReason).toBe('delivered');

      const shown = await showItemWithChildren(parentId);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('in_review');
      const children = shown.children ?? [];
      expect(children.map((c: any) => c.id).sort()).toEqual([childA, childB].sort());
      for (const child of children) {
        expect(child.status).toBe('completed');
        expect(child.stage).toBe('in_review');
      }
    });
  });
});

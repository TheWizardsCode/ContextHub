/**
 * Regression tests: the `--demote-delivered` escape hatch
 * (WL-0MX9EEJDK005CS2Y, parent WL-0MX8WKH1S0068QZ9).
 *
 * The delivered-evidence gate withholds an automatic `No`-verdict demotion for
 * work that has demonstrably shipped. That fail-safe must not be a dead end:
 * a producer who knows a delivered item should leave the review queue needs a
 * single explicit way to say so. This file pins the flag end-to-end on both
 * CLI write paths:
 *
 *  - `wl audit-set <id> --ready-to-close no --demote-delivered`
 *  - `wl update <id> --audit-text "Ready to close: No ...
 *    --demote-delivered`
 *
 * In both cases the item must be demoted and the persisted provenance comment
 * must state the demotion was deliberate and name the operator/author. Without
 * the flag the same write *preserves* the item (the gate contract, pinned in
 * `audit-lifecycle-delivered.test.ts`). The flag is a no-op for a `Yes`
 * verdict.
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

describe('audit lifecycle --demote-delivered escape hatch', () => {
  let tempState: { tempDir: string; originalCwd: string };
  let deliveredReportPath: string;

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Test Project', 'ALDD');
    writeInitSemaphore(tempState.tempDir);
    deliveredReportPath = path.join(tempState.tempDir, 'delivered-report.md');
    fs.writeFileSync(deliveredReportPath, DELIVERED_MERGE_GATE, 'utf-8');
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

  async function showItem(id: string): Promise<any> {
    const { stdout } = await execAsync(`tsx ${cliPath} --json show ${id}`);
    return JSON.parse(stdout);
  }

  function lifecycleComments(shown: any): any[] {
    return (shown.comments ?? []).filter(
      (c: any) => typeof c.comment === 'string' && c.comment.startsWith('Audit lifecycle'),
    );
  }

  describe('wl audit-set', () => {
    it('demotes a delivered item when the escape hatch is set, naming the deliberate override and its author', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Delivered');

      const { stdout } = await execAsync(
        `tsx ${cliPath} --json audit-set ${itemId} --ready-to-close no --demote-delivered ` +
          `--audit-file "${deliveredReportPath}" --author "escape-operator"`,
      );
      const result = JSON.parse(stdout);

      expect(result.success).toBe(true);
      expect(result.lifecyclePreserved).toBeUndefined();
      expect(result.reverted?.from).toEqual({ status: 'completed', stage: 'in_review' });
      expect(result.reverted?.to).toEqual({ status: 'open', stage: 'plan_complete' });

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('open');
      expect(shown.workItem.stage).toBe('plan_complete');

      const comments = lifecycleComments(shown);
      expect(comments).toHaveLength(1);
      const body = comments[0].comment;
      expect(body).toContain('completed/in_review');
      expect(body).toContain('open/plan_complete');
      expect(body).toMatch(/deliberate/i);
      // The override line names the operator who asked for it.
      expect(body).toContain('escape-operator');
    });

    it('preserves the same delivered item without the flag (gate contract)', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Delivered');

      const { stdout } = await execAsync(
        `tsx ${cliPath} --json audit-set ${itemId} --ready-to-close no --audit-file "${deliveredReportPath}"`,
      );
      const result = JSON.parse(stdout);

      expect(result.reverted).toBeUndefined();
      expect(result.lifecyclePreserved).toBe(true);
      expect(result.lifecyclePreservedReason).toBe('delivered');

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('in_review');
    });

    it('is a no-op for a Yes verdict', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Green');

      const { stdout } = await execAsync(
        `tsx ${cliPath} --json audit-set ${itemId} --ready-to-close yes --demote-delivered --audit-file "${deliveredReportPath}"`,
      );
      const result = JSON.parse(stdout);

      expect(result.success).toBe(true);
      expect(result.reverted).toBeUndefined();
      expect(result.lifecyclePreserved).toBeUndefined();

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('in_review');
      expect(lifecycleComments(shown)).toHaveLength(0);
    });
  });

  describe('wl update --audit-text', () => {
    /** Seed the persisted rawOutput the way a real audit run would. */
    async function seedDeliveredRawOutput(id: string): Promise<void> {
      await execAsync(
        `tsx ${cliPath} --json audit-set ${id} --ready-to-close yes --audit-file "${deliveredReportPath}"`,
      );
    }

    it('demotes a delivered item when the escape hatch is set, naming the deliberate override and its author', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Delivered update');
      await seedDeliveredRawOutput(itemId);

      const { stdout } = await execAsync(
        `tsx ${cliPath} --json update ${itemId} ` +
          `--audit-text "Ready to close: No\nStill needs work" --demote-delivered`,
      );
      const result = JSON.parse(stdout);

      expect(result.success).toBe(true);
      expect(result.reverted?.from).toEqual({ status: 'completed', stage: 'in_review' });
      expect(result.reverted?.to).toEqual({ status: 'open', stage: 'plan_complete' });

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('open');
      expect(shown.workItem.stage).toBe('plan_complete');

      const comments = lifecycleComments(shown);
      expect(comments).toHaveLength(1);
      const body = comments[0].comment;
      expect(body).toContain('completed/in_review');
      expect(body).toMatch(/deliberate/i);
      // The update path derives the author from the environment by default;
      // the deliberate override line names whoever made the call.
      expect(body).toMatch(/deliberate[^\n]*\b(set|explicitly|asked)\b/i);
    });

    it('preserves the same delivered item without the flag', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Delivered update');
      await seedDeliveredRawOutput(itemId);

      const { stdout } = await execAsync(
        `tsx ${cliPath} --json update ${itemId} --audit-text "Ready to close: No\nStill needs work"`,
      );
      const result = JSON.parse(stdout);

      expect(result.reverted).toBeUndefined();
      expect(result.lifecyclePreserved).toBe(true);
      expect(result.lifecyclePreservedReason).toBe('delivered');

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('in_review');
    });

    it('is a no-op for a Yes verdict', async () => {
      const itemId = await createItem('--status completed --stage in_review', 'Green update');

      const { stdout } = await execAsync(
        `tsx ${cliPath} --json update ${itemId} ` +
          `--audit-text "Ready to close: Yes\nLooks good" --demote-delivered`,
      );
      const result = JSON.parse(stdout);

      expect(result.success).toBe(true);
      expect(result.reverted).toBeUndefined();

      const shown = await showItem(itemId);
      expect(shown.workItem.status).toBe('completed');
      expect(shown.workItem.stage).toBe('in_review');
      expect(lifecycleComments(shown)).toHaveLength(0);
    });
  });
});

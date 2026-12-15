/**
 * Regression tests: a cascade (parent → child) audit must not demote a
 * delivered child, and a demotion must never be silent.
 *
 * Work item: WL-0MX58L8GA003HXM6 (AC1/AC2/AC3).
 *
 * Shape reproduced here: an epic whose child is already delivered
 * (`completed`/`in_review`). The parent audit persists the child's verdict with
 * `wl audit-set --preserve-lifecycle`; the child must stay exactly where it was,
 * with no demotion comment (nothing happened). Without the flag the demotion is
 * still allowed — but it is recorded on the child as a comment naming the prior
 * lifecycle, so a producer can recover the item instead of discovering an epic
 * that can no longer be audited.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';

describe('audit lifecycle preservation and provenance', () => {
  let tempState: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Test Project', 'ALC');
    writeInitSemaphore(tempState.tempDir);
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

  it('keeps a delivered child at completed/in_review when the cascade audit preserves the lifecycle', async () => {
    const parentId = await createItem('--status completed --stage in_review', 'Epic');
    const childId = await createItem(
      `--parent ${parentId} --status completed --stage in_review`,
      'Delivered child',
    );

    const { stdout } = await execAsync(
      `tsx ${cliPath} --json audit-set ${childId} --ready-to-close no --preserve-lifecycle --summary "Child screen: No"`,
    );
    const result = JSON.parse(stdout);

    expect(result.success).toBe(true);
    expect(result.lifecyclePreserved).toBe(true);
    expect(result.reverted).toBeUndefined();

    const shown = await showItem(childId);
    expect(shown.workItem.status).toBe('completed');
    expect(shown.workItem.stage).toBe('in_review');
    expect(lifecycleComments(shown)).toHaveLength(0);

    // The verdict itself is still recorded.
    const audit = await execAsync(`tsx ${cliPath} --json audit-show ${childId}`);
    expect(JSON.parse(audit.stdout).audit.readyToClose).toBe(false);
  });

  it('records a provenance comment when an in_review item is demoted', async () => {
    const childId = await createItem('--status completed --stage in_review', 'Reviewed child');

    const { stdout } = await execAsync(
      `tsx ${cliPath} --json audit-set ${childId} --ready-to-close no --summary "No" --author "audit-bot"`,
    );
    const result = JSON.parse(stdout);

    expect(result.reverted.from).toEqual({ status: 'completed', stage: 'in_review' });
    expect(result.reverted.to).toEqual({ status: 'open', stage: 'plan_complete' });

    const shown = await showItem(childId);
    expect(shown.workItem.status).toBe('open');
    expect(shown.workItem.stage).toBe('plan_complete');
    const comments = lifecycleComments(shown);
    expect(comments).toHaveLength(1);
    expect(comments[0].author).toBe('wl-audit-set');
    expect(comments[0].comment).toContain('completed/in_review');
    expect(comments[0].comment).toContain('open/plan_complete');
    expect(comments[0].comment).toContain('audit-bot');
  });

  it('names the empty acceptance-criteria case on an AC-less demotion (AC2)', async () => {
    const childId = await createItem('--status completed --stage in_review', 'AC-less child');

    // The in-review guard back-fills rows from the fixture description, so the
    // "AC-less" shape is produced the way legacy data has it: an item already
    // in review whose rows were removed. (`wl doctor acceptance-criteria`
    // reports and triages that population.)
    const { stdout: beforeDelete } = await execAsync(
      `tsx ${cliPath} --json ac show ${childId}`,
    );
    for (const row of JSON.parse(beforeDelete).criteria ?? []) {
      await execAsync(`tsx ${cliPath} --json ac delete ${row.id}`);
    }

    const { stdout } = await execAsync(
      `tsx ${cliPath} --json ac show ${childId}`,
    );
    const acRows = JSON.parse(stdout);
    expect((acRows.acceptanceCriteria ?? acRows.criteria ?? []).length).toBe(0);

    await execAsync(`tsx ${cliPath} --json audit-set ${childId} --ready-to-close no`);

    const shown = await showItem(childId);
    const comments = lifecycleComments(shown);
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toContain('Acceptance criteria rows: 0');
    expect(comments[0].comment).toContain('can never return an acceptable verdict');
  });

  it('keeps the lifecycle when the audit-text update path preserves it (cascade step 2)', async () => {
    // persist_audit writes the verdict twice: `wl audit-set` (raw output) and
    // `wl update --audit-text` (the item's auditResult field). Both must be
    // lifecycle-neutral for a cascade audit.
    const childId = await createItem('--status completed --stage in_review', 'Reviewed child');

    const { stdout } = await execAsync(
      `tsx ${cliPath} --json update ${childId} --audit-text "Ready to close: No\nChild screen: criteria not met" --preserve-lifecycle`,
    );
    const result = JSON.parse(stdout);

    expect(result.success).toBe(true);

    const shown = await showItem(childId);
    expect(shown.workItem.status).toBe('completed');
    expect(shown.workItem.stage).toBe('in_review');
    expect(lifecycleComments(shown)).toHaveLength(0);
  });

  it('records a provenance comment on the audit-text demotion path too', async () => {
    const childId = await createItem('--status completed --stage in_review', 'Reviewed child');

    await execAsync(
      `tsx ${cliPath} --json update ${childId} --audit-text "Ready to close: No\nStill needs work"`,
    );

    const shown = await showItem(childId);
    expect(shown.workItem.status).toBe('open');
    expect(shown.workItem.stage).toBe('plan_complete');
    const comments = lifecycleComments(shown);
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toContain('completed/in_review');
  });

  it('does not demote or comment for a "ready to close" verdict', async () => {
    const childId = await createItem('--status completed --stage in_review', 'Green child');

    const { stdout } = await execAsync(
      `tsx ${cliPath} --json audit-set ${childId} --ready-to-close yes --preserve-lifecycle`,
    );
    const result = JSON.parse(stdout);

    expect(result.lifecyclePreserved).toBeUndefined();
    expect(result.reverted).toBeUndefined();

    const shown = await showItem(childId);
    expect(shown.workItem.status).toBe('completed');
    expect(shown.workItem.stage).toBe('in_review');
    expect(lifecycleComments(shown)).toHaveLength(0);
  });
});

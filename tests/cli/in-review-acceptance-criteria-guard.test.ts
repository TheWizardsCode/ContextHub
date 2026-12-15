/**
 * Integration tests for the in-review acceptance-criteria guard
 * (WL-0MX9I8TPS00127GV AC1–AC3).
 *
 * All workflow stage advances funnel through `wl update` (the CLI,
 * `StatusLifecycle.update_status` and `tree_coverage._advance_stage` shell into
 * it) and `wl create --stage in_review` is the other entry point, so these
 * tests drive both write paths end-to-end against a temporary worklog:
 *
 *   - no rows + no parseable prose  → refused, item untouched, comment recorded
 *   - no rows + prose              → allowed, rows back-filled
 *   - rows already present         → allowed, nothing duplicated
 *   - already in review            → allowed (a repeat write is not a transition)
 *   - create at in_review          → same rule applies
 *   - a create-time audit stays fresh after a back-fill
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { runInProcess } from './cli-inproc.js';
import { cliPath, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

const PROSE_WITH_ACS = [
  '## Goal',
  '',
  'Deliver the thing.',
  '',
  '## Acceptance Criteria',
  '',
  '- The thing is delivered.',
  '- The audit can read the criteria.',
].join('\n');

describe('in-review acceptance-criteria guard', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = createTempDir();
    writeConfig(tempDir, 'AC Guard Project', 'TEST');
    writeInitSemaphore(tempDir);
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    cleanupTempDir(tempDir);
  });

  async function wl(args: string): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return runInProcess(`tsx ${cliPath} ${args}`);
  }

  async function wlJson(args: string): Promise<{ json: any; exitCode: number | null; stdout: string }> {
    const res = await wl(`--json ${args}`);
    // A refused write reports its JSON error payload on stderr (the CLI's
    // `output.error` contract); a successful one writes to stdout.
    let json: any = null;
    for (const candidate of [res.stdout, res.stderr]) {
      try {
        json = JSON.parse(candidate);
        break;
      } catch {
        // try the next stream
      }
    }
    return { json, exitCode: res.exitCode, stdout: res.stdout };
  }

  /** Create an item at the idea stage and return its id. */
  async function createItem(title: string, description?: string): Promise<string> {
    const descriptionFlag = description ? ` --description "${description}"` : '';
    const { json } = await wlJson(`create -t "${title}"${descriptionFlag}`);
    expect(json?.success).toBe(true);
    return json.workItem.id as string;
  }

  async function criteria(id: string): Promise<any[]> {
    const { json } = await wlJson(`ac show ${id}`);
    return json.criteria as any[];
  }

  async function shown(id: string): Promise<any> {
    const { json } = await wlJson(`show ${id}`);
    return json;
  }

  it('refuses a transition to in_review when the item has no criteria and no prose, and records a comment', async () => {
    const id = await createItem('No criteria item');

    const blocked = await wlJson(`update ${id} --status completed --stage in_review`);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.json.success).toBe(false);
    expect(blocked.json.error).toBe('acceptance-criteria-required');
    expect(blocked.json.message).toContain(id);
    expect(blocked.json.message).toContain('wl ac add');

    // The item did not move.
    const after = await shown(id);
    expect(after.workItem.stage).toBe('idea');
    expect(after.workItem.status).toBe('open');
    expect(await criteria(id)).toEqual([]);

    // AC2: the requirement is visible on the item itself.
    const comments = (after.comments ?? []).map((c: any) => String(c.comment));
    expect(comments.some((c: string) => c.includes('no acceptance criteria'))).toBe(true);
    expect(comments.some((c: string) => c.includes('wl ac add'))).toBe(true);
  });

  it('allows the transition and back-fills rows from the description prose', async () => {
    const id = await createItem('Prose criteria item', PROSE_WITH_ACS);

    const updated = await wlJson(`update ${id} --status completed --stage in_review`);
    expect(updated.exitCode).toBe(0);
    expect(updated.json.success).toBe(true);
    expect(updated.json.workItem.stage).toBe('in_review');

    const rows = await criteria(id);
    expect(rows.map((r) => r.text)).toEqual([
      'The thing is delivered.',
      'The audit can read the criteria.',
    ]);
    expect(rows.every((r) => r.status === 'unmet')).toBe(true);

    const after = await shown(id);
    const comments = (after.comments ?? []).map((c: any) => String(c.comment));
    expect(comments.some((c: string) => c.includes('back-filled'))).toBe(true);
  });

  it('allows the transition when rows already exist and does not duplicate them', async () => {
    const id = await createItem('Row criteria item');
    await wlJson(`ac add ${id} "Only criterion"`);

    const updated = await wlJson(`update ${id} --status completed --stage in_review`);
    expect(updated.exitCode).toBe(0);
    expect(updated.json.workItem.stage).toBe('in_review');

    const rows = await criteria(id);
    expect(rows.map((r) => r.text)).toEqual(['Only criterion']);

    const after = await shown(id);
    const comments = (after.comments ?? []).map((c: any) => String(c.comment));
    expect(comments.some((c: string) => c.includes('back-filled'))).toBe(false);
  });

  it('back-fills from a description supplied in the same update', async () => {
    const id = await createItem('Description edited on transition');

    const updated = await wlJson(
      `update ${id} --status completed --stage in_review --description "${PROSE_WITH_ACS}"`,
    );
    expect(updated.exitCode).toBe(0);
    expect(updated.json.workItem.stage).toBe('in_review');
    expect((await criteria(id)).map((r) => r.text)).toEqual([
      'The thing is delivered.',
      'The audit can read the criteria.',
    ]);
  });

  it('never blocks a repeat write on an item already at in_review', async () => {
    const id = await createItem('Already in review');
    await wlJson(`ac add ${id} "Criterion"`);
    expect((await wlJson(`update ${id} --status completed --stage in_review`)).exitCode).toBe(0);

    // Remove every criterion so the item is exactly the legacy shape the guard
    // must not deadlock: in_review with no rows.
    const rows = await criteria(id);
    for (const row of rows) {
      expect((await wlJson(`ac delete ${row.id}`)).exitCode).toBe(0);
    }
    expect(await criteria(id)).toEqual([]);

    const repeat = await wlJson(`update ${id} --stage in_review`);
    expect(repeat.exitCode).toBe(0);
    expect(repeat.json.workItem.stage).toBe('in_review');
  });

  it('isolates a blocked id in a batch update from the id that can proceed', async () => {
    const withProse = await createItem('Batch with prose', PROSE_WITH_ACS);
    const withoutProse = await createItem('Batch without prose');

    const result = await wlJson(
      `update ${withProse} ${withoutProse} --status completed --stage in_review`,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.json.success).toBe(false);
    expect(Array.isArray(result.json.results)).toBe(true);

    const byId = new Map(result.json.results.map((r: any) => [r.id, r]));
    expect((byId.get(withProse) as any).success).toBe(true);
    expect((byId.get(withoutProse) as any).error).toBe('acceptance-criteria-required');

    expect((await shown(withProse)).workItem.stage).toBe('in_review');
    expect((await shown(withoutProse)).workItem.stage).toBe('idea');
    expect((await criteria(withProse)).length).toBe(2);
    expect(await criteria(withoutProse)).toEqual([]);
  });

  it('refuses to create an item directly at in_review without criteria', async () => {
    const result = await wlJson(`create -t "Born in review" --status completed --stage in_review`);
    expect(result.exitCode).not.toBe(0);
    expect(result.json.success).toBe(false);
    expect(result.json.error).toBe('acceptance-criteria-required');

    const listed = await wlJson(`list`);
    expect(listed.json.count).toBe(0);
  });

  it('creates an item at in_review with rows back-filled from the description', async () => {
    const { json, exitCode } = await wlJson(
      `create -t "Born in review with prose" --status completed --stage in_review --description "${PROSE_WITH_ACS}"`,
    );
    expect(exitCode).toBe(0);
    expect(json.success).toBe(true);
    expect(json.workItem.stage).toBe('in_review');

    const rows = await criteria(json.workItem.id);
    expect(rows.map((r) => r.text)).toEqual([
      'The thing is delivered.',
      'The audit can read the criteria.',
    ]);
  });

  it('keeps a create-time audit fresh when the create back-filled criteria rows', async () => {
    const { json } = await wlJson(
      `create -t "Audited at creation" --status completed --stage in_review --description "${PROSE_WITH_ACS}" --audit-text "Ready to close: Yes
All criteria met"`,
    );
    expect(json.success).toBe(true);

    const listed = await wlJson(`list`);
    const item = listed.json.workItems.find((i: any) => i.id === json.workItem.id);
    expect(item.fingerprint).toBeTruthy();
    // Schema 3 hashes the ordered criteria rows, so a stale create-time audit
    // would show a fingerprint computed before the back-fill.
    expect(item.currentFingerprint).toBe(item.fingerprint);
  });
});

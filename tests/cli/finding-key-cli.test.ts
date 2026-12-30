/**
 * CLI contract for `--finding-key`
 * (WL-0MYA7R6O3005XA23, parent WL-0MY632TU8006N7W7, AC1/AC3/AC4).
 *
 * Covers the end-to-end authoring surface:
 *  - `wl create --finding-key <key>` persists the key; `wl show --json` and
 *    `wl list --json` return it;
 *  - `wl update --finding-key <key>` sets it and `--finding-key ""` clears it
 *    to `null`;
 *  - `wl list --finding-key <key>` returns only the matching item(s);
 *  - malformed keys (absolute path, `.worklog/worktrees/<id>/` prefix,
 *    trailing `:<line>`) exit non-zero with the validator's machine-readable
 *    reason and create/alter nothing;
 *  - a title edit and a wholesale `--description-file` replacement leave the
 *    stored `findingKey` byte-identical; only an explicit `--finding-key`
 *    changes it;
 *  - `--help` for create/update/list documents the flag/filter.
 *
 * Test-first: these specs were RED-pinned with `it.fails` and flipped to
 * plain `it(` by the CLI child (WL-0MYA7R9K1006P6UQ) once the flags and filter
 * landed.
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

const KEY = 'complexity:src/app/foo.ts';
const KEY_ALT = 'sonarjs:cognitive-complexity:src/app/bar.ts';

/** Forbidden shapes paired with the validator's distinct rejection reasons. */
const FORBIDDEN: Array<{ raw: string; reason: string }> = [
  { raw: 'complexity:/home/user/project/src/foo.ts', reason: 'absolute-path' },
  { raw: 'complexity:.worklog/worktrees/WL-0ABC123/src/foo.ts', reason: 'worktree-prefix' },
  { raw: 'complexity:src/foo.ts:42', reason: 'line-suffix' },
];

describe('wl --finding-key CLI', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'Finding key CLI', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  async function runJson(args: string): Promise<any> {
    const { stdout } = await execAsync(`tsx ${cliPath} --json ${args}`);
    return JSON.parse(stdout);
  }

  async function createItem(title = 'Plain item', flags = ''): Promise<any> {
    const payload = await runJson(`create -t "${title}" ${flags}`);
    expect(payload.success).toBe(true);
    return payload.workItem;
  }

  async function showItem(id: string): Promise<any> {
    const payload = await runJson(`show ${id}`);
    expect(payload.success).toBe(true);
    return payload.workItem;
  }

  async function expectFailure(command: string): Promise<string> {
    const failure = await execAsync(`tsx ${cliPath} --json ${command}`).then(
      () => null,
      (err: any) => err,
    );
    expect(failure, `command must exit non-zero: ${command}`).not.toBeNull();
    return `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
  }

  it('persists --finding-key on create and returns it from show/list JSON', async () => {
    const created = await createItem('Keyed finding', `--finding-key "${KEY}"`);
    expect(created.findingKey).toBe(KEY);

    expect((await showItem(created.id)).findingKey).toBe(KEY);

    const listed = await runJson('list');
    const listedItem = listed.workItems.find((item: any) => item.id === created.id);
    expect(listedItem).toBeTruthy();
    expect(listedItem.findingKey).toBe(KEY);
  });

  it('sets --finding-key on update and clears it to null with ""', async () => {
    const created = await createItem('Mutable finding');

    const set = await runJson(`update ${created.id} --finding-key "${KEY}"`);
    expect(set.success).toBe(true);
    expect(set.workItem.findingKey).toBe(KEY);
    expect((await showItem(created.id)).findingKey).toBe(KEY);

    const cleared = await runJson(`update ${created.id} --finding-key ""`);
    expect(cleared.success).toBe(true);
    expect(cleared.workItem.findingKey ?? null).toBeNull();
    expect((await showItem(created.id)).findingKey ?? null).toBeNull();
  });

  it('filters wl list --finding-key to only the matching item(s)', async () => {
    const keyed = await createItem('Keyed finding', `--finding-key "${KEY}"`);
    // Identity dedupe (WL-0MY9AWG2U0085U4Q) reuses an existing keyed item, so a
    // deliberate same-key twin requires --allow-duplicate.
    const keyedTwin = await createItem('Second keyed finding', `--finding-key "${KEY}" --allow-duplicate`);
    const other = await createItem('Other keyed finding', `--finding-key "${KEY_ALT}"`);
    const unkeyed = await createItem('Unkeyed finding');

    const filtered = await runJson(`list --finding-key "${KEY}"`);
    const ids = filtered.workItems.map((item: any) => item.id).sort();
    expect(ids).toEqual([keyed.id, keyedTwin.id].sort());
    expect(ids).not.toContain(other.id);
    expect(ids).not.toContain(unkeyed.id);
  });

  it('rejects each malformed key on create without creating anything', async () => {
    for (const { raw, reason } of FORBIDDEN) {
      const text = await expectFailure(`create -t "Bad key item" --finding-key "${raw}"`);
      expect(text, raw).toContain('--finding-key');
      expect(text, raw).toContain(reason);
    }

    const { stdout } = await execAsync(`tsx ${cliPath} --json list`);
    expect(JSON.parse(stdout).count).toBe(0);
  });

  it('rejects each malformed key on update and leaves the item untouched', async () => {
    const created = await createItem('Stable finding', `--finding-key "${KEY}"`);
    const before = await showItem(created.id);

    for (const { raw, reason } of FORBIDDEN) {
      const text = await expectFailure(`update ${created.id} --finding-key "${raw}"`);
      expect(text, raw).toContain('--finding-key');
      expect(text, raw).toContain(reason);
    }

    const after = await showItem(created.id);
    expect(after.findingKey).toBe(before.findingKey);
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  it('keeps findingKey byte-identical across title and --description-file edits', async () => {
    const descPath = path.join(state.tempDir, 'description.md');
    fs.writeFileSync(descPath, '## Summary\nOriginal description.\n');

    const created = await createItem(
      'Immutable finding',
      `--finding-key "${KEY}" --description-file "${descPath}"`,
    );
    expect(created.findingKey).toBe(KEY);

    // Title edit must not touch findingKey.
    await runJson(`update ${created.id} --title "Renamed finding"`);
    expect((await showItem(created.id)).findingKey).toBe(KEY);

    // Wholesale description-file replacement must not touch findingKey.
    fs.writeFileSync(descPath, '## Summary\nCompletely replaced description.\n');
    await runJson(`update ${created.id} --description-file "${descPath}"`);
    const afterDescription = await showItem(created.id);
    expect(afterDescription.description).toContain('Completely replaced description.');
    expect(
      Buffer.from(afterDescription.findingKey).equals(Buffer.from(KEY)),
    ).toBe(true);

    // Only an explicit finding-key update changes it.
    await runJson(`update ${created.id} --finding-key "${KEY_ALT}"`);
    expect((await showItem(created.id)).findingKey).toBe(KEY_ALT);
  });

  it('documents --finding-key in create/update/list --help', async () => {
    for (const command of ['create', 'update', 'list']) {
      const { stdout } = await execAsync(`tsx ${cliPath} ${command} --help`);
      expect(stdout, `${command} --help`).toContain('--finding-key');
    }
  });
});

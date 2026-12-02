/**
 * End-to-end regression: a peer that still holds the tombstone attribution on a
 * **live** item must not make a restored item un-updatable after a sync
 * (WL-0MWUSJTZN000MXTF).
 *
 * `tests/sync/undelete-tombstone-resurrection.test.ts` proves the merge and
 * persist rules in isolation. This suite proves the user-visible guarantee
 * through the real CLI against a real bare remote:
 *
 *   1. A creates an item; both stores sync.
 *   2. B is left holding the incident's hybrid — a **live** `status` plus a
 *      non-empty `deletedBy`/`deleteReason` (written with `wl update
 *      --deleted-by`, which is exactly the shape `wl show --json` reported in
 *      the incident). B pushes it.
 *   3. A, whose copy is live and cleared, pulls the hybrid. Before the fix the
 *      stale attribution won the merge and `wl update` on A started failing
 *      with "… is soft-deleted … and cannot be updated"; after the fix the live
 *      winner keeps the (cleared) attribution.
 *   4. Repeated syncs never reinstate the attribution and `wl update` keeps
 *      succeeding on both stores.
 *
 * Harness: two clients sharing one bare remote (`tests/cli/sync-integration-convergence.test.ts`).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { cliInvocation } from './cli-bundle.js';
import { fixtureGitEnv } from './git-helpers.js';

function cliSpawn(args: string[], options: Parameters<typeof spawnSync>[2]) {
  const [command, entry] = cliInvocation();
  return spawnSync(command, [entry, ...args], options);
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function runCli(
  cwd: string,
  ...args: string[]
): { stdout: string; stderr: string; status: number } {
  const res = cliSpawn(args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

function setupProject(): { root: string; remote: string; local: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-tombstone-live-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  git(root, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q', local);
  git(local, 'config', 'user.email', 'test@example.com');
  git(local, 'config', 'user.name', 'Test User');
  git(local, 'remote', 'add', 'origin', remote);
  writeConfig(local, 'Tombstone Stays Live', 'UND');
  writeInitSemaphore(local);
  fs.writeFileSync(path.join(local, 'README.md'), '# tombstone stays live\n', 'utf8');
  git(local, 'add', '-A');
  git(local, 'commit', '-q', '-m', 'init');
  return { root, remote, local };
}

function addClient(s: { root: string; remote: string }, name: string): string {
  const dir = path.join(s.root, name);
  git(s.root, 'clone', '-q', s.remote, dir);
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  writeConfig(dir, 'Tombstone Stays Live', 'UND');
  writeInitSemaphore(dir);
  return dir;
}

function createItem(cwd: string, title: string): string {
  const res = runCli(cwd, '--json', 'create', '-t', title);
  expect(res.status, res.stderr).toBe(0);
  const parsed = JSON.parse(res.stdout);
  const id: string = parsed.workItem?.id ?? parsed.id;
  expect(id).toBeTruthy();
  return id;
}

function sync(cwd: string): void {
  const res = runCli(cwd, '--json', 'sync');
  expect(res.status, res.stderr).toBe(0);
}

function showItem(cwd: string, id: string): any {
  const res = runCli(cwd, '--json', 'show', id);
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout).workItem;
}

/** `wl update` must succeed on a restored item (the incident symptom was its refusal). */
function expectUpdateSucceeds(cwd: string, id: string, title: string): void {
  const res = runCli(cwd, '--json', 'update', id, '-t', title);
  expect(res.status, res.stderr).toBe(0);
  expect(JSON.parse(res.stdout).workItem?.title ?? '').toBe(title);
}

describe('undelete ↔ peer holding a live tombstone attribution (real git remote)', () => {
  let s: { root: string; remote: string; local: string };
  let peer: string;

  beforeEach(() => {
    s = setupProject();
    peer = addClient(s, 'peer');
  });

  afterEach(() => {
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  it('a live item carrying stale attribution on a peer never makes the restored item un-updatable', () => {
    const id = createItem(s.local, 'Restored and still live');
    sync(s.local);
    sync(peer);
    expect(showItem(peer, id).status).toBe('open');

    // The peer is left in the incident's hybrid state: live status + attribution.
    // `wl update --deleted-by` is the same interoperability write path the
    // incident's tombstone came from. A tracked field also changes (`--priority`)
    // so the stale snapshot is a genuine write that forces the persist path —
    // exactly how days of lifecycle edits carried the resurrected attribution.
    const hybrid = runCli(
      peer,
      '--json',
      'update',
      id,
      '--deleted-by',
      'Map',
      '--delete-reason',
      "Won't fix — operator decision.",
      '--priority',
      'high',
    );
    expect(hybrid.status, hybrid.stderr).toBe(0);
    const peerHybrid = showItem(peer, id);
    expect(peerHybrid.status).toBe('open');
    expect(peerHybrid.deletedBy).toBe('Map');

    // Push the hybrid snapshot, have the live peer pull it, then let the stale
    // peer pull the healed copy back.
    sync(peer);
    sync(s.local);
    sync(peer);

    // The live winner keeps the cleared attribution — the restored item stays updatable.
    const afterPull = showItem(s.local, id);
    expect(afterPull.status).toBe('open');
    expect(afterPull.deletedBy ?? '').toBe('');
    expect(afterPull.deleteReason ?? '').toBe('');
    expectUpdateSucceeds(s.local, id, 'still updatable after pull');

    // Repeated sync cycles never reinstate the stale attribution.
    for (let cycle = 0; cycle < 3; cycle++) {
      sync(peer);
      sync(s.local);
      const live = showItem(s.local, id);
      expect(live.status).toBe('open');
      expect(live.deletedBy ?? '').toBe('');
      expectUpdateSucceeds(s.local, id, `still updatable after cycle ${cycle}`);
    }

    // The peer's copy heals too (the store that held the hybrid converges live).
    const peerAfter = showItem(peer, id);
    expect(peerAfter.status).toBe('open');
    expect(peerAfter.deletedBy ?? '').toBe('');
    expectUpdateSucceeds(peer, id, 'peer healed too');
  }, 180000);
});

/**
 * Regression tests for the lost-update race between `wl sync` and the
 * single-command mutators (WL-0MUV2U9QF002S9J1, origin CG-0MUUFGXFX004O2X7).
 *
 * `wl sync` holds the per-store advisory file lock for its whole
 * fetch → merge → write → push operation, but `wl update`, `wl comment add`
 * and `wl audit-set` historically did not. A mutation that landed inside the
 * sync's read→write window was therefore overwritten by the sync's stale
 * snapshot: a terminal `completed`/`in_review` transition was reverted and a
 * concurrently-added comment was lost.
 *
 * These tests use REAL git + a real bare remote against the compiled CLI
 * (a pre-compiled bundle of `src/cli.ts`, see cli-bundle.ts), and a PATH git
 * shim that parks the sync inside `git fetch`
 * until the test releases it. Parking the sync widens the read→write window
 * deterministically, so the overlap does not depend on timing races.
 *
 * AC1: the terminal state + concurrently-added comment survive the sync.
 * AC3: an intentional `wl audit-set --ready-to-close no` still reverts
 *      `completed`/`in_review` → `open`/`plan_complete` (the confounder is
 *      excluded, not the defect).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { cliInvocation } from './cli-bundle.js';
import { fixtureGitEnv } from './git-helpers.js';

const __dirname = path.dirname(new URL(import.meta.url).pathname);
// The pre-compiled CLI bundle (cli-bundle.ts) runs the same `src/cli.ts`
// command graph as `dist/cli.js`, but ~30% cheaper per spawn and always in
// step with `src/` — a stale build would otherwise silently test old code.
function cliSpawn(
  args: string[],
  options: Parameters<typeof spawnSync>[2],
) {
  const [command, entry] = cliInvocation();
  return spawnSync(command, [entry, ...args], options);
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function runCli(
  cwd: string,
  args: string[],
  env?: Record<string, string>,
): { stdout: string; stderr: string; status: number } {
  const res = cliSpawn([...args], {
    cwd,
    encoding: 'utf-8',
    env: env ?? fixtureGitEnv(),
    timeout: 60000,
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

interface SpawnResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

interface SpawnedCli {
  child: ChildProcess;
  done: Promise<SpawnResult>;
}

/** Spawn the compiled CLI without blocking the test process. */
function spawnCli(
  cwd: string,
  args: string[],
  env: Record<string, string>,
): SpawnedCli {
  const [command, entry] = cliInvocation();
  const child = spawn(command, [entry, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
  const done = new Promise<SpawnResult>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', status => resolve({ stdout, stderr, status }));
  });
  return { child, done };
}

/** Wait until *file* exists (or throw after *timeoutMs*). */
async function waitForFile(file: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file: ${file}`);
}

/** Shape of the subset of `wl show --json` this suite asserts on. */
interface ShowResult {
  workItem: { id: string; status: string; stage: string; title?: string; description?: string; assignee?: string; auditWaiver?: { reason: string; author?: string } | null; sortIndex?: number; priority?: string };
  comments: Array<{ id?: string; author: string; comment: string }>;
}

function showItem(cwd: string, id: string): ShowResult {
  const res = runCli(cwd, ['--json', 'show', id]);
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as ShowResult;
}

interface Setup {
  root: string;
  remote: string;
  local: string;
  shimDir: string;
  marker: string;
  release: string;
  realGit: string;
}

/**
 * Build a git shim that parks every `git fetch` until a release file appears.
 * This widens `wl sync`'s read→write window deterministically.
 */
function setupProject(): Setup {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-sync-mutation-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  git(root, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q', local);
  git(local, 'config', 'user.email', 'test@example.com');
  git(local, 'config', 'user.name', 'Test User');
  git(local, 'remote', 'add', 'origin', remote);
  writeConfig(local, 'Sync Mutation Test', 'SMT');
  writeInitSemaphore(local);
  fs.writeFileSync(path.join(local, 'README.md'), '# sync mutation\n', 'utf8');
  git(local, 'add', '-A');
  git(local, 'commit', '-q', '-m', 'init');

  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-git-shim-'));
  const marker = path.join(shimDir, 'fetch-started');
  const release = path.join(shimDir, 'fetch-release');
  const realGit = execFileSync('which', ['git'], {
    encoding: 'utf-8',
    env: fixtureGitEnv(),
  }).trim();
  const shim = [
    '#!/bin/sh',
    'if [ "$1" = "fetch" ]; then',
    '  : > "$GIT_SHIM_MARKER"',
    '  n=0',
    '  while [ ! -f "$GIT_SHIM_RELEASE" ] && [ "$n" -lt 600 ]; do',
    '    sleep 0.1',
    '    n=$((n + 1))',
    '  done',
    'fi',
    'exec "$GIT_SHIM_REAL" "$@"',
    '',
  ].join('\n');
  const shimPath = path.join(shimDir, 'git');
  fs.writeFileSync(shimPath, shim, { mode: 0o755 });

  // Fake `gh` CLI: returns a single GitHub issue whose body carries a Worklog
  // marker for $WL_TEST_ID, so `wl github import` updates that existing item
  // without creating/pushing anything. GraphQL hierarchy queries return an
  // empty parent/child set.
  const ghShim = `#!/bin/sh
if echo "$*" | grep -q graphql; then
  printf '%s' '{"data":{"repository":{"issue":{"parent":null,"subIssues":{"nodes":[]}}}}}'
elif echo "$*" | grep -q 'issues?state=all'; then
  printf '[{"id":1,"number":101,"title":"IMPORTED TITLE","body":"<!-- worklog:id=%s -->","state":"open","labels":[],"updated_at":"2099-01-01T00:00:00Z"}]' "$WL_TEST_ID"
else
  printf '%s' '{}'
fi
`;
  fs.writeFileSync(path.join(shimDir, 'gh'), ghShim, { mode: 0o755 });

  return { root, remote, local, shimDir, marker, release, realGit };
}

/** Environment for a spawned sync: the git shim is first on PATH. */
function shimEnv(s: Setup): Record<string, string> {
  return {
    ...fixtureGitEnv(),
    PATH: `${s.shimDir}${path.delimiter}${fixtureGitEnv().PATH}`,
    GIT_SHIM_MARKER: s.marker,
    GIT_SHIM_RELEASE: s.release,
    GIT_SHIM_REAL: s.realGit,
  };
}

/** Create a work item via the CLI and return its id. */
function createItem(local: string, title: string): string {
  const res = runCli(local, ['--json', 'create', '-t', title, '--description', IN_REVIEW_AC_SECTION]);
  if (res.status !== 0) {
    throw new Error(`wl create failed: ${res.stderr}\n${res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout);
  const id: string = parsed.workItem?.id ?? parsed.id;
  expect(id).toBeTruthy();
  return id;
}

/** Path of the store's advisory lock file (see `getLockPathForJsonl`). */
function lockPath(local: string): string {
  return path.join(local, '.worklog', 'worklog-data.jsonl.lock');
}

/**
 * Back-date a held lock's `acquiredAt` past `DEFAULT_MAX_LOCK_AGE_MS`
 * (5 minutes) **without** changing its holder PID or hostname, so the holder
 * stays a live same-host process whose lock merely *looks* old.
 *
 * Before SA-0MVL7YG2S009L6PU this made a live sync's lock "stale" and let a
 * second writer steal it mid-operation. The fix makes a same-host live PID
 * authoritative regardless of age, so the back-dated lock is never stolen.
 * Deterministic: no sleeping.
 */
function backdateLock(local: string): void {
  const p = lockPath(local);
  const info = JSON.parse(fs.readFileSync(p, 'utf8'));
  info.acquiredAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  fs.writeFileSync(p, JSON.stringify(info));
}

describe('wl sync vs concurrent mutation (lost-update race)', () => {
  let s: Setup;

  beforeEach(() => {
    s = setupProject();
  });

  afterEach(() => {
    fs.rmSync(s.root, { recursive: true, force: true });
    fs.rmSync(s.shimDir, { recursive: true, force: true });
  });

  it('AC1/AC2: a concurrent completed/in_review update and comment survive a sync', async () => {
    const id = createItem(s.local, 'Concurrent mutation target');

    // Seed the remote with a first full snapshot (also establishes the
    // watermark baseline so the second sync exercises the merge write-back).
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    // Park the sync inside `git fetch` (after it has taken its local
    // snapshot, before it writes the merged set back).
    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    // Mutate the item to a terminal state and add a comment while the sync
    // is parked. On the fixed code both commands wait for the sync's lock;
    // on the buggy code they land inside the window and are clobbered.
    const mutation = (async () => {
      const upd = spawnCli(
        s.local,
        ['--json', 'update', id, '-s', 'completed', '--stage', 'in_review'],
        fixtureGitEnv(),
      );
      const updRes = await upd.done;
      expect(updRes.status, updRes.stderr).toBe(0);
      const cmt = spawnCli(
        s.local,
        ['--json', 'comment', 'add', id, '-a', 'test', '-c', 'completed concurrently'],
        fixtureGitEnv(),
      );
      const cmtRes = await cmt.done;
      expect(cmtRes.status, cmtRes.stderr).toBe(0);
    })();

    // Give the mutation a chance to complete before we release the sync. On
    // the buggy code it finishes here; on the fixed code it is still blocked
    // on the store lock and will finish after the sync releases it.
    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    // Release the parked fetch and let both processes finish.
    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The terminal state and the comment must both have survived the sync.
    const after = showItem(s.local, id);
    expect(after.workItem.status).toBe('completed');
    expect(after.workItem.stage).toBe('in_review');
    expect(
      after.comments.some(c => c.comment.includes('completed concurrently')),
    ).toBe(true);
  }, 90000);

  it('AC1: a concurrent wl close --force survives a sync (item stays completed/done, comment intact)', async () => {
    const id = createItem(s.local, 'Concurrent close target');

    // Seed the remote with a first full snapshot (also establishes the
    // watermark baseline so the second sync exercises the merge write-back).
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    // Park the sync inside `git fetch` (after it has taken its local
    // snapshot, before it writes the merged set back).
    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    // Close the item while the sync is parked. On the fixed code the close
    // waits for the sync's lock; on the buggy code it lands inside the
    // window and is clobbered (item reverts to open, comment dropped).
    const mutation = (async () => {
      const close = spawnCli(
        s.local,
        ['--json', 'close', id, '--force', '--reason', 'closed concurrently'],
        fixtureGitEnv(),
      );
      const closeRes = await close.done;
      expect(closeRes.status, closeRes.stderr).toBe(0);
    })();

    // Give the mutation a chance to complete before we release the sync. On
    // the buggy code it finishes here; on the fixed code it is still blocked
    // on the store lock and will finish after the sync releases it.
    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    // Release the parked fetch and let both processes finish.
    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The terminal state and the close comment must both have survived.
    const after = showItem(s.local, id);
    expect(after.workItem.status).toBe('completed');
    expect(after.workItem.stage).toBe('done');
    expect(
      after.comments.some(c => c.comment.includes('closed concurrently')),
    ).toBe(true);
  }, 90000);

  it('AC1/AC3: a concurrent wl delete --no-sync survives a sync (item stays deleted)', async () => {
    const id = createItem(s.local, 'Concurrent delete target');

    // Seed the remote with a first full snapshot (also establishes the
    // watermark baseline so the second sync exercises the merge write-back).
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    // Park the sync inside `git fetch` (after it has taken its local
    // snapshot, before it writes the merged set back).
    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    // Soft-delete the item while the sync is parked. --no-sync keeps the
    // mutation local (and exercises the --no-sync path, AC3): on the fixed
    // code the delete waits for the sync's lock; on the buggy code it lands
    // inside the window and is clobbered (item reappears).
    const mutation = (async () => {
      const del = spawnCli(
        s.local,
        ['--json', 'delete', id, '--no-sync'],
        fixtureGitEnv(),
      );
      const delRes = await del.done;
      expect(delRes.status, delRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    // Release the parked fetch and let both processes finish.
    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The deletion must have survived the sync.
    const after = showItem(s.local, id);
    expect(after.workItem.status).toBe('deleted');
  }, 90000);

  it('AC1: a concurrent wl dep add survives a sync (edge + blocked status intact)', async () => {
    const idA = createItem(s.local, 'Concurrent dep add target');
    const idB = createItem(s.local, 'Concurrent dep add depends-on');

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const dep = spawnCli(
        s.local,
        ['--json', 'dep', 'add', idA, idB],
        fixtureGitEnv(),
      );
      const depRes = await dep.done;
      expect(depRes.status, depRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The dependency edge and the derived blocked status must both survive.
    const after = showItem(s.local, idA);
    expect(after.workItem.status).toBe('blocked');
    const depList = runCli(s.local, ['--json', 'dep', 'list', idA]);
    expect(depList.status, depList.stderr).toBe(0);
    const parsed = JSON.parse(depList.stdout) as { outbound: Array<{ id: string }> };
    expect(parsed.outbound.some(e => e.id === idB)).toBe(true);
  }, 90000);

  it('AC1: a concurrent wl dep rm survives a sync (edge stays removed)', async () => {
    const idA = createItem(s.local, 'Concurrent dep rm target');
    const idB = createItem(s.local, 'Concurrent dep rm depends-on');

    // Establish the edge before the parked sync takes its snapshot.
    const add = runCli(s.local, ['--json', 'dep', 'add', idA, idB]);
    expect(add.status, add.stderr).toBe(0);

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const dep = spawnCli(
        s.local,
        ['--json', 'dep', 'rm', idA, idB],
        fixtureGitEnv(),
      );
      const depRes = await dep.done;
      expect(depRes.status, depRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The removal must survive the sync (edge not resurrected).
    const depList = runCli(s.local, ['--json', 'dep', 'list', idA]);
    expect(depList.status, depList.stderr).toBe(0);
    const parsed = JSON.parse(depList.stdout) as { outbound: Array<{ id: string }> };
    expect(parsed.outbound.some(e => e.id === idB)).toBe(false);
  }, 90000);

  it('AC1/AC3: a concurrent wl doctor file-paths --add-placeholder survives a sync', async () => {
    // An intake-stage item with no **Key Files:** section is a fixable finding.
    const create = runCli(s.local, ['--json', 'create', '-t', 'Doctor fix target', '--stage', 'prd_complete']);
    expect(create.status, create.stderr).toBe(0);
    const id: string = JSON.parse(create.stdout).workItem?.id ?? JSON.parse(create.stdout).id;
    expect(id).toBeTruthy();

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const doctor = spawnCli(
        s.local,
        ['--json', 'doctor', 'file-paths', '--add-placeholder'],
        fixtureGitEnv(),
      );
      const doctorRes = await doctor.done;
      expect(doctorRes.status, doctorRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The description fix must have survived the sync.
    const after = showItem(s.local, id);
    expect(after.workItem.description ?? '').toContain('**Key Files:**');
  }, 90000);

  it('AC1/AC2: a concurrent wl github import survives a sync (imported update intact)', async () => {
    const id = createItem(s.local, 'GitHub import target');

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    // The import reads the issue list via the fake `gh` shim, which returns an
    // issue marked for $WL_TEST_ID; the import updates that item's title.
    const importEnv = {
      ...fixtureGitEnv(),
      PATH: `${s.shimDir}${path.delimiter}${fixtureGitEnv().PATH}`,
      WL_TEST_ID: id,
    };
    const mutation = (async () => {
      const imp = spawnCli(
        s.local,
        ['--json', 'github', 'import', '--repo', 'owner/name'],
        importEnv,
      );
      const impRes = await imp.done;
      expect(impRes.status, impRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The imported title update must have survived the sync.
    const after = showItem(s.local, id);
    expect(after.workItem.title).toBe('IMPORTED TITLE');
  }, 90000);

  it('AC1/AC3: a concurrent wl update (--assignee) survives a sync (assignee intact)', async () => {
    const id = createItem(s.local, 'Assignee update target');

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const rv = spawnCli(s.local, ['--json', 'update', id, '--assignee', 'producer'], fixtureGitEnv());
      const rvRes = await rv.done;
      expect(rvRes.status, rvRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The assignee set during the parked sync must survive it.
    const after = showItem(s.local, id);
    expect(after.workItem.assignee).toBe('producer');
  }, 90000);

  it('AC1: a concurrent wl audit-waive survives a sync (waiver intact)', async () => {
    const id = createItem(s.local, 'Audit waiver target');

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const waive = spawnCli(
        s.local,
        ['--json', 'audit-waive', id, '--reason', 'test waiver', '--author', 'tester'],
        fixtureGitEnv(),
      );
      const waiveRes = await waive.done;
      expect(waiveRes.status, waiveRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The waiver recorded during the parked sync must survive it.
    const after = showItem(s.local, id);
    expect(after.workItem.auditWaiver?.reason).toBe('test waiver');
  }, 90000);

  it('AC1: a concurrent wl re-sort survives a sync (sortIndex changes intact)', async () => {
    const idA = createItem(s.local, 'Re-sort target A');
    const idB = createItem(s.local, 'Re-sort target B');

    // Raise B's score without triggering the automatic re-sort, so a later
    // explicit `wl re-sort` produces a detectable sortIndex change.
    const bump = runCli(s.local, ['--json', 'update', idB, '--priority', 'critical', '--no-re-sort']);
    expect(bump.status, bump.stderr).toBe(0);

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const rs = spawnCli(s.local, ['--json', 're-sort'], fixtureGitEnv());
      const rsRes = await rs.done;
      expect(rsRes.status, rsRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The re-sort's sortIndex assignments must have survived the sync.
    expect(showItem(s.local, idB).workItem.sortIndex).toBe(100);
    expect(showItem(s.local, idA).workItem.sortIndex).toBe(200);
  }, 90000);

  it('AC1: a concurrent wl comment update survives a sync (edited text intact)', async () => {
    const id = createItem(s.local, 'Comment update target');
    const addRes = runCli(s.local, ['--json', 'comment', 'add', id, '-a', 'tester', '-c', 'original text']);
    expect(addRes.status, addRes.stderr).toBe(0);
    const commentId: string = JSON.parse(addRes.stdout).comment?.id;
    expect(commentId).toBeTruthy();

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const up = spawnCli(
        s.local,
        ['--json', 'comment', 'update', commentId, '-c', 'updated concurrently'],
        fixtureGitEnv(),
      );
      const upRes = await up.done;
      expect(upRes.status, upRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The edited text must survive the sync.
    const after = showItem(s.local, id);
    expect(after.comments.some(c => c.comment.includes('updated concurrently'))).toBe(true);
    expect(after.comments.some(c => c.comment.includes('original text'))).toBe(false);
  }, 90000);

  it('AC1: a concurrent wl comment delete survives a sync (comment stays deleted)', async () => {
    const id = createItem(s.local, 'Comment delete target');
    const addRes = runCli(s.local, ['--json', 'comment', 'add', id, '-a', 'tester', '-c', 'to be deleted']);
    expect(addRes.status, addRes.stderr).toBe(0);
    const commentId: string = JSON.parse(addRes.stdout).comment?.id;
    expect(commentId).toBeTruthy();

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    const mutation = (async () => {
      const del = spawnCli(
        s.local,
        ['--json', 'comment', 'delete', commentId],
        fixtureGitEnv(),
      );
      const delRes = await del.done;
      expect(delRes.status, delRes.stderr).toBe(0);
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The deletion must survive the sync (comment not resurrected).
    const after = showItem(s.local, id);
    expect(after.comments.some(c => c.comment.includes('to be deleted'))).toBe(false);
  }, 90000);

  it('AC1: a concurrent wl create survives a sync (new item persists)', async () => {
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    let createdId = '';
    const mutation = (async () => {
      const cr = spawnCli(s.local, ['--json', 'create', '-t', 'Concurrent create target'], fixtureGitEnv());
      const crRes = await cr.done;
      expect(crRes.status, crRes.stderr).toBe(0);
      const parsed = JSON.parse(crRes.stdout);
      createdId = parsed.id ?? parsed.workItem?.id;
    })();

    await Promise.race([
      mutation,
      new Promise(r => setTimeout(r, 3000)),
    ]);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The newly created item must survive the sync (not be dropped from the
    // store by the sync's pre-create snapshot).
    expect(createdId).toBeTruthy();
    const show = runCli(s.local, ['--json', 'show', createdId]);
    expect(show.status, show.stderr).toBe(0);
    expect(JSON.parse(show.stdout).workItem.id).toBe(createdId);
  }, 90000);

  it('AC1/AC2: cross-command mutations during one parked sync all survive', async () => {
    const idA = createItem(s.local, 'Cross-command A (reviewed)');
    const idB = createItem(s.local, 'Cross-command B (comment)');
    const idC = createItem(s.local, 'Cross-command C (dep)');
    const idD = createItem(s.local, 'Cross-command D (dep target)');

    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    expect(seed.stdout).toContain('"success": true');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    // Four different command classes contend for the same store lock while
    // the sync holds it. They must all block, then persist after release.
    const mutate = (args: string[]): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const spawned = spawnCli(s.local, args, fixtureGitEnv());
        spawned.done
          .then(r => {
            try {
              expect(r.status, r.stderr).toBe(0);
              resolve();
            } catch (err) {
              reject(err);
            }
          })
          .catch(reject);
      });

    const mutations = Promise.all([
      mutate(['--json', 'update', idA, '--assignee', 'producer']),
      mutate(['--json', 'comment', 'add', idB, '-a', 'tester', '-c', 'cross-command comment']),
      mutate(['--json', 'dep', 'add', idC, idD]),
      mutate(['--json', 're-sort']),
    ]);

    // Let the mutations queue on the lock, then release the parked sync.
    await new Promise(r => setTimeout(r, 1000));
    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutations;

    // Every command class's mutation must have survived the single sync.
    expect(showItem(s.local, idA).workItem.assignee).toBe('producer');
    expect(
      showItem(s.local, idB).comments.some(c => c.comment.includes('cross-command comment')),
    ).toBe(true);
    const depList = runCli(s.local, ['--json', 'dep', 'list', idC]);
    expect(depList.status, depList.stderr).toBe(0);
    const parsed = JSON.parse(depList.stdout) as { outbound: Array<{ id: string }> };
    expect(parsed.outbound.some(e => e.id === idD)).toBe(true);
  }, 90000);

  it('AC3: an intentional "Ready to close: No" still reverts to open/plan_complete', () => {
    const id = createItem(s.local, 'Intentional revert target');

    const complete = runCli(
      s.local,
      ['--json', 'update', id, '-s', 'completed', '--stage', 'in_review'],
    );
    expect(complete.status, complete.stderr).toBe(0);
    expect(showItem(s.local, id).workItem.status).toBe('completed');

    // The documented auto-revert (WL-0MSKHYI5U0069FVV) is a legitimate
    // lifecycle transition and must remain intact.
    const audit = runCli(
      s.local,
      ['--json', 'audit-set', id, '--ready-to-close', 'no', '--summary', 'not ready'],
    );
    expect(audit.status, audit.stderr).toBe(0);

    const after = showItem(s.local, id);
    expect(after.workItem.status).toBe('open');
    expect(after.workItem.stage).toBe('plan_complete');
  }, 60000);

  it('SA-0MVL7YG2S009L6PU: a live sync with an age-expired same-host lock is never stolen', async () => {
    const id = createItem(s.local, 'Age-expired live-lock target');

    // Seed the remote so the second sync has a watermark baseline.
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);

    // Park a sync inside `git fetch`: it has taken its local snapshot and is
    // holding the store lock with a LIVE same-host PID (this test process).
    const sync = spawnCli(s.local, ['--json', 'sync', '--if-idle'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    // The holder is alive on this host, but its lock looks older than
    // DEFAULT_MAX_LOCK_AGE_MS. Before the fix this let a second writer steal
    // the lock mid-sync; after the fix a same-host live PID is authoritative
    // and is never age-expired.
    backdateLock(s.local);

    const held = JSON.parse(fs.readFileSync(lockPath(s.local), 'utf8')) as {
      pid: number;
      hostname: string;
      acquiredAt: string;
    };
    expect(held.hostname).toBe(os.hostname());

    // (1) A second auto-sync (`--if-idle`) must SKIP rather than steal the
    // lock: it yields `skipped: true` and exits 0 — no second writer runs.
    const idleRetry = runCli(s.local, ['--json', 'sync', '--if-idle'], fixtureGitEnv());
    expect(idleRetry.status, idleRetry.stderr).toBe(0);
    const idleParsed = JSON.parse(idleRetry.stdout) as { skipped?: boolean };
    expect(idleParsed.skipped).toBe(true);

    // The back-dated lock file is still the parked sync's — it was not
    // unlinked/stolen by the `--if-idle` contender.
    const afterIdle = JSON.parse(fs.readFileSync(lockPath(s.local), 'utf8')) as {
      pid: number;
      acquiredAt: string;
    };
    expect(afterIdle.pid).toBe(held.pid);
    expect(afterIdle.acquiredAt).toBe(held.acquiredAt);

    // (2) A mutating command must WAIT on the still-held lock (the normal
    // path) rather than steal it: it completes only after the sync releases.
    // We start it while the sync is parked, then release the sync and await
    // the mutation — its update must be the only write, applied after the
    // sync's write-back, so nothing is clobbered.
    const mutation = (async () => {
      const upd = spawnCli(
        s.local,
        ['--json', 'update', id, '-s', 'in_progress', '--no-re-sort'],
        fixtureGitEnv(),
      );
      const updRes = await upd.done;
      expect(updRes.status, updRes.stderr).toBe(0);
    })();

    // Deterministically release the parked fetch; the mutation then proceeds.
    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    await mutation;

    // The mutation survived the sync: the parked sync's pre-claim snapshot did
    // not revert the in-progress transition, because the second writer never
    // ran concurrently (it waited for the lock).
    const after = showItem(s.local, id);
    expect(after.workItem.status, 'mutation must survive the long sync').toBe('in-progress');
  }, 90000);

  /**
   * WL-0MXF5GLUX000E8HY AC5: the steady state is delta-only, so the lock is
   * held for a delta-sized window — never long enough to starve an ordinary
   * mutation for the whole 30 s acquire timeout.
   *
   * Before the fix, a delta remote tip made the divergence heuristic force a
   * full snapshot on EVERY cycle; that export+push under the lock is what
   * timed out concurrent `wl update` calls. The assertions below pin the
   * post-fix steady state: the delta-tip sync neither diverges nor pushes, and
   * a mutation issued while it runs lands well inside the timeout window.
   */
  it('WL-0MXF5GLUX000E8HY AC5: a steady-state delta sync does not starve a concurrent wl update', async () => {
    const ids = [
      createItem(s.local, 'Steady one'),
      createItem(s.local, 'Steady two'),
      createItem(s.local, 'Steady three'),
    ];

    // Seed: first sync publishes a FULL snapshot (no baseline).
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);

    // One dirty item → the next sync publishes a DELTA tip carrying 1 item
    // and 0 comments while the local store holds 3 items.
    const touch = runCli(s.local, ['--json', 'update', ids[0], '--priority', 'high']);
    expect(touch.status, touch.stderr).toBe(0);
    const delta = runCli(s.local, ['--json', 'sync']);
    expect(delta.status, delta.stderr).toBe(0);
    git(s.local, 'fetch', '-q', 'origin', '+refs/worklog/data:refs/worklog/remotes/origin/worklog/data');
    const deltaContent = git(
      s.local,
      'show',
      'refs/worklog/remotes/origin/worklog/data:.worklog/worklog-data.jsonl',
    );
    expect(deltaContent).toContain('"kind":"delta"');

    const remoteBefore = git(s.local, 'rev-parse', 'refs/worklog/remotes/origin/worklog/data');
    const logPath = path.join(s.local, '.worklog', 'logs', 'sync.log');
    const logBefore = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').length : 0;

    // Park the next (delta-tip) sync inside `git fetch`; it holds the store
    // lock, exactly like a real background auto-sync cycle.
    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker, 20000);

    // A mutation fired while the sync holds the lock. It may only wait for
    // the sync to finish — never fail on the 30 s acquire timeout.
    const mutationStarted = Date.now();
    const mutation = spawnCli(
      s.local,
      ['--json', 'update', ids[1], '--priority', 'critical'],
      fixtureGitEnv(),
    );

    await new Promise(r => setTimeout(r, 1500));
    fs.writeFileSync(s.release, 'go');
    const mutationRes = await mutation.done;
    const mutationElapsed = Date.now() - mutationStarted;
    const syncRes = await sync.done;

    expect(syncRes.status, syncRes.stderr).toBe(0);
    expect(mutationRes.status, mutationRes.stderr).toBe(0);
    expect(mutationRes.stderr).not.toContain('Failed to acquire file lock');
    expect(mutationElapsed).toBeLessThan(30000);

    // Delta-only steady state: no divergence, and no snapshot pushed at all.
    const logAfter = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    expect(logAfter.slice(logBefore)).not.toContain('Divergence detected');
    expect(syncRes.stderr).not.toContain('Sync divergence detected');
    git(s.local, 'fetch', '-q', 'origin', '+refs/worklog/data:refs/worklog/remotes/origin/worklog/data');
    expect(git(s.local, 'rev-parse', 'refs/worklog/remotes/origin/worklog/data')).toBe(remoteBefore);

    // The mutation landed (it was not starved or clobbered).
    const after = showItem(s.local, ids[1]);
    expect(after.workItem.priority).toBe('critical');
  }, 120000);
});

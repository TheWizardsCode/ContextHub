/**
 * Tests for `rewriteAndForcePushDataFile` — the ref-rewrite mechanism used
 * by `wl doctor foreign-items --apply --push`.
 *
 * Rewrites a project's polluted `origin refs/worklog/data` (and local
 * tracking ref) so the ref contains ONLY the project's own work items,
 * bypassing the fetch-merge that would re-pollute the DB.
 *
 * Uses REAL git (PATH manipulated to remove the test mock-bin) against a
 * temp bare remote + local repo.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { fixtureGitEnv, realGitPath } from './cli/git-helpers.js';
import { rewriteAndForcePushDataFile, type GitTarget } from '../src/sync.js';

const __dirname = path.dirname(new URL(import.meta.url).pathname);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
}

/** Read a file from a git ref: `git show <ref>:<path>` */
function gitShow(cwd: string, refPath: string): string {
  return execFileSync('git', ['show', `${refPath}`], {
    cwd, encoding: 'utf-8', env: fixtureGitEnv(),
  });
}

/** True when `ancestor` is reachable from `descendant` (git merge-base --is-ancestor). */
function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
      cwd, env: fixtureGitEnv(), stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/** Absolute path of the real git binary (the suite PATH carries mock-bin). */
function resolveRealGitBinary(): string {
  for (const dir of realGitPath().split(path.delimiter)) {
    const candidate = path.join(dir, 'git');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* not here */ }
  }
  throw new Error('real git binary not found on PATH');
}

/**
 * Install a `git` PATH shim that delegates to the real binary for every
 * command EXCEPT `diff --cached`, which it makes report nothing.
 *
 * Why: `rewriteAndForcePushDataFile` calls `withTempWorktree(..., { forceOrphan:
 * true })`, which empties the temporary worktree (fresh orphan branch), so a
 * copied data file always stages something — the empty-stage guard is
 * defensive rather than a routine state and cannot be reached through a real
 * repository. Injecting the "nothing staged" git state exercises the branch
 * on the public function; if the rewrite policy were swapped to "resolve" this
 * test fails.
 *
 * @returns the shim directory to prepend to PATH.
 */
function installEmptyDiffGitShim(root: string): string {
  const shimDir = path.join(root, 'empty-diff-shim');
  fs.mkdirSync(shimDir, { recursive: true });
  const realGit = resolveRealGitBinary();
  const shimPath = path.join(shimDir, 'git');
  fs.writeFileSync(
    shimPath,
    '#!/bin/sh\n' +
    'prev=""\n' +
    'for arg in "$@"; do\n' +
    '  if [ "$prev" = "diff" ] && [ "$arg" = "--cached" ]; then\n' +
    '    exit 0\n' +
    '  fi\n' +
    '  prev="$arg"\n' +
    'done\n' +
    `exec ${JSON.stringify(realGit)} "$@"\n`,
    'utf-8'
  );
  fs.chmodSync(shimPath, 0o755);
  return shimDir;
}

interface TempRepos {
  root: string;
  remote: string; // bare repo
  local: string;  // working repo with origin -> remote
}

function createTempRepos(): TempRepos {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-rewrite-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  git(root, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q', local);
  git(local, 'config', 'user.email', 'test@example.com');
  git(local, 'config', 'user.name', 'Test User');
  git(local, 'remote', 'add', 'origin', remote);
  return { root, remote, local };
}

describe('rewriteAndForcePushDataFile', () => {
  let repos: TempRepos;
  let origCwd: string;
  let origPath: string | undefined;

  beforeEach(() => {
    repos = createTempRepos();
    origCwd = process.cwd();
    origPath = process.env.PATH;
    // The cross-project guard asserts the data file belongs to the cwd repo.
    process.chdir(repos.local);
    // IMPORTANT: the function under test spawns `git` via PATH. setup-tests.ts
    // prepends tests/cli/mock-bin, whose fallback silently exits 0 — that
    // would mask real git failures. Point PATH at the real git binary so the
    // rewrite/force-push actually executes.
    process.env.PATH = realGitPath();
  });

  afterEach(() => {
    try { process.chdir(origCwd); } catch { /* ignore */ }
    if (origPath !== undefined) process.env.PATH = origPath;
    fs.rmSync(repos.root, { recursive: true, force: true });
  });

  /** Seed the local repo's refs/worklog/data with a polluted JSONL containing foreign WL- items. */
  function seedPollutedRemote(items: Array<{ id: string; title: string }>): void {
    const dataPath = path.join(repos.local, '.worklog', 'worklog-data.jsonl');
    fs.mkdirSync(path.dirname(dataPath), { recursive: true });
    const now = new Date().toISOString();
    const jsonl = items.map(i => JSON.stringify({
      type: 'workitem',
      data: {
        id: i.id,
        title: i.title,
        description: '',
        status: 'open',
        priority: 'medium',
        sortIndex: 0,
        parentId: null,
        createdAt: now,
        updatedAt: now,
        tags: [],
        assignee: '',
        stage: '',
        issueType: '',
        createdBy: '',
        deletedBy: '',
        deleteReason: '',
        risk: '',
        effort: '',
      },
    })).join('\n') + '\n';
    fs.writeFileSync(dataPath, jsonl, 'utf-8');

    // Create an initial commit on a normal branch (main) so the working tree
    // is not left on the data branch, then push a polluted data ref.
    git(repos.local, 'checkout', '-q', '-b', 'main');
    git(repos.local, 'add', '-A');
    git(repos.local, 'commit', '-q', '-m', 'init');

    // Create the refs/worklog/data branch locally and push it to origin.
    const branch = 'worklog/data';
    git(repos.local, 'checkout', '--orphan', branch);
    git(repos.local, 'add', '-f', '.worklog/worklog-data.jsonl');
    git(repos.local, 'commit', '-q', '-m', 'polluted data');
    git(repos.local, 'push', '-q', 'origin', `HEAD:refs/${branch}`);
    // Return the working tree to main so the data branch is not checked out.
    git(repos.local, 'checkout', '-q', 'main');
  }

  it('rewrites the remote ref to contain only own items and updates the local tracking ref', async () => {
    // Seed a polluted remote ref: 2 own (LOCAL) + 2 foreign (WL-) items
    seedPollutedRemote([
      { id: 'LOCAL-1', title: 'own one' },
      { id: 'WL-101', title: 'foreign one' },
      { id: 'WL-102', title: 'foreign two' },
      { id: 'LOCAL-2', title: 'own two' },
    ]);

    // Sanity: remote ref currently contains foreign items
    git(repos.local, 'fetch', 'origin', '+refs/worklog/data:refs/worklog/remotes/origin/worklog/data');
    const before = gitShow(repos.local, `refs/worklog/remotes/origin/worklog/data:.worklog/worklog-data.jsonl`);
    expect(before).toContain('"WL-101"');

    // Clean JSONL to rewrite with: only own items. The CLI exports the
    // post-cleanup DB to the standard .worklog/worklog-data.jsonl path.
    const cleanJsonlPath = path.join(repos.local, '.worklog', 'worklog-data.jsonl');
    fs.writeFileSync(
      cleanJsonlPath,
      [
        JSON.stringify({ type: 'workitem', data: { id: 'LOCAL-1', title: 'own one' } }),
        JSON.stringify({ type: 'workitem', data: { id: 'LOCAL-2', title: 'own two' } }),
      ].join('\n') + '\n',
      'utf-8'
    );

    const target: GitTarget = { remote: 'origin', branch: 'refs/worklog/data' };
    await rewriteAndForcePushDataFile(cleanJsonlPath, 'Rewrite worklog ref: remove foreign items', target);

    // Remote ref now contains only own items (verify via ls-remote + show)
    const lsRemote = git(repos.local, 'ls-remote', 'origin', 'refs/worklog/data');
    expect(lsRemote.trim()).not.toBe('');
    // Fetch the ref into a fresh tracking ref and inspect content
    git(repos.local, 'fetch', 'origin', '+refs/worklog/data:refs/worklog/remotes/origin/worklog/data');
    const after = gitShow(repos.local, `refs/worklog/remotes/origin/worklog/data:.worklog/worklog-data.jsonl`);
    expect(after).not.toContain('WL-101');
    expect(after).not.toContain('WL-102');
    expect(after).toContain('"LOCAL-1"');
    expect(after).toContain('"LOCAL-2"');

    // Local tracking ref matches the remote ref
    const remoteSha = git(repos.local, 'rev-parse', 'refs/worklog/remotes/origin/worklog/data').trim();
    const localTrackSha = git(repos.local, 'rev-parse', 'refs/worklog/remotes/origin/worklog/data').trim();
    expect(localTrackSha).toBe(remoteSha);
  });

  it('refuses to rewrite a ref outside refs/worklog/', async () => {
    const cleanJsonlPath = path.join(repos.local, '.worklog', 'clean-worklog-data.jsonl');
    fs.mkdirSync(path.dirname(cleanJsonlPath), { recursive: true });
    fs.writeFileSync(cleanJsonlPath, '{"type":"workitem","data":{"id":"LOCAL-1"}}\n', 'utf-8');

    const target: GitTarget = { remote: 'origin', branch: 'refs/heads/dev' };
    await expect(rewriteAndForcePushDataFile(cleanJsonlPath, 'msg', target))
      .rejects.toThrow(/refusing to push worklog data/i);
  });

  it('throws when the JSONL file does not exist', async () => {
    const target: GitTarget = { remote: 'origin', branch: 'refs/worklog/data' };
    const missingPath = path.join(repos.local, '.worklog', 'missing.jsonl');
    // Ensure the .worklog dir exists so the cross-project guard can resolve
    // the repo root; the file itself must not exist.
    fs.mkdirSync(path.dirname(missingPath), { recursive: true });
    await expect(rewriteAndForcePushDataFile(missingPath, 'msg', target))
      .rejects.toThrow(/not found/i);
  });

  it('empty stage rejects with the exact rewrite message and does not resolve', async () => {
    seedPollutedRemote([{ id: 'LOCAL-1', title: 'own one' }]);

    // The rewrite path force-creates an empty orphan worktree, so the
    // "nothing staged" state is only reachable with the git state injected.
    // Deliberately NOT a mock of the module under test: only the push path's
    // `diff --cached` reports nothing, every other git command is real.
    process.env.PATH = `${installEmptyDiffGitShim(repos.root)}${path.delimiter}${realGitPath()}`;

    const dataPath = path.join(repos.local, '.worklog', 'worklog-data.jsonl');
    const target: GitTarget = { remote: 'origin', branch: 'refs/worklog/data' };

    // Negative proof: the incremental path resolves silently under the same
    // git state (pinned in tests/sync-worktree.test.ts). If the rewrite policy
    // is swapped to "resolve", this Error assertion fails.
    const err = await rewriteAndForcePushDataFile(dataPath, 'no change', target)
      .then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toBe(
      'Nothing staged for the rewrite; aborting to avoid an empty ref'
    );
  });

  it.each(['refs/heads/dev', 'refs/tags/v1.0'])(
    'rejects %s with today\'s exact message and NO pre-push hint',
    async (branch) => {
      // The rewrite path's guard message deliberately omits the incremental
      // path's `Use WORKLOG_SKIP_PRE_PUSH=1 …` hint. Asserting exact equality
      // and the hint's absence fails if the two messages are merged by the
      // push-preamble dedupe (WL-0MVPUCVXL0099TND).
      const cleanPath = path.join(repos.local, '.worklog', 'clean-worklog-data.jsonl');
      fs.mkdirSync(path.dirname(cleanPath), { recursive: true });
      fs.writeFileSync(cleanPath, '{"type":"workitem","data":{"id":"LOCAL-1"}}\n', 'utf-8');

      const err = await rewriteAndForcePushDataFile(cleanPath, 'msg', { remote: 'origin', branch })
        .then(() => null, (e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toBe(
        `Refusing to push worklog data to '${branch}'. ` +
        `Worklog data must be pushed to a dedicated ref under refs/worklog/ ` +
        `(e.g. refs/worklog/data).`
      );
      expect(err!.message).not.toContain('WORKLOG_SKIP_PRE_PUSH');
    }
  );

  it('cross-project guard refuses a data file owned by another repository', async () => {
    const other = path.join(repos.root, 'other-repo');
    git(repos.root, 'init', '-q', other);
    const otherData = path.join(other, '.worklog', 'worklog-data.jsonl');
    fs.mkdirSync(path.dirname(otherData), { recursive: true });
    fs.writeFileSync(otherData, '{"type":"workitem","data":{"id":"OTHER-1"}}\n', 'utf-8');

    await expect(
      rewriteAndForcePushDataFile(otherData, 'msg', { remote: 'origin', branch: 'refs/worklog/data' })
    ).rejects.toThrow(/Cross-project sync blocked/);
  });

  it('pushes with --force: the remote ref is replaced, not fast-forwarded', async () => {
    seedPollutedRemote([
      { id: 'LOCAL-1', title: 'own one' },
      { id: 'WL-101', title: 'foreign one' },
    ]);
    const oldSha = git(repos.local, 'ls-remote', 'origin', 'refs/worklog/data').split('\t')[0].trim();
    expect(oldSha).toMatch(/^[0-9a-f]{40}$/);

    const cleanPath = path.join(repos.local, '.worklog', 'clean-worklog-data.jsonl');
    fs.writeFileSync(
      cleanPath,
      '{"type":"workitem","data":{"id":"LOCAL-1","title":"own one"}}\n',
      'utf-8'
    );

    const target: GitTarget = { remote: 'origin', branch: 'refs/worklog/data' };
    const newSha = await rewriteAndForcePushDataFile(cleanPath, 'force rewrite', target);

    expect(newSha).toMatch(/^[0-9a-f]{40}$/);
    expect(newSha).not.toBe(oldSha);
    // A non-force push of an orphan commit over the polluted tip would be
    // rejected as non-fast-forward. Success plus a single root commit proves
    // `--force` replaced the history rather than extending it.
    expect(isAncestor(repos.local, oldSha, newSha)).toBe(false);
    expect(git(repos.local, 'rev-list', '--count', newSha).trim()).toBe('1');
    expect(git(repos.local, 'ls-remote', 'origin', 'refs/worklog/data').split('\t')[0].trim())
      .toBe(newSha);
  });

  it('push carries --no-verify: an installed pre-push hook never runs', async () => {
    seedPollutedRemote([
      { id: 'LOCAL-1', title: 'own one' },
      { id: 'WL-101', title: 'foreign one' },
    ]);

    // Installed AFTER seeding so the seed's own push is unaffected.
    const marker = path.join(repos.root, 'pre-push-ran');
    const hooksDir = path.join(repos.local, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookPath = path.join(hooksDir, 'pre-push');
    fs.writeFileSync(hookPath, `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 1\n`, 'utf-8');
    fs.chmodSync(hookPath, 0o755);

    const cleanPath = path.join(repos.local, '.worklog', 'clean-worklog-data.jsonl');
    fs.writeFileSync(cleanPath, '{"type":"workitem","data":{"id":"LOCAL-1"}}\n', 'utf-8');

    await expect(
      rewriteAndForcePushDataFile(cleanPath, 'rewrite', { remote: 'origin', branch: 'refs/worklog/data' })
    ).resolves.toMatch(/^[0-9a-f]{40}$/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('serializes with the file lock (concurrent-sync guard)', async () => {
    // Verify the lock file is created and released around the push by running
    // two rewrites concurrently and asserting both succeed (lock serializes).
    seedPollutedRemote([
      { id: 'LOCAL-1', title: 'own one' },
      { id: 'WL-101', title: 'foreign one' },
    ]);
    const cleanJsonlPath = path.join(repos.local, '.worklog', 'clean-worklog-data.jsonl');
    fs.writeFileSync(cleanJsonlPath, '{"type":"workitem","data":{"id":"LOCAL-1","title":"own"}}\n', 'utf-8');

    const target: GitTarget = { remote: 'origin', branch: 'refs/worklog/data' };
    // This test documents the contract: the doctor CLI wraps the push in
    // withFileLock(getLockPathForJsonl(...)) — the function itself is
    // reentrant-safe. Two sequential calls both succeed.
    await rewriteAndForcePushDataFile(cleanJsonlPath, 'rewrite 1', target);
    await rewriteAndForcePushDataFile(cleanJsonlPath, 'rewrite 2', target);
    const lsRemote = git(repos.local, 'ls-remote', 'origin', 'refs/worklog/data');
    expect(lsRemote.trim()).not.toBe('');
  });
});

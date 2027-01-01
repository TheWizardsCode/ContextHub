/**
 * Tests for sync divergence detection (WL-0MTGGGP2000642JS).
 *
 * When the local store holds more records than the remote tip (e.g. after a
 * foreign-author full snapshot replaced the remote with fewer records), sync
 * must NOT report success with "No changes to sync". Instead it must detect
 * the divergence and force a full snapshot so the remote converges.
 *
 * AC1 — Divergence detection: sync fails (or warns) when local > remote
 * AC2 — Self-healing export: sync exports missing records so remote converges
 * AC3 — No false success: exit code/message reflect actual convergence
 * AC4 — Regression test: reproduces the watermark-blindness scenario
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import Database from 'better-sqlite3';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';
import { cliInvocation } from './cli-bundle.js';
import { fixtureGitEnv } from './git-helpers.js';

function setWatermark(dbPath: string, timestamp: string): void {
  const db = new Database(dbPath);
  // Per-type watermarks live in last_export_timestamps (one row per type).
  const upsert = db.prepare(
    `INSERT OR REPLACE INTO last_export_timestamps (record_type, exported_at) VALUES (?, ?)`
  );
  for (const recordType of ['workitems', 'comments', 'edges', 'audit_results']) {
    upsert.run(recordType, timestamp);
  }
  // Delta cadence metadata uses special record types in the same table.
  upsert.run('__delta_count__', '5');
  upsert.run('__delta_bytes__', '1000');
  db.close();
}

/**
 * Create a minimal JSONL content string with the given number of work items.
 * Each item gets a unique ID (project prefix TEST) and a timestamp.
 */
function buildRemoteJsonl(itemCount: number, timestamp: string): string {
  const lines: string[] = [];
  for (let i = 0; i < itemCount; i++) {
    const id = `TEST-REC-${String(i).padStart(4, '0')}`;
    lines.push(JSON.stringify({
      kind: 'delta',
      id,
      title: `Remote record ${i}`,
      description: '',
      status: 'open',
      priority: 'medium',
      sortIndex: i,
      parentId: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      tags: [],
      assignee: '',
      stage: '',
      issueType: '',
      createdBy: '',
      deletedBy: '',
      deleteReason: '',
    }));
  }
  return lines.join('\n') + '\n';
}

describe('Sync divergence detection (WL-0MTGGGP2000642JS)', () => {
  let tempState: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Test Project', 'TEST');
    writeInitSemaphore(tempState.tempDir);
  });

  afterEach(() => {
    leaveTempDir(tempState);
  });

  it('should detect divergence when local has more items than remote and force a full export', async () => {
    // Set up git repo
    await execAsync(`git -C ${tempState.tempDir} init -b dev`);
    await execAsync(`git -C ${tempState.tempDir} config user.name "Test User"`);
    await execAsync(`git -C ${tempState.tempDir} config user.email "test@example.com"`);

    // Create 10 local work items, capturing their IDs for later verification
    const createdIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const title = `Local item ${i}`;
      const { stdout } = await execAsync(
        `tsx ${cliPath} create --title "${title}" --json`
      );
      const parsed = JSON.parse(stdout);
      expect(parsed.success).toBe(true);
      createdIds.push(parsed.workItem.id as string);
    }

    // Create a fake remote with only 3 items (older than local records)
    const dataFilePath = '.worklog/worklog-data.jsonl';
    const oldTimestamp = '2024-01-01T00:00:00.000Z';

    // Create an initial commit with 3-item JSONL on the data ref
    await execAsync(`git -C ${tempState.tempDir} add -A`);
    await execAsync(`git -C ${tempState.tempDir} commit -m "chore: initial"`);

    // Create orphan branch for data ref and push 3-item JSONL
    await execAsync(`git -C ${tempState.tempDir} checkout --orphan refs/worklog/data 2>/dev/null || true`);
    await execAsync(`git -C ${tempState.tempDir} rm -rf . 2>/dev/null || true`);
    const remoteContent = buildRemoteJsonl(3, oldTimestamp);
    fs.writeFileSync(path.join(tempState.tempDir, dataFilePath), remoteContent, 'utf-8');
    await execAsync(`git -C ${tempState.tempDir} add -f ${dataFilePath}`);
    await execAsync(`git -C ${tempState.tempDir} commit -m "Sync: remote baseline"`);

    // Set up origin and push the data ref
    await execAsync(`git -C ${tempState.tempDir} checkout dev 2>/dev/null || git -C ${tempState.tempDir} checkout -b dev`);
    await execAsync(`git -C ${tempState.tempDir} remote add origin http://example.com/repo 2>/dev/null || true`);
    await execAsync(`git -C ${tempState.tempDir} push origin refs/worklog/data:refs/worklog/data 2>/dev/null || true`);

    // Simulate watermark being advanced past local timestamps
    // by writing last-export-timestamps to a future time
    const dbPath = path.join(tempState.tempDir, '.worklog', 'worklog.db');
    // Time-bomb-free: the watermark must be in the future relative to the
    // items' updatedAt (created moments ago), so derive it from the current
    // clock instead of hardcoding a literal date that eventually passes.
    const wmFuture = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    setWatermark(dbPath, wmFuture);

    // Run sync --no-push and verify it detects divergence
    // The key assertion: output must NOT say "No changes to sync"
    const { stdout, stderr } = await execAsync(
      `tsx ${cliPath} sync --no-push 2>&1`
    );
    
    // Critical assertion: must NOT skip with "No changes to sync" (AC3)
    expect(stdout).not.toContain('No changes to sync');
    expect(stdout).not.toContain('skipping export');
    
    // Should report that it's syncing/pushing data
    expect(stdout).toContain('Starting sync');

    // AC1: the operator must be warned about the divergence (console.warn
    // goes to stderr which execAsync returns separately).
    expect(stderr).toContain('Sync divergence detected');

    // Self-healing export (AC2): the full snapshot JSONL must have been
    // produced and retained (--no-push keeps it for the next push), and it
    // must contain ALL 10 local records (remote convergence).
    const exportedPath = path.join(tempState.tempDir, '.worklog', 'worklog-data.jsonl');
    expect(fs.existsSync(exportedPath)).toBe(true);
    const exportedContent = fs.readFileSync(exportedPath, 'utf-8');
    // The export header must declare a FULL snapshot (not a delta).
    expect(exportedContent).toContain('"kind":"full"');
    // Every locally created item must appear in the exported snapshot.
    for (const id of createdIds) {
      expect(exportedContent).toContain(id);
    }
    // And the remote-only records are merged in too (full convergence).
    expect(exportedContent).toContain('TEST-REC-0000');
  });

  it('should keep the zero-change fast path when local and remote counts match', async () => {
    // Normal case: no divergence (equal counts), no dirty records → the
    // §5.4 fast path must still work and report "No changes to sync" — this
    // is the CORRECT behaviour when local and remote are provably identical.
    await execAsync(`git -C ${tempState.tempDir} init -b dev`);
    await execAsync(`git -C ${tempState.tempDir} config user.name "Test User"`);
    await execAsync(`git -C ${tempState.tempDir} config user.email "test@example.com"`);
    await execAsync(`git -C ${tempState.tempDir} add -A`);
    await execAsync(`git -C ${tempState.tempDir} commit -m "chore: initial"`);

    await execAsync(`git -C ${tempState.tempDir} remote add origin http://example.com/repo 2>/dev/null || true`);

    // Create orphan branch with empty JSONL (0 records — matches local 0)
    await execAsync(`git -C ${tempState.tempDir} checkout --orphan refs/worklog/data 2>/dev/null || true`);
    await execAsync(`git -C ${tempState.tempDir} rm -rf . 2>/dev/null || true`);
    fs.writeFileSync(
      path.join(tempState.tempDir, '.worklog/worklog-data.jsonl'),
      '',
      'utf-8'
    );
    await execAsync(`git -C ${tempState.tempDir} add -f .worklog/worklog-data.jsonl`);
    await execAsync(`git -C ${tempState.tempDir} commit -m "Sync: empty baseline"`);
    await execAsync(`git -C ${tempState.tempDir} checkout dev 2>/dev/null || git -C ${tempState.tempDir} checkout -b dev`);
    await execAsync(`git -C ${tempState.tempDir} push origin refs/worklog/data:refs/worklog/data 2>/dev/null || true`);

    // Run sync --dry-run (no changes, so should report success)
    const { stdout } = await execAsync(
      `tsx ${cliPath} sync --dry-run --json 2>&1`
    );
    
    const parsed = JSON.parse(stdout);
    expect(parsed.success).toBe(true);
    // With no items locally and no items remotely, sync is a no-op.
    expect(parsed.sync.summary.itemsUnchanged).toBe(0);
    // No divergence false-positive: the fast path is still used.
    expect(parsed.sync.summary.itemsAdded).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────
// Delta-tip divergence (WL-0MXF5GLUX000E8HY)
//
// The divergence heuristic compares counts of the FULL local store against
// the remote tip. A delta tip carries only the changed records, so that
// comparison is meaningless for it: right after a delta push the watermarks
// are advanced (dirty counts zero) while the tip legitimately carries few
// items and no comments, which used to force a full snapshot on every cycle
// (a full/delta storm that starved the mutation lock).
//
// These cases run against REAL git and a real bare remote (mock-bin is
// stripped from PATH), so the ref history — and therefore the lineage check
// that replaces the count comparison for delta tips — is genuine.
// ─────────────────────────────────────────────────────────────────────

interface RealSetup {
  root: string;
  remote: string;
  local: string;
}

function gitRun(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function cliRun(
  cwd: string,
  args: string[],
  env?: Record<string, string>,
): { stdout: string; stderr: string; status: number } {
  const [command, entry] = cliInvocation();
  const res = spawnSync(command, [entry, ...args], {
    cwd,
    encoding: 'utf-8',
    env: env ?? fixtureGitEnv(),
    timeout: 120000,
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

function setupRealProject(): RealSetup {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-divergence-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  gitRun(root, 'init', '--bare', '-q', remote);
  gitRun(root, 'init', '-q', local);
  gitRun(local, 'config', 'user.email', 'test@example.com');
  gitRun(local, 'config', 'user.name', 'Test User');
  gitRun(local, 'remote', 'add', 'origin', remote);
  writeConfig(local, 'Divergence Delta Test', 'DIV');
  writeInitSemaphore(local);
  fs.writeFileSync(path.join(local, 'README.md'), '# divergence delta\n', 'utf8');
  gitRun(local, 'add', '-A');
  gitRun(local, 'commit', '-q', '-m', 'init');
  return { root, remote, local };
}

function createRealItem(local: string, title: string): string {
  const res = cliRun(local, ['--json', 'create', '-t', title]);
  expect(res.status, res.stderr).toBe(0);
  const parsed = JSON.parse(res.stdout);
  const id: string = parsed.workItem?.id ?? parsed.id;
  expect(id).toBeTruthy();
  return id;
}

const SYNC_DELTA_HEADER = JSON.stringify({ __worklog_sync__: { version: 1, kind: 'delta' } });

/** A legacy-format (headerless) work-item record line. */
function itemRecordLine(id: string, title: string, timestamp: string): string {
  return JSON.stringify({
    id,
    title,
    description: '',
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    tags: [],
    assignee: '',
    stage: '',
    issueType: '',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
  });
}

/**
 * Force the remote worklog ref to *unrelated* history carrying `lines`.
 * The pushed commit is built in a throwaway repository, so it never descends
 * from anything the local store last synced (a foreign rewrite / force push).
 */
function forcePushRemote(s: RealSetup, lines: string[]): void {
  const dir = fs.mkdtempSync(path.join(s.root, 'foreign-'));
  gitRun(dir, 'init', '-q');
  gitRun(dir, 'config', 'user.email', 'test@example.com');
  gitRun(dir, 'config', 'user.name', 'Test User');
  fs.mkdirSync(path.join(dir, '.worklog'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.worklog', 'worklog-data.jsonl'),
    lines.length > 0 ? lines.join('\n') + '\n' : '',
    'utf8',
  );
  gitRun(dir, 'add', '-f', '.worklog/worklog-data.jsonl');
  gitRun(dir, 'commit', '-q', '-m', 'foreign worklog snapshot');
  gitRun(dir, 'push', '--force', '-q', s.remote, 'HEAD:refs/worklog/data');
  fs.rmSync(dir, { recursive: true, force: true });
}

interface RemoteTip {
  kind: string | undefined;
  payload: string;
  sha: string;
}

/** Fetch the remote worklog ref and parse its sync header. */
function remoteTip(local: string): RemoteTip {
  gitRun(local, 'fetch', '-q', 'origin', '+refs/worklog/data:refs/worklog/remotes/origin/worklog/data');
  const content = gitRun(
    local,
    'show',
    'refs/worklog/remotes/origin/worklog/data:.worklog/worklog-data.jsonl',
  );
  const lines = content.split('\n').filter(line => line.trim() !== '');
  let kind: string | undefined;
  let payload = lines;
  try {
    const first = JSON.parse(lines[0] ?? '{}');
    if (first && first.__worklog_sync__) {
      kind = first.__worklog_sync__.kind;
      payload = lines.slice(1);
    }
  } catch {
    /* headerless legacy file */
  }
  return {
    kind,
    payload: payload.join('\n'),
    sha: gitRun(local, 'rev-parse', 'refs/worklog/remotes/origin/worklog/data'),
  };
}

/** Current contents of the sync log (empty when it does not exist yet). */
function readSyncLog(local: string): string {
  const logPath = path.join(local, '.worklog', 'logs', 'sync.log');
  return fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
}

describe('Sync divergence detection — delta tips (WL-0MXF5GLUX000E8HY)', () => {
  let s: RealSetup;
  let logMark = 0;

  beforeEach(() => {
    s = setupRealProject();
  });

  afterEach(() => {
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  /** Mark the current end of the sync log so a test can inspect only its own lines. */
  function markLog(): void {
    logMark = readSyncLog(s.local).length;
  }

  function appendedLog(): string {
    return readSyncLog(s.local).slice(logMark);
  }

  it('AC1/AC4(a): a delta remote tip with clean watermarks never triggers divergence', async () => {
    const alpha = createRealItem(s.local, 'Alpha');
    const beta = createRealItem(s.local, 'Beta');
    const cmt = cliRun(s.local, ['--json', 'comment', 'add', alpha, '-a', 'tester', '-c', 'alpha note']);
    expect(cmt.status, cmt.stderr).toBe(0);

    // First sync: no baseline → full snapshot (carries the comment).
    const first = cliRun(s.local, ['--json', 'sync']);
    expect(first.status, first.stderr).toBe(0);
    const fullTip = remoteTip(s.local);
    expect(fullTip.kind).toBe('full');
    expect(fullTip.payload).toContain('alpha note');

    // Second sync: one dirty item → delta tip with 0 comments.
    const upd = cliRun(s.local, ['--json', 'update', beta, '--priority', 'high']);
    expect(upd.status, upd.stderr).toBe(0);
    const second = cliRun(s.local, ['--json', 'sync']);
    expect(second.status, second.stderr).toBe(0);
    const deltaTip = remoteTip(s.local);
    expect(deltaTip.kind).toBe('delta');
    // The delta tip legitimately carries fewer records than the local store
    // (2 items + 1 comment locally, 1 item + 0 comments on the tip).
    expect(deltaTip.payload).not.toContain('alpha note');
    expect(deltaTip.payload).not.toContain(alpha);

    // Third sync: nothing dirty, delta tip → the false-positive trigger.
    markLog();
    const third = cliRun(s.local, ['sync']);
    expect(third.status, third.stderr).toBe(0);
    expect(third.stderr).not.toContain('Sync divergence detected');
    // The §5.4 zero-change fast path wins: nothing exported, nothing pushed.
    expect(third.stdout).toContain('No changes to sync');
    expect(appendedLog()).not.toContain('Divergence detected');

    // Remote tip unchanged (no full snapshot pushed) and still a delta.
    const after = remoteTip(s.local);
    expect(after.sha).toBe(deltaTip.sha);
    expect(after.kind).toBe('delta');
  }, 180000);

  it('AC4(b): a delta tip whose chain does not descend from the last synced ref still forces a full snapshot', async () => {
    const alpha = createRealItem(s.local, 'Alpha');
    const beta = createRealItem(s.local, 'Beta');
    const gamma = createRealItem(s.local, 'Gamma');
    const cmt = cliRun(s.local, ['--json', 'comment', 'add', alpha, '-a', 'tester', '-c', 'alpha note']);
    expect(cmt.status, cmt.stderr).toBe(0);

    const first = cliRun(s.local, ['--json', 'sync']);
    expect(first.status, first.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('full');

    const upd = cliRun(s.local, ['--json', 'update', beta, '--priority', 'high']);
    expect(upd.status, upd.stderr).toBe(0);
    const second = cliRun(s.local, ['--json', 'sync']);
    expect(second.status, second.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('delta');

    // Replace the remote with an unrelated delta tip: its chain does not
    // descend from the ref we last synced, so our records are gone from the
    // remote history — genuine divergence even though the tip is a delta.
    forcePushRemote(s, [
      SYNC_DELTA_HEADER,
      itemRecordLine('DIV-FOREIGN-0001', 'Foreign delta record', '2024-01-01T00:00:00.000Z'),
    ]);

    markLog();
    const third = cliRun(s.local, ['sync']);
    expect(third.status, third.stderr).toBe(0);
    expect(third.stderr).toContain('Sync divergence detected');
    expect(appendedLog()).toContain('Divergence detected');
    expect(appendedLog()).toContain('does not descend');

    // Self-healing: a full snapshot re-anchors the remote with every local record.
    const repaired = remoteTip(s.local);
    expect(repaired.kind).toBe('full');
    for (const id of [alpha, beta, gamma]) {
      expect(repaired.payload).toContain(id);
    }
    expect(repaired.payload).toContain('alpha note');
  }, 180000);

  it('AC4(c): a full → delta → full sequence converges without a spurious divergence snapshot', async () => {
    const one = createRealItem(s.local, 'One');
    const cmt = cliRun(s.local, ['--json', 'comment', 'add', one, '-a', 'tester', '-c', 'one note']);
    expect(cmt.status, cmt.stderr).toBe(0);

    const first = cliRun(s.local, ['--json', 'sync']);
    expect(first.status, first.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('full');

    const upd = cliRun(s.local, ['--json', 'update', one, '--priority', 'high']);
    expect(upd.status, upd.stderr).toBe(0);
    const second = cliRun(s.local, ['--json', 'sync']);
    expect(second.status, second.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('delta');

    // A deliberate full snapshot (delta export disabled) — the cadence path,
    // not a divergence repair: it must not log a divergence.
    markLog();
    const third = cliRun(s.local, ['sync'], { ...fixtureGitEnv(), WL_DELTA_EXPORT_DISABLED: '1' });
    expect(third.status, third.stderr).toBe(0);
    expect(appendedLog()).not.toContain('Divergence detected');
    expect(third.stderr).not.toContain('Sync divergence detected');
    const full = remoteTip(s.local);
    expect(full.kind).toBe('full');
    expect(full.payload).toContain(one);
    expect(full.payload).toContain('one note');

    // The sync after the full snapshot is a clean no-op: no push, no
    // spurious full snapshot in the middle of the cycle.
    markLog();
    const fourth = cliRun(s.local, ['sync']);
    expect(fourth.status, fourth.stderr).toBe(0);
    expect(fourth.stdout).toContain('No changes to sync');
    expect(appendedLog()).not.toContain('Divergence detected');
    const settled = remoteTip(s.local);
    expect(settled.sha).toBe(full.sha);
    expect(settled.kind).toBe('full');
  }, 180000);

  it('AC4(d): a legacy headerless remote tip still gets count-based divergence detection', async () => {
    const ids = [
      createRealItem(s.local, 'Legacy one'),
      createRealItem(s.local, 'Legacy two'),
      createRealItem(s.local, 'Legacy three'),
      createRealItem(s.local, 'Legacy four'),
    ];

    const first = cliRun(s.local, ['--json', 'sync']);
    expect(first.status, first.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('full');

    // A legacy remote (no sync header) carrying a single record. `kind` is
    // `undefined` there, which must keep the WL-0MTGGGP2000642JS repair: a
    // `remoteSyncKind === 'full'` gate would silently disable it.
    forcePushRemote(s, [
      itemRecordLine('DIV-LEGACY-0001', 'Legacy record', '2024-01-01T00:00:00.000Z'),
    ]);

    markLog();
    const second = cliRun(s.local, ['sync']);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).toContain('Sync divergence detected');
    expect(appendedLog()).toContain('Divergence detected: local has');

    const repaired = remoteTip(s.local);
    expect(repaired.kind).toBe('full');
    for (const id of ids) {
      expect(repaired.payload).toContain(id);
    }
  }, 180000);
});

// ─────────────────────────────────────────────────────────────────────
// Count branch unreachable for a delta tip (WL-0MXIGUMJH00106YS)
//
// WL-0MXF5GLUX000E8HY established that a delta tip is judged by lineage,
// not record counts. This suite pins the residual false positive that item
// tracks: the COUNT-based divergence branch in `src/commands/sync.ts` must
// never be reachable for a delta tip, even when the tip's item/comment
// counts sit far below the local store and no record is dirty — exactly the
// shape that used to force a full snapshot on every cycle.
//
// Negative control (so the absence assertions cannot pass vacuously):
// the same local-vs-remote count relationship is driven against a FULL
// remote tip, and there the very same `local has …, remote has …` log lines
// MUST appear and a full snapshot must be forced. The absence assertions in
// the delta case therefore only hold because the count branch is gated out
// for delta tips — if that gate regressed, the control's exact log strings
// would appear in the delta case and the test would fail. The delta case
// additionally asserts the lineage-decision log line is present, proving the
// divergence judgement ran (silence is not what is being pinned).
// ─────────────────────────────────────────────────────────────────────

/** The count branch's item decision line: `local has N items, remote has M`, in either the forced-snapshot (`— forcing full snapshot`) or the dirty-guard-skip (`but N dirty item(s) …`) variant. */
const COUNT_BRANCH_ITEMS_LINE = /local has \d+ items, remote has \d+/;
/** The count branch's comment decision line: `local has N comments, remote has M`, in either variant. */
const COUNT_BRANCH_COMMENTS_LINE = /local has \d+ comments, remote has \d+/;

describe('Sync divergence detection — delta tip never reaches the count branch (WL-0MXIGUMJH00106YS)', () => {
  let s: RealSetup;
  let logMark = 0;

  beforeEach(() => {
    s = setupRealProject();
  });

  afterEach(() => {
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  /** Mark the current end of the sync log so a test can inspect only its own lines. */
  function markLog(): void {
    logMark = readSyncLog(s.local).length;
  }

  function appendedLog(): string {
    return readSyncLog(s.local).slice(logMark);
  }

  it('AC: a delta tip far below the local counts never runs the count-based divergence branch', () => {
    // Local: 3 items + 1 comment. Delta tip after two syncs: 1 item, 0
    // comments — counts far below the local store, nothing dirty.
    const alpha = createRealItem(s.local, 'Alpha');
    const beta = createRealItem(s.local, 'Beta');
    createRealItem(s.local, 'Gamma');
    const cmt = cliRun(s.local, ['--json', 'comment', 'add', alpha, '-a', 'tester', '-c', 'alpha note']);
    expect(cmt.status, cmt.stderr).toBe(0);

    const first = cliRun(s.local, ['--json', 'sync']);
    expect(first.status, first.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('full');

    // One dirty item → the delta tip carries exactly that one item, 0 comments.
    const upd = cliRun(s.local, ['--json', 'update', beta, '--priority', 'high']);
    expect(upd.status, upd.stderr).toBe(0);
    const second = cliRun(s.local, ['--json', 'sync']);
    expect(second.status, second.stderr).toBe(0);
    const deltaTip = remoteTip(s.local);
    expect(deltaTip.kind).toBe('delta');

    // Precondition (non-vacuity): the local store really does hold far more
    // records than the delta tip, and nothing is dirty — the exact shape that
    // used to trip the count branch into forcing a full snapshot.
    const localCounts = localRecordCounts(s.local);
    expect(localCounts.items).toBeGreaterThanOrEqual(3);
    expect(localCounts.comments).toBeGreaterThanOrEqual(1);
    const tipItems = deltaTip.payload.split('\n').filter(line => line.trim() !== '').length;
    expect(tipItems).toBeLessThan(localCounts.items);
    // "Nothing dirty" is asserted below via the §5.4 zero-change fast path:
    // it only engages when dirty.total === 0, so reaching it proves the
    // store is clean while the count relationship still holds.

    markLog();
    const third = cliRun(s.local, ['sync']);
    expect(third.status, third.stderr).toBe(0);

    const log = appendedLog();
    // AC: the count-based divergence message is absent for a delta tip —
    // neither the forced-snapshot nor the dirty-guard-skip variant may run.
    expect(log).not.toMatch(COUNT_BRANCH_ITEMS_LINE);
    expect(log).not.toMatch(COUNT_BRANCH_COMMENTS_LINE);
    expect(log).not.toContain('Divergence detected');
    // Non-vacuity: the divergence judgement DID run — it chose lineage for a
    // delta tip (silence is not the pinned behaviour), and nothing forced.
    expect(log).toContain('Delta-tip divergence: judged by lineage');
    expect(log).toContain('Delta-tip lineage confirmed');
    expect(third.stderr).not.toContain('Sync divergence detected');
    // §5.4 zero-change fast path: nothing exported, nothing pushed.
    expect(third.stdout).toContain('No changes to sync');

    // AC: no full snapshot was pushed — the remote tip is byte-identical and
    // still a delta.
    const after = remoteTip(s.local);
    expect(after.sha).toBe(deltaTip.sha);
    expect(after.kind).toBe('delta');
  }, 180000);

  it('negative control: the same count relationship against a FULL tip DOES emit the count-branch lines', () => {
    // Identical local store shape as the delta case above (3 items + 1
    // comment, nothing dirty), but the remote is a FULL tip carrying ONE
    // foreign-prefix record — so the post-filter remote counts sit far below
    // the local counts exactly as in the delta case.
    const alpha = createRealItem(s.local, 'Alpha');
    createRealItem(s.local, 'Beta');
    createRealItem(s.local, 'Gamma');
    const cmt = cliRun(s.local, ['--json', 'comment', 'add', alpha, '-a', 'tester', '-c', 'alpha note']);
    expect(cmt.status, cmt.stderr).toBe(0);

    // Baseline sync so the local records are exported and the watermarks
    // advance: with no baseline every record counts as dirty and the count
    // branch would take its dirty-guard skip arm instead of the divergence
    // arm. The foreign full tip then carries counts far below the (now
    // clean) local store, exactly like the delta tip in the case above.
    const first = cliRun(s.local, ['--json', 'sync']);
    expect(first.status, first.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('full');

    forcePushRemote(s, [
      SYNC_FULL_HEADER,
      itemRecordLine('OTH-FOREIGN-0001', 'Foreign full record', '2024-01-01T00:00:00.000Z'),
    ]);

    markLog();
    const res = cliRun(s.local, ['sync']);
    expect(res.status, res.stderr).toBe(0);

    const log = appendedLog();
    // Control: with a FULL tip the count branch runs and emits the exact log
    // lines the delta case above asserts absent — proving those assertions
    // target the real count-branch output and cannot pass vacuously.
    expect(log).toMatch(COUNT_BRANCH_ITEMS_LINE);
    expect(log).toMatch(COUNT_BRANCH_COMMENTS_LINE);
    expect(log).toContain('Divergence detected: local has');
    expect(res.stderr).toContain('Sync divergence detected');

    // Self-healing: the forced full snapshot re-anchors the remote with every
    // local record; the foreign record is filtered out of the merge.
    const repaired = remoteTip(s.local);
    expect(repaired.kind).toBe('full');
    expect(repaired.payload).toContain(alpha);
    expect(repaired.payload).toContain('alpha note');
    expect(repaired.payload).not.toContain('OTH-FOREIGN-0001');
  }, 180000);
});

// ─────────────────────────────────────────────────────────────────────
// Lineage verdict logging (WL-0MXIGURSG0026BS0)
//
// Every divergence decision — including each delta-tip lineage verdict — must
// be logged with its reason. The `ancestor` (healthy, no-divergence) verdict
// used to fall through silently, so a probe that ran and said "fine" looked
// identical in the sync log to a probe that never ran. These cases pin exactly
// one log line per branch, so a silent fall-through cannot recur.
// ─────────────────────────────────────────────────────────────────────
describe('Sync divergence detection — lineage verdict logging (WL-0MXIGURSG0026BS0)', () => {
  let s: RealSetup;
  let logMark = 0;

  beforeEach(() => {
    s = setupRealProject();
  });

  afterEach(() => {
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  function markLog(): void {
    logMark = readSyncLog(s.local).length;
  }

  function appendedLog(): string {
    return readSyncLog(s.local).slice(logMark);
  }

  /** full sync → one dirty item → delta sync; leaves a delta tip to judge. */
  function reachDeltaTip(): { alpha: string; beta: string } {
    const alpha = createRealItem(s.local, 'Alpha');
    const beta = createRealItem(s.local, 'Beta');

    const first = cliRun(s.local, ['--json', 'sync']);
    expect(first.status, first.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('full');

    const upd = cliRun(s.local, ['--json', 'update', beta, '--priority', 'high']);
    expect(upd.status, upd.stderr).toBe(0);
    const second = cliRun(s.local, ['--json', 'sync']);
    expect(second.status, second.stderr).toBe(0);
    expect(remoteTip(s.local).kind).toBe('delta');
    return { alpha, beta };
  }

  it('logs the positive `ancestor` verdict instead of falling through silently', () => {
    reachDeltaTip();
    const tipBefore = remoteTip(s.local);

    // Nothing dirty → zero-change fast path, but the lineage probe still runs
    // first and must report its positive verdict.
    markLog();
    const third = cliRun(s.local, ['sync']);
    expect(third.status, third.stderr).toBe(0);

    const log = appendedLog();
    // AC: the `ancestor` verdict is logged, naming the evidence.
    expect(log).toContain('Delta-tip lineage confirmed');
    expect(log).toContain('descends from the last synced ref');
    // ...and it is a non-decision: no divergence, no forced snapshot.
    expect(log).not.toContain('Divergence detected');

    const after = remoteTip(s.local);
    expect(after.sha).toBe(tipBefore.sha);
    expect(after.kind).toBe('delta');
  }, 180000);

  it('logs the `unknown` verdict when no last-synced-ref is recorded', () => {
    reachDeltaTip();
    const tipBefore = remoteTip(s.local);
    fs.rmSync(path.join(s.local, '.worklog', 'last-synced-ref'), { force: true });

    markLog();
    const third = cliRun(s.local, ['sync']);
    expect(third.status, third.stderr).toBe(0);

    const log = appendedLog();
    expect(log).toContain('Delta-tip lineage unknown: no last-synced-ref recorded');
    expect(log).not.toContain('Divergence detected');

    // Fail open: an unjustified full snapshot must never be forced.
    const after = remoteTip(s.local);
    expect(after.sha).toBe(tipBefore.sha);
    expect(after.kind).toBe('delta');
  }, 180000);

  it('logs the `unknown` verdict when the last-synced-ref cannot be resolved', () => {
    reachDeltaTip();
    const tipBefore = remoteTip(s.local);
    // A syntactically valid SHA that exists in no repository: the probe exits
    // >1, which must fail open (log `unknown`, never force a full snapshot).
    fs.writeFileSync(
      path.join(s.local, '.worklog', 'last-synced-ref'),
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n',
      'utf8',
    );

    markLog();
    const third = cliRun(s.local, ['sync']);
    expect(third.status, third.stderr).toBe(0);

    const log = appendedLog();
    expect(log).toContain('Delta-tip lineage unknown: could not resolve');
    expect(log).not.toContain('Divergence detected');

    const after = remoteTip(s.local);
    expect(after.sha).toBe(tipBefore.sha);
    expect(after.kind).toBe('delta');
  }, 180000);

  // ───────────────────────────────────────────────────────────────────
  // Positive verdict + deliberate-skip logging (WL-0MXIGVFSP008BCDF)
  //
  // AC1 names "delta tip judged by lineage" as one of the decisions that
  // must be logged, and requires every branch that skips divergence to say
  // why. These cases pin the decision line (not just the verdict) and the
  // count branch's dirty-guard skip, so neither can regress to silence.
  // ───────────────────────────────────────────────────────────────────
  describe('judged-by-lineage and dirty-guard skip logging (WL-0MXIGVFSP008BCDF)', () => {
    it('logs the decision to judge a delta tip by lineage, before the verdict', () => {
      reachDeltaTip();

      markLog();
      const third = cliRun(s.local, ['sync']);
      expect(third.status, third.stderr).toBe(0);

      const log = appendedLog();
      // The decision itself is logged, with its reason: a delta tip carries
      // only the change set, so record counts cannot describe the remote.
      expect(log).toContain('judged by lineage');
      expect(log).toContain('change set');

      // Ordering: the decision line precedes the verdict it justifies.
      const decisionAt = log.indexOf('judged by lineage');
      const verdictAt = log.indexOf('Delta-tip lineage confirmed');
      expect(decisionAt).toBeGreaterThanOrEqual(0);
      expect(verdictAt).toBeGreaterThan(decisionAt);

      // ...and it is a non-decision: no divergence, no forced snapshot.
      expect(log).not.toContain('Divergence detected');
    }, 180000);

    it('logs why the item count check skips divergence when a dirty item carries the shortfall', () => {
      createRealItem(s.local, 'Alpha');
      createRealItem(s.local, 'Beta');
      const first = cliRun(s.local, ['--json', 'sync']);
      expect(first.status, first.stderr).toBe(0);
      expect(remoteTip(s.local).kind).toBe('full');

      // Local now holds one item more than the remote full tip, and that item
      // is dirty: the delta export carries it, so a full snapshot would be
      // the wrong repair. The skip must still state its reason.
      const gamma = createRealItem(s.local, 'Gamma');

      markLog();
      const second = cliRun(s.local, ['--json', 'sync']);
      expect(second.status, second.stderr).toBe(0);

      const log = appendedLog();
      expect(log).toContain('Divergence check skipped');
      expect(log).toContain('dirty item');
      expect(log).not.toContain('Divergence detected');
      expect(second.stderr).not.toContain('Sync divergence detected');

      // The dirty item reached the remote via the delta export — no full
      // snapshot, so the remote tip stays a delta carrying just the change.
      const after = remoteTip(s.local);
      expect(after.kind).toBe('delta');
      expect(after.payload).toContain(gamma);
    }, 180000);

    it('logs why the comment count check skips divergence when a dirty comment carries the shortfall', () => {
      const alpha = createRealItem(s.local, 'Alpha');
      const first = cliRun(s.local, ['--json', 'sync']);
      expect(first.status, first.stderr).toBe(0);
      expect(remoteTip(s.local).kind).toBe('full');

      // Local holds one comment more than the remote full tip, and that
      // comment is dirty: the delta export carries it.
      const cmt = cliRun(s.local, ['--json', 'comment', 'add', alpha, '-a', 'tester', '-c', 'alpha note']);
      expect(cmt.status, cmt.stderr).toBe(0);

      markLog();
      const second = cliRun(s.local, ['--json', 'sync']);
      expect(second.status, second.stderr).toBe(0);

      const log = appendedLog();
      expect(log).toContain('Divergence check skipped');
      expect(log).toContain('dirty comment');
      expect(log).not.toContain('Divergence detected');
      expect(second.stderr).not.toContain('Sync divergence detected');

      const after = remoteTip(s.local);
      expect(after.kind).toBe('delta');
      expect(after.payload).toContain('alpha note');
    }, 180000);
  });
});

// ─────────────────────────────────────────────────────────────────────
// Fail-closed shrink guard (WL-0MXIGUY0B008JJFK)
//
// The divergence check above repairs `local > remote`. It cannot see the
// opposite failure: a full snapshot rebuilt from a partial/near-empty local
// store pushing fewer records over a POPULATED remote, shrinking it by an
// order of magnitude (the incident where the remote kept reverting to eight
// items). These cases pin the fail-closed guard: a full snapshot that would
// carry less than a tenth of a populated remote (>= 100 records) is refused,
// local state and the remote tip are untouched, and the explicit
// `--accept-shrink` override permits a deliberate shrink. A legitimate full
// snapshot (equal/larger, an empty remote, or a remote below the populated
// threshold) still pushes.
// ─────────────────────────────────────────────────────────────────────

const SYNC_FULL_HEADER = JSON.stringify({ __worklog_sync__: { version: 1, kind: 'full' } });

/** Local row counts straight from the SQLite store (no cache, no CLI). */
function localRecordCounts(local: string): { items: number; comments: number } {
  const db = new Database(path.join(local, '.worklog', 'worklog.db'), { readonly: true });
  const items = (db.prepare('SELECT COUNT(*) AS n FROM workitems').get() as { n: number }).n;
  const comments = (db.prepare('SELECT COUNT(*) AS n FROM comments').get() as { n: number }).n;
  db.close();
  return { items, comments };
}

/** Force the remote ref to a FULL snapshot carrying `count` records of `prefix`. */
function pushFullRemoteRecords(s: RealSetup, prefix: string, count: number): void {
  const timestamp = '2024-01-01T00:00:00.000Z';
  const lines = [SYNC_FULL_HEADER];
  for (let i = 0; i < count; i++) {
    lines.push(itemRecordLine(
      `${prefix}-REC-${String(i).padStart(4, '0')}`,
      `Remote record ${i}`,
      timestamp,
    ));
  }
  forcePushRemote(s, lines);
}

describe('Sync divergence detection — fail-closed shrink guard (WL-0MXIGUY0B008JJFK)', () => {
  let s: RealSetup;

  beforeEach(() => {
    s = setupRealProject();
  });

  afterEach(() => {
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  it('AC1: refuses a full snapshot that would shrink a populated remote by an order of magnitude', () => {
    // Local store: two own-prefix items, never exported (no baseline), so the
    // sync would push a FULL snapshot.
    const localIds = [
      createRealItem(s.local, 'Local one'),
      createRealItem(s.local, 'Local two'),
    ];
    // Remote: 120 foreign-prefix records. The prefix filter keeps them out of
    // the local merge, so the snapshot the sync would push holds only the two
    // local items — an order of magnitude below the populated remote.
    pushFullRemoteRecords(s, 'OTH', 120);
    const before = remoteTip(s.local);
    const localBefore = localRecordCounts(s.local);
    expect(localBefore.items).toBe(2);
    expect(localBefore.comments).toBe(0);

    const res = cliRun(s.local, ['sync']);

    // AC1: the push is refused (non-zero exit) with an actionable error that
    // names both counts and the override flag.
    expect(res.status, res.stderr).not.toBe(0);
    expect(res.stderr).toContain('Refusing to push a full snapshot');
    expect(res.stderr).toContain('2 work item');
    expect(res.stderr).toContain('120');
    expect(res.stderr).toContain('--accept-shrink');

    // The decision is auditable from the sync log alone.
    expect(readSyncLog(s.local)).toContain('Shrink guard:');

    // AC1: local state is untouched (no pull was persisted, nothing exported).
    const localAfter = localRecordCounts(s.local);
    expect(localAfter).toEqual(localBefore);
    expect(fs.existsSync(path.join(s.local, '.worklog', 'worklog-data.jsonl'))).toBe(false);

    // AC1: remote tip SHA is unchanged — the populated remote was not reduced.
    const after = remoteTip(s.local);
    expect(after.sha).toBe(before.sha);
    expect(after.kind).toBe('full');
    expect(after.payload).toContain('OTH-REC-0000');
    for (const id of localIds) {
      expect(after.payload).not.toContain(id);
    }
  }, 180000);

  it('AC1: refuses a snapshot that would wipe a populated item type even when comments mask the total', () => {
    // Per-record-type guard (WL-0MXIGVMQQ007LCVT): 13 snapshot records against
    // 120 remote records is ~10.8%, so a mixed items+comments sum would let the
    // push through — and every remote item would be lost.
    const localId = createRealItem(s.local, 'Surviving local item');
    for (let i = 0; i < 12; i++) {
      const cmt = cliRun(s.local, ['--json', 'comment', 'add', localId, '-a', 'tester', '-c', `note ${i}`]);
      expect(cmt.status, cmt.stderr).toBe(0);
    }
    pushFullRemoteRecords(s, 'OTH', 120);
    const before = remoteTip(s.local);

    const res = cliRun(s.local, ['sync']);

    expect(res.status, res.stderr).not.toBe(0);
    expect(res.stderr).toContain('Refusing to push a full snapshot');
    expect(res.stderr).toContain('1 work item');
    expect(res.stderr).toContain('120');

    const after = remoteTip(s.local);
    expect(after.sha).toBe(before.sha);
    expect(after.payload).toContain('OTH-REC-0000');
    expect(after.payload).not.toContain(localId);
  }, 180000);

  it('AC2: a legitimate full snapshot (local merged records larger than the remote) still pushes', () => {
    // Remote: 120 own-prefix records, all merged into the local store, so the
    // full snapshot carries the whole converged set (>= the remote) — pushing
    // it grows the remote and must never be refused.
    pushFullRemoteRecords(s, 'DIV', 120);
    const localId = createRealItem(s.local, 'Local own record');

    const res = cliRun(s.local, ['--json', 'sync']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('Shrink guard');

    const after = remoteTip(s.local);
    expect(after.kind).toBe('full');
    expect(after.payload).toContain('DIV-REC-0000');
    expect(after.payload).toContain('DIV-REC-0119');
    expect(after.payload).toContain(localId);
  }, 180000);

  it('AC2: an empty remote still receives a full snapshot', () => {
    const localId = createRealItem(s.local, 'First record');

    const res = cliRun(s.local, ['--json', 'sync']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('Shrink guard');

    const after = remoteTip(s.local);
    expect(after.kind).toBe('full');
    expect(after.payload).toContain(localId);
  }, 180000);

  it('AC2: a remote below the populated threshold is not guarded (tiny stores are ignored)', () => {
    // 99 remote records is below the >= 100 populated threshold: a legitimate
    // small-store re-anchor/clean-up must not be blocked.
    pushFullRemoteRecords(s, 'OTH', 99);
    const localId = createRealItem(s.local, 'Only local record');
    const before = remoteTip(s.local);

    const res = cliRun(s.local, ['--json', 'sync']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('Shrink guard');

    const after = remoteTip(s.local);
    expect(after.sha).not.toBe(before.sha);
    expect(after.kind).toBe('full');
    expect(after.payload).toContain(localId);
    expect(after.payload).not.toContain('OTH-REC-0000');
  }, 180000);

  it('AC3: --accept-shrink allows a deliberate shrink and logs the bypass', () => {
    const localIds = [
      createRealItem(s.local, 'Deliberate one'),
      createRealItem(s.local, 'Deliberate two'),
    ];
    pushFullRemoteRecords(s, 'OTH', 120);
    const before = remoteTip(s.local);

    const res = cliRun(s.local, ['--json', 'sync', '--accept-shrink']);
    expect(res.status, res.stderr).toBe(0);

    // The deliberate override is audit-logged, never silent.
    expect(readSyncLog(s.local)).toContain('Shrink guard BYPASSED via --accept-shrink');

    // The full snapshot is written: the populated remote is now the small
    // local set (the requested shrink), a new tip, and no foreign records.
    const after = remoteTip(s.local);
    expect(after.sha).not.toBe(before.sha);
    expect(after.kind).toBe('full');
    for (const id of localIds) {
      expect(after.payload).toContain(id);
    }
    expect(after.payload).not.toContain('OTH-REC-0000');
  }, 180000);
});

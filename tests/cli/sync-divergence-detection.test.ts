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
    const wmFuture = '2026-12-31T23:59:59.999Z';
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

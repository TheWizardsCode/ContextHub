/**
 * E2E regression tests for `wl sync debug` option resolution
 * (WL-0MX6OP9WQ0012P9H).
 *
 * Both the parent `sync` command and its `debug` subcommand declare
 * `--git-remote` and `--git-branch` with the same defaults. With Commander 11
 * a value supplied on the command line is attached to the PARENT command's
 * option object, so the `debug` action — which used to read its own
 * subcommand `options` — kept the declared default:
 * `wl sync debug --git-remote upstream` silently reported and used `origin`
 * (and likewise ignored `--git-branch`).
 *
 * These tests drive the real CLI entry point (`tsx src/cli.ts`) and assert
 * both what `sync debug` reports (text and `--json`) and the remote/ref it
 * actually hands to git (captured from the `tests/cli/mock-bin/git` trace).
 *
 * The same shadowing affected `-f, --file` and `--prefix`
 * (WL-0MX6T4END002OJUL); those cases live in the nested describe below and
 * assert both the reported value and the file the diagnostics actually read.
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
import { exportToJsonl } from '../../src/jsonl.js';

const projectRoot = path.resolve(path.dirname(cliPath), '..');
const mockBinDir = path.join(projectRoot, 'tests', 'cli', 'mock-bin');

/** Git invocations recorded by the mock git binary (one `INVOKE:` line each). */
function readGitTrace(logPath: string): string[] {
  try {
    return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

describe('sync debug option resolution (WL-0MX6OP9WQ0012P9H)', () => {
  let tempState: { tempDir: string; originalCwd: string };
  let mockLogPath: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Sync Debug Options', 'SDO');
    writeInitSemaphore(tempState.tempDir);
    // The git mock treats a `.git` directory as a repository root, so the
    // temp dir looks like an initialised repo to the sync diagnostics.
    fs.mkdirSync(path.join(tempState.tempDir, '.git'), { recursive: true });

    mockLogPath = path.join(tempState.tempDir, 'git-mock.log');
    savedEnv = {
      PATH: process.env.PATH,
      WORKLOG_GIT_MOCK_DEBUG: process.env.WORKLOG_GIT_MOCK_DEBUG,
      WORKLOG_GIT_MOCK_LOG: process.env.WORKLOG_GIT_MOCK_LOG,
    };
    process.env.PATH = `${mockBinDir}${path.delimiter}${process.env.PATH ?? ''}`;
    process.env.WORKLOG_GIT_MOCK_DEBUG = '1';
    process.env.WORKLOG_GIT_MOCK_LOG = mockLogPath;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    leaveTempDir(tempState);
  });

  it('reports the supplied --git-remote in JSON output', async () => {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json sync debug --git-remote upstream`
    );

    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.debug.git.remote).toBe('upstream');
  });

  it('reports the supplied --git-remote in text output', async () => {
    const { stdout } = await execAsync(
      `tsx ${cliPath} sync debug --git-remote upstream`
    );

    expect(stdout).toContain('Git remote: upstream');
    expect(stdout).not.toContain('Git remote: origin');
  });

  it('actually inspects/fetches the supplied remote instead of the default', async () => {
    await execAsync(`tsx ${cliPath} --json sync debug --git-remote upstream`);

    const trace = readGitTrace(mockLogPath).join('\n');
    // getGitInfo() inspects the resolved remote…
    expect(trace).toMatch(/remote get-url ['"]?upstream['"]?/);
    // …and the remote data fetch builds its tracking ref from it.
    expect(trace).toContain('refs/worklog/remotes/upstream/');
    expect(trace).not.toContain('refs/worklog/remotes/origin/');
  });

  it('reports and uses the supplied --git-branch in JSON output', async () => {
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json sync debug --git-branch refs/worklog/custom`
    );

    const result = JSON.parse(stdout);
    expect(result.debug.git.branch).toBe('refs/worklog/custom');
    // The remote stays at its default when only the ref is supplied.
    expect(result.debug.git.remote).toBe('origin');
  });

  it('reports the supplied --git-branch in text output and fetches that ref', async () => {
    const { stdout } = await execAsync(
      `tsx ${cliPath} sync debug --git-remote upstream --git-branch refs/worklog/custom`
    );

    expect(stdout).toContain('Git remote: upstream');
    expect(stdout).toContain('Git ref: refs/worklog/custom');

    // fetchTargetRef() fetches the resolved ref onto a tracking ref derived
    // from the resolved remote — proving both flag values reach the git call.
    const trace = readGitTrace(mockLogPath).join('\n');
    expect(trace).toContain(
      '+refs/worklog/custom:refs/worklog/remotes/upstream/worklog/custom'
    );
  });

  it('resolves the flags when they are given before the debug subcommand', async () => {
    // Same shadowing shape, opposite placement: Commander attaches the value
    // to the parent either way, so merged-option resolution must honour both.
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json sync --git-remote upstream --git-branch refs/worklog/custom debug`
    );

    const result = JSON.parse(stdout);
    expect(result.debug.git.remote).toBe('upstream');
    expect(result.debug.git.branch).toBe('refs/worklog/custom');
  });

  it('keeps the defaults when no flags are supplied', async () => {
    const { stdout } = await execAsync(`tsx ${cliPath} --json sync debug`);

    const result = JSON.parse(stdout);
    expect(result.debug.git.remote).toBe('origin');
    expect(result.debug.git.branch).toBe('refs/worklog/data');
  });

  it('keeps --git-remote / --git-branch discoverable in sync debug --help', async () => {
    const { stdout } = await execAsync(`tsx ${cliPath} sync debug --help`);

    expect(stdout).toContain('--git-remote <remote>');
    expect(stdout).toContain('--git-branch <ref>');
  });

  describe('--file / --prefix resolution (WL-0MX6T4END002OJUL)', () => {
    /** A minimal valid WorkItem for seeding a JSONL store. */
    function makeItem(id: string): any {
      const now = new Date().toISOString();
      return {
        id,
        title: id,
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
      };
    }

    function customDataFile(): string {
      return path.join(tempState.tempDir, 'custom-store.jsonl');
    }

    it('reports the supplied --file in JSON output', async () => {
      const file = customDataFile();
      const { stdout } = await execAsync(
        `tsx ${cliPath} --json sync debug --file ${file}`
      );

      expect(JSON.parse(stdout).debug.file).toBe(file);
    });

    it('reports the supplied --file in text output', async () => {
      const file = customDataFile();
      const { stdout } = await execAsync(
        `tsx ${cliPath} sync debug --file ${file}`
      );

      expect(stdout).toContain(`Data file: ${file}`);
      // Not silently the default store's data file.
      expect(stdout).not.toContain(
        path.join(tempState.tempDir, '.worklog', 'worklog-data.jsonl')
      );
    });

    it('reads the supplied --file for local inspection and derives the remote path from it', async () => {
      const file = customDataFile();
      exportToJsonl([makeItem('SDO-FILE-1'), makeItem('SDO-FILE-2')], [], file, [], []);

      // A mock remote holding a DIFFERENT data file lets the test prove the
      // remote inspection also resolves its `<ref>:<repo-relative path>` from
      // the supplied file (not the default `worklog-data.jsonl`).
      const remoteDir = path.join(tempState.tempDir, 'remote');
      fs.mkdirSync(path.join(remoteDir, '.worklog'), { recursive: true });
      fs.writeFileSync(path.join(tempState.tempDir, '.git', 'remote_origin'), remoteDir);
      exportToJsonl(
        [makeItem('SDO-REMOTE-1')],
        [],
        path.join(remoteDir, '.worklog', 'custom-store.jsonl'),
        [],
        []
      );

      const { stdout } = await execAsync(
        `tsx ${cliPath} --json sync debug --file ${file}`
      );
      const result = JSON.parse(stdout);
      expect(result.debug.file).toBe(file);
      expect(result.debug.local.exists).toBe(true);
      expect(result.debug.local.items).toBe(2);

      // The remote fetch builds its `<ref>:<repo-relative path>` from the
      // supplied data file, so the read is observable in the git trace (the
      // mock resolves that relative path back to the local file, hence the
      // count check stays on the local side).
      const trace = readGitTrace(mockLogPath).join('\n');
      expect(trace).toContain('custom-store.jsonl');
      expect(trace).not.toContain('worklog-data.jsonl');
    });

    it('resolves --file when it is given before the debug subcommand', async () => {
      const file = customDataFile();
      const { stdout } = await execAsync(
        `tsx ${cliPath} --json sync --file ${file} debug`
      );

      expect(JSON.parse(stdout).debug.file).toBe(file);
    });

    it('reports the supplied --prefix in JSON and text output', async () => {
      const json = await execAsync(
        `tsx ${cliPath} --json sync debug --prefix OTHER`
      );
      expect(JSON.parse(json.stdout).debug.prefix).toBe('OTHER');

      const text = await execAsync(`tsx ${cliPath} sync debug --prefix OTHER`);
      expect(text.stdout).toContain('Prefix: OTHER');
    });

    it('resolves --prefix when it is given before the debug subcommand', async () => {
      const { stdout } = await execAsync(
        `tsx ${cliPath} --json sync --prefix OTHER debug`
      );

      expect(JSON.parse(stdout).debug.prefix).toBe('OTHER');
    });

    it('falls back to the configured prefix and data path with no flags', async () => {
      const { stdout } = await execAsync(`tsx ${cliPath} --json sync debug`);
      const result = JSON.parse(stdout);

      expect(result.debug.prefix).toBe('SDO');
      expect(result.debug.file).toBe(
        path.join(tempState.tempDir, '.worklog', 'worklog-data.jsonl')
      );
    });
  });
});

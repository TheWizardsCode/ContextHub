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
});

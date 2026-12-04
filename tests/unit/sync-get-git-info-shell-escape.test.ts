/**
 * Regression test for shell injection via the `--git-remote` value in
 * `getGitInfo()` (WL-0MW21M7Y0004TG9E).
 *
 * `src/commands/sync.ts` used to interpolate the raw remote name into
 * `git remote get-url ${remote}` and hand that string to `child_process.exec`
 * (which runs it through `/bin/sh -c`). A remote name containing `$()`,
 * backticks or `;` was therefore executed by the shell before git saw it.
 *
 * The fix wraps the value in `escapeShellArg()`. This test drives the real
 * `getGitInfo()` with a malicious remote name, captures the exact command it
 * sends to the shell, and (on POSIX) runs that command through a real shell
 * with a stub `git` to prove the metacharacters arrive literally and never
 * execute.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as childProcess from 'child_process';

const { execCalls } = vi.hoisted(() => ({ execCalls: [] as string[] }));

// Intercept the shell bridge getGitInfo() uses; record each command verbatim.
vi.mock('../../src/process-lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/process-lifecycle.js')>();
  return {
    ...actual,
    contextExec: vi.fn(async (command: string) => {
      execCalls.push(command);
      return { stdout: '', stderr: '', exitCode: 0 };
    }),
  };
});

import { _testOnly_getGitInfo } from '../../src/commands/sync.js';

/** The `git remote get-url` command getGitInfo() sent to the shell. */
function remoteUrlCommand(): string {
  const command = execCalls.find((c) => c.startsWith('git remote get-url'));
  if (!command) throw new Error(`no git remote get-url command captured: ${JSON.stringify(execCalls)}`);
  return command;
}

describe('getGitInfo remote-name shell escaping (WL-0MW21M7Y0004TG9E)', () => {
  beforeEach(() => {
    execCalls.length = 0;
  });

  it('wraps the remote name in shell quoting before interpolating it', async () => {
    const remote = '$(touch /tmp/never); `touch /tmp/never2`';
    await _testOnly_getGitInfo(remote);

    const expected =
      process.platform === 'win32'
        ? `git remote get-url "${remote}"`
        : `git remote get-url '${remote}'`;
    expect(remoteUrlCommand()).toBe(expected);
  });

  it.skipIf(process.platform === 'win32')(
    'passes $(), backticks and ; literally instead of executing them',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-remote-escape-'));
      try {
        const markerA = path.join(dir, 'injected-a');
        const markerB = path.join(dir, 'injected-b');
        const remote = `$(touch ${markerA}); \`touch ${markerB}\``;

        await _testOnly_getGitInfo(remote);
        const command = remoteUrlCommand();

        // Stub git prints each argument on its own line so we can prove the
        // remote name reached it as a single, literal argument.
        const binDir = path.join(dir, 'bin');
        fs.mkdirSync(binDir);
        const stub = path.join(binDir, 'git');
        fs.writeFileSync(stub, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', {
          mode: 0o755,
        });

        // Execute the exact command getGitInfo() built through a real shell.
        const stdout = childProcess.execSync(command, {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
        });

        // The injected `touch` commands must not have run.
        expect(fs.existsSync(markerA)).toBe(false);
        expect(fs.existsSync(markerB)).toBe(false);

        // ...and git received the payload verbatim, not shell-expanded.
        expect(stdout.split('\n').filter(Boolean)).toEqual(['remote', 'get-url', remote]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

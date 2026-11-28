/**
 * Shared helpers for the `wl ac` CLI suites
 * (WL-0MWXJGZZB005JANC, parent WL-0MWXBHODR002ZLJG).
 *
 * `execAsync` runs a `tsx src/cli.ts` invocation through the in-process harness
 * unless the command is `init`, so these helpers get real exit codes without
 * paying a subprocess start per assertion.
 */

import { execAsync, cliPath } from './cli-helpers.js';

/** Create a work item via the CLI and return its id. */
export async function createOwner(title = 'AC owner'): Promise<string> {
  const { stdout } = await execAsync(`tsx ${cliPath} --json create -t "${title}"`);
  return JSON.parse(stdout).workItem.id;
}

/** Run `wl ac <args>` with `--json` and return the parsed payload. */
export async function runAcJson(args: string): Promise<any> {
  const { stdout } = await execAsync(`tsx ${cliPath} --json ac ${args}`);
  return JSON.parse(stdout);
}

/** Run `wl ac <args>` in human mode and return captured output. */
export async function runAcHuman(args: string): Promise<{ stdout: string; stderr: string }> {
  return execAsync(`tsx ${cliPath} ac ${args}`);
}

export interface AcFailure {
  stdout: string;
  stderr: string;
  code: number;
}

/** Run `wl ac <args> --json`, requiring a non-zero exit, and capture output. */
export async function runAcFailing(args: string): Promise<AcFailure> {
  try {
    await execAsync(`tsx ${cliPath} --json ac ${args}`);
  } catch (error: any) {
    const code = error?.exitCode ?? error?.code;
    if (typeof code === 'number' && code !== 0) {
      return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code };
    }
    throw error;
  }
  throw new Error(`expected 'wl ac ${args}' to exit non-zero`);
}

/** Add a criterion with `wl ac add` and return it. */
export async function addCriterion(
  workItemId: string,
  text: string,
  extra = ''
): Promise<any> {
  const result = await runAcJson(
    `add ${workItemId} ${JSON.stringify(text)}${extra ? ` ${extra}` : ''}`
  );
  return result.criterion;
}

/**
 * tests/fixtures/process-lifecycle-grandchild.mjs
 *
 * Fixture child for the process-lifecycle tree-kill tests (WL-0MXICVOPW0097ATW).
 *
 * Behaviour:
 * - Ignores SIGTERM (survives a single SIGTERM; only SIGKILL can stop it).
 * - Spawns a grandchild that **inherits** stdout/stderr and also ignores
 *   SIGTERM, so the pipes stay held open by a descendant of the tracked
 *   child — the orphaned-grandchild shape of the 2026-12-10 hang.
 * - Writes `{"childPid":<n>,"grandchildPid":<n>}` to the ready file
 *   (argv[2], optional) once both processes are up, and prints the same
 *   object on stdout as `READY {...}`.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

// Ignore SIGTERM in this (child) process.
process.on('SIGTERM', () => {
  /* deliberately ignored — only SIGKILL may stop us */
});

// Grandchild: inherits stdio (no stdio option => inherit), ignores SIGTERM.
const grandchild = spawn(
  process.execPath,
  [
    '-e',
    [
      "process.on('SIGTERM', () => {});",
      "process.on('SIGINT', () => {});",
      // Keep the inherited stdout/stderr pipe FDs open and stay alive.
      "setInterval(() => {}, 1000);",
    ].join(' '),
  ],
  { stdio: 'inherit' }
);

const ready = JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid });

const readyFile = process.argv[2];
if (readyFile) {
  try {
    writeFileSync(readyFile, ready);
  } catch {
    /* best effort */
  }
}

process.stdout.write(`READY ${ready}\n`);

// Stay alive until killed (SIGKILL / tree kill).
setInterval(() => {}, 1000);
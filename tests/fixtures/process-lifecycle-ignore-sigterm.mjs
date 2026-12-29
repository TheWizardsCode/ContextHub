/**
 * tests/fixtures/process-lifecycle-ignore-sigterm.mjs
 *
 * Fixture child for the SIGTERM-then-SIGKILL escalation tests
 * (WL-0MXICVOPW0097ATW).
 *
 * Behaviour:
 * - Ignores SIGTERM: when a SIGTERM is delivered, the handler records it in
 *   the marker file (argv[2]) and then keeps running, so the test can prove
 *   SIGTERM was sent and ignored.
 * - Exits only on SIGKILL (which cannot be handled or ignored).
 * - Writes `{"pid":<n>}` to the ready file (argv[3], optional) once the
 *   SIGTERM handler is installed, and prints `READY {"pid":<n>}` on stdout.
 */
import { writeFileSync } from 'node:fs';

const markerFile = process.argv[2];
const readyFile = process.argv[3];

process.on('SIGTERM', () => {
  // Record that a SIGTERM was delivered and then ignore it.
  if (markerFile) {
    try {
      writeFileSync(markerFile, 'SIGTERM-IGNORED\n');
    } catch {
      /* best effort */
    }
  }
  // Deliberately no exit — only SIGKILL may stop this process.
});

if (readyFile) {
  try {
    writeFileSync(readyFile, JSON.stringify({ pid: process.pid }));
  } catch {
    /* best effort */
  }
}

process.stdout.write(`READY ${JSON.stringify({ pid: process.pid })}\n`);

// Stay alive until killed.
setInterval(() => {}, 1000);
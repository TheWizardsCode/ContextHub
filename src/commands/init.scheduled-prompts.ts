/**
 * init scheduled-prompts — create-if-absent provisioning of
 * `<worklog-dir>/scheduled-prompts.json` for `wl init`.
 *
 * Single responsibility: copy the packaged scheduled-prompts template into the
 * worklog directory on first init, never clobbering an existing file (user
 * edits or a legacy `lastTriggeredAt` field), and provision the ignored
 * run-data state file next to it (create-if-absent, empty `{version, entries}`)
 * so the missing-state fail-closed rule does not block a fresh repo's first
 * scheduled dispatch (WL-0MYA3QORU00430W0). The schedule file is the versioned
 * SCHEDULE; dispatcher run data lives in the ignored
 * `<worklog-dir>/scheduled-prompts.state.json`.
 *
 * Dependency direction: `init.paths.ts` (template location) and
 * `init.constants.ts` (destination filename) only. This module never imports
 * `init.ts` at runtime (WL-0MW0KDRAS000V2RL AC4).
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolveWorklogDir } from '../worklog-paths.js';
import { SCHEDULED_PROMPTS_DESTINATION_FILENAME, SCHEDULED_PROMPTS_STATE_DESTINATION_FILENAME, SCHEDULED_PROMPTS_STATE_INITIAL_CONTENT } from './init.constants.js';
import { locateScheduledPromptsTemplate } from './init.paths.js';

/**
 * Provision the scheduled-prompts config (WL-0MSS1Q5ER007QDKX AC1): copy
 * templates/scheduled-prompts.json into `<worklog-dir>/scheduled-prompts.json`
 * CREATE-IF-ABSENT — an existing file (user edits or legacy lastTriggeredAt
 * field) is never clobbered. A missing template is skipped (never fatal).
 *
 * Also provisions the ignored run-data state file
 * `<worklog-dir>/scheduled-prompts.state.json` CREATE-IF-ABSENT with an empty
 * `{ "version": 1, "entries": {} }` document (WL-0MYA3QORU00430W0): the
 * dispatcher fails closed on a missing state file, so a freshly initialised
 * repo needs this provisioned before its first scheduled dispatch. Existing
 * run data is never clobbered on re-init.
 */
export function ensureScheduledPromptsInstalled(options: {
  silent: boolean;
}): {
  installed: boolean;
  skipped: boolean;
  destinationPath?: string;
  reason?: string;
  stateInstalled?: boolean;
  stateDestinationPath?: string;
} {
  const worklogDir = resolveWorklogDir();
  const stateDestinationPath = path.join(worklogDir, SCHEDULED_PROMPTS_STATE_DESTINATION_FILENAME);
  const stateInstalled = provisionStateFile(worklogDir, stateDestinationPath, options.silent);

  const templatePath = locateScheduledPromptsTemplate();
  if (!templatePath) {
    return {
      installed: false,
      skipped: true,
      reason: 'scheduled-prompts template not found',
      stateInstalled,
      stateDestinationPath,
    };
  }
  const destinationPath = path.join(worklogDir, SCHEDULED_PROMPTS_DESTINATION_FILENAME);
  try {
    if (fs.existsSync(destinationPath)) {
      // Create-if-absent: never clobber user edits or a legacy lastTriggeredAt.
      return {
        installed: false,
        skipped: true,
        reason: 'already in place',
        destinationPath,
        stateInstalled,
        stateDestinationPath,
      };
    }
    fs.mkdirSync(worklogDir, { recursive: true });
    fs.copyFileSync(templatePath, destinationPath);
    if (!options.silent) {
      console.log(`✓ Provisioned scheduled prompts at ${destinationPath}`);
    }
    return {
      installed: true,
      skipped: false,
      destinationPath,
      stateInstalled,
      stateDestinationPath,
    };
  } catch (e) {
    return {
      installed: false,
      skipped: true,
      reason: (e as Error).message,
      destinationPath,
      stateInstalled,
      stateDestinationPath,
    };
  }
}

/**
 * Create-if-absent the ignored run-data state file. Never throws (provisioning
 * is best-effort); an existing file (runtime run data) is never clobbered.
 */
function provisionStateFile(worklogDir: string, stateDestinationPath: string, silent: boolean): boolean {
  try {
    if (fs.existsSync(stateDestinationPath)) return false;
    fs.mkdirSync(worklogDir, { recursive: true });
    fs.writeFileSync(stateDestinationPath, SCHEDULED_PROMPTS_STATE_INITIAL_CONTENT, 'utf8');
    if (!silent) {
      console.log(`✓ Provisioned scheduled-prompts run data at ${stateDestinationPath}`);
    }
    return true;
  } catch {
    return false;
  }
}

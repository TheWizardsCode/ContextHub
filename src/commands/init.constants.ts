/**
 * init constants — paths, destination filenames and marker strings for `wl init`.
 *
 * Single responsibility: hold the constant vocabulary shared across the
 * `src/commands/init*.ts` family (template locations, destination file names
 * and the markers used to detect already-provisioned content). Declarations
 * only — no logic and no imports.
 */

export const WORKLOG_GITIGNORE_SECTION_START = 'Worklog Specific Ignores';
export const WORKLOG_GITIGNORE_SECTION_END = '### End of Worklog Specific Ignores';
export const WORKLOG_AGENT_TEMPLATE_RELATIVE_PATH = 'templates/AGENTS.md';
export const WORKLOG_AGENT_DESTINATION_FILENAME = 'AGENTS.md';
export const WORKFLOW_TEMPLATE_RELATIVE_PATH = 'templates/WORKFLOW.md';
export const WORKFLOW_DESTINATION_FILENAME = 'WORKFLOW.md';
export const WORKLOG_GITIGNORE_TEMPLATE_RELATIVE_PATH = 'templates/GITIGNORE_WORKLOG.txt';
/**
 * Marker used to detect that the canonical "Global agent guidance" reference
 * structure is already present in a project AGENTS.md. The template
 * (templates/AGENTS.md) self-references the global file, so projects that
 * install or append it must NOT duplicate the reference on re-run.
 */
export const CANONICAL_GLOBAL_REFERENCE_MARKER = '## Global agent guidance';
export const CANONICAL_GLOBAL_REFERENCE_LINE = 'Read the global agent instructions at `~/.pi/agent/AGENTS.md`';

/**
 * Scheduled-prompts provisioning (WL-0MSS1Q5ER007QDKX AC1): `wl init` copies
 * templates/scheduled-prompts.json into .worklog/scheduled-prompts.json when
 * the file is absent (create-if-absent — never clobbers user edits or a
 * legacy lastTriggeredAt field). The file is the versioned schedule consumed
 * by the herdr downtime worker's scheduled-prompts dispatch tier; run data
 * lives in the ignored scheduled-prompts.state.json (WL-0MYA3QORU00430W0).
 */
export const SCHEDULED_PROMPTS_TEMPLATE_RELATIVE_PATH = 'templates/scheduled-prompts.json';
export const SCHEDULED_PROMPTS_DESTINATION_FILENAME = 'scheduled-prompts.json';

/**
 * Scheduled-prompts RUN DATA (WL-0MYA3QORU00430W0): `wl init` also provisions
 * the ignored run-data state file `scheduled-prompts.state.json` next to the
 * schedule (create-if-absent) with an empty `{ "version": 1, "entries": {} }`
 * document, so a freshly initialised repo's first scheduled dispatch is not
 * blocked by the missing-state fail-closed rule (a missing state file never
 * dispatches).
 */
export const SCHEDULED_PROMPTS_STATE_DESTINATION_FILENAME = 'scheduled-prompts.state.json';
export const SCHEDULED_PROMPTS_STATE_INITIAL_CONTENT = `{\n  "version": 1,\n  "entries": {}\n}\n`;

export const DEFAULT_COMMITTED_HOOKS_DIR = '.githooks';

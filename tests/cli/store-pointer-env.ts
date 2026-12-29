/**
 * Worklog store-pointer environment variables for the test harness
 * (WL-0MXRPB56O005N6R3).
 *
 * `WL_WORKLOG_DIR` is the worklog-store equivalent of the git repository
 * overrides (`REPOSITORY_OVERRIDE_ENV_VARS` in `git-helpers.ts`): the CLI
 * honours it *above* cwd discovery (`src/worklog-paths.ts`, precedence
 * flag > env > cwd), so a driven agent session exports it (`implement.py drive`
 * child-env injection) and a leaked value makes an otherwise-hermetic fixture
 * resolve the host project's production store instead of its own temp-dir
 * store — the 2026-12-17 incident (297 `TEST-*` rows in the live DB and a
 * ~10-hour hold on the production mutation lock, WL-0MXRPAUFW008TVN0 / epic
 * WL-0MXQU2IW5000PCSD).
 *
 * Mirrors the agent-framework constant
 * `skill/shared/store_pointer_env.py::STORE_POINTER_ENV_VARS` so the
 * runner-side scrub (`scrub_store_pointers`, SA-0MXPLVKQA000GLNA) and the
 * repo-side per-invocation scrub (`git-helpers.ts::fixtureGitEnv` and the
 * `cli-helpers.ts` env plumbing) cannot drift.
 *
 * **Recorded assumption:** that constant currently has this same single
 * entry, `WL_WORKLOG_DIR`. A future entry must be added here and in the
 * suite-wide scrub in `tests/setup-tests.ts` together.
 */
export const STORE_POINTER_ENV_VARS: readonly string[] = [
  'WL_WORKLOG_DIR',
];

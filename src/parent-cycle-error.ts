/**
 * Recognition of a parent-cycle rejection thrown by the database write path
 * (`packages/shared/src/database/work-items.ts`, WL-0MXROR52A008O04A).
 *
 * Kept in the CLI layer because worktrees resolve `@worklog/shared` to the
 * built package surface, which does not export the internal error marker; the
 * database throws an `Error` with `name: 'ParentCycleError'` and
 * `code: 'parent-cycle'`.
 */

/** Machine-readable error token surfaced in CLI JSON output. */
export const PARENT_CYCLE_ERROR_CODE = 'parent-cycle';

/** True when `error` is the database write path's parent-cycle rejection. */
export function isParentCycleError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { code?: string }).code === PARENT_CYCLE_ERROR_CODE
  );
}

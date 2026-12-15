/**
 * Delete command - Delete one or more work items
 *
 * Accepts one or more work-item ids (`wl delete <ids...>`). Every id is
 * processed independently: a failure for one id (not found, invalid id) does
 * not abort the remaining ids, each id is reported in a per-id result, and the
 * command exits non-zero when any id failed. This mirrors the variadic
 * conventions already used by `wl update <id...>` and `wl close <ids...>`.
 *
 * By default, recursively deletes all child work items (descendants) first,
 * then marks the target item as deleted. Use --no-recursive to delete only the
 * specified items, leaving children orphaned.
 *
 * After processing every id, automatically syncs the local state to the
 * remote git branch exactly once (never once per id) to prevent soft-deleted
 * items from being restored by a subsequent sync from another agent. The sync
 * is skipped when --no-sync is supplied or when no item was actually deleted.
 * Sync failures are logged but do not cause the delete command to fail.
 *
 * Backward compatibility (WL-0MUI83ZTX005RN93): for a single-id invocation the
 * JSON output preserves the legacy top-level fields (`deletedId`,
 * `deletedWorkItem`, `recursive`) in addition to the batch summary. When a
 * parent and one of its descendants are both listed in the same invocation,
 * the descendant is reported as `skipped`/`already deleted` rather than
 * producing a hard error.
 *
 * Delete attribution: `--reason <text>` (WL-0MW8078CA006Q2P7) records why the
 * item was retired. When omitted, a pre-set `deleteReason` is preserved; when
 * neither exists the reason stays empty rather than being fabricated, so the
 * merge gate (`isAttributedDelete()`) never mistakes an intent-less delete for
 * a deliberate one. Recursive deletes prefix each descendant's reason with
 * `cascade from <parent-id>`, distinguishing a swept child from an item
 * retired in its own right.
 *
 * `--deleted-by <identity>` (WL-0MVZ5Y0VR0065TPJ) records who retired the item,
 * matching the REST API's `deletedBy` attribution. When omitted — or blank —
 * the CLI falls back to the configured git identity, and a blank value can
 * never reach the DB (a whitespace-only `deletedBy` would satisfy
 * `isAttributedDelete()` while `isSoftDeleted()` trims it away).
 */

import type { PluginContext } from '../plugin-types.js';
import type { DeleteOptions } from '../cli-types.js';
import type { WorkItem } from '../types.js';
import { performSync, getSyncDefaults } from './sync.js';
import { getConfiguredUserEmail } from '../sync.js';
import { withStoreMutationLock } from '../mutation-lock.js';
import { recordOrphanAttribution } from '../orphan-attribution.js';

/** Per-id result for a batch delete invocation. */
interface DeleteResult {
  id: string;
  success: boolean;
  /** Present on failures (and on skips for a human-readable reason). */
  error?: string;
  /** Human-readable summary for this id. */
  message?: string;
  /** Legacy single-id field: the id that was deleted. */
  deletedId?: string;
  /** Legacy single-id field: the pre-delete snapshot of the item. */
  deletedWorkItem?: WorkItem;
  /** Whether recursive deletion was applied to this id. */
  recursive?: boolean;
  /** The applied deletion reason for this id (empty for an unreasoned delete). */
  deleteReason?: string;
  /** The applied deleting identity for this id (empty when unattributed). */
  deletedBy?: string;
  /** Number of descendants removed along with this id. */
  deletedDescendantsCount?: number;
  /** The descendants removed along with this id, each with its cascade attribution. */
  deletedDescendants?: Array<{ id: string; title: string; deleteReason?: string }>;
  /** True when the id was a no-op (duplicate or already deleted). */
  skipped?: boolean;
  /** Why the id was skipped. */
  skippedReason?: string;
}

export default function register(ctx: PluginContext): void {
  const { program, dataPath, output, utils } = ctx;

  program
    .command('delete <ids...>')
    .description('Delete one or more work items (marks as deleted). Recursively deletes child items by default.')
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--no-recursive', 'Delete only the specified items, leaving children orphaned')
    .option('--no-sync', 'Skip auto-sync after deletion')
    .option('--reason <reason>', 'Reason for deletion (stored as deleteReason attribution)')
    .option(
      '--deleted-by <deletedBy>',
      'Identity to record as deletedBy attribution (default: the configured git identity). ' +
        'A blank or whitespace-only value falls back to the configured identity.'
    )
    .action(async (ids: string[], options: DeleteOptions & { sync?: boolean }) => {
      utils.requireInitialized();
      const isJsonMode = utils.isJsonMode();

      const { anyFailures, deletedCount } = await withStoreMutationLock(dataPath, async () => {
        const db = utils.getDatabase(options.prefix);

        // Recursive is the default; only disabled when --no-recursive is set.
        const recursive = options.recursive !== false;

        // Attribution (WL-0MSKZ30SK007K9TO, F4): record who deleted the item(s)
        // and why, so the soft-delete carries real intent. The merge layer's
        // delete-side protection only propagates ATTRIBUTED deletes over a live
        // remote item — an unattributed delete would silently fail to propagate.
        //
        // `--deleted-by` gives CLI parity with the REST API (src/api.ts:208): an
        // explicit non-blank flag wins, while a blank/whitespace value falls back
        // to the configured git identity. The trim guard is load-bearing
        // (AC-4, WL-0MVZ5Y0VR0065TPJ): `isAttributedDelete()` treats a
        // whitespace-only `deletedBy` as attribution while `isSoftDeleted()`
        // (trim-aware) does not, so a blank value must never reach the DB.
        const flagDeletedBy = typeof options.deletedBy === 'string' ? options.deletedBy.trim() : '';
        const deletedBy = flagDeletedBy || (await getConfiguredUserEmail()) || undefined;
        // AC3 (WL-0MW8078CA006Q2P7): do NOT fabricate a default deleteReason.
        // When no --reason is supplied we pass `undefined` so the DB layer's
        // fallback (`|| item.deleteReason`) becomes reachable — pre-set reasons
        // survive and unreasoned deletes store empty, which `isAttributedDelete`
        // correctly refuses to treat as deliberate intent (the fabricated
        // "deleted via wl delete" string was the root bug).
        const reasonProvided = typeof options.reason === 'string';
        const deleteReason = reasonProvided ? String(options.reason).trim() || undefined : undefined;

        if (reasonProvided && !deleteReason) {
          const message = 'Error: --reason must be a non-empty string';
          if (isJsonMode) {
            output.json({ success: false, error: message });
          } else {
            console.error(message);
          }
          process.exit(1);
        }

        const results: DeleteResult[] = [];
        const seen = new Set<string>();

        for (const rawId of ids) {
          const normalizedId = utils.normalizeCliId(rawId, options.prefix) || rawId;
          const idLookup = normalizedId.toUpperCase();

          // Deduplicate repeated ids in the same invocation so an item is never
          // processed (and never deleted) twice.
          if (seen.has(idLookup)) {
            results.push({
              id: normalizedId,
              success: true,
              skipped: true,
              skippedReason: 'duplicate id in this invocation',
              message: `Skipped work item: ${normalizedId} (duplicate id in this invocation)`,
            });
            continue;
          }
          seen.add(idLookup);

          const existing = db.get(idLookup);
          if (!existing) {
            const message = `Work item not found: ${normalizedId}`;
            results.push({ id: normalizedId, success: false, error: message, message });
            continue;
          }

          // Already deleted — most commonly because an earlier id in this batch
          // deleted it recursively as a descendant. Report coherently as a skip
          // rather than a hard error.
          if (existing.status === 'deleted') {
            results.push({
              id: normalizedId,
              success: true,
              skipped: true,
              skippedReason: 'already deleted',
              deletedId: normalizedId,
              deletedWorkItem: existing,
              recursive,
              deleteReason: existing.deleteReason ?? '',
              deletedBy: existing.deletedBy ?? '',
              message: `Skipped work item: ${normalizedId} (already deleted)`,
            });
            continue;
          }

          // Get descendants before deletion for reporting.
          const children = recursive ? db.getDescendants(idLookup) : [];
          const childrenCount = children.length;
          // Direct children that will survive a non-recursive delete and become
          // orphans (R2, WL-0MWGRKYG0006N2A8). Captured before the delete so the
          // parent -> child link is still intact.
          const orphanedChildren = !recursive ? db.getChildren(idLookup) : [];

          const deleted = db.delete(idLookup, recursive, { deletedBy, deleteReason });
          // Re-read the persisted item so the reported attribution is the value
          // the merge layer will actually see (explicit value, preserved
          // pre-existing value, or empty when unattributed).
          const applied = deleted ? db.get(idLookup) : undefined;
          const appliedReason = deleted ? applied?.deleteReason ?? deleteReason ?? '' : undefined;
          const appliedDeletedBy = deleted ? applied?.deletedBy ?? deletedBy ?? '' : undefined;
          if (!deleted) {
            const message = `Work item not found: ${normalizedId}`;
            results.push({ id: normalizedId, success: false, error: message, message });
            continue;
          }

          // Explicit orphaning (R2, WL-0MWGRKYG0006N2A8): every surviving child
          // gets a comment naming the previous parent and the explicit decision,
          // so the survivorship is traceable back to the deleted parent.
          for (const orphanedChild of orphanedChildren) {
            recordOrphanAttribution(db, orphanedChild.id, normalizedId, {
              via: 'wl delete --no-recursive',
              reason: appliedReason,
            });
          }

          const message = childrenCount > 0
            ? `Deleted work item: ${normalizedId} and ${childrenCount} descendant(s)`
            : `Deleted work item: ${normalizedId}`;
          const result: DeleteResult = {
            id: normalizedId,
            success: true,
            message,
            deletedId: normalizedId,
            deletedWorkItem: existing,
            recursive,
            deleteReason: appliedReason,
            deletedBy: appliedDeletedBy,
          };
          if (childrenCount > 0) {
            result.deletedDescendantsCount = childrenCount;
            result.deletedDescendants = children.map(c => ({
              id: c.id,
              title: c.title,
              deleteReason: db.get(c.id)?.deleteReason ?? '',
            }));
          }
          results.push(result);
        }

        const deletedCount = results.filter(r => r.success && !r.skipped).length;
        const failedCount = results.filter(r => !r.success).length;
        const anyFailures = failedCount > 0;

        if (isJsonMode) {
          if (results.length === 1) {
            // Preserve the legacy single-id JSON shape (deletedId,
            // deletedWorkItem, recursive) for existing consumers/tests, adding
            // the batch summary fields additively.
            const r = results[0];
            if (r.success) {
              const jsonOut: Record<string, any> = {
                success: true,
                message: r.message,
                deletedId: r.deletedId ?? r.id,
                deletedWorkItem: r.deletedWorkItem,
                recursive: r.recursive ?? recursive,
              };
              // Echo the applied reason per id (AC1). Unreasoned deletes report
              // an empty string, never a fabricated default.
              if (r.deleteReason !== undefined) jsonOut.deleteReason = r.deleteReason;
              // Echo the applied deletedBy so callers can confirm attribution
              // without a follow-up read (AC-1, WL-0MVZ5Y0VR0065TPJ).
              if (r.deletedBy !== undefined) jsonOut.deletedBy = r.deletedBy;
              if (r.skipped) jsonOut.skipped = true;
              if (r.skippedReason) jsonOut.skippedReason = r.skippedReason;
              if (r.deletedDescendantsCount !== undefined) {
                jsonOut.deletedDescendantsCount = r.deletedDescendantsCount;
                jsonOut.deletedDescendants = r.deletedDescendants;
              }
              jsonOut.deleted = deletedCount;
              jsonOut.failed = failedCount;
              jsonOut.results = results;
              output.json(jsonOut);
            } else {
              output.json({
                success: false,
                error: r.error,
                deleted: deletedCount,
                failed: failedCount,
                results,
              });
            }
          } else {
            output.json({ success: !anyFailures, deleted: deletedCount, failed: failedCount, results });
          }
        } else {
          for (const r of results) {
            if (r.success) {
              console.log(r.message ?? `Deleted work item: ${r.id}`);
            } else {
              console.error(r.error ?? `Failed to delete work item: ${r.id}`);
            }
          }
        }

        return { anyFailures, deletedCount };
      });

      // Auto-sync once, after every id in this invocation has been processed —
      // and ONLY after the store mutation lock is released (WL-0MXIH9PRZ003S1B3,
      // parent WL-0MXI995OE0058FIY). The local deletion is durable before the
      // network push starts, so wrapping the push in the mutation lock protected
      // nothing and froze every other mutation on the store for the push's
      // duration (RCA 2026-12-10: push=619931.4ms). `performSync` takes the
      // publishing lock itself, so the caller must not hold the mutation lock.
      // Skip when --no-sync is set or when nothing was actually deleted.
      const skipSync = (options as any).sync === false || (options as any).noSync === true;
      if (!skipSync && deletedCount > 0) {
        try {
          const config = utils.getConfig();
          const defaults = getSyncDefaults(config || undefined);
          // Forward the project's author allow-list so the internal identity
          // gate honours the same identities an explicit `wl sync` does
          // (WL-0MWRQYK3X007RQ1T); a missing/empty list stays strict.
          await performSync(
            dataPath,
            utils.getDatabase,
            {
              file: dataPath,
              prefix: options.prefix,
              gitRemote: defaults.gitRemote,
              gitBranch: defaults.gitBranch,
              allowForeignAuthor: defaults.allowForeignAuthor,
              allowedAuthors: defaults.allowedAuthors,
              push: true,
              dryRun: false,
              silent: true,
              isJsonMode,
              isVerbose: false,
            }
          );
        } catch (syncError) {
          // Sync failure must not abort the delete - the deletions are already
          // committed locally. Log a warning so the user can manually sync.
          const message = syncError instanceof Error
            ? syncError.message
            : String(syncError);
          console.error(`Warning: auto-sync after delete failed: ${message}`);
        }
      }

      if (anyFailures) process.exit(1);
    });
}

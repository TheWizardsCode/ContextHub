/**
 * Root `wl doctor` action: validation findings, the `--fix` flow and notices.
 *
 * Single responsibility: run the top-level `wl doctor` validation pass (status/
 * stage, dependency, parent, priority, podcast-script and audit-fingerprint
 * checks), aggregate the findings, optionally apply safe fixes and prompt for
 * the remaining non-safe ones (`--fix`), append the pending-upgrade and
 * read-cache notices, and render the result as JSON or human-readable text.
 *
 * The root command definition (`description`, `--fix`, `--prefix`) stays in the
 * registrar `src/commands/doctor.ts`; this module only owns the action body and
 * is handed a narrow typed context instead of the full `PluginContext`.
 *
 * Extracted from `src/commands/doctor.ts` (WL-0MW084SFD009WBWB, parent
 * WL-0MVGKH1770008MNU) as a move-only refactor: it imports only concrete
 * sibling modules and never imports from the registrar.
 */

import type { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import type { WorklogDatabase } from '../../database.js';
import type { WorklogConfig } from '../../types.js';
import { loadStatusStageRules } from '../../status-stage-rules.js';
import { validateStatusStageItems } from '../../doctor/status-stage-check.js';
import { validateDependencyEdges } from '../../doctor/dependency-check.js';
import { resolveForeignItem, prefixOfWorkItemId } from '../../cross-repo/foreign-store.js';
import { validateParentReferences, groupOrphanFindings } from '../../doctor/parent-check.js';
import { validatePodcastScripts } from '../../doctor/podcast-scripts-check.js';
import { probeAuditFingerprintSkewFinding } from '../../doctor/audit-fingerprint-skew-check.js';
import { probeAuditFingerprintStaleWaveFinding } from '../../doctor/audit-fingerprint-stale-wave.js';
import {
  HOOKS_NOT_INSTALLED_CHECK_ID,
  buildHooksNotInstalledFinding,
  detectMissingWorklogHooks,
} from '../../doctor/hooks-installed-check.js';
import {
  installCommittedHooks,
  installPostPullHooks,
  installPrePushHook,
} from '../init.hooks.js';
import {
  summariseMissingStartOn,
  validateStartOnInstants,
} from '../../doctor/start-on-check.js';
import { withStoreMutationLock } from '../../mutation-lock.js';
import { recordDetachAttribution } from '../../orphan-attribution.js';
import {
  normalizePriority,
  isValidPriority,
  isMappablePriority,
  CANONICAL_PRIORITIES,
} from '../../validators/priority.js';
import {
  type DoctorOptions,
  detectPendingUpgrades,
  buildPendingUpgradeFinding,
  printPendingUpgradeNotice,
  detectPendingCacheState,
  printPendingCacheNotice,
} from './notices.js';

/**
 * Narrow context the root `doctor` action needs from the CLI registrar — never
 * the full `PluginContext` surface.
 */
export interface ValidateCommandContext {
  /** JSON payload emitter and error reporter. */
  output: {
    json: (data: unknown) => void;
    error: (message: string, jsonData?: unknown) => void;
  };
  /** Worklog data directory, used to serialise the mutating run. */
  dataPath: string;
  utils: {
    /** Fail loudly when the worklog is not initialised. */
    requireInitialized: () => void;
    /** Open the database, honouring the `--prefix` override. */
    getDatabase: (prefix?: string) => WorklogDatabase;
    /** Current configuration, source of the status/stage rules. */
    getConfig: () => WorklogConfig | null;
    /** Whether `--json` output mode was requested. */
    isJsonMode: () => boolean;
  };
}

/** Attach the root `wl doctor` action (validation, `--fix`, notices) to `doctor`. */
export function registerValidateCommand(doctor: Command, ctx: ValidateCommandContext): void {
  const { output, utils } = ctx;

  doctor.action(async (options: DoctorOptions & { fix?: boolean }) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);
      
      // Check for persistent JSONL file (indicates old architecture needs migration)
      const jsonlPath = path.join('.worklog', 'worklog-data.jsonl');
      if (fs.existsSync(jsonlPath)) {
        const stats = fs.statSync(jsonlPath);
        const fileSizeMB = (stats.size / (1024 * 1024)).toFixed(2);
        
        if (!utils.isJsonMode()) {
          console.log('');
          console.log('⚠️  Found persistent JSONL file: ' + jsonlPath);
          console.log(`   File size: ${fileSizeMB} MB`);
          console.log('');
          console.log('   Worklog now uses SQLite as the runtime source of truth.');
          console.log('   JSONL files should only exist temporarily during sync operations.');
          console.log('');
          console.log('   To migrate your data to SQLite and remove the JSONL file:');
          console.log('     wl doctor migrate --delete');
          console.log('');
          console.log('   To keep the JSONL file (for backup) and migrate to SQLite:');
          console.log('     wl doctor migrate');
          console.log('');
        }
      }
      
      const items = db.getAll();
      let rules;
      try {
        rules = loadStatusStageRules(utils.getConfig());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output.error(message, { success: false, error: message });
        process.exit(1);
      }

      const dependencyEdges = db.getAllDependencyEdges();
      const priorityFindings: Array<{
        checkId: string;
        type: string;
        severity: string;
        itemId: string;
        message: string;
        proposedFix: Record<string, unknown> | null;
        safe: boolean;
        context: Record<string, unknown>;
      }> = [];
      for (const item of items) {
        const p = item.priority;
        if (p && !isValidPriority(p)) {
          const mapped = isMappablePriority(p) ? normalizePriority(p) : null;
          priorityFindings.push({
            checkId: 'priority.invalid',
            type: 'invalid-priority',
            severity: 'warning',
            itemId: item.id,
            message: mapped
              ? `Invalid priority "${p}" (maps to "${mapped}" via P* mapping)`
              : `Invalid priority "${p}" (not a canonical value: ${CANONICAL_PRIORITIES.join(', ')})`,
            proposedFix: mapped ? { priority: mapped } as Record<string, unknown> : null,
            safe: !!mapped,
            context: { current: p, mapped } as Record<string, unknown>,
          });
        }
      }

      // Installed-vs-expected audit fingerprint schema (WL-0MVS2RAR5007CBD5):
      // a warning-only, global (itemId: null) finding — read-only and never
      // allowed to change the exit status. `null` means ok/skip or no skew.
      const auditFingerprintSkew = probeAuditFingerprintSkewFinding();

      // Stale-fingerprint wave (WL-0MWXJH6GF004A7KF): the schema-3 bump makes
      // every stored schema-2 digest stale at once, and the AC strip will
      // change those items' descriptions too. Reporting the counts and ids
      // here lets an operator schedule the re-audit instead of discovering it.
      // Informational only: never a gate, never auto-fixable.
      const auditFingerprintStaleWave = probeAuditFingerprintStaleWaveFinding(db, items);

      // `startOn` storage checks (WL-0MWMGEPY2004EDZ8): `missing` is a global
      // finding built from the RAW column (a loaded item always reports the
      // `createdAt` fallback, so it cannot reveal a `NULL` row), `invalid` is
      // per item because it is one row's data problem. Both are warning-only
      // and read-only.
      const startOnMissing = summariseMissingStartOn(db.getItemIdsMissingStartOn());

      // Worklog git hooks that were never installed (WL-0MWIGQ6P0003SVSE):
      // `wl init` run before `git init` silently skips every hook installer.
      // Read-only probe; the `--fix` branch below reuses the `wl init`
      // installers. Silent outside a git work tree.
      const hooksInstalled = detectMissingWorklogHooks();
      const hooksFinding = buildHooksNotInstalledFinding(hooksInstalled);

      let findings: any[] = [
        // Dependency-graph findings come first: an unresolved foreign edge is
        // the item's primary dependency signal and must not be buried behind
        // per-item lifecycle noise (the AC3 spec looks the dependent up by
        // its first finding).
        ...validateDependencyEdges(items, dependencyEdges, {
          // A foreign (cross-project) target is resolved from its own store, so
          // an unresolved foreign edge is a warning keyed to the dependent —
          // never a false `dependency.missing-endpoint` error. Ids carrying this
          // store's own prefix stay on the local-only path.
          resolveForeign: (id: string) => {
            const localPrefix = (db.getPrefix() || '').toUpperCase();
            const prefix = prefixOfWorkItemId(id);
            if (prefix === '' || prefix === localPrefix) return null;
            return resolveForeignItem(id);
          },
        }),
        ...validateStatusStageItems(items, rules),
        ...validateParentReferences(items),
        ...priorityFindings,
        ...validatePodcastScripts(items),
        ...(auditFingerprintSkew ? [auditFingerprintSkew] : []),
        ...(auditFingerprintStaleWave ? [auditFingerprintStaleWave] : []),
        ...validateStartOnInstants(items),
        ...(startOnMissing ? [startOnMissing] : []),
        ...(hooksFinding ? [hooksFinding] : []),
      ];

      // If --fix was provided, attempt to apply safe fixes and prompt per non-safe finding
      if (options.fix) {
        // Install missing git hooks by delegating to the `wl init` installers
        // (single source of truth for hook content). Installation is additive:
        // a pre-existing non-worklog hook is never overwritten, so it stays a
        // foreign entry and the refreshed finding keeps explaining why it was
        // left alone. Hook writes never touch the database, so this runs
        // outside the store mutation lock and before the DB fix loop.
        const hooksFindingIndex = findings.findIndex(
          (f) => f && f.checkId === HOOKS_NOT_INSTALLED_CHECK_ID,
        );
        if (hooksFindingIndex >= 0) {
          try {
            installPrePushHook({ silent: true });
            installPostPullHooks({ silent: true });
            installCommittedHooks({ silent: true });
          } catch (_e) {
            // Installers report failures in their result objects; a write
            // problem must never abort the doctor pass.
          }
          const refreshed = buildHooksNotInstalledFinding(detectMissingWorklogHooks());
          if (refreshed) findings[hooksFindingIndex] = refreshed;
          else findings.splice(hooksFindingIndex, 1);
        }

        // Compute a sensible default stage from rules (prefer a stage that allows 'open')
        let defaultStage = 'idea';
        try {
          defaultStage = (rules.stageValues.find(s => (rules.stageStatusCompatibility[s] || []).includes('open'))) || rules.stageValues[0] || defaultStage;
        } catch (e) {
          // fall back to hard-coded default
        }

        // Auto-fix rules for common incompatible status/stage combos
        for (const f of findings) {
          try {
            const ctx = (f && (f as any).context) || {};
            // completed + (intake_complete|idea) -> completed + in_review
            if (f.type === 'incompatible-status-stage' && ctx.status === 'completed' && (ctx.stage === 'intake_complete' || ctx.stage === 'idea')) {
              const current = (f.proposedFix && typeof f.proposedFix === 'object') ? (f.proposedFix as Record<string, unknown>) : {};
              (f as any).proposedFix = Object.assign({}, current, { stage: 'in_review' });
              (f as any).safe = true;
            }

            // migrated stage (in_progress -> plan_complete): general fallback
            // Items with stage=in_progress are migrated to plan_complete (the
            // highest-priority actionable stage after removal of in_progress).
            if (f.type === 'incompatible-status-stage' && ctx.stage === 'in_progress') {
              const current = (f.proposedFix && typeof f.proposedFix === 'object') ? (f.proposedFix as Record<string, unknown>) : {};
              (f as any).proposedFix = Object.assign({}, current, { stage: 'plan_complete' });
              (f as any).safe = true;
            }
          } catch (e) {
            // ignore
          }
        }

        // Retired `in_progress` stage (WL-0MTYL7DX9000MZOH AC5): once the
        // stage is REMOVED from the config (WL-0MTOHS5B4001Y9FX) the checker
        // above reports the row as `invalid-stage` (not a compatibility
        // finding), so the rule above never fires and the row would be left
        // for manual review. Migrate the stored stage to plan_complete — the
        // same target the downtime dispatcher's risk-effort recovery uses —
        // when plan_complete is compatible with the item's status (open /
        // in-progress / blocked / input_needed / deleted). A status that does
        // not admit plan_complete (completed — only in_review/done) is left
        // for manual review.
        for (const f of findings) {
          try {
            const ctx = (f && (f as any).context) || {};
            if (f.type === 'invalid-stage' && ctx.stage === 'in_progress') {
              const planCompatibleStatuses =
                (rules.stageStatusCompatibility['plan_complete'] as readonly string[] | undefined) ?? [];
              const compatible =
                typeof ctx.status === 'string' && planCompatibleStatuses.includes(ctx.status);
              if (compatible) {
                const current = (f.proposedFix && typeof f.proposedFix === 'object') ? (f.proposedFix as Record<string, unknown>) : {};
                (f as any).proposedFix = Object.assign({}, current, { stage: 'plan_complete' });
                (f as any).safe = true;
              }
            }
          } catch (e) {
            // ignore
          }
        }

        // Normalize certain findings: if an invalid/empty stage can be safely defaulted, mark safe
        for (const f of findings) {
          try {
            if (f.type === 'invalid-stage' && f.context && (f.context as any).stage === '') {
              const current = (f.proposedFix && typeof f.proposedFix === 'object') ? (f.proposedFix as Record<string, unknown>) : {};
              f.proposedFix = Object.assign({}, current, { stage: defaultStage });
              f.safe = true;
            }
          } catch (e) {
            // ignore
          }
        }

        // First, apply all safe fixes
        const remainingFindings: any[] = [];
        withStoreMutationLock(ctx.dataPath, () => {
        for (const f of findings) {
          if (f.safe && f.proposedFix && typeof f.proposedFix === 'object') {
            try {
              const itemId = f.itemId;
              const item = db.get(itemId);
              if (!item) {
                remainingFindings.push(f);
                continue;
              }
              const update: any = {};
              if ((f.proposedFix as any).status) update.status = (f.proposedFix as any).status;
              if ((f.proposedFix as any).stage) update.stage = (f.proposedFix as any).stage;
              if ((f.proposedFix as any).priority) update.priority = (f.proposedFix as any).priority;
              if ((f.proposedFix as any).description) update.description = (f.proposedFix as any).description;
              // A `parentId: null` fix is a detach — use hasOwnProperty so the
              // null value (falsy) is not skipped (WL-0MUJM2LV1000IHKR).
              if (Object.prototype.hasOwnProperty.call(f.proposedFix, 'parentId')) {
                update.parentId = (f.proposedFix as any).parentId;
              }
              // A safe `parentId: null` fix detaches the item — remember the
              // previous parent and, once the write lands, record the
              // promotion attribution (R2, WL-0MWGRKYG0006N2A8).
              const previousParentId =
                update.parentId === null && item.parentId ? item.parentId : null;
              if (Object.keys(update).length > 0) {
                try {
                  db.update(itemId, update);
                } catch (err) {
                  // if update fails, keep finding in remaining list so it appears in report
                  remainingFindings.push(f);
                  continue;
                }
                if (previousParentId) {
                  recordDetachAttribution(
                    db,
                    itemId,
                    previousParentId,
                    'wl doctor --fix',
                  );
                }
                // applied successfully; don't add to remainingFindings
                continue;
              }
            } catch (err) {
              remainingFindings.push(f);
              continue;
            }
          }
          remainingFindings.push(f);
        }
        });

        // For non-safe actionable findings, prompt interactively unless in JSON/non-interactive mode
        const finalFindings: any[] = [];
        const readlineMod = await import('node:readline');
        const promptInteractive = (promptText: string) => {
          const rl = readlineMod.createInterface({ input: process.stdin, output: process.stdout });
          return new Promise<boolean>(resolve => {
            rl.question(promptText + ' (y/N): ', (answer: string) => {
              rl.close();
              const a = (answer || '').trim().toLowerCase();
              resolve(a === 'y' || a === 'yes');
            });
          });
        };

        for (const f of remainingFindings) {
          if (f.safe) {
            // safe but nothing actionable left - keep for report
            finalFindings.push(f);
            continue;
          }

          const hasActionableFix = f.proposedFix && typeof f.proposedFix === 'object' && (
            Object.prototype.hasOwnProperty.call(f.proposedFix, 'status') ||
            Object.prototype.hasOwnProperty.call(f.proposedFix, 'stage') ||
            Object.prototype.hasOwnProperty.call(f.proposedFix, 'priority') ||
            Object.prototype.hasOwnProperty.call(f.proposedFix, 'description')
          );

          if (!hasActionableFix) {
            // mark as manual required
            try { f.context = { ...(f.context || {}), requiresManualFix: true }; } catch (e) {}
            finalFindings.push(f);
            continue;
          }

          let shouldApply = false;
          if (utils.isJsonMode()) {
            // In JSON / non-interactive mode do not prompt; only safe fixes were applied above
            shouldApply = false;
          } else {
            shouldApply = await promptInteractive(`${f.itemId}: ${f.message}`);
          }

          if (shouldApply && f.proposedFix && typeof f.proposedFix === 'object') {
            try {
              const item = db.get(f.itemId);
              if (item) {
                const update: any = {};
                if ((f.proposedFix as any).status) update.status = (f.proposedFix as any).status;
                if ((f.proposedFix as any).stage) update.stage = (f.proposedFix as any).stage;
                if ((f.proposedFix as any).priority) update.priority = (f.proposedFix as any).priority;
                if ((f.proposedFix as any).description) update.description = (f.proposedFix as any).description;
                if (Object.keys(update).length > 0) {
                  try { withStoreMutationLock(ctx.dataPath, () => db.update(f.itemId, update)); continue; } catch (err) { /* fall through to keep in report */ }
                }
              }
            } catch (err) {
              // fall through to keep in report
            }
          }

          finalFindings.push(f);
        }

        // Replace findings with the post-fix set for reporting
        findings = finalFindings;
      }

      // Human-readable output handled below

      // Pending-upgrade detection (WL-0MUTVB271007YKJZ): read-only scan for
      // schema migrations and outdated git hooks that `wl doctor upgrade`
      // would apply. Computed after --fix so the notice reflects the final
      // findings set. Pending read-cache state (F9 — WL-0MVFRRQ9W003KEFL) is
      // detected alongside.
      const pendingUpgrade = detectPendingUpgrades();
      const pendingCache = detectPendingCacheState();

      if (utils.isJsonMode()) {
        const jsonFindings = [...findings];
        if (pendingUpgrade.hasPendingUpgrades) jsonFindings.push(buildPendingUpgradeFinding(pendingUpgrade));
        if (pendingCache.pending) {
          jsonFindings.push({
            checkId: 'read-cache.state',
            type: 'maintenance',
            severity: 'info',
            itemId: null,
            message:
              `Read-cache state: ${pendingCache.files} counter(s) (${pendingCache.staleByTtl} stale by TTL, ` +
              `${pendingCache.overBound} over the ${pendingCache.maxFiles}-file bound). Run ` +
              '`wl doctor cache` to review or `wl doctor cache --prune` to reclaim.',
            proposedFix: null,
            safe: false,
          });
        }
        output.json(jsonFindings);
        return;
      }

      if (findings.length === 0) {
        if (!pendingUpgrade.hasPendingUpgrades && !pendingCache.pending) {
          console.log('Doctor: no issues found.');
          return;
        }
        // Pending upgrades / cache state exist but validation is clean: emit
        // the advisory notice instead of a misleading bare "no issues found".
        if (pendingUpgrade.hasPendingUpgrades) printPendingUpgradeNotice(pendingUpgrade);
        if (pendingCache.pending) printPendingCacheNotice(pendingCache);
        return;
      }

      console.log('Doctor: validation findings');
      console.log('Rules source: docs/validation/status-stage-inventory.md');
      // Findings are keyed by work item; a global finding (itemId: null, e.g.
      // audit-fingerprint.schema-skew) is grouped under a `(global)` heading.
      const byItem = new Map<string, typeof findings>();
      for (const finding of findings) {
        const groupKey = finding.itemId ?? '(global)';
        const existing = byItem.get(groupKey) || [];
        existing.push(finding);
        byItem.set(groupKey, existing);
      }

      for (const [itemId, itemFindings] of byItem.entries()) {
        console.log(`\n${itemId}`);
        for (const finding of itemFindings) {
          console.log(`  - ${finding.message}`);
          if (finding.proposedFix) {
            console.log(`    Suggested: ${JSON.stringify(finding.proposedFix)}`);
          }
        }
      }

      // Grouped orphan summary (R3/R3b, WL-0MWGRKLLG0035PLG): the per-item
      // findings above stay for actionability, but orphans are inherently a
      // group problem — a single lost parent strands N children — so summarise
      // them by lost-parent id. `--fix` detaches safe findings above, leaving
      // this summary empty once the repair has been applied.
      const orphanGroups = groupOrphanFindings(findings);
      if (orphanGroups.length > 0) {
        console.log('\nOrphan summary (children grouped by lost parent):');
        for (const group of orphanGroups) {
          console.log(
            `  - ${group.parentId}: ${group.count} child(ren) [${group.childIds.join(', ')}]`,
          );
        }
      }

      // At the end, list findings that require manual intervention (no
      // actionable proposedFix). `info` findings are advisory notices — the
      // stale-fingerprint wave and read-cache state are examples — and must
      // never be presented as a fix the operator owes.
      const manual = findings.filter(f => {
        if (f.severity === 'info') return false;
        const ctx = (f as any).context || {};
        const proposed = f.proposedFix as any;
        const hasActionableFix = proposed && typeof proposed === 'object' && (
          Object.prototype.hasOwnProperty.call(proposed, 'status') ||
          Object.prototype.hasOwnProperty.call(proposed, 'stage') ||
          Object.prototype.hasOwnProperty.call(proposed, 'priority') ||
          Object.prototype.hasOwnProperty.call(proposed, 'description')
        );
        return !!ctx.requiresManualFix || !hasActionableFix;
      });
      if (manual.length > 0) {
        // Group by finding type
        const byType = new Map<string, typeof manual>();
        for (const f of manual) {
          const list = byType.get(f.type) || [];
          list.push(f);
          byType.set(f.type, list);
        }

        console.log('\nManual fixes required (grouped by type):');
        for (const [type, group] of byType.entries()) {
          console.log(`\nType: ${type}`);
          for (const f of group) {
            // Show basic message
            let line = `  - ${f.itemId ?? '(global)'}: ${f.message}`;
            // Include suggested allowed values if available
            const proposed = f.proposedFix as any;
            const ctx = (f as any).context || {};
            const suggestions: string[] = [];
            if (proposed) {
              if (proposed.allowedStages) suggestions.push(`allowedStages=${JSON.stringify(proposed.allowedStages)}`);
              if (proposed.allowedStatuses) suggestions.push(`allowedStatuses=${JSON.stringify(proposed.allowedStatuses)}`);
              if (proposed.stage) suggestions.push(`proposedStage=${String(proposed.stage)}`);
              if (proposed.status) suggestions.push(`proposedStatus=${String(proposed.status)}`);
              if (proposed.priority) suggestions.push(`proposedPriority=${String(proposed.priority)}`);
            }
            // Also check context for same keys
            if (ctx.allowedStages && !suggestions.some(s => s.startsWith('allowedStages='))) {
              suggestions.push(`allowedStages=${JSON.stringify(ctx.allowedStages)}`);
            }
            if (ctx.allowedStatuses && !suggestions.some(s => s.startsWith('allowedStatuses='))) {
              suggestions.push(`allowedStatuses=${JSON.stringify(ctx.allowedStatuses)}`);
            }

            if (suggestions.length > 0) line += ` (${suggestions.join('; ')})`;
            console.log(line);
          }
        }
      }

      // Pending-upgrade / read-cache notices are appended after the existing
      // per-item findings/manual-fix output, without altering it.
      if (pendingUpgrade.hasPendingUpgrades) {
        printPendingUpgradeNotice(pendingUpgrade);
      }
      if (pendingCache.pending) {
        printPendingCacheNotice(pendingCache);
      }
    });
}

/**
 * `audit-fingerprint.stale-wave` — a **info-level** global `wl doctor` finding
 * reporting how many stored audit fingerprints no longer match the item's
 * current content digest (WL-0MWXJH6GF004A7KF).
 *
 * Why it exists: the audit content fingerprint moves to schema 3 (over
 * `title` + `description` + the item's ordered acceptance-criteria rows). A
 * stored schema-2 digest can never match a schema-3 digest, so **every**
 * previously stored fingerprint goes stale at once and those items re-enter
 * the audit gate. The strip migration that removes the `## Acceptance
 * Criteria` prose changes the description of every affected item too, so the
 * wave is real and bounded — this check surfaces it **before** the strip runs,
 * with counts and the affected work-item ids, so the re-audit cost is
 * scheduled rather than discovered from a sudden queue of stale badges.
 *
 * Read-only: it recomputes digests with the same
 * {@link computeContentFingerprint} the `wl list` / `wl worklist` read path
 * uses, resolving the AC rows through the same
 * {@link resolveFingerprintAcceptanceCriteria} (table first, description-prose
 * fallback — WL-0MXJ4XM3Q000C46J), so the report can never disagree with the
 * freshness predicate. No DB mutation, no worklog write, no cache.
 */

import {
  AUDIT_CONTENT_FINGERPRINT_SCHEMA,
  computeContentFingerprint,
  resolveFingerprintAcceptanceCriteria,
} from '../audit-fingerprint.js';
import type { AcceptanceCriterion } from '../types.js';

/** Stable identifier for the doctor finding. */
export const AUDIT_FINGERPRINT_STALE_WAVE_CHECK_ID = 'audit-fingerprint.stale-wave';

/** Finding `type` used for the human "manual fixes" grouping. */
export const AUDIT_FINGERPRINT_STALE_WAVE_TYPE = 'audit-fingerprint-stale-wave';

/** The item fields the digest covers. */
export interface StaleWaveItem {
  id: string;
  title: string;
  description: string;
}

/** A stored audit result, reduced to the freshness-relevant fields. */
export interface StaleWaveAudit {
  workItemId: string;
  fingerprint?: string | null;
}

/** Minimal database surface: structural, so tests can fake it. */
export interface StaleWaveDb {
  getAllAuditResults(): StaleWaveAudit[];
  getAcceptanceCriteria(workItemId: string): AcceptanceCriterion[];
}

/** Counts plus the affected ids — the full report, independent of rendering. */
export interface StaleFingerprintWave {
  /** Stored, non-empty fingerprints examined. */
  totalFingerprints: number;
  /** Stored fingerprints whose current digest differs (or cannot be computed). */
  staleFingerprints: number;
  /** Fresh fingerprints (current digest equals the stored one). */
  freshFingerprints: number;
  /** Every stale item id, sorted for stable output. */
  staleItemIds: string[];
  /** Schema the current digests were computed with. */
  schema: number;
}

/** A doctor finding — mirrors the shape of the other `findings` entries. */
export interface AuditFingerprintStaleWaveFinding {
  checkId: string;
  type: string;
  severity: 'info';
  /** Global finding: not attached to work item. */
  itemId: null;
  message: string;
  proposedFix: null;
  safe: false;
  context: StaleFingerprintWave;
}

/**
 * Classify every stored fingerprint against the item's current digest.
 *
 * A stored fingerprint is **stale** when the current digest differs — which is
 * always the case for a pre-schema-3 digest — or when the digest cannot be
 * computed at all (fail-safe: unprovable freshness is treated as stale). An
 * audit whose item no longer exists is not counted, because there is nothing
 * to re-audit; dangling audit rows are a separate concern.
 */
export function computeStaleFingerprintWave(
  items: readonly StaleWaveItem[],
  audits: readonly StaleWaveAudit[],
  acceptanceCriteriaFor: (workItemId: string) => readonly AcceptanceCriterion[],
  schema: number = AUDIT_CONTENT_FINGERPRINT_SCHEMA,
): StaleFingerprintWave {
  const byId = new Map(items.map(item => [item.id, item]));
  const staleItemIds: string[] = [];
  let total = 0;

  for (const audit of audits) {
    const stored = audit.fingerprint;
    if (!stored) continue;
    const item = byId.get(audit.workItemId);
    if (!item) continue;
    total += 1;
    const current = computeContentFingerprint({
      title: item.title ?? '',
      description: item.description ?? '',
      acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
        acceptanceCriteria: acceptanceCriteriaFor(item.id),
        description: item.description ?? '',
      }),
      schema,
    });
    if (current === null || current !== stored) {
      staleItemIds.push(item.id);
    }
  }

  staleItemIds.sort();
  return {
    totalFingerprints: total,
    staleFingerprints: staleItemIds.length,
    freshFingerprints: total - staleItemIds.length,
    staleItemIds,
    schema,
  };
}

/**
 * Build the finding from a wave, or `null` when no stored fingerprint is
 * stale (the common case once the wave has been re-audited).
 */
/** Ids listed inline before the message defers to `context.staleItemIds`. */
const INLINE_ID_LIMIT = 40;

export function buildStaleWaveFinding(
  wave: StaleFingerprintWave,
): AuditFingerprintStaleWaveFinding | null {
  if (wave.staleFingerprints === 0) return null;
  const inlineIds = wave.staleItemIds.slice(0, INLINE_ID_LIMIT);
  const omitted = wave.staleItemIds.length - inlineIds.length;
  const idList =
    omitted > 0
      ? `${inlineIds.join(', ')} (+${omitted} more — see context.staleItemIds)`
      : inlineIds.join(', ');
  return {
    checkId: AUDIT_FINGERPRINT_STALE_WAVE_CHECK_ID,
    type: AUDIT_FINGERPRINT_STALE_WAVE_TYPE,
    severity: 'info',
    itemId: null,
    message:
      `Audit fingerprints: ${wave.staleFingerprints} of ` +
      `${wave.totalFingerprints} stored fingerprint(s) are stale against the ` +
      `schema-${wave.schema} content digest (title + description + ordered ` +
      `acceptance-criteria rows); re-audit before the AC strip migration runs. ` +
      `Stale work items: ${idList}.`,
    proposedFix: null,
    safe: false,
    context: wave,
  };
}

/**
 * Read the store, compute the wave and return the finding `wl doctor` should
 * emit (`null` when nothing is stale).
 *
 * Best-effort by contract: any unexpected error degrades to "no finding" so
 * `wl doctor`'s exit status and output are never affected by this check.
 */
export function probeAuditFingerprintStaleWaveFinding(
  db: StaleWaveDb,
  items: readonly StaleWaveItem[],
): AuditFingerprintStaleWaveFinding | null {
  try {
    const wave = computeStaleFingerprintWave(
      items,
      db.getAllAuditResults(),
      workItemId => db.getAcceptanceCriteria(workItemId),
    );
    return buildStaleWaveFinding(wave);
  } catch {
    return null;
  }
}

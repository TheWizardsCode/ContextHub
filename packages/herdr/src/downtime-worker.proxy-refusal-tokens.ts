/**
 * packages/herdr/src/downtime-worker.proxy-refusal-tokens.ts — the ONE table
 * that maps a llama-proxy admission-refusal reason onto the downtime
 * dispatcher's decision-log token (WL-0MXAH6GUU001FIXL, child of
 * WL-0MXAH6CKM009F96K).
 *
 * ## Why this exists
 *
 * Two vocabularies answer the same question ("why was this dispatch not
 * admitted?"):
 *
 *  - the **decision log's vocabulary of record** — the short, stable tokens
 *    documented in `docs/dev/downtime-dispatcher.md` (`prefill-gate`,
 *    `prefill-cap`, `prefill-eta`, `capacity-saturated`, `queue-full`,
 *    `reserved-fallback`, …). Operator tooling, the audit "worked example",
 *    the capacity-starvation tracker and
 *    `packages/herdr/scripts/leaf-audit-decision-log-scenario.ts` all read
 *    it, and historical comparisons depend on it not moving;
 *  - the **proxy's OPEN refusal vocabulary** (`prefill_eta_exceeds_capacity`,
 *    `prefill_eta_exceeds_deadline`, `prefill_budget_exceeded`, …) which is
 *    allowed to grow version to version.
 *
 * Until now every seam that received a proxy refusal passed its reason
 * through verbatim, so wiring the dispatcher to the proxy's verdict (parent
 * epic) would silently rewrite the log's vocabulary. This module makes the
 * translation explicit and tested instead: the decision-log token stays the
 * token of record, and the proxy's own reason is preserved **verbatim** in
 * the adjacent `proxyReason` evidence field (`DecisionEntryFields`), so a
 * rename can never lose the granular "why".
 *
 * ## Which vocabulary is authoritative
 *
 * The decision-log token is authoritative for tooling and history; the proxy
 * reason is authoritative for diagnosis. Neither replaces the other. A new
 * proxy reason is added by adding a row here (and to the docs table) — never
 * by changing the decision-log vocabulary.
 *
 * ## Unmapped (new) proxy reasons
 *
 * An unmapped reason never crashes and is never silently dropped: it falls
 * back to {@link NEUTRAL_PROXY_REFUSAL_TOKEN} and is reported through the
 * dispatcher diagnostic sink at WARN severity (see `recordDecision`), so a
 * vocabulary gap is discoverable while the log keeps a stable token. The
 * neutral token is deliberately NOT a member of
 * `CAPACITY_REFUSAL_REASONS`, so an unknown reason can never fake a
 * capacity-starvation episode (`capacity-starvation.ts` documents that rule).
 *
 * Layering: a pure leaf module — it imports only the header-token helper
 * (`downtime-worker.decision-token.ts`), never the barrel, so no runtime
 * cycle can form.
 */

import { decisionHeaderToken } from './downtime-worker.decision-token.js';
import { sinkFromDeps } from './downtime-worker.diagnostic-sink.js';

/**
 * The documented neutral token for a proxy refusal reason with no row in
 * {@link PROXY_REFUSAL_TOKEN_MAP}. Neutral on purpose: it tells an operator
 * "the proxy refused for a reason the dispatcher does not classify yet"
 * without inventing a new refusal vocabulary.
 */
export const NEUTRAL_PROXY_REFUSAL_TOKEN = 'proxy-refused';

/** One row of the proxy-reason → decision-log-token mapping. */
export interface ProxyRefusalTokenRow {
  /** The proxy's own refusal reason, matched exactly. */
  readonly reason: string;
  /** The decision-log token emitted for that reason (the vocabulary of record). */
  readonly token: string;
}

/**
 * Proxy refusal reason → decision-log token.
 *
 * Rows are grouped by WHY the row exists:
 *
 *  1. **Identity rows** — the proxy reason is already a decision-log token.
 *     The token is unchanged, so a historical query still matches and the
 *     decision entry's shape does not move (no `proxyReason` field is added
 *     when the token IS the reason).
 *  2. **Temporal rows** — the proxy refused on a time/ETA bound (wait budget,
 *     prefill deadline, deadline-relative safety budget). The dispatcher's
 *     equivalent situation has always been `prefill-eta` (the projected wait
 *     does not fit the admission bound), so these keep that token.
 *  3. **Capacity rows** — the proxy refused because the prompt itself cannot
 *     be served by local capacity (`too_large`: the flat cold-prefill token
 *     cap, the deadline token capacity, the physical KV-slot cap). The
 *     flat prefill budget is the proxy's own cap on the prefill it would run,
 *     so it keeps `prefill-cap`; the two "cannot finish / cannot fit"
 *     verdicts keep `capacity-saturated`.
 *
 * The set is pinned by `downtime-worker.proxy-refusal-tokens.test.ts`, which
 * enumerates the proxy's FULL documented refusal vocabulary (llm-manager
 * `proxy/docs/routing.md` reason table + `prefill_eta.evaluate_admission`).
 */
export const PROXY_REFUSAL_TOKEN_MAP: readonly ProxyRefusalTokenRow[] = [
  // ── 1. Identity rows: the proxy reason is already the token of record ──
  // `prefill-gate` is shared with herdr's own pacing stop — the docs call it
  // "the same underlying gate" — so a proxy refusal under it keeps the token.
  { reason: 'prefill-gate', token: 'prefill-gate' },
  // Reserve-handshake refusals already in the dispatcher's vocabulary.
  { reason: 'queue-full', token: 'queue-full' },
  { reason: 'reserved-fallback', token: 'reserved-fallback' },

  // ── 2. Temporal rows: a time/ETA bound refused the admission ──
  // Queue-wait budget (`contention_queue_max_wait_seconds`).
  { reason: 'eta_exceeds_budget', token: 'prefill-eta' },
  // The same bound on the free-slot dispatch path (documented proxy label).
  { reason: 'eta_exceeds_budget_direct', token: 'prefill-eta' },
  // Projected time-to-first-byte reaches `local_prefill_deadline_seconds`.
  { reason: 'prefill_eta_exceeds_deadline', token: 'prefill-eta' },
  // Deadline-RELATIVE safety budget (`budget_safety_fraction * deadline`).
  { reason: 'prefill_eta_exceeds_safety_budget', token: 'prefill-eta' },

  // ── 3. Capacity rows: the request cannot be served by local capacity ──
  // Flat cold-prefill token cap (`local_cold_prefill_budget_tokens`): the
  // proxy's own cap on the prefill, so it keeps the `prefill-cap` token.
  { reason: 'prefill_budget_exceeded', token: 'prefill-cap' },
  // Deadline token capacity: the prompt cannot finish inside the deadline's
  // token capacity, so waiting cannot help — the pool simply cannot serve it.
  { reason: 'prefill_eta_exceeds_capacity', token: 'capacity-saturated' },
  // Physical KV-slot / per-entry context ceiling (`max_context_tokens`).
  { reason: 'context_too_large', token: 'capacity-saturated' },
];

/**
 * Proxy admission reasons that mean "ADMITTED" (the guard was inert or the
 * request fits). They are documented in the proxy's reason set but can never
 * accompany a `429` refusal, so they have no mapping row: a decision reason
 * equal to one of these would be a contract surprise and is reported as an
 * unmapped vocabulary gap rather than mapped to a refusal token.
 */
export const DOCUMENTED_PROXY_ADMIT_REASONS: readonly string[] = [
  // The request fits every enforced bound.
  'within_budget',
  // The guard is inert: no calibrated coefficients yet (fail open).
  'insufficient_samples',
  // The guard is inert: no queue-wait budget / no deadline bound (fail open).
  'no_budget',
  // The guard is disabled by configuration (`policy: off`).
  'policy_off',
];

/** The resolved mapping for one proxy refusal reason. */
export interface ProxyRefusalMapping {
  /**
   * The decision-log token of record. Equals the proxy reason on an identity
   * row, {@link NEUTRAL_PROXY_REFUSAL_TOKEN} when the reason is unmapped.
   */
  readonly token: string;
  /** The proxy's reason, verbatim — never normalised, never dropped. */
  readonly proxyReason: string;
  /** {@link decisionHeaderToken} of {@link token}: the short header segment. */
  readonly headerToken: string;
  /** True when no row matched (the vocabulary gap a warn names). */
  readonly unmapped: boolean;
}

const TOKEN_BY_PROXY_REASON: ReadonlyMap<string, string> = new Map(
  PROXY_REFUSAL_TOKEN_MAP.map((row) => [row.reason, row.token]),
);

/**
 * Map a proxy refusal reason onto the decision-log token of record.
 *
 * Pure and total: every input yields a mapping (an unknown reason maps to
 * {@link NEUTRAL_PROXY_REFUSAL_TOKEN} with `unmapped: true`), so a caller can
 * never crash on a proxy vocabulary change and never silently lose the
 * original reason.
 *
 * Matching is EXACT. A suffixed variant of a known reason is a vocabulary
 * change and therefore a gap to report, not something to guess at: the proxy
 * documents its reason tokens, so a new token gets a new row.
 */
export function mapProxyRefusalReason(proxyReason: string): ProxyRefusalMapping {
  const token = TOKEN_BY_PROXY_REASON.get(proxyReason);
  const resolved = token ?? NEUTRAL_PROXY_REFUSAL_TOKEN;
  return {
    token: resolved,
    proxyReason,
    headerToken: decisionHeaderToken(resolved),
    unmapped: token === undefined,
  };
}

/** True when the reason is a documented proxy ADMIT (never a refusal) reason. */
export function isDocumentedProxyAdmitReason(proxyReason: string): boolean {
  return DOCUMENTED_PROXY_ADMIT_REASONS.includes(proxyReason);
}

/**
 * The mapping's evidence fields, recorded on the decision entry itself
 * (WL-0MXAH6GUU001FIXL AC1/AC3). Declared here — not in the registry
 * `DecisionEntryFields` — because the mapping owns their shape and because that
 * registry sits exactly on the split family's 1,000-line ceiling.
 */
export interface ProxyRefusalEvidence {
  /**
   * The proxy's OWN refusal reason, verbatim. Present ONLY when the reason is
   * not itself the decision-log token (a rewritten mapping); an identity
   * mapping adds nothing, so historical lines keep their exact shape.
   */
  proxyReason?: string;
  /** `true` when the reason had no mapping row (the recorded token is neutral). */
  proxyReasonUnmapped?: boolean;
}

/** A refusal reason pinned for the decision log. */
export interface PinnedRefusal<TFields extends object> {
  /** The decision-log token of record (the entry's `reason`). */
  reason: string;
  /** The caller's evidence, plus {@link ProxyRefusalEvidence} when rewritten. */
  fields: TFields & ProxyRefusalEvidence;
  /** {@link decisionHeaderToken} of {@link reason}. */
  headerToken: string;
  /** True when no mapping row matched (the vocabulary gap). */
  unmapped: boolean;
  /** The proxy's reason, verbatim. */
  proxyReason: string;
}

/**
 * Pin a no-dispatch reason for the decision log: resolve the decision-log token
 * and compose the evidence field.
 *
 * This is the seam for any reason a caller KNOWS came from the proxy (the
 * pre-dispatch probe, the reserve handshake): an identity mapping returns the
 * caller's fields unchanged (the historical line shape), a rewritten mapping
 * adds `proxyReason`, and an unmapped reason adds `proxyReasonUnmapped` and —
 * when a dependency bag is supplied — is reported at WARN severity through the
 * dispatcher diagnostic sink, so the vocabulary gap is discoverable rather
 * than merely surviving.
 *
 * Never throws: the dispatch decision must not depend on a log-vocabulary
 * nicety (`sinkFromDeps` failures are caught here).
 */
export function pinProxyRefusalReason<TFields extends object>(
  reason: string,
  fields: TFields,
  deps?: object,
): PinnedRefusal<TFields> {
  const mapping = mapProxyRefusalReason(reason);
  if (mapping.unmapped && deps !== undefined) reportUnmappedRefusal(deps, mapping);
  return pinMapping(mapping, fields);
}

/**
 * Pin a decision reason that MAY be a proxy reason, leaving every other reason
 * untouched (WL-0MXAH6GUU001FIXL AC6).
 *
 * This is the decision-log writer's variant: `recordDecision` receives herdr's
 * OWN vocabulary (`no-candidate`, `slots-unavailable`, `review-queue-hold`, …)
 * as well as proxy reasons, and herdr's tokens must never be renamed or
 * flagged as a "vocabulary gap" — only an explicit `PROXY_REFUSAL_TOKEN_MAP`
 * row rewrites a reason. An UNKNOWN reason is therefore returned verbatim: a
 * caller that knows it came from the proxy uses {@link pinProxyRefusalReason}
 * instead, which applies the documented neutral fallback.
 */
export function pinKnownProxyRefusalReason<TFields extends object>(
  reason: string,
  fields: TFields,
): PinnedRefusal<TFields> {
  const mapping = mapProxyRefusalReason(reason);
  if (mapping.unmapped) {
    return {
      reason,
      fields,
      headerToken: decisionHeaderToken(reason),
      unmapped: false,
      proxyReason: reason,
    };
  }
  return pinMapping(mapping, fields);
}

/** Compose a resolved mapping into the pinned reason + evidence fields. */
function pinMapping<TFields extends object>(
  mapping: ProxyRefusalMapping,
  fields: TFields,
): PinnedRefusal<TFields> {
  const pinnedFields: TFields & ProxyRefusalEvidence =
    mapping.token === mapping.proxyReason
      ? fields
      : {
          ...fields,
          proxyReason: mapping.proxyReason,
          ...(mapping.unmapped ? { proxyReasonUnmapped: true } : {}),
        };
  return {
    reason: mapping.token,
    fields: pinnedFields,
    headerToken: mapping.headerToken,
    unmapped: mapping.unmapped,
    proxyReason: mapping.proxyReason,
  };
}

/**
 * Report an unmapped proxy refusal reason at WARN severity, naming the reason,
 * the token it fell back to and the file to extend. Routed through the
 * dispatcher diagnostic sink so a TUI session never writes to the pane's pty
 * (WL-0MX7YMCBH002L1LQ); a broken sink can never affect dispatch (fail-closed).
 */
function reportUnmappedRefusal(deps: object, mapping: ProxyRefusalMapping): void {
  try {
    sinkFromDeps(deps)(
      `WARN downtime dispatch: unmapped proxy refusal reason '${mapping.proxyReason}' recorded as '${mapping.token}'; add a row to PROXY_REFUSAL_TOKEN_MAP (packages/herdr/src/downtime-worker.proxy-refusal-tokens.ts)`,
    );
  } catch {
    // fail-closed: a diagnostic must never affect the dispatch decision
  }
}

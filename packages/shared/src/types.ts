/**
 * Core types for the Worklog system
 */

// Added 'input_needed' to represent items awaiting requester input
export type WorkItemStatus = 'open' | 'in-progress' | 'completed' | 'blocked' | 'deleted' | 'input_needed';
export type WorkItemPriority = 'low' | 'medium' | 'high' | 'critical';
export type WorkItemRiskLevel = 'Low' | 'Medium' | 'High' | 'Severe';
export type WorkItemEffortLevel = 'XS' | 'S' | 'M' | 'L' | 'XL';

/**
 * Structured audit result stored in the audit_results table.
 * This is the sole source of truth for audit state.
 * fingerprint: optional content-fingerprint for the content-based freshness
 * gate (WL-0MUBVH5S0008NQ9K). When absent, the legacy 60 s time gate applies.
 * fingerprintSchema: the formula that produced `fingerprint` (WL-0MXLZN6E1000Z8UE).
 * A digest's formula is not derivable from the digest itself, so the producer
 * records it. Set to 3 when `wl` computed the digest in the same write; unset
 * (`null`) for an explicit/embedded digest with no provenance, and for every
 * legacy row, so the runner fails safe to a re-audit.
 */
export interface AuditResult {
  workItemId: string;
  readyToClose: boolean;
  auditedAt: string;
  summary: string | null;
  rawOutput: string | null;
  author: string | null;
  fingerprint?: string | null;
  fingerprintSchema?: number | null;
}

/**
 * Explicit, durable audit-gap waiver (WL-0MUBVH9FV0027COG).
 *
 * Records that a producer deliberately accepted an item reaching
 * `completed`/`in_review` without a fresh audit. A waiver suppresses the
 * closure warning and excludes the item from the `wl doctor audit-gaps`
 * flagged set. Absence is fail-safe: it never suppresses a flag.
 */
export interface AuditWaiver {
  /** Why the audit gap was deliberately accepted (free text). */
  reason: string;
  /** Who recorded the waiver (identity / agent name). */
  author: string;
  /** ISO 8601 timestamp when the waiver was recorded. */
  waivedAt: string;
}

/**
 * The status vocabulary for a stored acceptance criterion (WL-0MWXJGVOQ0068QWK).
 *
 * Declared once, as a runtime list, so the SQLite CHECK constraint, the type
 * union and every consumer (database, JSONL, CLI) share one source. `modified`
 * means the criterion was re-worded: the row then keeps the original wording
 * in `originalText` and the reason for the change in
 * `modificationJustification`.
 */
export const ACCEPTANCE_CRITERION_STATUSES = ['met', 'unmet', 'partial', 'modified'] as const;

export type AcceptanceCriterionStatus = (typeof ACCEPTANCE_CRITERION_STATUSES)[number];

/**
 * One acceptance criterion, stored as a row in the `acceptance_criteria`
 * table rather than parsed out of a work item's description
 * (WL-0MWXJGVOQ0068QWK).
 *
 * `position` is the criterion's stated order within its owning item (0-based,
 * explicit rather than derived from the id) so a criterion can be inserted or
 * reordered without renumbering the rest; it is unique per work item. The
 * `original*` fields are populated only for `modified` rows.
 */
export interface AcceptanceCriterion {
  /** Stable AC id, in the `<prefix>-A<unique>` namespace. */
  id: string;
  /** Owning work item (FK to `workitems(id)`, `ON DELETE CASCADE`). */
  workItemId: string;
  /** Stated order within the owning item (0-based). */
  position: number;
  /** The criterion text as it currently stands. */
  text: string;
  status: AcceptanceCriterionStatus;
  /** Original wording, preserved when `status === 'modified'`; else `null`. */
  originalText: string | null;
  /** Why the criterion changed, when `status === 'modified'`; else `null`. */
  modificationJustification: string | null;
}

/**
 * Input for creating an acceptance criterion
 * (WL-0MWXJGXSM009QA25).
 *
 * `position` is optional: when omitted the criterion is appended after the
 * owning item's existing criteria; an explicit value inserts it at that stated
 * order and shifts the following criteria down by one.
 */
export interface CreateAcceptanceCriterionInput {
  workItemId: string;
  text: string;
  status?: AcceptanceCriterionStatus;
  position?: number;
  originalText?: string | null;
  modificationJustification?: string | null;
}

/**
 * Input for updating an existing acceptance criterion
 * (WL-0MWXJGXSM009QA25). Every field is optional; omitted fields keep their
 * stored value.
 */
export interface UpdateAcceptanceCriterionInput {
  text?: string;
  status?: AcceptanceCriterionStatus;
  position?: number;
  originalText?: string | null;
  modificationJustification?: string | null;
}

/**
 * JSONL dependency edge representation
 */
export interface WorkItemDependency {
  from: string;
  to: string;
}

/**
 * Represents a work item in the system
 */
export interface WorkItem {
  id: string;
  title: string;
  description: string;
  status: WorkItemStatus;
  priority: WorkItemPriority;
  sortIndex: number;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Earliest instant at which this item may proceed — ISO-8601 UTC
   * (WL-0MWMGEPY2004EDZ8, parent WL-0MWM0FDZK007BAD0).
   *
   * Always populated on write with the effective instant (`startOn ??
   * createdAt`, normalised to `...Z`) so scheduling queries compare a single
   * non-null column. Rows that predate the field (legacy SQLite rows, legacy
   * JSONL/Git records) read as `createdAt`: back-compat is the default, never
   * "blocked". Optional in the type only because a caller may construct an
   * item without it; the store back-fills it.
   */
  startOn?: string;
  /**
   * First-class machine-readable finding identity (WL-0MYA7R7E0002LAEW, parent
   * WL-0MYA632TU8006N7W7). Nullable and additive: legacy rows without a value
   * read as `null`/absent. Empty string clears the field on update.
   */
  findingKey?: string | null;
  /**
   * The instant the item was last claimed (WL-0MYBS242M0032F04, parent
   * WL-0MYBQOZ5C008XCM4). Nullable and store-derived: the store sets it when
   * `assignee` becomes non-empty or changes to a different non-empty value,
   * clears it when `assignee` is cleared, and never modifies it on
   * status/stage edits, comments, re-sort or sync merges that leave the
   * assignee untouched. `null` means the item is (or has been) unclaimed.
   * Exposed by every JSON surface (`wl show --json`, `wl list --json`,
   * export).
   */
  claimedAt?: string | null;
  /**
   * Last-activity timestamp — moves for any write that touches the item,
   * including comment create/update/delete.
   *
   * Invariant: `activityAt >= updatedAt`. Semantic content edits bump both;
   * comment writes bump only `activityAt`, so the audit-relevant content
   * timestamp (`updatedAt`) is never moved by a comment and a valid audit
   * cannot be invalidated by one (WL-0MUBVH6JM0093KVM). Ordering/recency
   * features that want to include comment activity read `activityAt`.
   *
   * Optional for backward compatibility: rows written before this column
   * existed (and callers that do not set it) fall back to `updatedAt`.
   */
  activityAt?: string;
  tags: string[];
  assignee: string;
  stage: string;

  // Optional dependency edges (JSONL import/export)
  dependencies?: WorkItemDependency[];

  // Optional metadata for import/interoperability with other issue trackers
  issueType: string;
  createdBy: string;
  deletedBy: string;
  deleteReason: string;

  // Risk and effort estimation (no default)
  risk: WorkItemRiskLevel | '';
  effort: WorkItemEffortLevel | '';

  githubIssueNumber?: number;
  githubIssueId?: number;
  githubIssueUpdatedAt?: string;
  // Indicates whether the item needs a Producer to review/sign-off. Default: false
  needsProducerReview?: boolean;
  /**
   * Explicit audit-gap waiver (WL-0MUBVH9FV0027COG). Null/absent means
   * "not waived"; a waiver exempts the item from the no-audit closure guard
   * and the `audit-gaps` report's flagged set.
   */
  auditWaiver?: AuditWaiver | null;
}

/**
 * Input for creating a new work item
 */
export interface CreateWorkItemInput {
  title: string;
  description?: string;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  sortIndex?: number;
  parentId?: string | null;
  tags?: string[];
  assignee?: string;
  stage?: string;

  /** Earliest instant this item may proceed (ISO-8601); defaults to `createdAt`. */
  startOn?: string;

  /** Machine-readable finding identity; nullable/absent when unset. */
  findingKey?: string | null;

  issueType?: string;
  createdBy?: string;
  deletedBy?: string;
  deleteReason?: string;

  risk?: WorkItemRiskLevel | '';
  effort?: WorkItemEffortLevel | '';
  /** When present, sets the needsProducerReview flag on the created item */
  needsProducerReview?: boolean;
}

/**
 * Input for updating an existing work item
 */
export interface UpdateWorkItemInput {
  title?: string;
  description?: string;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  sortIndex?: number;
  parentId?: string | null;
  tags?: string[];
  assignee?: string;
  stage?: string;

  issueType?: string;
  createdBy?: string;
  deletedBy?: string;
  deleteReason?: string;

  risk?: WorkItemRiskLevel | '';
  effort?: WorkItemEffortLevel | '';
  /**
   * Earliest instant this item may proceed (ISO-8601). An omitted field keeps
   * the stored value; an explicit empty string clears it back to `createdAt`
   * (WL-0MWMGEPY2004EDZ8).
   */
  startOn?: string;
  /**
   * Machine-readable finding identity. An omitted field keeps the stored value;
   * an explicit empty string clears it to `null`.
   */
  findingKey?: string | null;
  /** When present, sets the needsProducerReview flag */
  needsProducerReview?: boolean;
  /**
   * Explicit audit-gap waiver (WL-0MUBVH9FV0027COG). Set to an
   * `AuditWaiver` to waive, or `null` to clear. Prefer the dedicated
   * `WorklogDatabase.setAuditWaiver`/`clearAuditWaiver` helpers so the
   * audit-relevant timestamp is updated atomically.
   */
  auditWaiver?: AuditWaiver | null;
  /**
   * CAS guard (compare-and-swap claim, RCA WL-0MSRBFFLN005W3VT design point 1):
   * when present, the update only applies if the item's CURRENT status matches
   * (normalized hyphenated form). On mismatch the update fails with a `stale`
   * result and no row is written — the losing pane of a concurrent claim race
   * aborts its dispatch instead of double-claiming.
   */
  ifStatus?: WorkItemStatus;
  /**
   * CAS guard: when present, the update only applies if the item's CURRENT
   * stage matches. Composes with `ifStatus` (both must match).
   */
  ifStage?: string;
  /**
   * CAS guard (status-neutral claim): when present, the update only applies
   * if the item's CURRENT assignee matches. The empty string is a meaningful
   * expected value — it matches an unassigned item — and is distinguishable
   * from the guard being omitted. Composes with `ifStatus`/`ifStage` in one
   * atomic transaction (WL-0MV85WBDB003J35W).
   */
  ifAssignee?: string;
}
export interface WorkItemQuery {
  status?: WorkItemStatus[];
  priority?: WorkItemPriority;
  parentId?: string | null;
  /** When true, only return root items (items with no parent). Mutually exclusive with parentId. */
  rootOnly?: boolean;
  tags?: string[];
  assignee?: string;
  stage?: string;
  /** Exact-match filter on the stored `findingKey` (nullable field). */
  findingKey?: string | null;

  issueType?: string;
  createdBy?: string;
  deletedBy?: string;
  deleteReason?: string;
  // Filter for items that need a Producer review. When present, filters results to items
  // where the `needsProducerReview` flag matches the provided boolean value.
  needsProducerReview?: boolean;
}

/**
 * Configuration for the embedding provider used by semantic search.
 *
 * Fields can be set in `.worklog/config.yaml` under the `embedding` key,
 * or via environment variables as fallbacks. Config values take precedence
 * over environment variables.
 */
export interface EmbeddingConfig {
  /** Provider identifier: 'openai', 'ollama', or a custom base URL hostname */
  provider?: string;
  /** API base URL (default: https://api.openai.com/v1) */
  baseUrl?: string;
  /** Model name (default: text-embedding-3-small) */
  model?: string;
  /** API key (optional — local providers like Ollama don't need one) */
  apiKey?: string;
}

/**
 * Configuration for the LLM (chat) provider used by the LLM-assisted
 * producer-review explanation feature.
 *
 * Fields can be set in `.worklog/config.yaml` under the `llm` key,
 * or via environment variables as fallbacks. Config values take precedence
 * over environment variables. Mirrors `EmbeddingConfig` but adds `timeoutMs`.
 *
 * Example:
 * ```yaml
 * llm:
 *   baseUrl: http://localhost:8000/v1
 *   model: compact
 *   apiKey: my-key
 *   timeoutMs: 15000
 * ```
 */
export interface LlmConfig {
  /** API base URL (default: http://192.168.0.199:8000/v1) */
  baseUrl?: string;
  /** Model name (default: compact) */
  model?: string;
  /** API key (optional — local providers like Ollama don't need one) */
  apiKey?: string;
  /** Request timeout in milliseconds (default: 15000) */
  timeoutMs?: number;
}

/**
 * Configuration for the `wl interview` command.
 *
 * `intelligent: true` opts in to LLM-assisted clarifying-question extraction:
 * when the deterministic parser finds no questions, the command asks the local
 * OpenAI-compatible provider (configured under `llm`) to extract questions
 * from the description as a fallback. This is the config-file equivalent of
 * the `wl interview --llm` flag; the CLI flag takes precedence. Provider
 * settings (base URL, model, API key, timeout) always come from `llm`.
 *
 * Example:
 * ```yaml
 * interview:
 *   intelligent: true
 * ```
 */
export interface InterviewConfig {
  /** Enable LLM-assisted question extraction when no questions are parsed. */
  intelligent?: boolean;
}

/**
 * Configuration for a worklog project
 */
export interface WorklogConfig {
  projectName: string;
  prefix: string;
  autoSync?: boolean;
  /**
   * Auto-sync interval in seconds for TUI background sync.
   * Controls how often the Pi TUI browse widget triggers a background `wl sync`
   * during auto-refresh.  Set to 0 to disable TUI auto-sync entirely.
   * Default: 10 seconds.
   * This is separate from `autoSync` which controls automatic sync after database writes.
   */
  autoSyncIntervalSeconds?: number;
  auditWriteEnabled?: boolean;
  syncRemote?: string;
  syncBranch?: string;
  /**
   * Force a full (non-incremental) JSONL snapshot after this many consecutive
   * delta syncs (WL-0MT2KY0RQ008F50Q / WL-0MSAKUBKW006FN8Q §5.3).
   * Default 10. The counter is reset whenever a full snapshot is pushed.
   */
  syncFullSnapshotEveryN?: number;
  /**
   * Force a full (non-incremental) JSONL snapshot when the accumulated delta
   * payload exceeds this many bytes (WL-0MT2KY0RQ008F50Q §5.3, advisory
   * threshold). Default 1_000_000 (1 MB).
   */
  syncDeltaSizeThreshold?: number;
  /**
   * Wall-clock bound, in milliseconds, for the `git fetch` / `git ls-remote`
   * calls that materialise the worklog ref during `wl sync`
   * (WL-0MXB2H10H006BYTQ). A stalled fetch is killed (its whole process tree)
   * once the bound expires so the store mutation lock is released instead of
   * being wedged indefinitely. This is a *stall* bound, not a throughput
   * ceiling — a slow but progressing fetch is not killed.
   *
   * Resolution: this config value > `WL_SYNC_FETCH_TIMEOUT_MS` env var >
   * default 300000 ms (5 minutes). Must be a positive finite number.
   */
  syncFetchTimeoutMs?: number;
  /**
   * Maximum number of concurrent `wl sync` pushes to the same remote host
   * (WL-0MXIHZX930067DV6). Default 1: pushes to one host are single-flight and
   * a sync that finds the semaphore busy defers its push instead of queueing.
   * Operators on shared uplinks can raise it. Must be a positive integer;
   * `0`, negatives, non-integers, `NaN` and non-numbers are rejected at load.
   *
   * Resolution: this config value > `WL_SYNC_MAX_CONCURRENT_PUSHES` env var >
   * default 1.
   */
  syncMaxConcurrentPushes?: number;
  /**
   * Allow `wl sync` to merge commits authored by a different identity than
   * the store's configured `user.email` (identity gate WL-0MSOYWWS4009HTCB).
   * Default false — the sync refuses foreign-author commits. The CLI flag
   * `--allow-foreign-author` takes precedence over this config value.
   * Never bypasses the empty-author-email gate.
   * @deprecated Use `syncAllowedAuthors` instead; when `syncAllowedAuthors` is set it takes precedence.
   */
  syncAllowForeignAuthor?: boolean;
  /**
   * Whitelist of author emails allowed to merge during `wl sync` (WL-0MTGDW58X007UJDS).
   * - `[]` (default) — only the local `user.email` is allowed (strictest, backward compatible).
   * - `string[]` — `user.email` plus any email in this list (case-insensitive, trimmed).
   * - `null` or `true` — allow any author (equivalent to `--allow-foreign-author`).
   * Empty author emails are always refused regardless of this setting.
   * When set, this takes precedence over `syncAllowForeignAuthor`.
   */
  syncAllowedAuthors?: string[] | null | boolean;
  githubRepo?: string;
  githubLabelPrefix?: string;
  githubImportCreateNew?: boolean;
  // Human display format preference for CLI (concise | normal | full | raw)
  humanDisplay?: 'concise' | 'normal' | 'full' | 'raw';
  // Whether to enable markdown rendering in CLI output (true | false).
  // When set, this takes precedence over auto-detection but is overridden
  // by explicit command-line flags (CLI > config > auto-detect).
  cliFormatMarkdown?: boolean;
  statuses?: Array<{ value: string; label: string }>;
  stages?: Array<{ value: string; label: string }>;
  statusStageCompatibility?: Record<string, string[]>;

  /**
   * Embedding provider configuration for semantic search.
   * When set in config, the embedder is considered available even without
   * environment variables — useful for local providers like Ollama.
   *
   * Example:
   * ```yaml
   * embedding:
   *   provider: ollama
   *   baseUrl: http://localhost:11434/v1
   *   model: nomic-embed-text
   * ```
   */
  embedding?: EmbeddingConfig;
  /**
   * LLM (chat) provider configuration for LLM-assisted features.
   * Mirrors `EmbeddingConfig` but adds a `timeoutMs` field.
   *
   * Example:
   * ```yaml
   * llm:
   *   baseUrl: http://localhost:8000/v1
   *   model: compact
   *   timeoutMs: 15000
   * ```
   */
  llm?: LlmConfig;
  /**
   * Interview command configuration (opt-in LLM-assisted question
   * extraction). See {@link InterviewConfig}.
   */
  interview?: InterviewConfig;
  /**
   * Optional per-project call-to-action (CTA) — a free-form Markdown string
   * surfaced in release/report output (e.g. the ship skill's CHANGELOG and
   * release notifications). Read via {@link resolveProjectCta}.
   *
   * Example:
   * ```yaml
   * cta: "[Play the alpha release](https://example.github.io/project/). Provide feedback in [Discord](https://discord.gg/gUKQTFkzQ4)"
   * ```
   */
  cta?: string;
  /**
   * Directory scanned by cross-repo project discovery (WL-0MVWEELAW005SDLU).
   * Immediate subdirectories that are git repositories holding a genuine
   * `.worklog/` store become discoverable sibling projects.
   *
   * Default: the parent directory of the current checkout.
   *
   * Example:
   * ```yaml
   * projectsRoot: /home/me/projects
   * ```
   */
  projectsRoot?: string;
  /**
   * Recorded prefix → project mappings for cross-repo dependencies.
   * `wl project add` will write entries here (`path` and `gitUrl`); discovery
   * itself derives the map from each sibling store's own `config.yaml`.
   */
  projects?: Record<string, { path?: string; gitUrl?: string }>;
}

/**
 * Represents a comment on a work item
 */
export interface Comment {
  id: string;
  workItemId: string;
  author: string;
  comment: string;
  createdAt: string;
  references: string[];
  // Optional GitHub mapping: ID of the GitHub issue comment and last-updated timestamp
  githubCommentId?: number;
  githubCommentUpdatedAt?: string;
}

/**
 * Represents a dependency edge between work items
 * fromId depends on toId
 */
export interface DependencyEdge {
  fromId: string;
  toId: string;
  createdAt: string;
}

/**
 * Input for creating a new comment
 */
export interface CreateCommentInput {
  workItemId: string;
  author: string;
  comment: string;
  references?: string[];
  githubCommentId?: number;
  githubCommentUpdatedAt?: string;
}

/**
 * Input for updating an existing comment
 */
export interface UpdateCommentInput {
  author?: string;
  comment?: string;
  references?: string[];
  githubCommentId?: number | null;
  githubCommentUpdatedAt?: string | null;
}

/**
 * Details about a conflicting field in a work item
 */
export interface ConflictFieldDetail {
  field: string;
  localValue: any;
  remoteValue: any;
  chosenValue: any;
  chosenSource: 'local' | 'remote' | 'merged' | 'both';
  reason: string;
}

/**
 * Details about a conflict that occurred during sync
 */
export interface ConflictDetail {
  itemId: string;
  conflictType: 'same-timestamp' | 'different-timestamp';
  fields: ConflictFieldDetail[];
  localUpdatedAt?: string;
  remoteUpdatedAt?: string;
}

/**
 * Resolution state of a foreign (cross-project) dependency target
 * (parent WL-0MVWABT2Z001XMSD, design constraint D3).
 *
 * - `resolved`    — a discovered sibling project's store holds the item;
 * - `unresolved`  — the owning store was read but holds no such item;
 * - `unavailable` — no owner could be identified, or the store could not be
 *                   read (missing, unreadable, ambiguous prefix).
 */
export type ForeignDependencyState = 'resolved' | 'unresolved' | 'unavailable';

/**
 * The shared view of one foreign dependency edge, emitted by every gating
 * surface (`wl next`, `wl worklist`, `wl doctor`).
 *
 * `unresolved` is the fail-safe flag: `true` means the target could not be
 * resolved and the edge therefore keeps blocking the dependent. `blocking`
 * reports the decision actually applied by the gating path, which is `false`
 * for a resolved terminal target and for an undiscoverable prefix (a
 * coordination note, never a block).
 */
export interface ForeignDependencyView {
  /** The foreign target's work-item id. */
  id: string;
  /** Always `true`: this view only exists for cross-project edges. */
  foreign: true;
  /** Tri-state resolution result. */
  foreign_dependency: ForeignDependencyState;
  /** `true` when the target could not be resolved (fail-safe block). */
  unresolved: boolean;
  /** `true` when this edge currently blocks the dependent. */
  blocking: boolean;
  /** Why the target could not be resolved; present only when it could not. */
  reason?: string;
}

/**
 * Derived child-readiness evidence for a held parent (epic).
 *
 * An epic's readiness is derived from its children at read time: when every
 * non-closed child is itself held, the epic is not offered as startable work.
 * This view names the hold instead of leaving a bare `blocked`, so a
 * deliberately inspected epic (`wl next --include-blocked`) and the batch
 * `held_items` summary can explain themselves.
 *
 * Ids and edge targets only — no prose composed in the data layer.
 */
export interface ChildReadinessView {
  /** The held parent (epic) work-item id. */
  id: string;
  /** Every child still holding the parent, with the edge targets doing it. */
  holding_children: Array<{
    id: string;
    status: WorkItemStatus;
    /** Dependency-edge target ids (local or foreign) holding the child. */
    blockers: string[];
  }>;
}

/**
 * Result of finding the next work item with selection reason
 */
export interface NextWorkItemResult {
  workItem: WorkItem | null;
  reason: string;
  /**
   * Foreign dependency edges of the selected item, present only when the item
   * has at least one cross-project edge (so output for items without foreign
   * edges is byte-identical to the pre-cross-repo shape).
   */
  foreign_dependencies?: ForeignDependencyView[];
  /**
   * The item's own child-derived hold, present only when its children are all
   * held (so output for every other item is byte-identical to the shape before
   * the child-readiness gate).
   */
  child_readiness?: ChildReadinessView;
}

/**
 * JSON output shape for the `show` command when --json mode is enabled.
 * This keeps the CLI's JSON API stable and explicitly documents the fields
 * returned by the endpoint.
 */
export interface ShowJsonOutput {
  success: true | false;
  workItem?: WorkItem;
  comments?: Comment[];
  children?: WorkItem[];
  ancestors?: WorkItem[];
  /**
   * The item's acceptance criteria as position-ordered rows from the
   * `acceptance_criteria` table (WL-0MWXJH2DA007IGC2).
   */
  acceptanceCriteria?: AcceptanceCriterion[];
  // Optional error message used when success is false
  error?: string;
}

/**
 * Result of demoting a parent work item after a child was added to it.
 *
 * A parent cannot stay `completed` (status) or `in_review` (stage) while it
 * has uncompleted children, so adding a child to such a parent reopens it.
 * This shape captures the lifecycle transition so callers can report it
 * (e.g. `completed`/`in_review` → `open`/`plan_complete`).
 */
export interface DemotedParent {
  /** The parent work item after the demotion */
  parent: WorkItem;
  /** The parent's status/stage before the demotion */
  from: { status: string; stage: string };
  /** The parent's status/stage after the demotion */
  to: { status: string; stage: string };
}

/**
 * Result of reverting an item whose audit verdict is "not ready to close".
 *
 * When an `in_review` item (status `completed`) receives a not-ready-to-close
 * audit verdict, it is moved back to `open`/`plan_complete` so it returns to
 * the planning queue instead of being swept up by release tooling.
 * This shape captures the lifecycle transition so callers can report it
 * (e.g. `completed`/`in_review` → `open`/`plan_complete`).
 */
export interface RevertedItem {
  /** The work item after the reversion */
  item: WorkItem;
  /** The item's status/stage before the reversion */
  from: { status: string; stage: string };
  /** The item's status/stage after the reversion */
  to: { status: string; stage: string };
}

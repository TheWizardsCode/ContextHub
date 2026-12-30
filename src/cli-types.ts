// Per-command CLI option interfaces for strong typing
import { WorkItemPriority, WorkItemStatus } from './types.js';

export interface InitOptions {
  projectName?: string;
  prefix?: string;
  autoSync?: string;
  agentsTemplate?: string;
  workflowInline?: string;
  statsPluginOverwrite?: string;
}

export interface StatusOptions { prefix?: string }

export interface CreateOptions {
  title: string;
  description?: string;
  descriptionFile?: string;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  parent?: string;
  tags?: string;
  assignee?: string;
  stage?: string;
  risk?: string;
  effort?: string;
  issueType?: string;
  createdBy?: string;
  deletedBy?: string;
  deleteReason?: string;
  /** Earliest instant the item may proceed (full ISO-8601; offset accepted, normalised to UTC). Omit for the `createdAt` default; "" keeps the default. */
  startOn?: string;
  /** Machine-readable finding identity (`--finding-key`); "" leaves it unset */
  findingKey?: string;
  /** Accepts true|false|yes|no to set needsProducerReview flag for the new item */
  needsProducerReview?: string;
  /** Legacy audit flag (kept for compatibility) */
  audit?: string;
  /** Preferred audit flag for structured writes */
  auditText?: string;
  /** Read audit text from a file */
  auditFile?: string;
  /** Content fingerprint for the freshness gate (WL-0MUBVH5S0008NQ9K) */
  auditFingerprint?: string;
  prefix?: string;
  /** Skip automatic re-sort after the create action */
  noReSort?: boolean;
  /** Force a synchronous re-sort when run (blocks until complete) */
  reSortSync?: boolean;
  /** Occurrence/evidence comment appended once to a matched item (idempotent) */
  occurrenceComment?: string;
  /** Bypass both dedupe guards (identity/finding-key and recent same-title): create deliberately */
  allowDuplicate?: boolean;
  /** Title-guard match window duration (e.g. "30s", "5m", "1h", or raw ms); default "5m" — applies after identity dedupe */
  dedupWindow?: string;
}

export interface ListOptions {
  status?: string;
  priority?: WorkItemPriority;
  parent?: string;
  /** Only root-level items (items without a parent) */
  rootOnly?: boolean;
  tags?: string;
  assignee?: string;
  stage?: string;
  /** Exact-match filter on the stored findingKey (`--finding-key`); "" selects unkeyed items */
  findingKey?: string;
  /** 'true'|'false'|'yes'|'no' (string form from CLI); parsed to boolean by command */
  needsProducerReview?: string | boolean;
  /** Include deleted items in list output when present */
  deleted?: boolean;
  prefix?: string;
  number?: string;
  /** Disable icon rendering for scripting/copy-paste */
  icons?: boolean;
  /** Comma-separated list of fields to include in output (id always included) */
  fields?: string;
  /** Include items whose `startOn` is in the future (default: excluded) */
  includeNotStarted?: boolean;
  /** Include not-yet-started items starting before this ISO-8601 instant */
  startsBefore?: string;
}

export interface ShowOptions { children?: boolean; prefix?: string; noPager?: boolean; icons?: boolean; exact?: boolean }

export interface AuditOptions { prefix?: string }

/** Options for `wl audit-waive` (WL-0MUBVH9FV0027COG). */
export interface AuditWaiveOptions {
  reason?: string;
  author?: string;
  prefix?: string;
}

/** Options for `wl audit-unwaive` (WL-0MUBVH9FV0027COG). */
export interface AuditUnwaiveOptions {
  prefix?: string;
}

export interface UpdateOptions {
  title?: string;
  description?: string;
  descriptionFile?: string;
  status?: WorkItemStatus;
  /** CAS guard: only apply the update if the current status matches */
  ifStatus?: string;
  /** CAS guard: only apply the update if the current stage matches */
  ifStage?: string;
  /**
   * CAS guard: only apply the update if the current assignee matches.
   * An explicit empty string matches an unassigned item (status-neutral
   * audit-tier claim); omitting the flag applies no assignee guard.
   */
  ifAssignee?: string;
  priority?: WorkItemPriority;
  parent?: string;
  tags?: string;
  assignee?: string;
  stage?: string;
  /** New machine-readable finding identity (`--finding-key`); "" clears it to null */
  findingKey?: string;
  /** Accepts true|false|yes|no to set needsProducerReview flag */
  needsProducerReview?: string;
  risk?: string;
  effort?: string;
  issueType?: string;
  createdBy?: string;
  deletedBy?: string;
  deleteReason?: string;
  /** Earliest instant the item may proceed (full ISO-8601; offset accepted, normalised to UTC); "" clears back to createdAt */
  startOn?: string;
  /**
   * Audited override of the startOn claim guard (WL-0MWMGEUT10056MUI). When
   * a claim (status in-progress or a non-empty assignee) targets an item whose
   * explicit `startOn` is still in the future, supplying a non-blank reason
   * lets the claim proceed and records a comment naming the actor, the reason
   * and the overridden `startOn`.
   */
  forceStartOn?: string;
  /** Legacy audit flag (kept for compatibility) */
  audit?: string;
  /** Preferred audit flag for structured writes */
  auditText?: string;
  /** Read audit text from a file */
  auditFile?: string;
  /** Content fingerprint for the freshness gate (WL-0MUBVH5S0008NQ9K) */
  auditFingerprint?: string;
  /** Persist the audit verdict without reverting the item's lifecycle (cascade audits) */
  preserveLifecycle?: boolean;
  /** Deliberately demote a delivered item on a `No` verdict (escape hatch) */
  demoteDelivered?: boolean;
  prefix?: string;
  /** Skip automatic re-sort after the update action */
  noReSort?: boolean;
  /** Force a synchronous re-sort when run (blocks until complete) */
  reSortSync?: boolean;
}

export interface ExportOptions { file?: string; prefix?: string }
export interface ImportOptions { file?: string; prefix?: string }

export interface NextOptions {
  assignee?: string;
  search?: string;
  number?: string;
  prefix?: string;
  includeBlocked?: boolean;
  /** Skip automatic re-sort before selection */
  noReSort?: boolean;
  /** Force a synchronous re-sort when run (blocks until complete) */
  reSortSync?: boolean;
  /** Recency policy hint for re-sort (prefer|avoid|ignore) */
  recencyPolicy?: string;
  /** Include items whose `startOn` is in the future (default: excluded) */
  includeNotStarted?: boolean;
  /** Include not-yet-started items starting before this ISO-8601 instant */
  startsBefore?: string;
}
export interface InProgressOptions { assignee?: string; prefix?: string }

export interface MigrateOptions {
  dryRun?: boolean;
  gap?: string;
  prefix?: string;
  file?: string;
}

export interface ResortOptions {
  dryRun?: boolean;
  gap?: string;
  prefix?: string;
  recency?: string;
}

export interface SyncOptions {
  file?: string;
  prefix?: string;
  gitRemote?: string;
  gitBranch?: string;
  push?: boolean;
  dryRun?: boolean;
  /** Skip automatic re-sort after the sync operation */
  noReSort?: boolean;
  /** Force a synchronous re-sort when run (blocks until complete) */
  reSortSync?: boolean;
  /** Lock-aware guard: skip (exit 0) if another sync is already in progress */
  ifIdle?: boolean;
  /** Override the author-identity gate for foreign-email commits (never bypasses the empty-email gate) */
  allowForeignAuthor?: boolean;
  /**
   * Incident remediation only: allow a deliberate one-off push even when the
   * effective `user.email` is an incident-era sentinel identity. Never
   * bypasses the empty-email refusal and never modifies `syncAllowedAuthors`.
   */
  allowSentinelAuthor?: boolean;
  /** Accept regressions: allow remote defaults to overwrite local non-default values */
  acceptRegressions?: boolean;
  /** Allow a full snapshot that would shrink a populated remote by an order of magnitude (deliberate shrink) */
  acceptShrink?: boolean;
}

export interface SyncDebugOptions {
  file?: string;
  prefix?: string;
  gitRemote?: string;
  gitBranch?: string;
}

export interface AcAddOptions { text?: string; status?: string; position?: string; prefix?: string }
export interface AcUpdateOptions { text?: string; status?: string; position?: string; originalText?: string; justification?: string; prefix?: string }
export interface AcDeleteOptions { prefix?: string }
export interface AcShowOptions { prefix?: string }
export interface AcSearchOptions { prefix?: string }

export interface CommentCreateOptions { author: string; comment?: string; body?: string; commentFile?: string; references?: string; prefix?: string }
export interface CommentListOptions { prefix?: string }
export interface CommentShowOptions { prefix?: string }
export interface CommentUpdateOptions { author?: string; comment?: string; commentFile?: string; references?: string; prefix?: string }
export interface CommentDeleteOptions { prefix?: string }

export interface RecentOptions {
  number?: string;
  children?: boolean;
  prefix?: string;
  /** Include items whose `startOn` is in the future (default: excluded) */
  includeNotStarted?: boolean;
  /** Include not-yet-started items starting before this ISO-8601 instant */
  startsBefore?: string;
}
export interface CloseOptions { reason?: string; author?: string; prefix?: string; force?: boolean }

export interface DeleteOptions { prefix?: string; recursive?: boolean; sync?: boolean; reason?: string; deletedBy?: string }

export interface UndeleteOptions {
  prefix?: string;
  recursive?: boolean;
  sync?: boolean;
  /** Target status for the restored item (default: derived from its stage). */
  status?: string;
  /** Assignee to record on restore (default: cleared). */
  assignee?: string;
  /** Report the plan without mutating anything. */
  dryRun?: boolean;
  /** Identity recorded in the audit comment (default: configured git identity). */
  restoredBy?: string;
}

export interface ReviewedOptions { prefix?: string }

export interface InterviewOptions {
  prefix?: string;
  /** Non-interactive JSON output mode (no prompts, no mutation). */
  json?: boolean;
  /**
   * LLM control flag. Commander maps `--llm` to `llm: true` (explicitly
   * enable LLM-assisted question extraction) and `--no-llm` to `llm: false`
   * (disable all LLM use). The test harness reports `--no-llm` as `noLlm`.
   */
  llm?: boolean;
  /** Test-harness spelling of `--no-llm`. */
  noLlm?: boolean;
  /** Override the chat model used for the producer-review explanation. */
  model?: string;
}

export interface DepOptions {
  prefix?: string;
  incoming?: boolean;
  outgoing?: boolean;
}

export interface SearchOptions {
  status?: string;
  priority?: string;
  parent?: string;
  tags?: string;
  assignee?: string;
  stage?: string;
  /** Include deleted items in search results when present */
  deleted?: boolean;
  /** 'true'|'false'|'yes'|'no' (string form from CLI); parsed to boolean by command */
  needsProducerReview?: string | boolean;
  issueType?: string;
  limit?: string;
  rebuildIndex?: boolean;
  semantic?: boolean;
  semanticOnly?: boolean;
  prefix?: string;
  /** Comma-separated list of fields to include in output (id always included) */
  fields?: string;
  /** Include items whose `startOn` is in the future (default: excluded) */
  includeNotStarted?: boolean;
  /** Include not-yet-started items starting before this ISO-8601 instant */
  startsBefore?: string;
}

export interface UnlockOptions { force?: boolean }

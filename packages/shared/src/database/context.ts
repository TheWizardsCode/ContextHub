/**
 * packages/shared/src/database/context.ts — shared types and helpers for the
 * `database.ts` decomposition.
 *
 * This module is the **single source of truth** for plumbing every extracted
 * module needs: the database context, the edge cache, the children map, id
 * generation, prefix accessors, and timestamp comparison.
 *
 * ## Responsibility boundary
 *
 * **Belongs here.** Pure functions / plain types operating on a
 * `WorklogDatabaseContext`:
 *
 * - `EdgeCache` type and its `childrenByParent` map.
 * - `buildChildrenByParent` — parent → direct children mapping.
 * - `laterTimestamp` — deterministic "later of two timestamps".
 * - `UNIQUE_*` constants and `generateUniqueId` / `generateId` /
 *   `generateCommentId`.
 * - `getPrefix` / `setPrefix` — prefix accessor helpers.
 * - `GitTarget` — the remote/branch pair the sync module pulls and pushes.
 * - `SyncState` — the mutable auto-sync switch and provider holder.
 *
 * **Does NOT belong here.** Anything that is specific to a single concern or
 * requires the full `WorklogDatabase` class:
 *
 * - `WorklogDatabase` itself (the façade / concern orchestrator).
 * - SQL queries, schema definitions, FTS setup.
 * - JSONL import/export, Git sync operations (see `sync.ts`,
 *   `import-export.ts`) — only the plain `GitTarget`/`SyncState` *types* live
 *   here, because the extracted sync module may not import the façade.
 * - Audit result management.
 * - Search / semantic search / embedders (implementation in `search.ts`).
 * - Dirty-tracking, auto-sync, and lock management.
 *
 * Every extracted module may import this module (it is the acyclic root of the
 * extracted-module import graph). No extracted module should import the
 * `database.ts` façade.
 */

import { randomBytes } from 'crypto';
import { CreateCommentInput, WorkItem, DependencyEdge, Comment, AuditResult, AcceptanceCriterion, ForeignDependencyState } from '../types.js';
import {
  SqlitePersistentStore,
  PersistentStoreServices,
  PersistentStoreCacheOptions,
} from '../persistent-store.js';

// ── Shared service types (moved out of the façade) ────────────────────

/**
 * JSONL import result shape.
 *
 * Lives here (rather than in `database.ts`) because the extracted `sync.ts`
 * and `import-export.ts` modules name it through `WorklogDatabaseServices`;
 * the façade re-exports it so the public surface at `@worklog/shared` is
 * unchanged.
 */
export interface JsonlImportResult {
  items: WorkItem[];
  comments: Comment[];
  dependencyEdges: DependencyEdge[];
  auditResults: AuditResult[];
  /** Acceptance-criteria rows carried by the JSONL (WL-0MWXJGXSM009QA25). */
  acceptanceCriteria: AcceptanceCriterion[];
  /** Sync header kind when the file starts with a sync header (incremental sync). */
  kind?: 'full' | 'delta';
}

/**
 * Optional CLI-specific services injected into WorklogDatabase.
 * When not provided, features that depend on them become no-ops or throw
 * appropriate errors. This allows the class to be used in contexts (like the
 * TUI extension) where only core CRUD operations are needed.
 *
 * Lives here so the extracted modules can read `ctx.services` with full
 * typing without importing the façade; re-exported by the façade for the
 * `@worklog/shared` public surface.
 */
export interface WorklogDatabaseServices {
  /** JSONL import/export functions (needed for JSONL sync, exports) */
  jsonl?: {
    importFromJsonl: (path: string) => JsonlImportResult;
    importFromJsonlContent: (content: string) => JsonlImportResult;
    exportToJsonlAsync: (items: WorkItem[], comments: Comment[], path: string, deps: DependencyEdge[], audits: AuditResult[], options?: any) => Promise<number>;
    getDefaultDataPath: () => string;
  };

  /** Git sync operations */
  sync?: {
    mergeWorkItems: (local: WorkItem[], remote: WorkItem[]) => any;
    mergeComments: (local: Comment[], remote: Comment[]) => any;
    mergeAuditResults: (local: AuditResult[], remote: AuditResult[]) => any;
    /**
     * Merge acceptance criteria by owning item (WL-0MWXJGXSM009QA25).
     * Optional so existing partial service mocks keep compiling; when omitted
     * the shared import path falls back to a by-id union.
     */
    mergeAcceptanceCriteria?: (
      local: AcceptanceCriterion[],
      remote: AcceptanceCriterion[],
      localItems?: WorkItem[],
      remoteItems?: WorkItem[],
    ) => { merged: AcceptanceCriterion[] };
    getRemoteDataFileContent: (jsonlPath: string, target: GitTarget) => Promise<string | null>;
  };

  /** File-locking utilities */
  fileLock?: {
    withFileLock: (lockPath: string, fn: () => Promise<any>) => Promise<any>;
    getLockPathForJsonl: (jsonlPath: string) => string;
  };

  /** Search metrics (no-ops when omitted) */
  searchMetrics?: {
    increment: (key: string) => void;
  };

  /** Background task runtime */
  runtime?: {
    getRuntime: () => { launchTask: (name: string, fn: () => Promise<void>) => void };
  };

  /** Semantic search module */
  search?: {
    getDefaultEmbedder: () => any;
    getEmbeddingStorePath: (worklogDir: string) => string;
    EmbeddingStore: new (storePath: string) => any;
    createSearch: (store: any, embedder: any) => any;
    WorklogSearch: any;
  };

  /** Persistent store services (migration list, etc.) */
  persistentStoreServices?: PersistentStoreServices;

  /**
   * Read-only resolver for foreign (cross-project) dependency targets.
   *
   * Injected by the CLI (`src/cross-repo/foreign-store.ts`); when omitted, an
   * edge whose target is not in this store is treated exactly as before —
   * local-only gating. The shared package never imports the CLI's filesystem
   * discovery, so the dependency direction stays one-way.
   */
  foreign?: ForeignDependencyResolver;

  /** Optional cache configuration for SqlitePersistentStore (Phase 5) */
  cacheOptions?: PersistentStoreCacheOptions;

  /**
   * Bump the CLI read-cache state counter after a single-record write
   * (WL-0MWXJGXSM009QA25). Injected by the CLI so a database-layer write
   * (`addAcceptanceCriterion`, `updateAcceptanceCriterion`,
   * `deleteAcceptanceCriterion`) invalidates `wl show --json`'s cached
   * payload immediately; omitted in contexts (TUI, tests) with no read cache.
   * Bulk sync/migration persists deliberately do NOT call it — the enclosing
   * command owns the one invalidation for the whole batch.
   */
  invalidateReadCache?: () => void;
}

// ── Shared sync types (moved out of the façade) ──────────────────────

/**
 * Git sync target.
 *
 * Lives here (rather than in `database.ts`) so the extracted `sync.ts` module
 * can name its parameter type without importing the façade; the façade
 * re-exports it so the public surface at `@worklog/shared` is unchanged.
 */
export interface GitTarget {
  remote: string;
  branch: string;
}

/**
 * Mutable auto-sync state shared between the façade and `sync.ts`.
 *
 * The façade owns the object (built once in the constructor); `sync.ts` reads
 * and mutates its fields so `setAutoSync`/`triggerAutoSync` stay pure
 * functions over the shared context.
 */
export interface SyncState {
  /** When true, write paths fire the configured sync provider. */
  autoSync: boolean;
  /** The sync provider fired by `triggerAutoSync`. */
  syncProvider?: () => Promise<void>;
}

// ── Foreign (cross-project) dependency resolution ──────────────────────

/**
 * Result of resolving one foreign (cross-project) dependency target against
 * the sibling projects discovered on this machine.
 *
 * The shared package must not import the CLI's filesystem discovery, so the
 * resolver is **injected** through `WorklogDatabaseServices.foreign` (the CLI
 * wires `src/cross-repo/foreign-store.ts`). The interface lives here, in the
 * acyclic root of the extracted-module graph, so `dependencies.ts` and the
 * façade can both name it without importing the CLI.
 */
export interface ForeignDependencyResolution {
  /** The normalised (upper-cased) foreign id that was resolved. */
  id: string;
  /** Tri-state resolution result. */
  state: ForeignDependencyState;
  /**
   * `true` when a project owning the id's prefix was discovered — even when
   * its store could not be read or the prefix is ambiguous. The gating
   * fail-safe only blocks on an `unavailable` target when this is `true`: an
   * undiscoverable prefix is a coordination note, never a block (D3).
   */
  discoveredProject: boolean;
  /** The foreign item — present only when `state` is `resolved`. */
  item?: WorkItem;
  /** Why the target could not be resolved; present when not `resolved`. */
  reason?: string;
}

/**
 * Injected read-only resolver for foreign dependency targets.
 *
 * Implementations must never throw and must never mutate the sibling store;
 * a failure is reported as an `unavailable` resolution carrying a `reason`.
 */
export interface ForeignDependencyResolver {
  resolve(id: string): ForeignDependencyResolution;
}

// ── Context shape ─────────────────────────────────────────────────────

/**
 * Shared state passed to every extracted-module helper.
 *
 * Built once in the `WorklogDatabase` constructor; read-only for helpers
 * except for the mutable `idSequence` fields used by id generation.
 */
export interface WorklogDatabaseContext {
  /** The persistent store backing this database instance. */
  store: SqlitePersistentStore;
  /** The work-item ID prefix (e.g. `'WI'`, `'WL'`). */
  prefix: string;
  /** Optional CLI-specific services injected into `WorklogDatabase`. */
  services: WorklogDatabaseServices;
  /** When true, suppress console/debug output. */
  silent: boolean;
  /** Path of the ephemeral JSONL transport file used by `sync.ts`. */
  jsonlPath: string;
  /** Lazily created semantic-search handle (`search.ts`); null until built. */
  _semanticSearch: any | null;
  /** Auto-sync switch and provider, shared with `sync.ts`. */
  syncState: SyncState;
  /** Mutable state for `generateUniqueId` — advances on every call. */
  _lastIdTime: number;
  _idSequence: number;
  /**
   * Façade-provided collaborators for the extracted `wl next` selection
   * modules (`priority.ts`, `next-pipeline.ts`, `critical-escalation.ts`).
   *
   * The extracted modules are pure functions and must never import the
   * `database.ts` façade (acyclic-graph invariant, WL-0MVOBOX1U0013HNF); the
   * few private `WorklogDatabase` members they still need (debug logging,
   * hierarchy/child queries, dependency activation, sort selection, and the
   * next-pipeline primitives reused by the critical-escalation stage) are
   * expressed on this type instead. Wired once in the `WorklogDatabase`
   * constructor; read-only for the modules.
   */
  hooks: SelectionHooks;
  /**
   * Façade-provided write-side collaborators for the extracted modules that
   * persist state (`sort.ts`, `audit.ts`). Wired once in the
   * `WorklogDatabase` constructor; read-only for the modules.
   */
  writeHooks: WriteHooks;
  /**
   * Façade-provided collaborators for the extracted item/hierarchy modules
   * (`work-items.ts`, `hierarchy.ts`). Wired once in the `WorklogDatabase`
   * constructor; read-only for the modules.
   */
  itemHooks: ItemHooks;
  /**
   * Write a comment through the comment module (wired by the façade).
   *
   * Extracted modules that must leave an audit trail — the dependency
   * reconcilers, `WL-0MX8YZB7W001OAS3` — call this instead of importing
   * `comments.ts`, which would break the slice's acyclic import contract (an
   * extracted module imports only `context.ts` among siblings).
   */
  writeComment?: (input: CreateCommentInput) => Comment | null;
}

// ── Façade hooks used by the item/hierarchy modules ────────────────────

/**
 * The private `WorklogDatabase` members the extracted `work-items.ts` and
 * `hierarchy.ts` modules may call.
 *
 * `work-items.ts` must not import `hierarchy.ts`: `hierarchy.ts` calls
 * `update()` from `work-items.ts` (priority cascade, parent demotion, revert
 * to plan), so a reverse import would make the slice cyclic. The hierarchy
 * queries `delete()` needs to walk the tree (`getDescendants`, `getDepth`) are
 * therefore expressed here and wired by the façade instead; the same applies
 * to the semantic-index members, which still live on the façade until their
 * own slice moves them. The dependency-reconciliation members
 * (`reconcileDependentStatus`, `reconcileDependentsForTarget`) now live in
 * `dependencies.ts` and are reached here through the façade's thin delegates.
 */
export interface ItemHooks {
  /** Order items by the hierarchy sort-index (createdAt/id fallback). */
  orderBySortIndex(items: WorkItem[], sortOrderCache?: WorkItem[]): WorkItem[];
  /** Every descendant (children, grandchildren, …) of `parentId`. */
  getDescendants(parentId: string): WorkItem[];
  /** Depth of an item in the tree (root = 0). */
  getDepth(itemId: string): number;
  /** Index a work item for semantic search in the background (no-op if off). */
  triggerSemanticIndex(item: WorkItem): void;
  /** Remove a work item from the semantic search index (no-op if off). */
  removeFromSemanticIndex(itemId: string): void;
  /** Reconcile an item's own blocked state from its blockers. */
  reconcileDependentStatus(itemId: string): boolean;
  /** Dependency edges whose target is `toId`. */
  listDependencyEdgesTo(toId: string): DependencyEdge[];
  /** Reconcile every item that depends on `targetId`. */
  reconcileDependentsForTarget(targetId: string): number;
}

// ── Item-cluster result types ─────────────────────────────────────────

/**
 * Result of a conditional update (`updateIfMatches`, the CAS claim).
 * `ok:true` carries the updated item; `ok:false` distinguishes "no such
 * item" from "item no longer in the expected status/stage" (another
 * process won the race).
 *
 * Lives here (rather than in the façade) so `work-items.ts` can name its
 * return type without importing `database.ts`; the façade re-exports it so
 * the public surface at `@worklog/shared` is unchanged.
 */
export interface UpdateIfMatchesResult {
  ok: boolean;
  reason?: 'not-found' | 'stale';
  item?: WorkItem;
}

/** Options for `createWithDedupe` (WL-0MY9AWEOK00000HI). */
export interface CreateWithDedupeOptions {
  /** Bypass both identity and title dedupe guards and create deliberately. */
  allowDuplicate?: boolean;
  /** Title-guard look-back window in ms (default 5 minutes). */
  dedupWindowMs?: number;
  /** Id prefix scope for both guards (default: this database's prefix). */
  prefix?: string;
}

/** Discriminated result of `createWithDedupe`. */
export interface CreateWithDedupeResult {
  outcome: 'created' | 'reused' | 'duplicate-suppressed';
  workItem: WorkItem;
  /** Matched item id when an existing item was reused or suppressed. */
  duplicateOf?: string;
  /** Matched item status when an existing item was reused or suppressed. */
  matchedStatus?: WorkItem['status'];
}

// ── Façade write hooks (sort / audit modules) ──────────────────────────

/**
 * The private `WorklogDatabase` write-side members the extracted sort/audit
 * modules may call. Everything here is implemented by the façade (thin
 * delegate) — no extracted module imports the façade, so the graph stays
 * acyclic.
 */
export interface WriteHooks {
  /** Trigger the configured auto-sync provider (no-op when disabled). */
  triggerAutoSync(): void;
  /** Diagnostic trace (suppressed when the database is silent). */
  debug(message: string): void;
}

/**
 * Caller-supplied candidate exclusion predicate (WL-0MWMGET8N009KG33).
 *
 * A read surface may need to hide items for a reason the selection pipeline
 * does not model — the `startOn` scheduling filter (`isNotStarted`) is the
 * first such reason. The caller injects its decision instead: `true` means
 * "this read must not select the item", so the *next eligible* item is chosen
 * rather than a filtered-out one. Absent means "exclude nothing", leaving every
 * pre-existing caller unchanged.
 */
export type CandidateExclusion = (item: WorkItem) => boolean;

// ── Façade hooks used by the `wl next` selection modules ────────────────

/**
 * The private `WorklogDatabase` members the extracted selection modules may
 * call, plus the next-pipeline primitives that `critical-escalation.ts`
 * reuses. Everything here is implemented either by the façade (thin
 * delegates) or by the next-pipeline module the façade wires in — no
 * extracted module imports the façade, so the graph stays acyclic.
 */
export interface SelectionHooks {
  /** Diagnostic trace (suppressed when the database is silent). */
  debug(message: string): void;
  /** Direct children that are neither completed nor deleted. */
  getNonClosedChildren(parentId: string, edgeCache?: EdgeCache): WorkItem[];
  /** Items this item depends on whose dependency is still active. */
  getActiveDependencyBlockers(itemId: string, edgeCache?: EdgeCache): WorkItem[];
  /** True when any ancestor of `item` is in progress. */
  isInProgressSubtree(item: WorkItem, allItems: WorkItem[]): boolean;
  /** True when a dependency target is not closed/done and therefore blocks. */
  isDependencyActive(target: WorkItem | null): boolean;
  /**
   * True when `itemId` exists in this store. Used to keep a resolved foreign
   * dependency target out of `wl next` blocker surfacing: a foreign item is
   * not a local work item and must never be promoted as a result.
   */
  isLocalWorkItem(id: string): boolean;
  /** Every descendant (children, grandchildren, …) of `parentId`. */
  getDescendants(parentId: string): WorkItem[];
  /** Order items by the hierarchy sort-index (createdAt/id fallback). */
  orderBySortIndex(items: WorkItem[], sortOrderCache?: WorkItem[]): WorkItem[];
  /** Select the best candidate by sort-index / effective priority / age. */
  selectBySortIndex(
    items: WorkItem[],
    effectivePriorityCache?: Map<string, { value: number; reason: string; inheritedFrom?: string }>,
    sortOrderCache?: WorkItem[],
    edgeCache?: EdgeCache,
    allItems?: WorkItem[],
  ): WorkItem | null;
  /**
   * Assignee/search candidate filter — the `next-pipeline.ts` implementation,
   * exposed via the façade so `critical-escalation.ts` can apply the final
   * blocker-selection filters without importing `next-pipeline.ts` (whose
   * pipeline module calls this stage; an import back would cycle the graph).
   */
  applyFilters(items: WorkItem[], assignee?: string, searchTerm?: string): WorkItem[];
  /**
   * Resolve a would-be-surfaced blocker to a root-level item (strict
   * root-only, WL-0MS964SIA0057ABR) — same next-pipeline module, same
   * cycle-avoidance rationale as {@link applyFilters}.
   */
  resolveBlockerToRoot(
    blocker: WorkItem,
    allItems: WorkItem[],
    assignee?: string,
    searchTerm?: string,
    excluded?: Set<string>,
  ): WorkItem | null;
  /**
   * Best blocking pair by sort-index — same next-pipeline module, same
   * cycle-avoidance rationale as {@link applyFilters}.
   */
  selectHighestPriorityBlocking(
    pairs: { blocking: WorkItem; critical: WorkItem }[],
    sortOrderCache?: WorkItem[],
  ): { blocking: WorkItem; critical: WorkItem } | null;
}

// ── Edge cache type (shared across helpers) ───────────────────────────

/**
 * Pre-loaded cache of dependency edges and work items to eliminate N+1 queries
 * during the `wl next` selection pipeline.
 */
export interface EdgeCache {
  /** inbound dependency edges: toId → edges[] (items that depend on this item) */
  inbound: Map<string, DependencyEdge[]>;
  /** outbound dependency edges: fromId → edges[] (items this item depends on) */
  outbound: Map<string, DependencyEdge[]>;
  /** All work items indexed by id for O(1) lookup */
  itemsById: Map<string, WorkItem>;
  /**
   * Children of each parentId (including non-closed children).
   * Built once from loaded items to avoid per-item SQL queries.
   */
  childrenByParent: Map<string, WorkItem[]>;
}

// ── Helper functions ──────────────────────────────────────────────────

/**
 * Return the later of two ISO-8601 timestamps (undefined/null-safe).
 *
 * Used to preserve comment activity stamps when a peer snapshot carries an
 * older `activityAt` than the local database (comment-only writes do not move
 * `updatedAt`, so sync cannot rely on it to carry activity —
 * WL-0MUBVH6JM0093KVM).
 */
export function laterTimestamp(
  a?: string | null,
  b?: string | null,
): string | undefined {
  if (!a) return b ?? undefined;
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * Build a map of parentId → direct children from a list of work items.
 */
export function buildChildrenByParent(
  items: WorkItem[],
): Map<string, WorkItem[]> {
  const map = new Map<string, WorkItem[]>();
  for (const item of items) {
    if (item.parentId) {
      let list = map.get(item.parentId);
      if (!list) {
        list = [];
        map.set(item.parentId, list);
      }
      list.push(item);
    }
  }
  return map;
}

/**
 * Normalize a title into a canonical dedup-comparison key: case-folded with
 * ALL whitespace removed (tabs/newlines collapse away too). `"Same Title"`,
 * `"same  title"` and `" same\ttitle "` all normalize to `"sametitle"` so
 * retried create commands with cosmetic title differences still match
 * (WL-0MSTNG2QF0049B97). The SQL side of `getRecentDuplicate` applies the
 * same transformation to stored titles.
 */
export function normalizeTitleForMatch(title: string): string {
  return title.replace(/\s+/g, '').toLowerCase();
}

// ── Unique ID constants & generators ──────────────────────────────────

const UNIQUE_TIME_LENGTH = 9;
const UNIQUE_SEQUENCE_LENGTH = 2;
const UNIQUE_RANDOM_BYTES = 3;
const UNIQUE_RANDOM_LENGTH = 5;
export const UNIQUE_ID_LENGTH = UNIQUE_TIME_LENGTH + UNIQUE_SEQUENCE_LENGTH + UNIQUE_RANDOM_LENGTH;
const MAX_ID_GENERATION_ATTEMPTS = 10;

/**
 * Generate a globally unique, human-readable identifier component.
 * Uses a sequence counter to ensure deterministic ordering when multiple
 * IDs are generated within the same millisecond.
 *
 * @param ctx — the shared context holding mutable sequence state.
 * @returns the unique component (not prefixed).
 */
export function generateUniqueId(ctx: WorklogDatabaseContext): string {
  const now = Date.now();
  if (now !== ctx._lastIdTime) {
    ctx._lastIdTime = now;
    ctx._idSequence = 0;
  } else {
    ctx._idSequence++;
  }
  const timeRaw = now.toString(36).toUpperCase();
  if (timeRaw.length > UNIQUE_TIME_LENGTH) {
    throw new Error('Timestamp overflow while generating unique ID');
  }
  const timePart = timeRaw.padStart(UNIQUE_TIME_LENGTH, '0');
  const randomBytesValue = randomBytes(UNIQUE_RANDOM_BYTES);
  const randomNumber = randomBytesValue.readUIntBE(0, UNIQUE_RANDOM_BYTES);
  const randomPart = randomNumber.toString(36).toUpperCase().padStart(UNIQUE_RANDOM_LENGTH, '0');
  const sequencePart = ctx._idSequence.toString(36).toUpperCase().padStart(UNIQUE_SEQUENCE_LENGTH, '0');
  const id = `${timePart}${sequencePart}${randomPart}`;
  if (id.length !== UNIQUE_ID_LENGTH) {
    throw new Error('Generated unique ID has unexpected length');
  }
  return id;
}

/**
 * Generate a unique work item ID (with prefix + collision check).
 *
 * @param ctx — the shared context.
 * @returns a unique ID like `'WI-XXXXX'`.
 */
export function generateId(ctx: WorklogDatabaseContext): string {
  for (let attempt = 0; attempt < MAX_ID_GENERATION_ATTEMPTS; attempt += 1) {
    const id = `${ctx.prefix}-${generateUniqueId(ctx)}`;
    if (!ctx.store.getWorkItem(id)) {
      return id;
    }
  }
  throw new Error('Unable to generate a unique work item ID');
}

/**
 * Generate a unique comment ID (with prefix + collision check).
 *
 * @param ctx — the shared context.
 * @returns a unique ID like `'WI-CXXXXX'`.
 */
export function generateCommentId(ctx: WorklogDatabaseContext): string {
  for (let attempt = 0; attempt < MAX_ID_GENERATION_ATTEMPTS; attempt += 1) {
    const id = `${ctx.prefix}-C${generateUniqueId(ctx)}`;
    if (!ctx.store.getComment(id)) {
      return id;
    }
  }
  throw new Error('Unable to generate a unique comment ID');
}

/**
 * Generate a unique acceptance-criterion ID (with prefix + collision check).
 *
 * The `-A` namespace keeps criteria distinct from work items (`<prefix>-<unique>`)
 * and comments (`<prefix>-C<unique>`), so an AC id can never be mistaken for
 * either (WL-0MWXJGXSM009QA25).
 *
 * @param ctx — the shared context.
 * @returns a unique ID like `'WI-AXXXXX'`.
 */
export function generateAcceptanceCriterionId(ctx: WorklogDatabaseContext): string {
  for (let attempt = 0; attempt < MAX_ID_GENERATION_ATTEMPTS; attempt += 1) {
    const id = `${ctx.prefix}-A${generateUniqueId(ctx)}`;
    if (!ctx.store.getAcceptanceCriterion(id)) {
      return id;
    }
  }
  throw new Error('Unable to generate a unique acceptance criterion ID');
}

// ── Prefix accessors (for helpers that need prefix manipulation) ──────

/** Get the prefix from context. */
export function getPrefix(ctx: WorklogDatabaseContext): string {
  return ctx.prefix;
}

/** Set the prefix on context. */
export function setPrefix(ctx: WorklogDatabaseContext, prefix: string): void {
  ctx.prefix = prefix;
}

// ── Edge cache builder ────────────────────────────────────────────────

/**
 * Build an EdgeCache from all dependency edges and work items.
 * Eliminates N+1 query patterns by loading all edges and items once
 * into in-memory Maps for O(1) lookups during computeScore() and
 * filterCandidates().
 *
 * @param ctx — the shared context.
 * @param items — Optional pre-loaded work items to avoid double-loading.
 * @returns the assembled EdgeCache.
 */
export function buildEdgeCache(
  ctx: WorklogDatabaseContext,
  items?: WorkItem[],
): EdgeCache {
  const allEdges = ctx.store.getAllDependencyEdges();
  const allItems = items ?? ctx.store.getAllWorkItems();

  const inbound = new Map<string, DependencyEdge[]>();
  const outbound = new Map<string, DependencyEdge[]>();
  const itemsById = new Map<string, WorkItem>();

  for (const edge of allEdges) {
    // outbound: fromId -> edges (items that depend on others)
    let fromList = outbound.get(edge.fromId);
    if (!fromList) {
      fromList = [];
      outbound.set(edge.fromId, fromList);
    }
    fromList.push(edge);

    // inbound: toId -> edges (items that are depended upon)
    let toList = inbound.get(edge.toId);
    if (!toList) {
      toList = [];
      inbound.set(edge.toId, toList);
    }
    toList.push(edge);
  }

  for (const item of allItems) {
    itemsById.set(item.id, item);
  }

  // Build childrenByParent map once to avoid per-item SQL queries
  const childrenByParent = buildChildrenByParent(allItems);

  return { inbound, outbound, itemsById, childrenByParent };
}

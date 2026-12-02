# @worklog/shared

Shared data access layer for the Worklog ecosystem. Provides the canonical
`WorklogDatabase` class and type definitions used by both the `wl` CLI and
the TUI extension.

## Package Structure

```
packages/shared/
  src/
    database.ts         ← WorklogDatabase façade (canonical data access)
    database/           ← one module per concern; the façade delegates
      context.ts           shared types, context, id/prefix helpers, EdgeCache
      work-items.ts        item CRUD + no-op-change detection
      hierarchy.ts         children/descendants/depth queries
      priority.ts          risk/effort ordinals, effective priority
      next-pipeline.ts     `wl next` selection pipeline
      critical-escalation.ts critical-escalation stage of `wl next`
      sort.ts              score/sort-index assignment
      audit.ts             audit result CRUD + freshness classification
      dependencies.ts      dependency edges + blocked/open reconciliation
      comments.ts          comment CRUD + activity timestamps
      acceptance-criteria.ts AC CRUD, ordering, search and bulk sync persist
      search.ts            FTS5 + semantic search
      sync.ts              Git/JSONL sync, watermarks, dirty counts, auto-sync
      import-export.ts     whole-store import/export (clear/getAll/import/upsert)
      decomposition-guard.test.ts structural split invariants (size/acyclic/API)
    persistent-store.ts ← SqlitePersistentStore (SQLite backend)
    types.ts            ← Shared type definitions
    status-stage-rules.ts ← Status/stage normalization rules
  dist/                 ← Compiled output
```

`database.ts` is a thin façade: every public member below the constructor is a
delegating member with its original signature, and each concern's
single-responsibility boundary is documented in its module header
(WL-0MVGKGHNR0019OLT decomposition; closeout WL-0MVOBP8MC0093Y7T).

## Caching (Phase 5)

The `SqlitePersistentStore` includes an in-memory query cache to improve
read performance. The cache automatically invalidates on write operations.

### How it works

- **Read caching**: `getWorkItem()`, `getAllWorkItems()`, `getAllComments()`,
  `getCommentsForWorkItem()`, `countWorkItems()`, `getAllDependencyEdges()`,
  `getDependencyEdgesFrom()`, and `getDependencyEdgesTo()` all cache their
  results with a configurable TTL.
- **Cache invalidation**: Write operations (`saveWorkItem()`, `saveComment()`,
  `deleteWorkItem()`, `deleteComment()`, `saveDependencyEdge()`,
  `deleteDependencyEdge()`, `importData()`) invalidate the affected cache
  entries automatically.
- **LRU eviction**: When the cache exceeds `maxEntries` (default: 500), the
  oldest entry is evicted.

### Configuration

Pass `cacheOptions` when constructing `SqlitePersistentStore`:

```typescript
const store = new SqlitePersistentStore(dbPath, verbose, services, {
  enabled: true,        // Enable/disable caching (default: true)
  ttlMs: 5000,          // TTL in milliseconds (default: 5000)
  maxEntries: 500,      // Max cache entries before LRU eviction (default: 500)
});
```

Environment variables:
- `WL_CACHE_ENABLED` - Set to `0` to disable caching globally
- `WL_CACHE_TTL_MS` - Override the default TTL (milliseconds)

### Performance

Benchmark results (100 work items, 500 iterations):

| Operation               | Cached  | Uncached | Speedup |
|-------------------------|---------|----------|---------|
| `getWorkItem()`         | 7.9ms   | 26.2ms   | 3.3x    |
| `getAllWorkItems()`     | 0.3ms   | 49.6ms   | 168x    |
| `getCommentsForWorkItem()` | 4.2ms | 15.6ms   | 3.7x    |
| `getAllDependencyEdges()` | 0.1ms | 5.9ms    | 46.4x   |

Run the benchmark yourself:

```bash
npm run build:shared
npx tsx scripts/benchmark-caching.ts
```

## Usage (CLI)

The CLI imports the shared module through a thin re-export wrapper:

```typescript
import { WorklogDatabase } from '@worklog/shared';

const db = new WorklogDatabase('WL', './path/to/worklog.db', './path/to/data.jsonl');
```

## Usage (TUI Extension)

The TUI extension also uses the shared module directly (no CLI execFile):

```typescript
import { WorklogDatabase } from '@worklog/shared';

const db = new WorklogDatabase('WL', './path/to/worklog.db');
const items = db.getAll();
```

## Lifecycle

Always call `close()` when done to release the SQLite file handle:

```typescript
db.close();
```

The TUI extension's `closeWorklogDb()` function (in `wl-integration.ts`)
wraps this with cache cleanup.

## updatedAt preservation (no-op guards)

`updatedAt` is only bumped when a tracked field has **semantically** changed:

- `import()` (full-set replace, used by `wl sync`) and `upsertItems()`
  preserve the existing `updatedAt` when an incoming item is unchanged.
- `update()` returns early without writing (and without re-timestamping)
  when the update is a no-op.

Both paths share a single comparator, `compareTrackedFields()`, which is
**whitespace-insensitive for `title` and `description`**: leading/trailing
whitespace, trailing newlines and blank-line runs are stripped before
comparison, so whitespace-only differences (e.g. a second worklog store that
strips trailing newlines from descriptions) do NOT count as semantic changes
and never re-timestamp items (WL-0MSORD6HC005QVZX). The incoming normalized
content is still persisted — only `updatedAt` is preserved. All other fields
(tags, status, priority, …) use strict comparison; genuine content changes
still bump `updatedAt`.

### Review-state updates do not bump `updatedAt` (WL-0MSN6ZCTN0027U2R)

In `update()`, an assignee hold (applying or clearing the producer-hold
assignee) is treated as **metadata**, not content: the write is persisted but
does **not** bump `updatedAt`. Content fields (title, description, status,
stage, priority, sortIndex, parentId, tags, assignee, issueType, risk,
effort) still bump the timestamp exactly as before, and a combined
content+hold update bumps too.

Rationale: the hold is a review-state signal, not item content. Bumping
`updatedAt` on a flag flip made previously valid audits look stale to herdr's
`isAuditFresh` predicate, degrading the TUI icon and re-dispatching
redundant `/skill:audit` runs for unchanged content.

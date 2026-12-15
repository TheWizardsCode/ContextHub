# Incremental Sync Design — Delta Export/Push of Changed Work Items

**Work item:** WL-0MSAKUBKW006FN8Q — Incremental sync: only export/push changed work items instead of full JSONL

**Status:** Design (approved before implementation)

---

## 1. Goal

Make `wl sync` incremental: instead of re-exporting and re-pushing the full JSONL
(11.6 MB, 2133 items, 7494 comments) on every sync, only the records that changed
since the last sync are exported into the JSONL and pushed to the shared
`refs/worklog/data` ref. This eliminates the full-rewrite-per-sync cost that makes
syncs take 5–19 s and periodically trips client timeouts (WL-0MSAKM838006RZNR).

The main wins target the **local** costs (per the constraint note in the intake):
- the full export write (11.6 MB to disk),
- the temp-worktree file copy,
- `git add` hashing/compressing of 11.6 MB,
- the pull-side `git show` + parse of 11.6 MB.

Git already delta-compresses the *network* payload, so the design focuses on local
work proportional to the number of changed records, not the dataset size.

## 2. Approach

Approach **option 1** (dirty tracking + delta export) with a full-snapshot
fallback. This was chosen during planning over option 2 (batched full rewrites,
lower value) and option 3 (sharded JSONL, added ref/file complexity).

The by-ID, field-level timestamp merge (`mergeWorkItems`, `mergeComments`,
`mergeDependencyEdges`, `mergeAuditResults` in `src/sync.ts`) remains the
**correctness backbone**. Deltas feed through the exact same merge logic.

## 3. Delta format specification

### 3.1 Record types (unchanged)

A delta file reuses the existing flat record format from `src/jsonl.ts`:

```
{"type":"workitem","data":{...}}
{"type":"comment","data":{...}}
{"type":"audit_result","data":{...}}
```

Each record already carries `{ type, data }` and is `JSON.stringify`'d with
stable key sorting. Dependency edges are *derived* from `item.dependencies`
(flattened on export, normalized back on import), so they need no separate
record type. **A delta file is therefore a valid subset of the current format.**

### 3.2 Version/header metadata

To let readers distinguish a **delta** from a **full snapshot** (and to gate
backward compatibility), the first line of every JSONL written by the sync path
carries a header record:

```
{"__worklog_sync__":{"version":1,"kind":"delta"}}
...delta records...
```

or

```
{"__worklog_sync__":{"version":1,"kind":"full"}}
...full records...
```

**Design decision:** a header line, not a record-count heuristic. A heuristic
(fewer than N records = delta) is fragile because a legitimately tiny full
snapshot could be misclassified. The header is explicit and additive.

### 3.3 Why a delta is self-describing and mergeable

Because deltas are a subset of the full format:

- **Merge semantics are preserved exactly.** `importFromJsonlContent` parses
  delta records into `items`/`comments`/`dependencyEdges`/`auditResults`, which
  are then fed to the existing by-ID merge functions. There is no divergent
  resolution path.
- **Backward compatibility.** An old `wl` client (or Herdr / Pi TUI) reading a
  delta sees *fewer* records than the full set. That is a *partial* view, not a
  *corrupt* one. Mitigation below (§6.1) ensures every reader obtains a full
  snapshot.

## 4. Dirty tracking (per-type export timestamps)

### 4.1 Mechanism: `updatedAt` threshold, persisted in SQLite, not write interception

Per the intake risk mitigation ("track at the export boundary using `updatedAt`
thresholds rather than write interception"), dirty tracking is based on a
**per-type export watermark** recorded after each successful export/push:

- a `last_export_timestamps` DB table (one row per record type, ISO-8601
  watermark), backed by the `SqlitePersistentStore`:
  - `workitems`
  - `comments`
  - `edges`
  - `audit_results`
- The table is created for new databases in `initializeSchema` and for existing
databases by the `20260821-add-last-export-timestamps` migration
(`src/migrations/index.ts`).
- On the next sync, a record is **dirty** if `updatedAt > watermark[type]`.

**Why this is robust:** because it is computed at the export boundary against the
data's own `updatedAt` timestamps, it cannot miss changes written by any path
(ORM writes, direct DB writes, imports, migrations) that bump `updatedAt`.
The same threshold mechanism naturally covers comments (keyed by `createdAt`
as the effective update time), dependency edges (by `createdAt`) and audit
results (by `auditedAt`).

**No-baseline rule:** when the table has no watermark (first sync), every
record is dirty → full export. The watermark is advanced only after a
successful export/push, under a short mutation-lock window inside the
publishing lock, so a concurrent sync can never advance the baseline past
data that was never published.

**API surface** (`WorklogDatabase`): `getLastExportTimestamps()`, `markLastExportTimestamps(ts)`, and `exportForSync({ since })` which filters each record type by its watermark.

### 4.2 Per-type coverage

| Type | Dirty predicate |
|------|-----------------|
| `workitem` | `item.updatedAt > watermark.workitems` |
| `comment` | `comment.createdAt > watermark.comments` (comments are immutable after creation) |
| `edge` | `edge.createdAt > watermark.edges` |
| `audit_result` | `audit.auditedAt > watermark.audit_results` |

> **activityAt is not a workitem dirty key (WL-0MUBVH6JM0093KVM).** Comment
> activity bumps `workitems.activityAt` only, deliberately leaving `updatedAt`
> (and therefore the workitem dirty predicate) untouched. Comment activity still
> reaches peers through the separate `comment` record, which has its own
> watermark.

> **Design note:** comments are treated as immutable-by-`id` (the merge
> dedupes by `id`), so `createdAt` is the correct dirty key — a comment that
> hasn't changed since the last export should not be re-emitted. If a future
> change allows editing comments, the predicate would switch to `updatedAt`.

### 4.3 Audit merge semantics (SA-0MUJNFF3K009BF03)

Audit results are merged **last-write-wins by `auditedAt`** (`mergeAuditResults`
in `src/sync.ts`): the newest audit for a work item wins, whichever side it
came from, and an exact timestamp tie keeps the local copy. Audits with a
missing/unparseable timestamp fall back to local precedence.

This is deliberately different from the local-precedence rule used before:
local precedence made the merge order-dependent and let a stale side shadow a
newer audit indefinitely. Last-write-wins makes sync monotonic in audit time —
it can converge in either direction, but it can never downgrade a newer audit
to an older one.

As a second line of defence, the **bulk** audit persist
(`SqlitePersistentStore.saveAuditResults`, used by every sync import path —
pull merge, JSONL refresh, doctor/import bulk loads) is monotonic: an incoming
audit whose `auditedAt` is strictly older than the stored row is skipped
instead of overwriting it. Only the explicit single-item write path
(`saveAuditResult`, i.e. `wl audit-set`) can replace a newer audit with an
older timestamp.

**Decision (AC2/AC3):** audit text is carried by full snapshots, and by deltas
when `auditedAt > watermark.audit_results`. When a remote export cannot
represent an audit (no `audit_result` record, or an older one), the two guards
above leave the newer local audit untouched — a sync never clears or reverts
audit text it cannot represent.

### 4.4 Deletion propagation (soft deletes)

Deletions are **soft** (`status: 'deleted'`), so a deleted item is a record
whose `updatedAt` was bumped. It is therefore captured by the same dirty
predicate and emitted in the delta with `status:'deleted'`. No hard-delete
tombstone format is needed. On the remote side, the merge sees the
`deleted` item and converges. **(AC4)**

## 5. Export/push orchestration (sync path)

### 5.1 Decide full vs. delta

During `performSync` (after the pull/merge and DB import), decide:

```
needsFull =
  !lastExportTime                              // first sync / no baseline
  OR lastSyncWasDelta && deltaReplayBroken     // chain mismatch (§6.2)
  OR fullSnapshotDue                           // cadence policy (§5.3)
  OR nothing on remote base                    // no full snapshot exists remote
```

Otherwise → **delta export**.

### 5.2 Delta export

`exportForSync()` gains a `{ mode: 'full' | 'delta', since: lastExportTime }`
option. In delta mode:

1. Query only dirty records: `getAllWorkItems({ since })`,
   `getAllComments({ since })`, `getAllAuditResults({ since })`.
2. Build the JSONL **with the delta header** — a small, proportional payload.
3. Write it to `this.jsonlPath` (same path as today; ephemeral pattern
   unchanged).
4. Return the path.

Push proceeds exactly as today via `gitPushDataFileToBranch` — the only change
is that the file content is the delta. **The temp-worktree copy and `git add`
now touch a small file instead of 11.6 MB.**

### 5.3 Full-snapshot cadence policy

**Default:** after every **10 delta syncs**, OR when the accumulated delta
exceeds **1 MB** (advisory threshold), force a full snapshot. Both are
configurable (`sync.fullSnapshotEveryN`, `sync.deltaSizeThreshold`).

Rationale (per plan): preempting that the remote retains a recent full
snapshot bounds any delta-replay cost, and a conservative threshold keeps the
rare slow syncs infrequent. A counter + accumulated-delta-size is persisted in
the `last_export_timestamps` table (as additional metadata rows) or a
companion metadata key.

### 5.4 Zero-change fast path

If **no** record is dirty AND a full snapshot is not due, skip export+push
entirely (write an empty delta is avoided). This preserves/narrows the existing
`last-sync-time` optimization.

### 5.5 Divergence repair — which tips may be compared

A full-snapshot repair exists for the case where the remote is *missing* local
records (the watermarks assume they were published when they were not —
WL-0MTGGGP2000642JS). It forces `needsFull = true` when the local store holds
more records than the remote tip. That comparison is **full-tip only**:

- **Full or legacy headerless tip** → compare item/comment counts against the
  local store, and only when the corresponding dirty count is zero (a pending
  delta push legitimately makes the local store the larger side).
- **Delta tip** → counts describe only the change set, never the remote store,
  so they are not compared. After a delta push the watermarks have already
  advanced (`dirty.comments === 0`) while the tip carries no comments at all —
  comparing would report divergence on *every* cycle and force a full snapshot
  each time (a full/delta storm that starved the mutation lock;
  WL-0MXF5GLUX000E8HY). Instead the tip is judged by **lineage**: one bounded
  `git merge-base --is-ancestor <last-synced-ref> <remote-tip>`. A tip that no
  longer descends from the ref we last synced means the remote chain was
  rewritten (force push / foreign full snapshot) and only a full snapshot
  recovers the local records. A missing or unresolvable `last-synced-ref` fails
  **open** — no judgement, no forced full snapshot.

Replaying the delta chain to reconstruct a comparison baseline was rejected:
it parses the anchor full snapshot (33k records) on every delta sync.

### 5.6 Fail-closed shrink guard

§5.5 repairs a remote that is **missing** local records. The reverse failure is
just as destructive: a full snapshot rebuilt from a partial or near-empty local
store pushing fewer records over a **populated** remote, shrinking it by an
order of magnitude (the incident where the remote kept reverting to eight items).
A count comparison cannot repair that — the missing records are simply not in
this store — so the push fails closed instead.

Before the pull result is persisted, the sync compares the record counts the
full snapshot **would** carry (the merged set) with the remote tip's raw counts
(items and comments, before the cross-project prefix filter). The comparison is
**per record type** — an aggregate total would let a snapshot that lost every
item slip through whenever its comment count happened to lift the sum above the
ratio, wiping the populated type all the same:

- Only a **full or legacy headerless** tip is comparable; a delta tip carries
  just the change set, and only a full snapshot can shrink the remote.
- A record type must hold at least **100 records** on the remote — smaller
  counts are treated as unpopulated and are never guarded.
- The snapshot is refused when it would carry, **for any populated record
  type**, less than one tenth of that type on the remote; the error names each
  offending type's counts. The refusal happens before any local write, so local
  state is untouched and the remote tip is unchanged.
- `wl sync --accept-shrink` is the explicit, audit-logged override for a
deliberate mass-delete or re-anchor.

## 6. Pull/merge path & fallback

### 6.1 Read path

`getRemoteDataFileContentWithRef` streams the remote JSONL (unchanged). The
pull side inspects the first line:

- header `kind:"full"` → parse normally, merge (current behavior).
- header `kind:"delta"` → parse the delta records and merge them **onto the
  local base** using the existing by-ID merge. Deltas only ever *add/update*
  records relative to what the local store already has, so merging a delta into
  local state is safe.
- no header (legacy full file) → parse normally as a full snapshot.

### 6.2 Full-snapshot fallback triggers

The pull side requests a full snapshot (sets `needsFull = true` on the next
push, or performs a full pull then full push) when any of:

1. **Missing base** — the local store has no baseline for the remote's delta
   chain (e.g., a brand-new clone that fetched only deltas).
2. **Chain mismatch / corruption** — the remote stream or delta header is
   unreadable, or `git show` fails, or the merge throws.
3. **First sync** in a fresh checkout — no local data to resolve against.
4. **Author-identity gate failure** or any other safety gate that indicates the
   local state cannot trust the remote delta chain.

On fallback the sync reverts to the **full export/merge path with no data
loss** — identical to today's behavior. **(AC5)**

> Because the fallback does not delete anything locally and always rebuilds a
> full snapshot from the (complete) SQLite store, there is no data loss in any
> fallback path.

### 6.3 Delta replay budget bound

The full-snapshot cadence (§5.3) guarantees the remote always has a recent full
snapshot, so the maximum delta replay a fresh reader must apply is bounded by
the records changed since the last full snapshot — not unbounded history.

## 7. Backward compatibility strategy

1. **Delta = valid JSONL subset.** Old clients reading a delta see partial data
   (not corruption). To avoid serving stale partial data, see #2.
2. **Automatic full-snapshot fallback.** The first sync after the incremental
   path is enabled forces a full snapshot (§5.1 `nothing on remote base`), so
   the remote ref always carries a full snapshot before/at the first delta.
   Any reader that cannot interpret a delta triggers a full pull.
3. **Header is additive.** The `__worklog_sync__` header is a single extra line
   the old parser *skips* (it would be treated as a record with neither
   `type` nor `data` and, per `importFromJsonlContent`, falls into the
   "old format, assume workitem" warn path). **Mitigation:** to avoid a stray
   warn log on old clients, the header record includes no `data` wrapper and
   the old parser treats `type === undefined && !parsed.data` as legacy; it
   would `console.warn` and attempt to parse a workitem. We therefore keep the
   header **outside** the old parser's recognized shapes by making the old
   warn path harmless: since `stripWorklogMarkers(parsed.description)` with no
   `description` is a no-op and the header has no required fields, the only
   observable effect on an old client is a single warning line and a spurious
   empty item. **To fully avoid this**, the header is emitted as a comment
   (`#`) line rather than a JSON record when running on a format that must be
   backward-readable by the legacy parser:

   ```
   #worklog-sync version=1 kind=delta
   ```

   The new parser recognizes `#worklog-sync ...` as the header; the old parser
   already ignores `#`-prefixed lines in its `importFromJsonlContent`? **It does
   NOT today** — plain `#` lines are treated as a JSON-parse error.

   **Final decision:** the header is an inline JSON object
   `{"__worklog_sync__":{"version":1,"kind":"full"|"delta"}}` and we **patch the
   legacy parser** (`importFromJsonlContent`) to detect and skip the
   `__worklog_sync__` header line explicitly (defensive, forward-compatible
   with the old format). Old *deployed* binaries still warn on it but never
   crash (it's a parseable JSON object with `type` undefined). The stored-data
   contract remains: **every reader that can't handle deltas falls back to a
   full pull**, guaranteed by the full-snapshot-before-first-delta rule.

## 8. File changes

| File | Change |
|------|--------|
| `packages/shared/src/persistent-store.ts` | `last_export_timestamps` table in `initializeSchema`; `LastExportTimestamps` type; `getLastExportTimestamps()` / `setLastExportTimestamps()` store accessors |
| `packages/shared/src/database/sync.ts` | `exportForSync()` accepts `{mode, since}`; dirty query filtering per record type; `getLastExportTimestamps()` / `markLastExportTimestamps()`; watermark advance after full export (the `database.ts` façade keeps thin delegates with the same names) |
| `src/migrations/index.ts` | `20260821-add-last-export-timestamps` migration for existing DBs |
| `src/jsonl.ts` | header emission/parsing; a delta writer (`buildJsonlContent` with `since`) |
| `src/sync.ts` | pull side detects header kind; `exportForSync` call sites; full-snapshot fallback decision |
| `src/commands/sync.ts` | orchestration: decide full vs delta, cadence policy, zero-change skip |
| `tests/` | dirty-tracking, delta export/merge, deletion propagation, convergence (interleaved full+delta), fallback tests |
| `docs/ARCHITECTURE.md` | update "Future Considerations" §1 to reflect implemented design; see also the Shared data layer module map below |

## 9. Concurrency & existing protections

The incremental path runs entirely inside the existing sync flow, so it
inherits unchanged:
- the store's two-lock model (`src/mutation-lock.ts`; contract detail in that
  module header). `wl sync` does **not** serialise its whole run behind a
  single lock:
  - the **publishing lock** (`<store>.jsonl.publish.lock`,
    `withStorePublishLock`) is held for the network phases — fetch/pull →
    export → push — and by the other JSONL-transport writers, `wl export`,
    `wl github push` and `wl doctor foreign-items --push` (their
    watermark/delete write-back runs under a nested mutation lock);
  - the **mutation lock** (`<store>.jsonl.lock`, `withStoreMutationLock`) is
    taken only for the short local windows — the snapshot → merge → persist
    window (which re-reads its inputs after the fetch, so a mutation that
    landed during the network phase is merged, not clobbered: no lost
    update) and the post-push watermark write-back. Those write
    windows are always entered with the publishing lock held — the permitted
    **publishing before mutation, never the reverse** order. The mutation
    lock is still acquired by **every** DB-writing command around its
    read-modify-write. Those commands
    are: `wl update`; `wl comment add`, `wl comment update`,
    `wl comment delete`; `wl audit-set`; `wl close`; `wl delete` (its
    auto-sync runs after the mutation window closes); `wl dep add` and
    `wl dep rm`; `wl create`; `wl reviewed`; `wl interview` (per persisted
    answer/flag update); `wl audit-waive` and `wl audit-unwaive`;
    `wl re-sort`; the writing `wl doctor` subcommands (`stage-sync`,
    `prune`, `foreign-items --apply`, `dangling-parents`, `priority`,
    `file-paths`, `migrate`, the main `--fix` path, and `upgrade`
    migrations); `wl github import`; and the whole-store commands `wl import`
    (it destroys and replaces the DB, so it must not run inside a sync's
    persist window), `wl init` and `wl migrate`; see
    `tests/cli/sync-vs-mutation.test.ts`.
- the single-flight guard and `--if-idle` / `skipIfLocked` skip semantics
  (WL-0MSAB7ZUC004SK7E) — the guard follows the **publishing** lock (a
  concurrent sync publishing to this store), never the mutation lock an
  ordinary command holds; `wl unlock` inspects and removes both lock files,
- the ephemeral JSONL pattern (SQLite → JSONL → push → delete).

The `last_export_timestamps` table is written only after a **successful** push,
under a short mutation-lock window inside the publishing lock (the permitted
publishing → mutation order), so concurrent syncs cannot advance the baseline
past data that was never published. **(AC: no regression to concurrency
protections)**

## 10. Performance expectations

- Small change sets (≤ 5 items/comments) export and push a delta proportional
  in size to those records (kilobytes, not 11.6 MB).
- Typical incremental sync target: **≤ 3 s** on the current dataset (2133 items
  / 7494 comments). Baseline today: full sync ~5.8 s local, 5–19 s with network.
- The `git add`/temp-copy/`git show`+parse costs scale with delta size, not
  dataset size.

## 11. Acceptance-criteria mapping

| AC | Design coverage |
|----|-----------------|
| AC1 no full rewrite on small changes | §5.2 delta export, proportional payload |
| AC2 ≤3 s typical incremental sync | §10 performance expectations |
| AC3 correctness/convergence | §3 merge backbone, §8 convergence tests |
| AC4 deletion propagation | §4.4 soft-delete dirty capture |
| AC5 full-snapshot fallback | §6.2 fallback triggers, §7 no data loss |
| AC6 backward compatibility | §7 header scheme + full-pull fallback |
| AC7 tests + suite passes | §8 tests, follow-up tasks 8 |
| AC8 documentation | §8 ARCHITECTURE update, follow-up task 9 |

## 12. Open items decomposed into child tasks

The design resolves the format/cadence questions but the implementation is
executed by the planned child tasks (dirty tracking, delta export, push path,
pull/merge path, fallback, deletion propagation, integration tests,
documentation).

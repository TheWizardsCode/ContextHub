## Global agent guidance

Read the global agent instructions at `~/.pi/agent/AGENTS.md` — they define the core principles, the Worklog (wl) work-item workflow, and the coding disciplines that apply to every project. That file is installed from this repository's `AGENTS_GLOBAL.md` by `scripts/install_pi.sh`, which symlinks it into place.

## Project-specific guidance

### Claim pattern & scheduling hold (WL-0MV82CHGQ000HAZZ)

The assignee field doubles as the scheduling hold. Implement/plan/intake tiers
claim with a status flip (`wl update <id> --status in_progress --assignee
<agent>`); the herdr **audit tier** claims **status-neutrally** — assignee CAS
only (`--assignee <agent> --if-status completed --if-stage in_review
--if-assignee ""`), so it stays `completed`/`in_review`. Only a non-empty
assignee other than a member of the dispatcher claim family is a hold. The
dispatcher claims each auto-dispatched item with the skill it started —
`Audit (D)`, `Implement (D)`, `Plan (D)`, `Intake (D)`, `Risk-effort (D)`
(`(D)` records *who set the claim*; a running session's own bare-name claim
replaces the marker), while the legacy `dispatcher` value is still read but no
longer written. Every member of that family is an agent claim, **released on
every terminal outcome** (`StatusLifecycle` exit, `release_session_claim`,
`signal_release`) and reaped by `reap_stale_claims` when orphaned — never a
scheduling hold, never a producer hold. The producer sentinel is
`wl update <id> --assignee Map`; `--assignee ""` releases any claim. An all-held dispatch window is surfaced **read-only** in the worklist
(header count + banner; never clears a hold, never changes dispatch —
WL-0MVR8FN1D002SCIR). See
[docs/dev/downtime-dispatcher.md](./docs/dev/downtime-dispatcher.md) and
`~/.pi/agent/AGENTS.md`.

### Selection: `wl next` is root-only, and an epic is offered only while a child is startable

`wl next` returns **root items only**: an epic is the unit of work it offers,
never one of its children, and a child under an `in-progress` ancestor is
skipped with the whole subtree. An epic's readiness is **derived from its
children** on every read: when every non-closed child is itself held (dependency
blocked, or inside an in-progress subtree) the epic is not offered, even though
its own `status` stays `open` and it owns no blocking edge. The hold is derived,
never persisted — no `blocked` status write and no reconciler — so unblocking one
child makes the very next read offer the epic again.

`--include-blocked` is the escape hatch: it offers the held epic anyway and the
JSON carries `child_readiness` (`{ id, holding_children: [{ id, status,
blockers }] }`), naming each holding child and the dependency-edge targets doing
the holding. A batch read (`wl next -n N --json`) reports every open held epic
beside the feed as `held_items`. Leaves and epics with a startable child are
unaffected. See `CLI.md` § *Hierarchy-aware selection* and
[docs/dev/downtime-dispatcher.md](./docs/dev/downtime-dispatcher.md) § *Derived
epic readiness* for the dispatcher side.

### Architecture Notes for Agents

Worklog uses **SQLite as the runtime source of truth** with an **ephemeral JSONL pattern** for Git sync:

- **SQLite** (`.worklog/worklog.db`): All runtime reads/writes happen here
- **JSONL** (`.worklog/worklog-data.jsonl`): Only exists transiently during sync operations
- **Git**: Persistent storage for collaboration

#### Important Rules for Agents

1. **Work with SQLite, not JSONL**
   - Never manually edit JSONL files
   - Use the database API for all data operations
   - JSONL is only for Git transport, not for data manipulation

2. **Migration Complete**
   - The old `autoExport` feature has been removed
   - No automatic JSONL exports after database writes
   - TUI is now responsive regardless of data size

3. **Sync Behavior**
   - `wl sync` exports SQLite → JSONL → pushes to Git → deletes local JSONL
   - JSONL only exists during the sync window (seconds)
   - Working directory should not have persistent JSONL files

4. **Legacy JSONL Files**
   - If you encounter a persistent JSONL file, it may be from an older version
   - Use `wl doctor migrate` to import it into SQLite
   - Use `wl doctor migrate --delete` to import and remove the file

For more information, see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).
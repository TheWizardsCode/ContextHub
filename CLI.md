# Worklog CLI Reference (wl / worklog / wf)

This document describes the Worklog CLI commands and includes examples. Plugin commands can be added at runtime; to see any plugins available in your environment run `wl --help` (or `worklog --help` or `wf --help`). The layout follows the grouped output produced by `wl --help` so entries match the CLI ordering.

## Global options

These options apply to any command:

- `-V, --version` — Print the CLI version.
- `--json` — Produce machine-readable JSON output instead of human text.
- `--verbose` — Enable verbose output (extra timing / debug info where supported).
- `-F, --format <format>` — Choose human display format: `full` (default), `summary`, `concise`, `normal`, `raw`, `markdown`, `text`/`plain`, or `auto`.
- `-w, --watch [seconds]` — Rerun the command every N seconds (default: 5).
- `--worklog-dir <path>` — Explicit path to the `.worklog` directory to operate on,
  bypassing automatic directory resolution. Also accepted as `--worklog-dir=<path>`.

### Store resolution precedence

Every command resolves one worklog store. The resolution order is
**flag > environment > cwd**:

1. `--worklog-dir <path>` (or `--worklog-dir=<path>`) — wins over everything.
2. `WL_WORKLOG_DIR=<path>` — the environment equivalent of the flag; a non-empty
   value names the `.worklog` directory to operate on. It is ignored when unset,
   empty or whitespace-only. This is the same variable name the Python skill
   scripts use, so one environment can point the whole toolchain at one store.
3. cwd discovery — walk up from the working directory to the repository root and
   use the nearest genuine `.worklog/`.

The override is applied **before any store is loaded**, so `ctx.dataPath`, the
`-f/--file` default and the read-cache key all describe the resolved store.
Use case: a driven agent session working inside another repository's worktree can
be pointed at its owning project's store with one variable, instead of editing
every invocation (`--worklog-dir` still wins for a one-off override).

The `wl sync` guards are unchanged by the fallback: a store resolved from a
different git repository than the process cwd is still refused
(cross-project sync blocked), and a worktree never gets a second store.


### Read cache (environment variables)

The read cache serves repeat JSON read queries (`list`/`next`/`show`/`search`/`status`); see
`CONFIG.md` for the full model and the cache-maintenance guidance. Runtime knobs:

- `WL_CACHE_DISABLED=1` — bypass the cache entirely (baseline behaviour).
- `WL_CACHE_DIR=<path>` — override the cache directory (default `$XDG_CACHE_HOME/wl` or `~/.cache/wl`).
- `WL_CACHE_TTL_MS=<n>` — cache-entry TTL safety net (default 30000).
- `WL_CACHE_DEBUG=1` — log cache hits, misses and invalidation reasons to stderr.
- `WL_STATE_MAX_FILES=<n>` — bound on per-worklog-dir state counters (default 1000).
- `WL_STATE_TTL_MS=<n>` — prune counters untouched for this long (default 604800000, 7 days).

Maintenance: `wl doctor cache` reports the state directory (file count, bytes,
stale-by-TTL, over-bound) and `wl doctor cache --prune` reclaims it;
`--max-files`/`--ttl-days` override the bound for one run. See
[`CONFIG.md`](CONFIG.md#read-cache-state-boundedness-f9--wl-0mvfrrq9w003kefl).

### Automatic re-sort (environment variables)

The automatic re-sort that follows `wl create`, `wl update`, `wl sync` (and
`wl github push`) is **bounded** so a single mutation never rewrites the whole
active backlog:

- `WL_NO_AUTO_RESORT=1` — opt out of every automatic re-sort (truthy
  `1`/`true`/`yes`/`on`). Internal callers that spawn `wl` (dispatchers,
  skills, hooks) can export this once instead of threading `--no-re-sort`
  through every command line. Explicit `wl re-sort` is never suppressed.
- `WL_AUTO_RESORT_MAX_ROWS=<n>` — maximum active backlog (non-completed,
  non-deleted items) an automatic re-sort may rewrite (default `50`; `0`
  disables every automatic rewrite). A re-sort writes at most one `sortIndex`
  per active item, so a larger backlog is skipped before the score order is
  even computed; ordering is then left to an explicit `wl re-sort` (or the
  next unbounded `wl next` re-sort).

`--no-re-sort` remains the per-invocation flag equivalent of
`WL_NO_AUTO_RESORT=1`.

### Startup architecture (fast path vs heavy graph)

Every `wl` invocation starts in a **thin fast path** (`src/cli.ts`) and only
loads the **heavy graph** (`src/cli-main.ts`: Commander, the command modules,
the plugin loader and the SQLite runtime) when it has to:

| Invocation | What loads |
|---|---|
| `wl --version` / `-V` | `src/version.ts` + the spawn recorder only — the version is printed and the process exits before anything else is imported |
| warm cache hit (`list`/`next`/`show`/`search`/`status` with `--json`) | the fast path prints the cached JSON and exits — no Commander, no command module, no DB, no plugins |
| `wl <command> …` (miss, write, help) | the fast path dynamically imports `cli-main.ts`, which registers commands through a lazy registry (`src/command-registry.ts`) |

The lazy registry loads **only the command being run**; `--help`, bare `wl`,
`wl help <cmd>` and `wl completion <shell>` register the full set because their
output enumerates commands. If a command module fails to import, the CLI logs
one warning and falls back to registering every other command, so a broken
module can never take the whole CLI down.

**Contributor rule — the static import allowlist.** `src/cli.ts` must only
statically import what every invocation needs (`src/argv-normalize.ts`,
`src/spawn-counter.ts`, `src/version.ts`). Anything optional is deferred with
`await import(…)` **and recorded in the budget**. A new module — static or
dynamic — fails `tests/cli/startup-import-budget.test.ts` until the budget is
deliberately regenerated:

```sh
npm run benchmark:wl-startup -- --target src --update-budget
npm run benchmark:wl-startup -- --target dist --update-budget   # needs `npm run build`
```

`bench/startup-import-budget.json` records the static boot graph, the fast
path's dynamic entrypoints and their runtime module union, plus the measured
`src`/`dist` baselines and regression headroom. Background and re-run
instructions: [`docs/dev/wl-startup-import-budget.md`](docs/dev/wl-startup-import-budget.md).

**Missing shared build output.** Before anything resolves
`@worklog/shared/*`, the fast path checks that the workspace build output
(`packages/shared/dist`) actually exists and, when it does not, prints one
actionable line (the missing artifact, the absolute path checked and the fix)
and exits non-zero instead of an `ERR_MODULE_NOT_FOUND` stack trace. Recovery
is always the same:

```sh
npm run build:shared
```

The check resolves through the same `node_modules/@worklog/shared` link the
runtime uses, so a linked worktree without its own `dist/` (which resolves the
main checkout's build) never trips it. Details:
[`docs/dev/wl-shared-dist-diagnostic.md`](docs/dev/wl-shared-dist-diagnostic.md).

When the tracked sources under `packages/shared/` have also been deleted from
the checkout (a wiped tree), `scripts/repair-shared-package.sh` restores every
deleted tracked file from `HEAD`, rebuilds the output and verifies the
artifact the CLI resolves in one command; it never stashes, resets or discards
modified-but-present files.

**Stale build and the global `wl` link.** `dist/` is gitignored, so a source
edit or `git pull` does not change the installed CLI until it is rebuilt, and
`wl --version` cannot reveal the gap (the version string is baked into the same
build). `wl --version` therefore warns on **stderr** when `dist/cli.js` predates
a non-generated file under `src/` — stdout stays the bare version, so `--json`
parsers are unaffected — and `WL_IGNORE_STALE_BUILD=1` silences that warning
without making the build fresh. Rebuild and relink `/usr/local/bin/wl` with one
idempotent command:

```sh
npm run install:wl     # rebuild + verify + relink + verify
npm run check:wl       # verify only (no build, no writes)
```

The one place covering the link chain, the freshness guard and troubleshooting
is [`docs/dev/wl-rebuild-and-relink.md`](docs/dev/wl-rebuild-and-relink.md);
the guard's cost and import-budget ratchet are in
[`docs/dev/wl-startup-import-budget.md`](docs/dev/wl-startup-import-budget.md#stale-build-warning-on---version-wl-0mxih5khf003qtfg).

### Spawn instrumentation and CPU-seconds per refresh cycle

When `WL_SPAWN_COUNT_FILE=<path>` is set, every `wl` process appends one line
to that file:

```
<kind>\t<iso-timestamp>\t<pid>\t<cpuMs>\t<maxRssKb>
```

- `kind` — `cache-hit` (served from the read cache), `read-work` (a read that
  did DB work), or `version` (`--version`).
- `cpuMs` — user + system CPU time from `process.resourceUsage()`.
- `maxRssKb` — that process's peak RSS.

Set `WL_SPAWN_COUNT=1` to also print the record to stderr. Legacy three-field
lines still parse (CPU/RSS reported as unknown rather than 0).

**Totalling CPU-seconds per refresh cycle (the AC2 procedure).** The bundled
harness reproduces the herdr worklist workload — 4 panes sharing one worklog,
each running the refresh query set (critical / review-queue / in-progress /
blocked subsets plus `wl next`) once per tick:

```sh
npm run benchmark:herdr-refresh:json -- --items 20 --cycle-seconds 30 --tick-seconds 5
# measure a different build (e.g. a pre-change worktree):
npx tsx bench/herdr-refresh-cycle.ts --json --cli /path/to/dist/cli.js
# no-cache baseline variant:
WL_CACHE_DISABLED=1 npm run benchmark:herdr-refresh:json -- --items 20 --cycle-seconds 30 --tick-seconds 5
```

It reports total `cpuSeconds` per cycle, `spawns` by kind, `cpuSecondsPerSpawn`,
p95 per-spawn wall time and peak RSS. Reference numbers (4 panes, 30 s cycle,
120 spawns) are recorded on the epic work item — the verdict is that per-spawn
CPU has hit the process-startup floor, so further gains must come from fewer
spawns per refresh tick.

Since the consolidated read landed (WL-0MVGYLU0S004WZUS) the harness accepts
`--query-set legacy|consolidated`, so the two workloads can be measured on the
same host and build:

```sh
# the five-query workload (byte-identical to the recorded F10 baseline)
npm run benchmark:herdr-refresh:json -- --items 20 --cycle-seconds 30 --tick-seconds 5 --query-set legacy
# the shipped one-read workload: one `wl worklist --json` per tick
npm run benchmark:herdr-refresh:json -- --items 20 --cycle-seconds 30 --tick-seconds 5 --query-set consolidated
```

Measured on one host/build (4 panes, 30 s cycle, 20 items): **5 → 1 spawn per
refresh** (120 → 24 per cycle), **75.68 → 11.89 CPU-s per cycle** (0.157×), p95
per-spawn wall time 1228 → 568 ms. See
[`docs/dev/herdr-event-driven-refresh.md`](docs/dev/herdr-event-driven-refresh.md#3-cold-refresh-cost-fetcherts)
for the full table and the comparison against the pre-F4 baseline (159.44 CPU-s)
and the F10 target (≤ 63.78 CPU-s).

### GitHub throttling (environment variables)

Worklog includes a central client-side throttler to coordinate outgoing GitHub API
requests. Configure the throttler at runtime with environment variables (see
`docs/github-throttling.md` for details and examples):

- `WL_GITHUB_RATE` — tokens per second (default: 6)
- `WL_GITHUB_BURST` — bucket capacity (default: 12)
- `WL_GITHUB_CONCURRENCY` — max concurrent scheduled tasks (default: 6)

See `docs/github-throttling.md` for examples and testing guidance.


### Markdown formatting (--format and config)

CLI output can be rendered through the project's markdown renderer. This formats:

- Headers (`#`, `##`) → bold white text
- Inline code (`code`) → magenta text
- Code fences (```) → cyan labeled code blocks
- Lists (`-` or `*`) → bullet points
- Links → underlined blue text with URL shown

#### Precedence

Markdown rendering is controlled by three levels, in priority order:

1. **CLI flag** `--format <value>` — highest priority
   - `markdown` → force markdown rendering on
   - `plain` or `text` → force rendering off (plain text)
   - `auto` → auto-detect based on TTY (default)
2. **Config key** `cliFormatMarkdown: true|false` in `.worklog/config.yaml`
3. **Auto-detect** (default) — enabled in TTY, disabled in non-TTY/CI

> **Note:** `--format auto` explicitly uses TTY detection and **does not** fall through
to the `cliFormatMarkdown` config key. This means `wl show --format auto` in
non-TTY will always produce plain output, even if `cliFormatMarkdown: true` is
set in config. Use `--format markdown` to force markdown on regardless of TTY.

#### Examples

```sh
# Default in TTY: markdown formatted
wl show WL-123

# Opt out: plain text
wl show WL-123 --format text
wl show WL-123 --format plain

# Explicit: markdown (useful in non-TTY/pipe)
wl show WL-123 -F markdown

# Auto-detect (based on TTY)
wl show WL-123 -F auto
```

#### Config file

Set `cliFormatMarkdown` in `.worklog/config.yaml` to control default behaviour:

```yaml
projectName: MyProject
prefix: MYPROJ
cliFormatMarkdown: true   # always render markdown in CLI output
# or
cliFormatMarkdown: false  # never render markdown
```

#### CI / Size Guard

Auto-disabled in non-TTY (CI/logs) for safe plain-text output. Size guard (default 100KB)
falls back to plain text for large content. CLI flag and config override auto-detect when needed.


These flags control overall CLI behavior: output format (JSON vs human), verbosity for debugging, the display format for human-readable commands, and auto-refresh via watch mode. Use `--json` for automation and `--format` when you need more or less detail in terminal output.


---

## Issue Management

Issue Management commands let you create, update, delete, comment on, and close work items. Use these for day-to-day work item lifecycle tasks: creating new tasks or bugs, recording progress, adding notes, and closing completed work.

### `create` [options]

Create a new work item.

Options:

- `-t, --title <title>` (required) — Title of the work item.
- `-d, --description <description>` — Description text (optional; defaults to empty).
- `--description-file <file>` — Read description from a file (optional).
- `-s, --status <status>` — Status value from config defaults (optional; default: `open`).
- `-p, --priority <priority>` — `low|medium|high|critical` (optional; default: `medium`).
- `-P, --parent <parentId>` — Parent work item ID (optional). Pass `--parent null` (case-insensitive; aliases: `none`, `nil`, `-`, or `""`) to detach the item (set `parentId` to `null`). Without this flag the item is top-level by default.
- `--tags <tags>` — Comma-separated tags (optional).
- `-a, --assignee <assignee>` — Assignee name (optional).
- `--stage <stage>` — Stage value from config defaults (optional).
- `--risk <risk>` — Risk level: `Low|Medium|High|Severe` (optional; no default).
- `--effort <effort>` — Effort level: `XS|S|M|L|XL` (optional; no default).
- `--issue-type <issueType>` — Interoperability: issue type (optional).
- `--created-by <createdBy>` — Interoperability: created by (optional).
- `--deleted-by <deletedBy>` — Interoperability: deleted by (optional).
- `--delete-reason <deleteReason>` — Interoperability: delete reason (optional).
- `--start-on <ISO-8601>` — Earliest instant at which the item may be worked on (optional; default: the item's `createdAt`). A **full** ISO-8601 timestamp with an explicit timezone is required, e.g. `2026-11-19T10:25:00Z` or `2026-11-19T11:25:00+01:00`; an offset is accepted and normalised to UTC `Z` form before storage. A bare date (`2026-11-19`) or a time with no timezone is rejected because its instant would be ambiguous. Pass `--start-on ""` to keep the `createdAt` default. See *Scheduling with `startOn`* below.
- `--finding-key <key>` — Machine-readable **finding identity** (WL-0MYA7R9K1006P6UQ; see *Finding identity (`findingKey`)* below) and the **identity-dedupe key**: a create whose key matches an existing item is resolved before the title guard (see *Dedup guard* below). The accepted form is `<rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>]`, e.g. `complexity:src/foo.ts`. Three shapes are rejected with a clear error and never stored: an **absolute path**, a **`.worklog/worktrees/<id>/` prefix**, or a trailing **`:<line>` number**. Pass `--finding-key ""` to leave it unset (`null`).
- `--needs-producer-review <true|false>` — Set needsProducerReview flag (true|false|yes|no) (optional).
- `--audit-text <text>` — Set structured audit text when creating an item. The audit result is stored in the `audit_results` table (the sole source of truth for audit state). Prefer `--audit-file` for file-based input to avoid shell-escaping issues (see docs/AUDIT_STATUS.md).
- `--audit-file <file>` — Read audit text from a file (recommended for large or shell-sensitive content).
- `--audit-fingerprint <fingerprint>` — Content fingerprint for the freshness gate (WL-0MUBVH5S0008NQ9K); an explicit value wins over an embedded `Audit content fingerprint: <hex>` line.
- `--prefix <prefix>` — Override default ID prefix (repo-local scope) (optional).
- `--occurrence-comment <text>` — Occurrence/evidence comment appended **once** to a matched item (identity or title dedupe); an identical comment already on the item is not duplicated (idempotent). JSON reports `matchedAction: "occurrence-comment-appended"` or `"occurrence-comment-unchanged"`. Ignored when a new item is created (optional).
- `--allow-duplicate` — Bypass **both** dedup guards and create deliberately: the identity (`--finding-key`) guard and the recent same-title guard are both skipped, and the JSON `outcome` is `created` (optional).
- `--dedup-window <duration>` — Title-guard match window (applies **after** identity dedupe): recent non-terminal same-title items created within this window are reused instead of creating a twin, e.g. `30s`, `5m`, `1h` or raw milliseconds (optional; default: `5m`). Identity (`--finding-key`) dedupe is status-agnostic and ignores this window.
- `--json` — Output JSON (optional).

When `--parent <id>` attaches a child to a `completed`/`in_review` parent, the
parent is demoted to `open`/`plan_complete` so a finished parent never silently
gains uncompleted work (WL-0MSJL00P5004Y0L6). **Automation-authored telemetry
children are exempt**: items tagged `test-failure`, titles prefixed
`[test-failure]`, or created by a known bot identity (e.g. `triage-bot`) stay
attached so the failure remains discoverable, but they do **not** rewind the
parent's lifecycle (WL-0MTWU4XUD0001ALR). Every demotion writes an audit-trail
comment on the parent naming the attached child, the actor, and the transition
(WL-0MTWU4Y82001B3UH).

When a new child is created with `-p critical --parent <id>`, every
non-critical ancestor is promoted to `critical` — transitively to the root —
so a critical subtask is never buried under a non-critical parent
(WL-0MWDD2JE6006CL7I). Ancestors already at `critical` are skipped, but the
walk continues to the root. In JSON mode the response carries the promoted
items in `promotedAncestors` (nearest ancestor first); human mode prints a
`[Promoted ancestors to critical: <ids>]` summary line. Non-critical creations
never trigger the cascade, and the created item's own priority is never
changed.

Dedup guard:

`wl create` runs two dedupe guards in a fixed order; `--allow-duplicate` bypasses **both guards** and creates a new item deliberately.

1. **Identity dedupe (first).** When `--finding-key <key>` is supplied, a create whose key matches an existing item is resolved before the title guard (`--dedup-window` does not apply):
   - a non-deleted match in **any** status (open, blocked, in-progress or completed) is **reused** — no new item is created, and the JSON response carries `outcome: "reused"` with `id`/`duplicateOf` set to the matched id and `matchedStatus` set to its status;
   - a **deleted** match is **refused** unless `--allow-duplicate` is passed: the JSON outcome is `duplicate-suppressed` and no new item is created;
   - with no match, a new item is created and the JSON response carries `outcome: "created"`.
   `--finding-key` is a work-item finding identity, distinct from the audit `fingerprint` freshness digest (see *Finding identity (`findingKey`)* below).
2. **Title guard (second, unchanged behaviour).** Retrying an identical `wl create` (common when agents lose the tool result to output trimming) returns the existing recent non-terminal item with a `duplicateOf` marker instead of creating a byte-identical twin. Only items created within the `--dedup-window` (default 5 minutes) whose title matches case- and whitespace-insensitively are reused; completed/deleted items are never matched. This guard is evaluated only when identity dedupe did not match.

`--occurrence-comment <text>` appends the occurrence/evidence comment once to a matched item (identity or title match); an identical comment already present is not duplicated (idempotent). It is ignored when a new item is created.

In JSON mode the response carries a top-level `id` field first, a top-level `outcome` (`created`, `reused` or `duplicate-suppressed`), and a `duplicateOf` field on a dedup hit; human mode prints an `ID: <id>` line first. Pass `--allow-duplicate` when a genuinely new item is needed.

Examples:

```sh
wl create -t "Fix login bug"
wl create -t "Add telemetry" -d "Add event for signup" -p high -a alice --tags telemetry,signup
wl create -t "High-risk task" --risk High --effort M
wl --json create -t "Investigate CI flakes" -d "Flaky tests seen" -p high
```

Notes:

- Status and stage values are configured in `.worklog/config.defaults.yaml` under `statuses` and `stages`.

Automatic re-sort:

- By default, when `wl create` sets any of the qualifying fields (`status`, `priority`, `risk`, `effort`, or `stage`), Worklog will automatically invoke a background re-sort so `sort_index` ordering reflects the new item scoring. This keeps `wl next` recommendations up-to-date without requiring a manual `wl re-sort`.
- Pass `--no-re-sort` to suppress the automatic re-sort for callers that do not want sorting to change as part of the create operation.
- Pass `--re-sort-sync` to force a synchronous (blocking) re-sort when immediate ordering is required.
- The automatic re-sort is bounded (and globally opt-out via `WL_NO_AUTO_RESORT=1`); see *Automatic re-sort (environment variables)* above.

### `update` [options] <id...>

Update fields on one or more existing work items. Accepts multiple IDs. Options mirror `create` for updatable fields, plus `--description-file <file>` (read description from a file), `--if-status <status>`/`--if-stage <stage>`/`--if-assignee <assignee>` (atomic compare-and-swap guards; see *Conditional updates* below), `--audit-text <text>` and `--audit-file <file>` (read audit text from a file; writes to the `audit_results` table), `--audit-fingerprint <fingerprint>` (content fingerprint for the freshness gate; an explicit value wins over an embedded `Audit content fingerprint: <hex>` line), `--start-on <ISO-8601>` (set the earliest start instant — same validation as `create`; `--start-on ""` clears it back to the item's `createdAt`), `--finding-key <key>` (set the machine-readable finding identity — same accepted form and validation as `create`; `--finding-key ""` clears it to `null`; editing title/description never alters or removes it), `--force-start-on <reason>` (audited override of the `startOn` claim guard; see *Claiming a not-yet-started item* below), `--needs-producer-review <true|false>` (set needsProducerReview flag), `--preserve-lifecycle` (persist the audit verdict without reverting the item's lifecycle; cascade audits only), `--demote-delivered` (deliberately demote a delivered item on a `Ready to close: No` verdict — the explicit escape hatch past the delivered-evidence gate; no-op for `Yes`).

> **`--start-on` validation is global (WL-0MWMGEREG002L2YA):** the value is parsed once, before any id is written, so an invalid value fails the whole command with a non-zero exit and leaves **every** id in a batch update untouched. The rejection is a JSON object with `error: "invalid-start-on"` and a `message` that names the flag, the received value and an accepted example.

> **`--finding-key` validation is global (WL-0MYA7R9K1006P6UQ):** the value is validated once, before any id is written, so an invalid value fails the whole command with a non-zero exit and leaves **every** id in a batch update untouched. The rejection is a JSON object with `error: "invalid-finding-key"` and a `message` that names the flag, the received value, why the shape is unstable and an accepted example. An absolute path, a `.worklog/worktrees/<id>/` prefix and a trailing `:<line>` component are the three rejected shapes; every accepted value is stored byte-identically. See *Finding identity (`findingKey`)* below.

> **Soft-delete guard (SA-0MUJBLZC60085DI9):** a soft-deleted item (non-empty `deletedBy`) cannot be updated — `wl update` rejects it per-id with error `deleted-item` and a message naming the item, and exits non-zero. This prevents a stale status/stage update from resurrecting a deleted item for the dispatcher to re-select. An explicit change to the delete-attribution fields themselves (`--deleted-by` / `--delete-reason`) is still permitted.

> **Auto-revert:** when `--audit-text`/`--audit-file` carries a `Ready to close: No` verdict for an item in `in_review` (status `completed`), the item is automatically reverted to `open`/`plan_complete` (priority preserved) and the output reports the transition (`reverted` field in JSON, `[ID reverted from completed/in_review to open/plan_complete]` in human mode). See docs/AUDIT_STATUS.md.
>
> **Delivered-evidence gate:** the auto-revert is withheld when the item is demonstrably delivered (a positive merge-gate marker in the persisted `rawOutput`, or a fully delivered direct-child chain); JSON reports `lifecyclePreserved: true` / `lifecyclePreservedReason: "delivered"`. Pass `--demote-delivered` to override deliberately — the demotion comment then records that the override was intentional and names the operator. The flag has no effect on a `Yes` verdict.

> **Reparenting demotion:** when `--parent <id>` attaches an item to a `completed`/`in_review` parent, the parent is demoted to `open`/`plan_complete` so a finished parent never silently gains uncompleted work. Automation-authored telemetry children (tagged `test-failure`, titled `[test-failure]…`, or created by a known bot identity) are exempt and do not rewind the parent (WL-0MTWU4XUD0001ALR). A demotion records an audit-trail comment on the parent naming the attached child, the actor, and the transition (WL-0MTWU4Y82001B3UH).

> **Detach:** pass `--parent null` (case-insensitive; also accepted: `none`, `nil`, `-`, or `""`) to detach an item, setting its `parentId` to `null` — this *promotes* the item to top-level. Use `wl doctor dangling-parents` to detect and optionally fix orphaned parent references (e.g. the legacy `WL-NULL` artifact).

> **Detach attribution (R2):** a `--parent null` detach records a comment on the item naming the **previous parent** and the decision rationale, so the promoted item's lineage is never silently lost:
>
> - `promote-because-live` — the child's subject is still live, so it was promoted to a top-level item rather than retired.
> - `retire-because-stale` — the previous parent no longer resolves to a live item (hard-deleted, soft-deleted or an unresolvable sentinel), so the stale link was retired and the live child promoted.
>
> The same attribution comment is written by `wl doctor dangling-parents --apply` and `wl doctor --fix`. See [DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md#orphan-retention-and-remediation) for the retention rule and remediation path.

Automatic re-sort:

- `wl update` will automatically invoke a re-sort when one or more updated fields are among: `status`, `priority`, `risk`, `effort`, or `stage`. By default this re-sort runs asynchronously so the CLI is not blocked. This helps `wl next` and other selection-based commands reflect recent priority or status changes without requiring a manual `wl re-sort`.
- Use `--no-re-sort` to suppress the automatic re-sort for updates.
- Use `--re-sort-sync` to force the re-sort to run synchronously (blocking) when callers need immediate ordering guarantees.
- The automatic re-sort is bounded by `WL_AUTO_RESORT_MAX_ROWS` (default 50 rows rewritten) and can be disabled globally with `WL_NO_AUTO_RESORT=1` for internal callers; see *Automatic re-sort (environment variables)* above. A `sortIndex`-only write never bumps `updatedAt`/`activityAt`.

Priority downgrade cascade:

- When an item's priority is downgraded away from `critical` (to `high`, `medium`, or `low`), any direct children still at `critical` priority are automatically downgraded to `high` so that a non-critical parent has no critical subtasks. Children already at `high` or below are left untouched.
- In JSON mode, the downgraded children are reported in a `downgradedChildren` array. In human-readable mode, a summary line like `[Downgraded 2 child(ren) from critical to high]` is printed.

Priority promotion cascade:

- When an item's stored priority is `critical` after the update — set via `--priority critical`, or reparenting an already-critical item with `--parent <id>` — every non-critical ancestor is promoted to `critical`, transitively to the root, so a critical subtask is never buried under a non-critical parent chain (WL-0MWDD2JE6006CL7I). Ancestors already at `critical` are skipped, but the walk continues to the root. The item's own priority is never changed by the cascade.
- The cascade runs after the downgrade/terminal handling: an item that left `critical` (terminal auto-downgrade or explicit downgrade) never triggers a promotion, and an already-critical item reparented under a non-critical chain gets the new chain promoted while its previous chain is left untouched (reversal is out of scope).
- In JSON mode, the promoted ancestors are reported in a `promotedAncestors` array (nearest ancestor first; absent when none were promoted). In human-readable mode, a summary line like `[Promoted 2 ancestor(s) to critical]` is printed when applicable, and omitted when nothing was promoted.

Terminal priority auto-downgrade (WL-0MSJM4EIV001A0V9):

- When an item with `critical` priority transitions to a terminal state — `status` `completed` or `stage` `in_review` — its priority is automatically downgraded to `high`, so finished work stops competing with genuinely urgent open items. Closing via `wl close` is also a terminal transition and downgrades `critical` to `high`.
- Only an actual transition triggers the downgrade: editing an item that is already terminal does not rewrite its priority. Non-critical priorities (`high`, `medium`, `low`) are never modified, and non-terminal transitions (e.g. `--stage plan_complete`) leave `critical` intact.
- In JSON mode the downgraded item is reported in a `downgradedItem` field. In human-readable mode a summary line like `[Downgraded priority of WL-ABC123 from critical to high]` is printed.

Example:

```sh
wl update WL-ABC123 -t "New title" -p low
wl update WL-ABC123 -s in-progress -a "bob"
wl update WL-ABC123 --risk High --effort XS
```

New: **delegation hold via `assignee`**. A non-empty `assignee` means the item is held and must not be delegated automatically; an empty assignee means the item is delegate-eligible. Set `--assignee <holder>` to hold, and clear with `--assignee ""` to release:

```sh
wl update WL-ABC123 --assignee Map          # hold (prevents automation from auto-assigning the item)
wl update WL-ABC123 --assignee ""           # release the hold
```

Conditional updates (compare-and-swap guards):

- `--if-status <status>`, `--if-stage <stage>` and `--if-assignee <assignee>` make the update conditional on the item's current value for that field. When any guard is supplied, the check and the write run inside a single `BEGIN IMMEDIATE` SQLite transaction, so exactly one of several concurrent claimers wins; every loser receives a per-id `stale` result (`success: false`, `error: "stale"`) and **no field is written** (no partial write).
- The guards compose: supplying more than one requires **all** of them to match. This is how the herdr audit tier claims a `completed`/`in_review` item **status-neutrally** — it changes only the assignee, leaving status and stage untouched:

  ```sh
  wl update WL-ABC123 --assignee audit-tier \
    --if-status completed --if-stage in_review --if-assignee ""
  ```

- `--if-assignee ""` is a meaningful expected value: it matches an item that is currently **unassigned** (empty assignee). It is distinguishable from omitting the flag (which applies no assignee guard), so an empty-string guard is a valid exclusive-claim token.
- The guarded status values are normalized (e.g. `in_progress` matches a stored `in-progress`). `--if-assignee` matches the stored assignee exactly.

### Scheduling with `startOn`

Every work item carries a `startOn` instant — the earliest date/time at which it may
be worked on (WL-0MWM0FDZK007BAD0). It defaults to the item's `createdAt`, so
existing items behave exactly as before: a defaulted item is always "started".

```sh
# Schedule an item for a specific instant (offset accepted, stored as UTC)
wl create -t "Re-measure cache hit rate" --start-on 2026-11-19T11:25:00+01:00
wl update WL-ABC123 --start-on 2026-11-19T10:25:00Z

# Clear the schedule back to the item's createdAt
wl update WL-ABC123 --start-on ""
```

Validation rules:

- The value must be a **full** ISO-8601 timestamp with an explicit timezone —
  `Z` or an offset such as `+01:00` — e.g. `2026-11-19T10:25:00Z`. An offset is
  accepted and normalised to UTC `Z` form before storage, so the same instant
  always reads back identically.
- A **bare date** (`2026-11-19`) is rejected: it is not a date/time, and the
  midnight it would imply is ambiguous across timezones. A time with **no**
  timezone designator is rejected for the same reason, and an unparseable value
  is rejected outright.
- A rejected value fails with a non-zero exit and a message naming the flag, the
  received value and an accepted example (JSON: `error: "invalid-start-on"` plus
  `message`, `flag`, `value` and `reason` fields). Nothing is written.
- `--start-on ""` on `wl update` clears the value back to the item's
  `createdAt`; on `wl create` it keeps the `createdAt` default.

`wl show <id>` is **never** filtered by `startOn`: an item is always retrievable
by id, and a scheduled item shows its `Starts` instant in human output (the JSON
surface always carries `startOn`).

#### Not-yet-started items are hidden by default (WL-0MWMGET8N009KG33)

An item is **not yet started** when its effective start instant
(`startOn`, or `createdAt` when unset, normalised to UTC) is still in the
future. Every search surface hides such items by default:

| Surface | Default behaviour |
|---|---|
| `wl list`, `wl search`, `wl recent` | not-yet-started rows excluded |
| `wl next` | not-yet-started candidates (and blockers) are not selectable — the **next eligible started item** is chosen instead |
| `wl worklist` | the exclusion applies to **every** subset (critical, review queue, in-progress roots, blocked roots and the browse feed) |
| `wl in_progress` | never filtered: an `in-progress` item has already started, even when its `startOn` lies ahead (it is shown **marked**) |
| `wl show <id>` | never filtered |

The `next`/`worklist` browse feed resolves the filter once inside the shared
selection (`src/worklist-selection.ts`), so `wl next`, `wl worklist` and the
Herdr fetchers cannot disagree about which items exist for a read.

Opt in with either flag (accepted by `list`, `search`, `next`, `recent` and
`worklist`):

- `--include-not-started` — show every not-yet-started item.
- `--starts-before <ISO-8601>` — also an opt-in, and bounds the window to items
  starting **strictly before** the given instant (same validation as
  `--start-on`: a full timestamp with an explicit timezone). Combined with
  `--include-not-started` the window is "not started **and** starting before
  `<ISO>`".

Opted-in rows are marked on every surface, in both output modes:

- **Text** carries a trailing marker in the same bracketed style as the
  worklist's `[held: N by Map]`:
  `[not started until 2026-11-19T10:25:00.000Z]` (the effective `startOn`,
  UTC `Z` form).
- **JSON** carries `notStarted: true` alongside the effective `startOn` (the
  field is absent on started rows, so existing payloads are unchanged).

```sh
wl list --include-not-started                       # every scheduled item
wl list --starts-before 2026-12-01T00:00:00Z        # only those starting before December
wl next --include-not-started --json                # work on scheduled items too
```

#### Claiming a not-yet-started item is refused (WL-0MWMGEUT10056MUI)

The read filter is defence in depth; the **claim path** enforces the schedule
too. Setting an item to `in_progress` — or writing any non-empty `assignee`
(the Herdr audit tier's status-neutral claim) — on an item whose **explicit**
`startOn` is still in the future is **refused** before any write, with a
non-zero exit and a machine-readable reason:

```sh
wl update WL-ABC123 --status in-progress --assignee implement
# { "success": false, "error": "start_on_not_reached",
#   "reason": "start_on_not_reached", "startOn": "2099-11-19T10:25:00.000Z",
#   "msUntilStart": 3600000,
#   "message": "Work item WL-ABC123 cannot be claimed: its startOn (...) has
#               not been reached yet — 1 hour to go. To start early, pass
#               --force-start-on \"<reason>\" …" }
```

- The refusal names the item's effective `startOn` and how long until it is
  reached (`msUntilStart` is the same figure in milliseconds).
- The guard covers **every claim path** that shells into `wl update`, including
  the `StatusLifecycle` claim helper and the Herdr claim. The Herdr claim
  surfaces `reason: "start_on_not_reached"` on its `ClaimResult` so a
  dispatcher can treat the item as not dispatchable rather than a generic
  error.
- It is an **additional** sequential refusal: it never replaces the `assignee`
  hold, dependency readiness or `needsProducerReview`. An item can be
  dependency-ready, unheld and still not-yet-started.
- The guard **never fires for a `createdAt`-defaulted item** (its `startOn`
  equals its `createdAt`), nor for any item whose effective instant is at or
  before now. The boundary is inclusive: `startOn == now` is started.

To start early deliberately, pass the audited override — the claim proceeds
and a comment records the **actor**, the **reason** and the overridden
`startOn`:

```sh
wl update WL-ABC123 --status in-progress --assignee implement \
  --force-start-on "measurement window must not slip"
```

The comment is visible in `wl show <id>` and survives export/import like any
other comment. The override is only recorded when it actually bypasses a
not-yet-reached instant, so passing the flag on an already-started item is a
no-op.

### Finding identity (`findingKey`)

A work item can carry a machine-readable **finding identity** — the nullable
`findingKey` field (WL-0MY632TU8006N7W7) — so a code-quality, refactor or lint
finding keeps a stable identity across description rewrites, line shifts and
worktree moves. It is set with `wl create --finding-key <key>` or
`wl update --finding-key <key>`, returned on every work-item JSON surface
(`wl show --json`, `wl list --json`), and filtered exactly with
`wl list --finding-key <key>`.

The accepted value is the stable content-based form
`<rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>]`
(for example `complexity:src/foo.ts`). It is stored byte-identically — never
normalised or rewritten. Three shapes are rejected rather than silently
stored, because each breaks identity stability:

- an **absolute path** (e.g. `complexity:/home/user/project/src/foo.ts`) — ties
  the identity to one machine's filesystem layout;
- a **`.worklog/worktrees/<id>/` prefix** — ties it to one ephemeral worktree
  whose id changes per item;
- a trailing **`:<line>` number** — ties it to a line that shifts on every edit
  above the finding.

`--finding-key ""` is the clear form: it leaves the field unset on `wl create`,
clears it to `null` on `wl update`, and selects the unkeyed items on
`wl list`. Editing the title or description (including wholesale replacement
via `--description-file`) never alters or removes a stored `findingKey`; it
changes only through an explicit `wl update --finding-key`.

> **`findingKey` is not the audit `fingerprint`.** It is a **work-item finding
> identity** — a stable key for *which finding this item represents*.
> `audit_results.fingerprint` is an unrelated **audit content-freshness
> digest** (`WL-0MUBVH5S0008NQ9K`, schema 3; see
> [docs/dev/audit-fingerprint.md](docs/dev/audit-fingerprint.md)) — a hash of
> an item's *current auditable content* compared against the stored audit to
> decide freshness. The two fields are never interchangeable and the audit
> freshness gate is unchanged by `findingKey`.

```sh
# Record a finding identity, then update it or clear it
wl create -t "Cognitive complexity in foo.ts" --finding-key "complexity:src/foo.ts"
wl update WL-ABC123 --finding-key "complexity:src/foo.ts:fooBar"
wl update WL-ABC123 --finding-key ""       # clear the identity

# Exact-match filter (indexed lookup on workitems(findingKey))
wl list --finding-key "complexity:src/foo.ts"
wl list --finding-key ""                   # items with no finding key
```

`wl list --finding-key <key>` looks the value up through the indexed
`workitems(findingKey)` column (`idx_workitems_findingKey`) rather than
scanning description prose, so it finds matching items regardless of how the
description has been edited. Legacy items created before the field existed read
`findingKey` as `null`/absent. See
[docs/migrations/finding_key.md](docs/migrations/finding_key.md) for the
additive schema migration (column + index, schema 11 → 12).

### `reviewed` <id> [value]

Toggle or set the `needsProducerReview` flag on a work item. If `value` is omitted, it toggles the current value.

Options:

- `--prefix <prefix>` — Operate on a specific prefix (optional).

Examples:

```sh
wl reviewed WL-ABC123           # toggle flag
wl reviewed WL-ABC123 true      # set to true
wl reviewed WL-ABC123 false     # set to false
wl --json reviewed WL-ABC123    # JSON output with updated work item
```

### `audit` [options] <id>

Run an OpenCode audit flow for a specific work item and print the resulting audit text.

Behavior:

- Requires an explicit work item id.
- Invokes OpenCode with the prompt `audit <id>`.
- On success, prints:

```text
Audit complete:

<audit-text>
```

- Returns non-zero on failures (for example: timeout, parse failure, missing work item, or OpenCode process errors).

Options:

- `--prefix <prefix>` — Override default ID prefix (optional).

Examples:

```sh
wl audit WL-ABC123
wl --json audit WL-ABC123
wl audit WL-ABC123 --prefix WL
```

### `audit-show` [options] <id>

Show the latest audit result for a work item from the `audit_results` table (the sole source of truth for audit state).

Behavior:

- Requires an explicit work item id.
- Returns the most recent audit record from the `audit_results` table.
- In `--json` mode, returns structured output with `workItemId`, `readyToClose`, `auditedAt`, `summary`, `rawOutput`, and `author`.
- If no audit result exists for the work item, prints `No audit result for <id>` (human) or `{ success: true, audit: null }` (JSON).

Options:

- `--prefix <prefix>` — Override default ID prefix (optional).
- `--json` — Output in JSON format.

Examples:

```sh
wl audit-show WL-ABC123
wl audit-show WL-ABC123 --json
wl audit-show WL-ABC123 --prefix WL
```

### `audit-set` [options] <id>

Set or update the audit result for a work item in the `audit_results` table.

Behavior:

- Requires an explicit work item id and `--ready-to-close`.
- `--ready-to-close` accepts `yes` or `no`.
- Uses INSERT OR REPLACE to maintain latest-only audit state.
- Automatically sets `audited_at` to the current ISO 8601 timestamp.
- Derives `author` from `WL_USER` / `USER` / `USERNAME` environment variables unless overridden by `--author`.

> **Auto-revert:** when `--ready-to-close no` is set on an item in `in_review` (status `completed`), the item is automatically reverted to `open`/`plan_complete` (priority preserved) and the output reports the transition (`reverted` field in JSON, `[ID reverted from completed/in_review to open/plan_complete]` in human mode). See docs/AUDIT_STATUS.md. The revert is withheld for demonstrably delivered work (delivered-evidence gate); `--demote-delivered` is the explicit override.

Options:

- `--ready-to-close <yes|no>` — Whether the work item is ready to close (required).
- `--summary <text>` — Human-readable summary of the audit.
- `--raw-output <text>` — Machine-readable raw output from the audit tool.
- `--audit-file <file>` — Read audit raw output from a file (takes precedence over `--raw-output`).
- `--author <author>` — Author of the audit (defaults to current user).
- `--fingerprint <fingerprint>` — Content fingerprint for the freshness gate (WL-0MUBVH5S0008NQ9K). When omitted, an `Audit content fingerprint: <hex>` line in `--summary` or `--raw-output` is used automatically.
- `--preserve-lifecycle` — Persist the verdict without reverting the item's lifecycle (cascade audits: a parent audit persisting a child audit must never move the child). No-op for `yes`.
- `--demote-delivered` — Deliberately demote a delivered item on a `no` verdict. The delivered-evidence gate withholds the automatic demotion for work that has demonstrably shipped; this flag is the explicit escape hatch and the demotion comment records that the override was intentional and names the operator. No-op for `yes`.
- `--prefix <prefix>` — Override default ID prefix (optional).
- `--json` — Output in JSON format.

Examples:

```sh
wl audit-set WL-ABC123 --ready-to-close yes --summary "All criteria met"
wl audit-set WL-ABC123 --ready-to-close no --summary "Outstanding work items" --json
wl audit-set WL-ABC123 --ready-to-close yes --author "bot" --raw-output "..."
wl audit-set WL-ABC123 --ready-to-close yes --audit-file report.md --summary "From file"
wl audit-set WL-ABC123 --ready-to-close yes --fingerprint sha256-abc123 --summary "Content unchanged"
```

### `audit-waive` [options] <id>

Record an explicit, durable audit-gap waiver on a work item (WL-0MUBVH9FV0027COG).

A waiver is a deliberate, auditable exception to the "no audit" gate. It suppresses the
non-fatal closure warning emitted by `wl close` and excludes the item from the
`wl doctor audit-gaps` flagged set. The record is stored in the nullable
`workitems.auditWaiver` column, surfaced by `wl show --json`, and round-trips through
JSONL sync. Absence is fail-safe: a missing waiver never suppresses a flag.

Behavior:

- Requires a non-empty `--reason` (a waiver must record why the gap is accepted).
- `--author` defaults to the current user (`WL_USER` / `USER` / `USERNAME`).
- Records `{ reason, author, waivedAt }` on the work item.

Options:

- `-r, --reason <reason>` — Why the audit gap is deliberately accepted (required).
- `-a, --author <author>` — Who recorded the waiver (defaults to the current user).
- `--prefix <prefix>` — Override default ID prefix (optional).
- `--json` — Output in JSON format.

Examples:

```sh
wl audit-waive WL-ABC123 --reason "Legacy item completed before audits were enforced"
wl audit-waive WL-ABC123 --reason "Accepted by producer" --author "producer" --json
```

### `audit-unwaive` [options] <id>

Remove an explicit audit-gap waiver from a work item. Idempotent: an item that is not
waived is left unchanged.

Options:

- `--prefix <prefix>` — Override default ID prefix (optional).
- `--json` — Output in JSON format.

Examples:

```sh
wl audit-unwaive WL-ABC123
wl audit-unwaive WL-ABC123 --json
```

### `delete` [options] <ids...>

Delete one or more work items (marks them as deleted): sets each work item's status to `deleted` in the local database. If you prefer to set the status explicitly, use `wl update <id> -s deleted` instead.

Every id is processed independently. A failure for one id (for example, not found) does not stop the remaining ids; each id is reported in a per-id result. The command exits non-zero if any id failed and zero when all ids succeed. Descendants of a recursively-deleted parent are reported per id, and the automatic git sync runs exactly once after all deletions in the invocation complete (suppressed by `--no-sync`).

Options:

- `--prefix <prefix>` — Operate on a specific prefix (optional; applies uniformly to every id in the batch).
- `--no-recursive` — Delete only the specified items, leaving children orphaned (applies to every id). This is the explicit orphaning opt-in — the default is recursive.
- `--no-sync` — Skip the automatic post-delete sync for the whole batch.

JSON mode returns a per-id `results` array plus an overall `success`/`deleted`/`failed` summary. When exactly one id is supplied, the legacy single-id fields (`deletedId`, `deletedWorkItem`, `recursive`) are preserved for backward compatibility. Duplicate ids, and ids already removed as a descendant earlier in the same batch, are reported as `skipped` (`already deleted`) rather than failing the command.

Examples:

```sh
wl delete WL-ABC123 WL-DEF456 WL-GHI789   # delete several items in one command
wl delete WL-ABC123 --no-recursive        # delete only the parent, leaving children
wl delete WL-ABC123 WL-DEF456 --no-sync   # delete a batch without syncing
wl --json delete WL-ABC123                # single-id machine-readable confirmation
```

#### Orphan guard and attribution (`--no-recursive`, R2)

`wl delete` is recursive by default, so deleting a parent removes its descendants and no child is left pointing at a vanished parent. `--no-recursive` is the **explicit orphaning opt-in**: only the named items are deleted and their children survive as top-level items.

When orphaning is applied, `wl delete --no-recursive` records a comment on **each surviving child** naming the **previous parent** and the explicit decision (plus the delete `--reason`, when given), so the survivorship is traceable back to the deleted parent through `wl show` and the TUI. Children that are already soft-deleted are skipped — they are not live orphans.

After an explicit orphaning, apply the retention rule to each survivor (see [DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md#orphan-retention-and-remediation)): **promote** it when its subject is still live (`wl update <id> --parent null`, or `wl doctor dangling-parents --apply`), and **retire** it when it is superseded, its target is gone, or the abandoned parent's feature was never delivered (`wl close <id>` or `wl delete <id>`).

### `undelete` [options] <ids...>

Restore one or more soft-deleted work items — the sanctioned inverse of `wl delete`. `wl update` deliberately refuses every field mutation on a soft-deleted item (only the delete-attribution fields can be changed), so an accidental or over-broad delete used to be unrecoverable from the CLI; `wl undelete` clears the tombstone and brings the item back with its history, children and dependency edges intact.

What a restore does:

- Clears `deletedBy` and `deleteReason`.
- Restores a **live status**: `--status` wins when given; otherwise the status is derived from the item's stage (`in_review`/`done` → `completed`, `in_progress` → `in-progress`, otherwise `open`), validated against the project's `statusStageCompatibility`. The stage itself is preserved whenever a live status can carry it, and only cleared (reported in the audit comment) when it cannot.
- Clears `assignee` (a stale claim is a scheduling hold) unless `--assignee` is given.
- Restores **cascade-deleted descendants** by default: a descendant whose `deleteReason` starts with `cascade from <id>` was swept with the parent and comes back with it. A descendant retired in its own right keeps its tombstone and is reported as skipped. `wl delete` no longer re-attributes an already-retired descendant, which is what makes this distinction reliable.
- Records an **audit comment** on the item naming the restoring identity, the previous `status`, `deletedBy` and `deleteReason`, so the delete/restore history survives log rotation.
- Runs the automatic post-batch sync exactly once (`--no-sync` opts out), the same contract `wl delete` uses, so the restore propagates to peers instead of being undone by the next pull. Sync/merge treats a restore as the newer write: an older attributed tombstone no longer re-tombstones a restored item, while a later delete still wins. A cleared attribution is **authoritative**: once the reconciled winner is live, a stale snapshot (even one that agrees on a live `status` or is newer) can never reinstate `deletedBy`/`deleteReason`, so the restored item stays updatable across full and delta syncs and repeated peer cycles (WL-0MWUSJTZN000MXTF).

Options:

- `--prefix <prefix>` — Operate on a specific prefix (applies to every id in the batch).
- `--status <status>` — Status to restore to. `deleted` is refused.
- `--assignee <assignee>` — Record an assignee on restore (default: cleared).
- `--no-recursive` — Restore only the named items, leaving cascade-deleted children deleted.
- `--dry-run` — Report exactly what would be restored; mutate nothing and skip the sync.
- `--no-sync` — Skip the automatic post-restore sync for the whole batch.
- `--restored-by <identity>` — Identity recorded in the audit comment (default: the configured git identity).

Every id is processed independently, mirroring `wl delete`: an id that is not soft-deleted is a `skipped` (`already live`) result, an unknown id is a failure, and the command exits non-zero only when an id failed. JSON mode returns a per-id `results` array plus an overall `success`/`restored`/`failed` summary (plus `restoredDescendantsCount`, `restoredDescendants` and `skippedDescendants` when the subtree mattered).

Examples:

```sh
wl undelete WL-ABC123                               # back to a live status, stage kept
wl undelete WL-ABC123 --status blocked --assignee agent-x
wl undelete WL-ABC123 --no-recursive                # only the parent comes back
wl undelete WL-ABC123 --dry-run                     # report the plan, mutate nothing
wl --json undelete WL-ABC123 WL-DEF456              # batch, machine-readable
```

Recovering a mistaken delete — copy-paste runbook:

```sh
wl show WL-ABC123 --json                     # 1. inspect the tombstone (deletedBy/deleteReason)
wl undelete WL-ABC123 --dry-run              # 2. preview the restore set (parent + swept children)
wl undelete WL-ABC123                        # 3. restore it, audit comment + one sync included
wl show WL-ABC123 --children --json          # 4. confirm children and dependency edges survived
```

Step 4 is the check that matters for a parent item: the restore brings back the
children that were swept with it, but a child deleted in its own right stays
deleted (reported as `skipped`) and must be restored deliberately.

### `comment` (subcommands)

Manage comments attached to work items. Use `wl comment <subcommand>`.

Subcommands:

- `create|add <workItemId>` — Create a comment. Required: `-a, --author`, `-c, --comment`. Optional: `--body <body>` (alias for `--comment`), `-r, --references <references>` (comma-separated list of references: work item IDs, file paths, or URLs).
- `list <workItemId>` — List comments for a work item.
- `show <commentId>` — Show a single comment.
- `update <commentId>` — Update a comment's fields. Options: `-c, --comment`, `-a, --author`, `-r, --references`.
- `delete <commentId>` — Delete a comment.

Examples:

```sh
wl comment create WL-ABC123 -a alice -c "I narrowed this down to the auth layer."
wl comment add WL-ABC123 -a alice --body "Using the add alias."
wl comment create WL-ABC123 -a alice -c "See related" -r "WL-DEF456,src/auth.ts"
wl comment list WL-ABC123
wl comment show CMT-0001
wl comment update CMT-0001 -c "Updated content" -a alice
wl comment delete CMT-0001
```

### `ac` (subcommands)

Manage first-class acceptance criteria stored in the `acceptance_criteria`
table. `wl ac show` returns ordered rows instead of prose, and `wl ac search`
returns matching criteria with their owning work item. Use
`wl ac <subcommand>`.

Subcommands:

- `add <workItemId> [text]` — Add a criterion, appended at the next free
  `position` by default. Options: `-t, --text <text>` (alternative to the
  positional argument), `-s, --status <status>` (`met|unmet|partial|modified`,
  default `unmet`), `-p, --position <position>` (insert at a 0-based position,
  shifting the following criteria).
- `update <criterionId>` — Update a criterion. Options: `-t, --text`,
  `-s, --status`, `-p, --position`, `--original-text <text>` and
  `--justification <text>`. `--status modified` requires both the original
  criterion text and the justification; the invocation exits non-zero when
  either is missing.
- `delete <criterionId>` — Delete a criterion; the remaining positions stay
  compact. Accepts `--prefix <prefix>`.
- `show <workItemId>` — List the item's criteria in document order with their
  status. Accepts `--prefix <prefix>`.
- `search <text>` — Return matching criteria (current or original wording)
  with their owning work-item id and title. Accepts `--prefix <prefix>`.

All five support `--json` and exit non-zero for an unknown id or an invalid
argument. The JSON read shape is
`{ success, criteria: [{ id, workItemId, position, text, status, originalText, modificationJustification }] }`;
`search` adds `workItemTitle` to each hit. Acceptance-criterion status is
advisory: the CLI never warns or gates on it — see the
[acceptance-criteria contract](docs/dev/acceptance-criteria.md#interim-compatibility-rule).

Examples:

```sh
wl ac add WL-ABC123 "Full suite is green" --status met
wl ac add WL-ABC123 "Docs updated" --position 0
wl ac show WL-ABC123 --json
wl ac update WL-A0001 --text "Full suite is green on dev"
wl ac update WL-A0002 --status modified --original-text "Docs updated" --justification "Scope narrowed to CLI.md"
wl ac search "full suite" --json
wl ac delete WL-A0003
```

### `close` [options] <ids...>

Close one or more work items and optionally record a close reason as a comment.

**Recursive close (audit-gated):** If the item is in the `in_review` stage and has an
associated audit result with `readyToClose: true`, the command recursively closes all
descendants (children, grandchildren, etc.) before closing the parent. The descendants
are closed deepest-first so that leaf items are completed before their parents.

- If a child cannot be closed, the operation continues processing remaining children
  and reports the errors at the end without aborting the entire command.
- For items that do not meet the recursive condition (not `in_review`, no audit, or
  `readyToClose` is `false`), only the specified item is closed (current behaviour).
  **A warning is printed on stderr** when the item has children, alerting the user
  that those children will be left behind and explaining why:
  ```
  Warning: WL-PARENT has 3 open children that will not be closed because the parent is not in the 'in_review' stage. Use `wl close --force WL-PARENT` to close them unconditionally.
  ```
  The reason reflects the first blocking condition encountered (in priority order):
  - "the parent is not in the 'in_review' stage"
  - "the parent has no audit result"
  - "the audit result is not ready to close"
- The `--force` flag unconditionally closes all descendants and then the parent,
  bypassing the audit/stage checks. For items without children, `--force` behaves
  identically to a standard close.

**Non-fatal audit-gap warning (WL-0MUBVH9FV0027COG):** When the non-force close path
closes an item from the `in_review` stage whose audit is absent or stale (per the shared
`isAuditFresh` predicate), and the item is not covered by a fresh-audited direct parent
and has no waiver, a clear non-fatal warning is printed to stderr (and returned in the
`auditGapWarnings` array in `--json` mode). The close still succeeds. To silence the
warning, re-audit the item or record a deliberate exception:

```
Warning: WL-ABC123 (root) is being closed from in_review with a missing audit and no waiver.
This is an audit gate leak; re-audit it or record a deliberate exception with
`wl audit-waive WL-ABC123 --reason "<why>"`.
```

`wl close --force` bypasses the warning and records a durable waiver on an uncovered
`in_review` root, so the bypass is auditable.

**Terminal priority auto-downgrade (WL-0MSJM4EIV001A0V9):** Closing is a terminal
transition, so a `critical` item is automatically downgraded to `high`. When a subtree is
closed recursively or with `--force`, every closed descendant that was `critical` is
downgraded too; non-critical priorities are left untouched. The JSON result object
reports the downgraded items in a `downgradedItems` array, and human-readable mode prints
a summary line like `[Downgraded 1 item from critical to high]`.

**Output format (recursive close):** When the audit-gated recursive close path is triggered:

- **Human-readable output** reports the count of successfully closed descendants:
  `Closed WL-PARENT (N children closed)`
- If any descendant could not be closed, a per-child warning is printed on stderr:
  ```
  Closed WL-PARENT (N children closed)
  Child WL-CHILD4: Failed to close descendant — this item remains unclosed at top level
  ```
- **JSON output** includes a `childrenClosed` integer field in each result object,
  representing the number of successfully closed descendants. If any descendant
  failed to close, the existing `childErrors` array is populated and `success` remains
  `true` (backward-compatible).

**Automatic unblocking:** When a work item is closed, any dependents that were blocked
solely by this item are automatically unblocked (their status changes from `blocked` to
`open`). If a dependent has multiple blockers and other blockers remain active, it stays
blocked. This behaviour is identical in both the CLI and TUI — both paths use the shared
`reconcileDependentsForTarget()` service in the database layer.

Options:

`-r, --reason <reason>` — Reason text stored as a comment (optional).
`-a, --author <author>` — Author for the close comment (optional; default: `worklog`).
`--prefix <prefix>` — Operate within a specific prefix (optional).
`--force` — Close the item and all its descendants unconditionally, bypassing the
  audit/stage checks. For items without children, this is equivalent to a standard close.

Examples:

```sh
wl close WL-ABC123 -r "Resolved by PR #42" -a alice
wl close WL-ABC123 WL-DEF456 -r "Cleanup after release"

# Close a parent and all its children (when parent is in_review with audit readyToClose=true)
wl close WL-PARENT -r "All subtasks completed and audited OK"

# Close a parent and all its children unconditionally (bypasses audit/stage checks)
wl close --force WL-PARENT -r "Completed with all subtasks"
```

### `dep` (subcommands)

Manage dependency edges attached to work items. Use `wl dep <subcommand>`.

Notes:

- Prefer dependency edges for new work; they are the recommended way to track blockers.

Subcommands:

- `add <itemId> <dependsOnId>` — Create a dependency where `itemId` depends on `dependsOnId`.
- `rm <itemId> <dependsOnId>` — Remove a dependency where `itemId` depends on `dependsOnId`.
- `list <itemId>` — Show inbound and outbound dependencies for `itemId`.

Behavior:

- `dep add` errors if either work item does not exist.
- `dep add` errors if the dependency already exists.
- `dep add` automatically sets `itemId` status to `blocked` when the dependency is active (i.e. `dependsOnId` is not completed or deleted).
- `dep rm` warns and exits 0 when ids are missing.
- `dep list` warns and exits 0 when ids are missing.

Options (per subcommand):

- `--prefix <prefix>` — Override the default prefix (`add`, `rm` and `list`).
- `--outgoing` — `list` only: show outbound dependencies.
- `--incoming` — `list` only: show inbound dependencies.

**Foreign (cross-project) ids.** An id whose prefix belongs to a discovered
sibling project is resolved **read-only** from that project's store, and the
edge is recorded in the local store (see
[`CONFIG.md`](CONFIG.md#cross-repo-project-discovery-projectsroot)). `dep add`,
`dep rm` and `dep list` all accept such ids; `wl dep --help` states it too. The
full workflow — discovery, ambiguity, the fail-safe states and clone
remediation — is documented in
[`MULTI_PROJECT_GUIDE.md`](MULTI_PROJECT_GUIDE.md#cross-repo-dependencies).

**Unknown project remediation.** When the prefix belongs to **no** discovered
project, `dep add` and `dep list` exit non-zero with an actionable payload
instead of a bare `Work item not found`:

```json
{
  "success": false,
  "error": "No discovered project declares the prefix 'GHOST'. Run `wl project add GHOST --git-url <url>` to clone the project into /home/me/projects, then retry.",
  "error_code": "unknown_project",
  "prefix": "GHOST",
  "projects_root": "/home/me/projects",
  "remediation": "Run `wl project add GHOST --git-url <url>` to clone the project into /home/me/projects, then retry."
}
```

A *same-project* missing id keeps the plain not-found payload — the
remediation is only for a foreign prefix. `wl next --json` reports the same
`error_code`, `prefix`, `projects_root` and `remediation` on a
`foreign_dependencies` entry whose prefix no project declares (it stays a
non-blocking coordination note, so the dependent remains selectable).

**Automatic unblocking:** Dependents are automatically unblocked when all their blockers
become inactive (completed, deleted, or moved to a non-blocking stage such as `in_review`
or `done`). This reconciliation happens via `db.update()` and
`db.delete()` — any status or stage change triggers the reconciliation logic. See
[Dependency Reconciliation](docs/dependency-reconciliation.md) for developer details.

Examples:

```sh
wl dep add WL-ABC123 WL-DEF456
wl dep rm WL-ABC123 WL-DEF456
wl dep list WL-ABC123
wl --json dep add WL-ABC123 WL-DEF456
```

---

## Status

Status commands help you inspect and discover work: listing items, viewing details, finding the next thing to work on, and seeing recent or in-progress items. Use these when triaging, planning a day, or preparing handoffs.

### `show` [options] <id>

Show details for a single work item.

Options:

`-c, --children` — Also display descendants in a tree layout (optional).
`--prefix <prefix>` (optional)
`--no-icons` — Disable icon rendering for clean text output. When icons are disabled, priority and status display as plain text (e.g., `[CRIT]`, `[OPEN]`) instead of emoji. This is useful for scripting or copy-paste operations.
`--exact` — Force strict exact-match only (skip the tolerant substring fallback).

#### Tolerant ID resolution

`wl show` resolves work-item IDs with a two-tier strategy:

1. **Exact match** — `normalizeCliId` normalises the ID (adds prefix if missing,
   normalises case/prefix). If an item with that normalised ID exists, it is
   returned.
2. **Substring fallback** — If no exact match is found and `--exact` is *not*
   specified, the CLI scans all item IDs for a **case-insensitive substring**
   match. When exactly one item matches, it is returned transparently. When
   multiple items match, the CLI reports an `ambiguous-match` error listing the
   candidate IDs so the caller can disambiguate. When nothing matches, the
   CLI reports "Work item not found" (same as before).

This tolerant resolution is especially useful for agent tooling that may hold
truncated, case-differing, or partial ID references.

The `--exact` flag disables the substring fallback, restoring strict
exact-match semantics for callers that need deterministic behaviour.

#### JSON error formats

When `--json` is used the error output is always valid JSON:

- **Ambiguous match** — `{"success": false, "error": "ambiguous-match",
  "candidates": ["WL-XXX1", "WL-XXX2"]}`
- **Not found** — `{"success": false, "error": "Work item not found: <id>"}`

The output always includes `Risk` and `Effort` fields. When a field has no value a placeholder `—` is shown so the field is consistently visible for triage and prioritization.

#### Acceptance criteria

`wl show` renders the item's acceptance criteria from the `acceptance_criteria`
table — in position order, each with its status and, for a `modified` row, its
original wording and justification. In `--json` mode the item carries an
`acceptanceCriteria` array, and `--children` adds an
`acceptanceCriteriaByItemId` map for the displayed descendants, so a consumer
needs no second query (WL-0MWXJH2DA007IGC2). For an item with no table rows — an
unmigrated store, or an item created before the back-fill reached it — `wl show`
falls back to the `## Acceptance Criteria` prose section; see the
[acceptance-criteria contract](docs/dev/acceptance-criteria.md#interim-compatibility-rule).

Examples:

```sh
wl show WL-ABC123
wl --json show WL-ABC123
wl show WL-ABC123 -c
wl show WL-ABC          # tolerant: resolves if unique substring
wl --json show WL-ABC   # tolerant JSON output
wl show --exact WL-ABC  # strict: fails if not an exact match
```

### `worklist` [options]

One consolidated read of every subset a worklist UI needs — the response a
Herdr pane otherwise assembles from five separate `wl` processes per refresh
tick. It opens the database **once** and returns the critical, review-queue,
in-progress-root, blocked-root and browse-feed subsets in a single JSON
payload (WL-0MVI0HX58009JJRF, parent WL-0MVGYLU0S004WZUS).

**Pure read.** `worklist` never re-sorts and never writes, so the payload is a
deterministic function of `(DB state, argv)` and is served from the shared
read cache as **one** entry (WL-0MVI0IS6Y0028KTO). It is also classified as a
pure read by the CLI write-invalidation hook, so it never bumps the cache state
counter.

```sh
wl worklist --json                 # 20 browse-feed items (default)
wl worklist --json -n 40           # a wider browse window
wl --worklog-dir /proj/.worklog worklist --json
```

Options:

- `-n, --number <n>` — browse-feed window size (default `20`). Bounds **only**
  the `browse` subset; the four mandatory subsets are always complete.
- `--include-not-started` — show not-yet-started items in every subset
  (excluded by default; `in-progress` rows are always kept and marked).
- `--starts-before <ISO-8601>` — opt in and bound the window to items starting
  before this instant.
- `--prefix <prefix>` — override the default work-item prefix.

Payload (stable — the Herdr fetcher caches it verbatim and parses it directly,
WL-0MVI0IT4S0070G78):

```jsonc
{
  "success": true,
  "worklogDir": "/abs/path/.worklog",   // resolved worklog dir (honours --worklog-dir)
  "requestedCount": 20,                 // the -n value that was used
  "subsets": {
    // priority critical, status open|in-progress|blocked|completed, ALL parent
    // levels — the discovery feed; the top-level-only rule lives in the Herdr
    // consumer (see below)
    "critical":        [ /* WorkItem[] */ ],
    // status completed|in-progress, stage in_review, root-only
    "reviewQueue":     [ /* WorkItem[] */ ],
    // status in-progress, root-only
    "inProgressRoots": [ /* WorkItem[] */ ],
    // status blocked, root-only
    "blockedRoots":    [ /* WorkItem[] */ ],
    // identical to `wl next -n <count> --include-in-progress --include-blocked --no-re-sort --json`
    "browse":          [ /* { workItem, reason, group?, groupLabel? }[] */ ]
  }
}
```

Every subset key is always present — an empty array, never omitted. Items carry
the same enrichment `wl list --json` emits (`auditResult`, `auditedAt`,
`fingerprint`, `currentFingerprint`, `childCount`), and the list subsets use the
same filter expressions and hierarchy ordering as the equivalent `wl list`
invocations. `browse` is item-for-item and order-for-order identical to
`wl next` with the same browse window and `--no-re-sort`.

The `critical` subset is deliberately **all parent levels** (it is the only
mandatory subset without `rootOnly`): it doubles as the discovery feed that
lets the Herdr layer find the parents of still-actionable critical children.
Rendering nothing but roots at the top level — critical items included — is a
Herdr-side rule: the plugin hides a critical child and substitutes its root
ancestor, so the work stays reachable without duplicating a row
(WL-0MVN4WESM007T4XI, `packages/herdr/README.md` § *Selection List
Behaviour*). Other consumers of `wl worklist` and of
`wl list --priority critical` (e.g. the ship critical-items gate) still see
child items.

### `next` [options]

Suggest the next work item(s) to work on. Non-actionable items (deleted, completed, in-review, in-progress, dependency-blocked) are excluded by default.

#### Hierarchy-aware selection

`wl next` is strictly root-only: it returns **parent items** only and never returns an item with a `parentId` set. For example, if an epic has open child tasks, `wl next` returns the epic itself — never one of its children. This surfaces the high-level unit of work for you to claim, after which you can work on its sub-tasks (reachable via `wl list --parent <id>` or drill-down in the TUIs).

Leaf items (items without children, or whose children are all completed) continue to be returned normally. **Orphan promotion is removed** — children whose parent is completed, deleted, or otherwise absent from the candidate pool are hidden entirely and are NOT promoted to root level. Such children remain reachable via `wl list --parent <id>`, `wl show`, and search.

Items whose parent (or ancestor) has status `in-progress` are **not** returned — the entire in-progress subtree is skipped from `wl next` recommendations. This includes critical-priority children.

**An epic's readiness is derived from its children.** An item that has non-closed children but no *startable* child — every child dependency-blocked, or inside an in-progress subtree — is not returned, even though the epic's own `status` stays `open` and it owns no blocking edge. A child blocked by an unresolved cross-project target holds its epic too (fail closed). The hold is a **read-time derivation**: no status, stage or dependency edge is written, so unblocking one child makes the very next read offer the epic again. Pass `--include-blocked` to inspect such an epic anyway; the same gate applies to `wl worklist` and batch mode, and leaves leaves (and items whose children are all closed) untouched.

**Parent cycles are tolerated on read and refused on write.** A row whose
`parentId` points at itself, or that otherwise closes a parent cycle, cannot
make `wl next` or `wl worklist` loop: the selection skips the offending item
and the command still returns (WL-0MXQU2BOH0005I33). `wl create` and
`wl update` refuse to write a `parentId` that would place an item inside a
parent cycle; the bulk write paths (`wl import`, sync import/upsert) instead
repair a cycle-forming row by clearing its `parentId` and reporting the item,
so a corrupt snapshot can still be restored for recovery
(WL-0MY7ZUGZ10050Q30).

A worked cycle, with an epic (`PROJ-EPIC`) whose two children each depend on an
open blocker:

```sh
# Both children held: the epic is not offered (its blockers compete instead).
$ wl next --json
{ "success": true, "workItem": { "id": "PROJ-B1", ... },
  "reason": "Blocking issue for ... PROJ-C1" }

# Inspect it deliberately: the hold names the children and their edges.
$ wl next --include-blocked --json
{ "success": true,
  "workItem": { "id": "PROJ-EPIC", ... },
  "child_readiness": { "id": "PROJ-EPIC", "holding_children": [
    { "id": "PROJ-C1", "status": "blocked", "blockers": ["PROJ-B1"] },
    { "id": "PROJ-C2", "status": "blocked", "blockers": ["PROJ-B2"] } ] } }

# One blocker reaches a closing stage: the epic is a candidate again, with no
# write by the hold itself (`child_readiness` is now omitted).
$ wl next --json
{ "success": true, "workItem": { "id": "PROJ-EPIC", ... },
  "reason": "Next open item by sort_index (priority high)" }
```

A batch read (`wl next -n <count> --json`) reports the held epics beside the
feed instead, as `held_items` — every open held epic with its
`holding_children` — so a dispatcher or a report citing the selection payload
can name what the gate excluded rather than showing a bare absence. The key is
omitted when nothing is held; the single-item shape never carries `held_items`,
and an item that is not held never carries `child_readiness`, so every other
payload stays byte-identical.

In blocker-surfacing and critical-escalation paths, child blockers are never returned directly: a child blocker whose parent is a selectable actionable root is surfaced as that parent instead, and a child blocker whose parent is not selectable is hidden entirely (returning null with a clear reason when no other work is available).

In batch mode (`-n <count>`), children of returned parents are also excluded from subsequent results, ensuring the batch never contains items from the same subtree.

#### Risk / effort filters

`--risk <level>` and `--effort <level>` restrict candidates with **at-most** ordinal
semantics (WL-0MSMAIP5F003WAGG):

- Risk: `low` < `medium` < `high` < `severe` (alias `critical`). `--risk low` matches only
  Low-risk items; `--risk medium` matches Low and Medium; and so on.
- Effort: `extra-small`/`xs` < `small`/`s` < `medium`/`m` < `large`/`l` <
  `extra-large`/`xl`. `--effort small` matches Extra Small and Small items;
  both the short (`XS`, `S`, …) and long-form (`Extra Small`, `Small`, …)
  spellings are recognized, case-insensitively.
- **Fail-closed:** items with unset/empty risk or effort never match — an
  absent estimate is not "≤ low/small".
- Filters compose with `--stage`, priority selection, and the existing
  dependency-blocked exclusion, and apply to surfaced blockers too.

```sh
wl next --stage plan_complete --risk low --effort small
wl next --stage plan_complete --risk low --effort small -n 10
```

#### Automatic re-sort

By default, `wl next` re-sorts all active items by score before selecting candidates. This ensures that recently created or re-prioritized items are immediately reflected in the selection order without requiring a manual `wl re-sort`. The re-sort uses the same scoring logic as `wl re-sort` (priority weight, age, and optional recency policy).

Pass `--no-re-sort` to skip the automatic re-sort and preserve the current `sort_index` order. This is useful when you have manually adjusted `sort_index` values and want to preserve that ordering. `WL_NO_AUTO_RESORT=1` has the same effect for the automatic re-sort step.

The `--recency-policy` flag controls how recently updated items are weighted during the re-sort step. The default is `ignore` (no recency bias).

#### Ranking precedence

When multiple candidate items exist, `wl next` ranks them using the following criteria (highest weight first):

1. **Priority** — higher-priority items always rank above lower-priority items. **`critical` is a hard top tier that no other boost can overtake.**
2. **Audit-not-ready tier (WL-0MTH7G2O1004BHN5)** — any non-critical item with a **fresh** audit (`readyToClose === false` and fresh per the shared `isAuditFresh` predicate) that is not ready to close is ranked **ahead of every unaudited / ready-to-close / stale non-critical item**, regardless of base priority (high/medium/low) and regardless of age/effort/recency. The tier is second only to `critical`. Missing audit, `readyToClose === true`, or stale audits receive no boost. Freshness is the single shared definition; with no fingerprint available the one-sided fallback time gate applies — fresh iff `auditedAt > updatedAt - 60 s`, i.e. an audit at or after the content timestamp is fresh (WL-0MUBVH7ZR009PP80). The same tier governs `wl re-sort`/`reSort` and `wl next --no-re-sort` (via the `selectBySortIndex` stale-index prefix) and `wl next --json` ordering.
3. **Blocks high-priority work** — among equal-tier candidates, an item that is a prerequisite for a `high` or `critical` downstream item is preferred. This ensures that unblocking high-value work takes precedence over unrelated tasks at the same priority.
4. **Blocked penalty** — items with active dependency blockers are excluded by default (see `--include-blocked`).
5. **Tie-breakers** — sort_index, then age (older items first) break remaining ties.

Items with `status: 'blocked'` that have `critical` priority trigger a special escalation path: their direct blockers are surfaced immediately, bypassing the general ranking logic. Blocked `critical` items that are children of an open parent are still escalated — the parent item's blockers will be surfaced if the critical child is in its tree. Child blockers are never returned directly (see "Hierarchy-aware selection" above).

#### Backward compatibility

The `--include-blocked` flag behavior is unchanged. The ranking boost only affects ordering among candidates that are already considered (i.e., unblocked items by default).

The JSON output schema is unchanged — only the selection behavior differs: only root items (parents) are now returned instead of children.

Options:

`-a, --assignee <assignee>` (optional)
`--stage <stage>` — Filter by stage: `idea`, `intake_complete`, `plan_complete`, `in_progress`, `in_review`, `done` (optional).
`--search <term>` (optional)
`-n, --number <n>` — Number of items to return (optional; default: `1`).
`-g, --groups <n>` — Number of parallel-safe groups to identify (optional; default: `3`). Only meaningful when `-n > 1`. Groups items by **priority band first**, then stage and file-path conflicts extracted from their descriptions, placing items that affect different files in the same group and conflicting items in separate groups. Sections render band-first (`critical` → `high` → `medium` → `low` → `In Review`), so a `high` item never appears below a `medium` item whatever its stage. Items with priority `critical` are partitioned into `Critical Group N` file-path conflict groups at the top; each other band is split into `<Band> Group N`, `<Band> Idea` and `<Band> Other` sections. See "Parallel-safe grouping" below.
`--include-blocked` — Include dependency-blocked items (excluded by default).
`--include-not-started` — Include not-yet-started items (`startOn` in the future), which are excluded by default (see *Scheduling with `startOn`*).
`--starts-before <ISO-8601>` — Include not-yet-started items starting before this instant (opts in and bounds the window).
`--no-re-sort` — Skip automatic re-sort before selection, preserving current `sort_index` order (optional).
`--re-sort-sync` — Force a synchronous (blocking) re-sort when automatic re-sort is triggered. By default automatic re-sorts are run asynchronously to avoid blocking interactive commands.
`--recency-policy <policy>` — Recency handling for the re-sort step: `prefer`, `avoid`, or `ignore` (optional; default: `ignore`).
`--prefix <prefix>` (optional)

#### JSON output (`--json`)

When using `--json` mode with a single item result, the output contains:

- `success` (boolean)
- `workItem` (object) — the work item fields including:
  - Standard fields: `id`, `title`, `description`, `status`, `priority`, `sortIndex`, `createdAt`, `updatedAt`, `tags`, `assignee`, `stage`, `parentId`, etc.
  - `auditResult` — the audit readiness value (`true`, `false`, or `null`).
  - `childCount` (integer) — number of direct children for this work item. Items with no children return `0`.
- `reason` (string) — the selection reason.
- `child_readiness` (object, optional) — the item's own child-derived hold, present only when its children are all held: `{ id, holding_children: [{ id, status, blockers }] }`, where `blockers` are the dependency-edge target ids holding that child. Only reachable for a held epic, i.e. under `--include-blocked` (see *Hierarchy-aware selection*).

When requesting multiple items (`-n <count>`) with grouping enabled (the default when `-n > 1`), each result entry includes an additional `group` field:

- `group` (integer) — the 1-indexed group number this item belongs to (only present when `-n > 1`).

When requesting multiple items (`-n <count>`), the output wraps results in:

- `success` (boolean)
- `count` (integer) — number of results returned.
- `requested` (integer) — the requested count.
- `results` (array) — array of result objects, each with `workItem` (including `childCount`), `reason`, and optionally `group`.
- `held_items` (array, optional) — every open epic held by child readiness in the store, as `{ id, holding_children: [{ id, blockers }] }`; omitted when nothing is held. The per-item `results`/`workItems` shape is unchanged.
- `note` (string, optional) — note about available vs requested counts.

#### Parallel-safe grouping

When `-n > 1`, `wl next` automatically groups items into parallel-safe groups based on priority, stage, and file-path conflicts extracted from each item's description. The `--groups/-g` option controls the number of file-path-based groups (default: `3`).

Sections are bucketed by **priority band first**: `critical` → `high` → `medium` → `low` → `In Review`. Stage only sub-divides inside a band, so a high-priority idea always renders above a medium-priority planned item (the old stage-first inversion is gone).

The grouping algorithm uses a greedy first-fit strategy within each band:

1. Extract file paths from each item's description using a `**Key Files:**` section convention (see [docs/FILE_PATH_CONVENTION.md](docs/FILE_PATH_CONVENTION.md) for the full specification).
2. **Canonicalise the input order** before packing, using a purely content-derived key: priority (high → medium → low) → stage sub-order (actively-worked → `plan_complete` → `intake_complete` → `idea` → remaining) → id. Timestamps (`updatedAt`) are never part of the key, so packing is order-independent (WL-0MVVLBTTP003Y4XO).
3. **Critical priority items** are partitioned first into `Critical Group N` file-path conflict groups at the very top.
4. For each of the `high`, `medium` and `low` bands, the band's actively-worked (`status: in-progress`), `plan_complete` and `intake_complete` items are partitioned into `<Band> Group N` file-path conflict groups, with the label counter restarting at `1` in each band.
5. The band's `idea` items are placed together in a single `<Band> Idea` group.
6. The band's items with unknown/custom stages (e.g. `done`) are placed together in a single `<Band> Other` group (no file-overlap splitting). This is a safety net; it is empty for all canonical stages in the default selection list.
7. `in_review` items are placed in a single "In Review" group, last, whatever their priority.

The group display order is:
1. **Critical Group N** — critical items partitioned by file-path conflicts (items sharing a file path land in different groups; items with unknown paths get singleton groups).
2. **High / Medium / Low bands**, each contributing in turn:
   - **<Band> Group N** — actively-worked + plan_complete + intake_complete items partitioned by file-path conflicts. Within each group, items sort by **priority first (high → medium → low)**, then by the stage sub-order (actively-worked → `plan_complete` → `intake_complete` → remaining, with no headings between the sub-groups), then by id. The same within-group ordering applies inside each Critical Group N.
   - **<Band> Idea** — single group, sorted by priority.
   - **<Band> Other** — single group for items with unknown/custom stages.
3. **In Review** — single group (last), pinning every `in_review` item regardless of priority.

**Stability.** Grouping is a content-deterministic function of the item set: the same items with the same key files, priority and stage/status always land in the same groups, regardless of the order the database happened to return them in. An item only changes group when a material input changes — its `**Key Files:**` section, its priority, its stage/status, or the item set itself (an item added or removed). Comment or audit churn (`updatedAt`) never moves an item, and within a group priorities never interleave (every high item ranks ahead of every medium item, which ranks ahead of every low item).

In JSON output (`--json` with `-n > 1`), each result entry includes a `group` field (integer, 1-indexed) indicating the group assignment.

In human-readable output, group headings (e.g., `── Critical Group 1 ──`, `── High Group 1 ──`, `── Medium Idea ──`, `── Low Other ──`, `── In Review ──`) are displayed between groups.

The Herdr plugin's Worklog selection list renders the same band-first sections. The two implementations are maintained as deliberate hand-synchronised copies (`src/commands/grouping.ts` and `packages/herdr/src/grouping.ts`), and `tests/grouping-parity.test.ts` keeps them in step by asserting identical group assignments for a shared fixture.

To specify a custom number of groups:

```sh
wl next -n 10 -g 5
```

Examples:

```sh
wl next
wl next -n 3
wl next -n 10 -g 4
wl next -a alice --search "bug"
wl next --stage idea
wl next --stage in_progress
wl next --risk low --effort small
wl next --stage plan_complete --risk low --effort small -n 10
wl next --include-blocked
wl next --no-re-sort
wl next --recency-policy prefer
```

### `in-progress` [options]

List all in-progress work items in a dependency tree.

Options:

`-a, --assignee <assignee>` — Filter by assignee (optional).
`--prefix <prefix>` — Override the default prefix (optional).

An in-progress item is **never** filtered by `startOn` — a started item has
already started, even if its scheduled instant is still in the future. Such a
row is shown with the `[not started until …]` marker (and `notStarted: true` in
JSON) so the reason it is not yet dispatchable is visible.

Examples:

```sh
wl in-progress
wl in-progress -a alice
```

### `recent` [options]

Show most recently changed work items.

Options:

`-n, --number <n>` — Number of recent items to show (optional).
`-c, --children` — Also show children (optional).
`--include-not-started` — Include items whose `startOn` is in the future (excluded by default; the filter is applied before the window is sliced).
`--starts-before <ISO-8601>` — Include not-yet-started items starting before this instant.
`--prefix <prefix>` — Override the default prefix (optional).

Examples:

```sh
wl recent
wl recent -n 10
wl recent -c
```

### `list` [options] [search]

List work items, optionally filtered and/or full-text searched.

Options:

`-s, --status <status>` (optional)
`-p, --priority <priority>` (optional)
`--parent <id>` — Filter by parent ID (direct children only) (optional).
`--root-only` — Show only root-level items (items with no parent). Mutually exclusive with `--parent` (optional).
`--tags <tags>` (optional)
`-a, --assignee <assignee>` (optional)
`-n, --number <n>` (optional) — Limit the number of items returned
`--stage <stage>` (optional)
`--deleted` (optional) — Include items with `deleted` status in the output (hidden by default).
`--needs-producer-review [value]` (optional; defaults to `true` when omitted; accepts true|false|yes|no)
`--include-not-started` (optional) — Include items whose `startOn` is in the future (excluded by default).
`--starts-before <ISO-8601>` (optional) — Include not-yet-started items starting before this instant
`--finding-key <key>` (optional) — Filter by exact machine-readable finding identity (WL-0MYA7R9K1006P6UQ): the same accepted form and validation as `create`/`update` (`<rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>]`). Served by the indexed lookup on `workitems(findingKey)` (`idx_workitems_findingKey`), not a description scan. Pass `--finding-key ""` to select the unkeyed items. See *Finding identity (`findingKey`)* above.
`--prefix <prefix>` (optional)
`--no-icons` (optional) — Disable icon rendering for clean text output. When icons are disabled, priority and status display as plain text (e.g., `[CRIT]`, `[OPEN]`) instead of emoji. This is useful for scripting or copy-paste operations.
`--json` (optional)

Examples:

```sh
wl list
wl list -s open -p high
wl list -s open,in-progress    # status is open OR in-progress
wl list --status open,completed,blocked
wl list -s open,in-progress --stage in_review  # status AND stage filters
wl list --root-only            # root items only (no parents)
wl list --root-only -p critical
wl search "signup"
wl -F concise list -s in-progress
wl --json list -s open --tags backlog
wl list --needs-producer-review
```

When `--json` is used, each work item includes the audit enrichment fields
`auditResult`, `auditedAt`, and `fingerprint` (from the `audit_results`
table), plus `currentFingerprint` — the canonical content fingerprint (schema
2) of the item's *current* content (its own `title` + `description` only, no
git state — matching the audit skill's algorithm).
`currentFingerprint` is computed only for items that carry a stored
`fingerprint`; it is `null` otherwise. Comparing `fingerprint` with
`currentFingerprint` is the primary `isAuditFresh` gate, so a fresh audit
stays fresh across `updatedAt` churn (WL-0MUN7QWFP0010EQC,
WL-0MVK5SWZE00254Y7). Like the other enrichment fields, `currentFingerprint`
is omitted when an explicit `--fields` projection is active.

---

### `search` <query> [options]

Full-text search over work items using FTS5 (title, description, comments, tags). Returns ranked results with relevance snippets. Falls back to application-level search when FTS5 is unavailable.

**Semantic search:** When the `--semantic` flag is used, results are blended with
embedding-based similarity (cosine similarity) for conceptually related results
beyond exact keyword matches. Requires an OpenAI-compatible embedding provider
configured via the `OPENAI_API_KEY` environment variable. Semantic search
enhancement degrades gracefully when no embedder is configured.

**ID-aware search:** Queries that contain work item IDs (full, partial, or unprefixed) are detected automatically:

- **Exact ID** — `wl search WL-0MM0AN2IT0OOC2TW` returns the matching item as the top result.
- **Unprefixed ID** — `wl search 0MM0AN2IT0OOC2TW` resolves using the repository's configured prefix (e.g. `WL`) and behaves the same as the prefixed form.
- **Partial ID** — Tokens of 8+ alphanumeric characters are matched as substrings against all work item IDs; partial matches appear below exact matches.
- **Mixed queries** — `wl search WL-XXXXX some text` returns the ID match first, followed by FTS results for the full query (duplicates removed).

**Fresh index:** The FTS index is updated on every save path — creating/updating items, adding/updating/deleting comments, `import`, `upsert-items`, and status reconciliation — so `wl search` always reflects the latest data without a manual `--rebuild-index`.

**Quoting punctuated terms:** Unquoted punctuated terms (version strings like `v0.1.11`, file paths like `src/lib/util.ts`, and IDs) are not valid FTS5 syntax, so the command auto-quotes the query as a phrase and prints a **warning** (also emitted as a `warning` field in `--json` output) — it is never a silent empty result. If auto-quoting also fails, the command exits non-zero with `Invalid search query: ...`. To search a literal punctuated phrase explicitly, quote it yourself: `wl search "v0.1.11"`. Genuinely zero-match queries return "No results found." with no warning.

Options:

`-s, --status <status>` (optional) — Filter results by status
`-p, --priority <priority>` (optional) — Filter by priority
`--parent <id>` (optional) — Filter results by parent work item id
`--tags <tags>` (optional) — Filter by tags (comma-separated)
`-a, --assignee <assignee>` (optional) — Filter by assignee
`--stage <stage>` (optional) — Filter by stage
`--deleted` (optional) — Include deleted items in results
`--needs-producer-review [value]` (optional) — Filter by needsProducerReview flag (true|false|yes|no; default true when omitted)
`--issue-type <type>` (optional) — Filter by issue type
`--include-not-started` (optional) — Include matches whose `startOn` is in the future (excluded by default; the ranked list is filtered after semantic fusion)
`--starts-before <ISO-8601>` (optional) — Include not-yet-started matches starting before this instant
`-l, --limit <n>` (optional) — Maximum number of results (default: 20)
`--rebuild-index` (optional) — Rebuild the FTS index from scratch before searching
`--semantic` (optional) — Enable hybrid lexical+semantic search. Blends FTS BM25
scores with embedding cosine similarity using configurable weights (default 50/50).
Query embeddings are cached in-memory to avoid redundant API calls.
`--semantic-only` (optional) — Return only semantic (embedding-based) results.
Requires an embedder; errors if OPENAI_API_KEY is not set.
`--prefix <prefix>` (optional)
`--json` (optional) — Output structured JSON with `id`, `title`, `status`, `priority`, `score`, `snippet`, `matchedField`. When the query was auto-quoted as a phrase (invalid FTS5 syntax), a `warning` field is included. When `--semantic` is used, includes `semanticAvailable: true/false`.

Examples:

```sh
wl search "database corruption"
wl search "memory leak" --status open
wl search "bug" --priority high --assignee alice
wl search "migration" --stage in_progress
wl search "authentication" --tags security,auth --limit 5
wl search "feature" --issue-type epic
wl search "review" --needs-producer-review
wl --json search "cli refactor"
wl search "rebuild" --rebuild-index

# Semantic search
wl search "performance optimization" --semantic
wl search "authentication flow" --semantic-only
wl --json search "data validation" --semantic

# ID-aware search
wl search WL-0MM0AN2IT0OOC2TW              # exact ID lookup
wl search 0MM0AN2IT0OOC2TW                  # unprefixed ID (prefix resolved automatically)
wl search 0MM0AN2I                           # partial ID substring match (>= 8 chars)
wl --json search WL-0MM0AN2IT0OOC2TW        # JSON output with ID match as top result
```

---

## Team

Team commands support sharing and synchronization of the canonical worklog with teammates and external systems. Use these to sync with the repository's canonical JSONL ref, and mirror data to/from GitHub Issues. Export and import commands are listed after sync and GitHub commands.

### `sync` [options]

Sync local worklog data with the canonical JSONL ref in git (pull, merge, push).

Concurrent syncs are serialized: `wl sync` holds a process-level file lock on
`.worklog/worklog-data.jsonl.lock` (O_EXCL mutex with stale-lock cleanup) for
the duration of the pull/merge/push. At most one sync runs per worklog at a
time; a second sync waits up to 30s for the lock (then reports a clear error
and exits non-zero) unless `--if-idle` is given, in which case it skips
(exit 0, `skipped: true`). See also `wl unlock` for manual stale-lock
removal.

Important options:

- `-f, --file <filepath>` — Data file path (optional; default: configured data path, commonly `.worklog/worklog-data.jsonl`).
- `--git-remote <remote>` — Git remote to use (optional; default: `origin` or value from configuration).
- `--git-branch <ref>` — Git ref to store worklog data (optional; default: `refs/worklog/data` or value from configuration).
- `--no-push` — Skip pushing changes (optional).
- `--dry-run` — Preview changes without modifying local state or git (optional).
- `--if-idle` — Lock-aware guard for auto-sync spawners: skip (exit 0, JSON `skipped: true`) if another sync is already in progress. Prevents lock-storm process pile-up from multiple panes/TUI instances. Stale locks are still cleaned first. Manual syncs should omit this flag to keep the wait-for-lock behavior.
- `--prefix <prefix>` — Operate on a specific prefix (optional).
- `--no-re-sort` / `--re-sort-sync` — the post-sync automatic re-sort is bounded (`WL_AUTO_RESORT_MAX_ROWS`, default 50) and opt-out (`--no-re-sort` or `WL_NO_AUTO_RESORT=1`); `--re-sort-sync` runs a bounded re-sort synchronously instead of in the background.

Examples:

```sh
wl sync --dry-run
wl sync --git-remote origin --git-branch refs/worklog/data
```

Diagnostics:

```sh
wl sync debug
wl --json sync debug
wl sync debug --git-remote upstream --git-branch refs/worklog/custom
wl sync debug --file /other/project/.worklog/worklog-data.jsonl --prefix OTHER
```

`sync debug` reports which data file, prefix, remote and ref a sync would use,
and accepts `-f, --file <filepath>`, `--prefix <prefix>`, `--git-remote
<remote>` and `--git-branch <ref>` to diagnose a non-default layout. The
supplied values (given before or after `debug`) are the ones reported and the
ones actually used: `--file` selects the data file both the local and the
remote inspections read, `--prefix` selects the prefix a sync would resolve for
the store, and the git flags select the remote worklog ref that is fetched and
inspected. Text output shows them as `Data file:` / `Prefix:` / `Git remote:` /
`Git ref:`; `--json` as `debug.file` / `debug.prefix` / `debug.git.remote` /
`debug.git.branch` (WL-0MX6OP9WQ0012P9H, WL-0MX6T4END002OJUL). Without the flags
the defaults apply — the resolved data path (including `--worklog-dir`), the
configured prefix, `origin` and `refs/worklog/data`.

#### Held claims and store identity

A sync never downgrades an item that another session is actively working. Items
that are `in-progress` (or carry a non-empty `assignee`) and were active within
`syncClaimHoldTtlHours` (default 24 h, `0` disables) keep their claimed
`status`/`stage` pair **and** their `updatedAt`/`activityAt` when a sync pulls a
stale row for them — the stale row is not re-stamped as the newest row. Newer,
more active transitions (a close, `in_review`, an audit demotion of a completed
item, a reassignment) and attributed deletes still propagate, and a claim older
than the TTL is released. Full behaviour:
[DATA_SYNCING.md](DATA_SYNCING.md#held-claims-are-never-downgraded-by-a-sync).

`--json` reports both the store identity and every refusal:

```json
{
  "success": true,
  "sync": {
    "store": { "worklogDir": "/repo/.worklog", "databasePath": "/repo/.worklog/worklog.db", "secondStore": false },
    "claimHolds": [
      {
        "workItemId": "WL-0ABC",
        "keptStatus": "in-progress", "keptStage": "plan_complete",
        "attemptedStatus": "open", "attemptedStage": "intake_complete",
        "fields": ["status", "stage"],
        "claimAgeHours": 0.42, "ttlHours": 24,
        "reason": "held claim (status+stage downgrade refused): in-progress/plan_complete → open/intake_complete"
      }
    ],
    "summary": { "itemsAdded": 0, "itemsUpdated": 0 }
  }
}
```

`sync.store.secondStore` is `true` when the sync operated on a store inside a
managed worktree (`.worklog/worktrees/<name>`) instead of the main checkout's
store — two stores for one prefix hold independent locks and watermarks. `wl`
refuses to create such a store implicitly and binds to the main checkout
instead (see
[DATA_SYNCING.md](DATA_SYNCING.md#one-store-per-repository-worktrees)).

Example (JSON / dry-run):

```sh
wl --json sync --dry-run
```

### `github` | `gh` (subcommands)

Mirror work items and comments with GitHub Issues.

Subcommands:

- `push` — Mirror work items to GitHub Issues. Options: `--repo <owner/name>`, `--label-prefix <prefix>`, `--prefix <prefix>`.
   Additional push options:

   - `--all` — Force a full push of all items, ignoring the last-push timestamp. Useful when you want to re-sync everything.
   - `--force` — **Deprecated** alias for `--all`. Bypass the pre-filter and process all work items regardless of whether they changed since the last push.
   - `--no-update-timestamp` — Do not write the repository last-push timestamp after a successful push. Use this when you want to run a push but avoid advancing the "last pushed" watermark.
- `import` — Import updates from GitHub Issues. Options: `--repo <owner/name>`, `--label-prefix <prefix>`, `--since <ISO timestamp>`, `--create-new`, `--prefix <prefix>`.
- `delegate <id>` — Delegate a work item to GitHub Copilot. Pushes the item to GitHub, assigns the resulting issue to `@copilot`, and updates local status/assignee. Options: `--repo <owner/name>`, `--label-prefix <prefix>`. Delegation is refused when the item has a non-empty `assignee` (the scheduling hold): release it with `wl update <id> --assignee ""` first. In the TUI, press **g** on a focused item for the same flow with a confirmation modal.

Examples:

```sh
wl github push --repo myorg/myrepo
wl gh import --repo myorg/myrepo --since 2025-12-01T00:00:00Z --create-new

# Force a full re-sync (bypass pre-filter)
wl github push --repo myorg/myrepo --all

# Push but do not update the recorded last-push timestamp
wl github push --repo myorg/myrepo --no-update-timestamp
```

Example (JSON / label prefix):

```sh
wl --json github push --repo myorg/myrepo --label-prefix wl:
wl --json gh import --repo myorg/myrepo --since 2025-12-01T00:00:00Z --create-new
```

Notes on defaults and behavior:

- `--repo <owner/name>` — Optional; if omitted the command will attempt to read the repo from config or infer it from the git remote.
- `--label-prefix <prefix>` — Optional; default label prefix is `wl:`.
- `--since <ISO timestamp>` — Optional; when provided `import` only considers issues updated since that timestamp.
- `--create-new` (import only) — Optional flag; when set the importer will create new work items for unmarked GitHub issues. Default behavior: enabled unless `githubImportCreateNew` is explicitly set to `false` in configuration.

### `project` (subcommands)

Inspect the sibling projects `wl` discovered for cross-repo dependencies, and
clone a missing one so its work items can be depended on.

Subcommands:

- `list` — Print the `prefix → path` map of discovered projects, sorted by
  prefix. Options: `--projects-root <path>` (override the configured projects
  root for this run).
- `add <prefix>` — Clone a project into the projects root and record its
  `prefix → path/gitUrl` mapping in this checkout's `.worklog/config.yaml`.
  Options:
  - `--git-url <url>` — Repository URL to clone. Required unless
    `--interactive` is passed.
  - `--path <dir>` — Clone target directory (default:
    `<projectsRoot>/<prefix-lowercased>`). Relative paths resolve against the
    current directory.
  - `--interactive` — Prompt for the git URL when `--git-url` is omitted. This
    is the **only** path that reads stdin: agents cannot answer prompts, so a
    run without `--git-url` and without this flag fails deterministically
    (`error_code: "missing_git_url"`).
  - `--projects-root <path>` — Override the projects root to clone into.

The scan behind `list` is the single implementation used by the whole
framework (`src/cross-repo/project-registry.ts`): it reads the immediate
subdirectories of the projects root once and keeps only **git repositories**
that hold a **genuine** worklog store (`.worklog/initialized` or
`.worklog/worklog.db`). Hidden folders, non-git folders and worktree-shaped
stubs (only the tracked `.worklog/config.yaml`) are excluded. The projects
root is the `projectsRoot` key in `.worklog/config.yaml`, defaulting to the
parent of the current checkout — see
[`CONFIG.md`](CONFIG.md#cross-repo-project-discovery-projectsroot).

A prefix declared by more than one project is reported as **ambiguous** — both
paths are shown and no owner is guessed. A missing or unreadable projects root
prints a warning and an empty list (never an error).

`project list --json` output shape:

```json
{
  "success": true,
  "projectsRoot": "/home/me/projects",
  "projects": [
    { "prefix": "ALPHA", "path": "/home/me/projects/alpha", "ambiguous": false },
    { "prefix": "DUP", "path": null, "ambiguous": true }
  ],
  "warnings": []
}
```

#### `project add` behaviour

`wl project add` is the remediation for an `unknown_project` dependency error
(see [`dep`](#dep-subcommands)): it makes the missing project present at the
location discovery scans and records the mapping explicitly.

- **Clone only when absent.** An existing directory is never re-cloned: a
  second run against a correct clone is a no-op that reports
  `"cloned": false`, keeps the clone (untracked files included) and re-records
  the same mapping.
- **Prefix validation.** The cloned (or existing) checkout's
  `.worklog/config.yaml` must declare the requested prefix. A mismatch exits
  non-zero with `error_code: "prefix_mismatch"`, names both prefixes, removes a
  clone it just made and records **no** mapping.
- **Clone failure.** An unreachable URL exits non-zero with
  `error_code: "clone_failed"`; a partial clone directory is removed and no
  mapping is recorded.
- **Credentials.** `git clone` runs with the operator's existing git
  configuration; the command never prompts for credentials.
- **Config preservation.** Only the `projects.<PREFIX>` entry is added — every
  other `.worklog/config.yaml` key is preserved.

`--json` success shape:

```json
{
  "success": true,
  "prefix": "GAMMA",
  "path": "/home/me/projects/gamma",
  "gitUrl": "git@github.com:example/gamma.git",
  "cloned": true
}
```

`--json` failure shape (written to stderr, like every CLI error payload):

```json
{
  "success": false,
  "error": "Prefix mismatch: … declares DELTA but GAMMA was requested. No mapping was recorded.",
  "error_code": "prefix_mismatch",
  "prefix": "GAMMA",
  "declared_prefix": "DELTA"
}
```

`error_code` is one of `invalid_prefix`, `missing_git_url`, `invalid_project`,
`prefix_mismatch`, `clone_failed` or `config_error`.

`list` examples:

```sh
wl project list
wl --json project list
wl project list --projects-root /srv/checkouts
```

`add` examples:

```sh
wl project add GAMMA --git-url git@github.com:example/gamma.git
wl --json project add GAMMA --git-url git@github.com:example/gamma.git --path /srv/checkouts/gamma
wl project add GAMMA --interactive   # prompts for the URL (only interactive path)
```

> **Discovery still requires a genuine store.** The recorded mapping is a
> durable record of where the project lives; discovery continues to derive the
> `prefix → path` map from each sibling's own store. A freshly cloned
> repository that has no local `.worklog/worklog.db` yet becomes discoverable
> once its store exists (for example after `wl sync` inside the clone).

### `export` [options]

Export work items and comments to a JSONL file.

Example:

```sh
wl export -f .worklog/worklog-data.jsonl
```

Options:

- `-f, --file <filepath>` — Output file path (optional; default: repository data path, usually `.worklog/worklog-data.jsonl`).
- `--prefix <prefix>` — Operate on a specific prefix (optional).

Example (JSON):

```sh
wl --json export -f .worklog/worklog-data.jsonl
```

### `import` [options]

Import work items and comments from a JSONL file.

An item whose `parentId` is itself, or that closes a parent cycle, is repaired
on import: its `parentId` is cleared (detached) and the repair is named in the
JSON output's `warnings` array (stderr text in non-JSON mode) — the import
still succeeds so a corrupt store can be restored for recovery.

Example:

```sh
wl import -f .worklog/worklog-data.jsonl
```

Options:

- `-f, --file <filepath>` — Input file path (optional; default: repository data path).
- `--prefix <prefix>` — Operate on a specific prefix (optional).

Example (import and verify):

```sh
wl import -f .worklog/worklog-data.jsonl
wl --json list | jq .workItems | head -n 20
```

---

## Maintenance

Maintenance commands are used for one-off migrations and data evolution tasks.

### `migrate` (subcommands)

Run data migrations.

Subcommands:

- `sort-index` — compute `sort_index` values using existing next-item ordering.

Options:

- `--dry-run` — Print the updates without applying them.
- `--gap <gap>` — Integer gap between consecutive `sort_index` values (optional; default: `100`).
- `--prefix <prefix>` — Override the default prefix (optional).

Additionally, database schema upgrades are available via `wl doctor upgrade` (preview with `--dry-run`, apply with `--confirm`).

Examples:

```sh
wl migrate sort-index --dry-run
wl migrate sort-index --gap 100
wl doctor upgrade --dry-run       # Preview pending schema migrations
wl doctor upgrade --confirm       # Apply pending schema migrations (creates backups, requires confirmation)
```

### `doctor` [options]

Validate work items against config-driven status/stage rules. Reports invalid values or incompatible combinations.

`wl doctor` also reports pending schema migrations and outdated git hooks (read-only) and instructs you to run `wl doctor upgrade`; when validation is clean but upgrades are pending, it prints the pending-upgrade notice instead of a bare `Doctor: no issues found.`. The notice is advisory and does not change the exit code.

It also reports a `hooks.not-installed` finding when the worklog-managed git hooks were never installed in the repository's effective hooks directory (`core.hooksPath`, else the common `.git/hooks`) — for example when `wl init` ran before `git init`. The finding names each missing hook and `wl doctor --fix` installs them by reusing the `wl init` installers (additive: a pre-existing non-worklog hook is never overwritten). The probe is silent outside a git work tree and when the hooks are already current.

For detailed migration policy, backup behavior, and CI guidance, see [DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md).

Options:

- `--fix` — Apply safe fixes and prompt for non-safe findings (optional).
- `--prefix <prefix>` — Override the default prefix (optional).
- `--json` — Output findings as JSON (optional).

Subcommands:

- `upgrade [options]` — Preview or apply pending database schema migrations. Options: `--dry-run` (preview without applying), `--confirm` (apply non-interactively).
- `prune [options]` — Prune soft-deleted work items older than a specified age. Options: `--days <n>` (age threshold in days), `--dry-run` (show what would be pruned), `--cascade-children` (destructive opt-in: also hard-delete the live children of a pruned parent; without it a candidate that still has live children is **refused**, reported in `refusedIds`).
- `file-paths [options]` — Check intake-stage items for missing or incorrect `**Key Files:**` sections. Options: `--add-placeholder` (add a placeholder section).
- `foreign-items [options]` — Report work items whose ID prefix does not match the project prefix (cross-project pollution detection). Options: `--dry-run` (read-only; default), `--apply` (hard-delete foreign items with full cascade — destructive, requires explicit opt-in), `--cascade-children` (with `--apply`: also hard-delete own-prefix children of a removed foreign item; without it a foreign item still referenced by an own-prefix live child is **protected**, reported in `protectedIds`), `--push` (after `--apply`, rewrite the remote worklog ref so it contains only own items — destructive; requires `--apply`), `--prefix <prefix>` (override classification prefix).
- `repair [options]` — Report **hybrid rows** (a live `status` — `open`/`in-progress`/`blocked`/`completed` — that still carries a non-empty `deletedBy`/`deleteReason`, making an otherwise-live item invisible and un-updatable) and, with `--apply`, clear the stale attribution so the item becomes live again. Options: `--dry-run` (read-only report; the default), `--apply` (clear `deletedBy`/`deleteReason` on every hybrid row — a normal `db.update` write that re-stamps `updatedAt` and records an audit comment; never a hard delete, and `status === 'deleted'` tombstones are never touched), `--repaired-by <identity>` (author recorded on the audit comment; default the configured git identity), `--prefix <prefix>`.
- `dangling-parents [options]` — Detect items whose `parentId` references a non-existent (hard-deleted, soft-deleted or bogus sentinel) work item and optionally promote them to top-level. Options: `--dry-run` (report only — the default), `--apply` (detach each orphan by setting `parentId` to `null` and record an attribution comment). See [`doctor dangling-parents`](#doctor-dangling-parents-options).
- `prefix [options]` — Preview (default, read-only) or apply a rename of the project's ID prefix, rewriting every ID-bearing record in the SQLite store plus the `prefix:` entry in `.worklog/config.yaml` and writing a revertible rename map. Options: `--to <prefix>` (target prefix; ASCII letters and digits only), `--apply` (request the rename and prompt for an explicit `y`; fails closed without a TTY), `--confirm` (apply without prompting; required for non-interactive runs), `--prefix <prefix>` (override the source prefix). See [`doctor prefix`](#doctor-prefix-options).
- `audit-gaps [options]` — Read-only report of every `completed`/`in_review` item with **no audit record**, showing root vs `child of <parent-id>`, age (from `activityAt`/`updatedAt`), and coverage/waiver status (`uncovered` / `covered` / `waived`). Omits items with a fresh audit; a child covered by a fresh-audited direct parent is reported as `covered`, not flagged. Options: `--prefix <prefix>`. No `--apply` (read-only).
- `cache [options]` — Report or prune the bounded read-cache **state directory** (`<cache-dir>/state`, one small counter file per worklog dir ever seen; see `CONFIG.md`). Options: `--prune` (remove stale counters and enforce the file bound; default is report-only), `--dry-run` (report-only; always wins when combined with `--prune`), `--max-files <n>` (counter bound, default 1000), `--ttl-days <n>` (remove counters untouched for this many days, default 7). Works without a worklog (pure cache hygiene).

Examples:

```sh
wl doctor
wl doctor --fix
wl --json doctor
wl doctor upgrade --dry-run       # Preview pending schema migrations
wl doctor upgrade --confirm       # Apply pending schema migrations
wl doctor prune --days 30         # Prune items deleted more than 30 days ago
wl doctor prune --dry-run         # Preview which items would be pruned
wl doctor stage-sync              # Detect stale status/stage combinations (dry-run)
wl doctor stage-sync --apply      # Fix stale status/stage combinations
wl doctor file-paths                    # Check intake-stage items for **Key Files:** sections
wl doctor file-paths --add-placeholder   # Add placeholder **Key Files:** section to missing items
wl doctor foreign-items                  # Report foreign-prefix work items (read-only)
wl doctor foreign-items --dry-run --json # JSON report of foreign items
wl doctor foreign-items --apply          # Hard-delete foreign items (destructive)
wl doctor foreign-items --apply --push  # Clean DB and rewrite remote worklog ref
wl doctor repair                       # Report live+attribution hybrid rows (read-only; default)
wl doctor repair --dry-run             # Same as the default report
wl doctor repair --apply               # Clear the stale attribution on every hybrid row
wl doctor prefix                        # Preview an ID-prefix rename (read-only; default)
wl doctor prefix --to CC                # Preview renumbering every ID to the CC prefix
wl doctor prefix --to CC --confirm      # Apply the rename (writes a rename map)
wl doctor prefix --to CC --apply        # Interactive apply (prompts; fails closed without a TTY)
wl doctor audit-gaps                    # Report completed/in_review items with no audit (read-only)
wl doctor audit-gaps --json             # Machine-readable audit-gap report
wl doctor cache                         # Report read-cache state counters (dry run)
wl doctor cache --json                  # Machine-readable state report
wl doctor cache --prune                 # Reclaim stale counters and enforce the bound
wl doctor cache --prune --max-files 500 # Custom bound (Pi-class host example)

Known stale combinations detected by `stage-sync`:

| Current | Fix |
|---|---|
| `completed` + `idea` | `completed` + `done` |
| `completed` + `intake_complete` | `completed` + `done` |
| `completed` + `plan_complete` | `completed` + `done` |
| `in-progress` + `idea` | `open` + `idea` |

Notes:

- Default threshold is 30 days. Items with `status: deleted` whose `updatedAt` (or `createdAt` when updatedAt is missing) is older than `--days` are considered for pruning.
- Items linked to GitHub issues (have `githubIssueNumber`) are skipped when the local `updatedAt` is newer than `githubIssueUpdatedAt` to prevent orphaning GitHub issues. The CLI `--json` output will include `skippedIds` when such items are encountered.
```

JSON output is a raw array of findings. Each finding includes:
`checkId`, `type`, `severity`, `itemId`, `message`, `proposedFix`, `safe`, `context`.

When pending upgrades exist, a synthetic finding with `checkId: "upgrade.pending"`
and `type: "pending-upgrade"` is appended additively to the same array (top-level
shape unchanged). Its `context` carries machine-readable pending-upgrade data:
`pendingMigrations`, `pendingMigrationCount`, `outdatedHooks`, and
`outdatedHookCount`. Consumers grouping findings by work item should skip this
entry (`itemId: null`).

When the read-cache state directory holds pruneable counters, a synthetic
finding with `checkId: "read-cache.state"` and `type: "maintenance"` is appended
the same additive way (`itemId: null`); its `message` names the counts and points
at `wl doctor cache` / `wl doctor cache --prune`.

### `doctor dangling-parents` [options]

Detect work items whose `parentId` no longer resolves to a **live** row — a hard-deleted parent, a **soft-deleted** parent (`status: deleted` / non-empty `deletedBy`), or a legacy sentinel such as `WL-NULL` — and optionally promote the stranded children to top-level.

```sh
# Report dangling references (default, read-only)
wl doctor dangling-parents --dry-run

# Machine-readable report
wl --json doctor dangling-parents --dry-run

# Detach every orphan (promote to top-level) and record attribution
wl doctor dangling-parents --apply
```

Options:

- `--dry-run` — Report dangling references without modifying them. This is the default when neither `--dry-run` nor `--apply` is given.
- `--apply` — Detach each orphan by setting its `parentId` to `null` (promotion) and record an attribution comment naming the previous parent and the rationale (`promote-because-live` or `retire-because-stale`).
- `--prefix <prefix>` — Override the default prefix (optional).

Children of a **soft-deleted** parent are reported too: a soft-deleted parent is as unreachable as a hard-deleted one for every rollup and report, so its live children are orphans (R3b). A soft-deleted *child* is already retired and is not re-reported.

**Grouped output.** Alongside the per-child list, the report summarises orphans **grouped by the id of the lost parent** (the child count and child ids), so one lost parent reads as one row instead of N unrelated findings:

```text
Doctor dangling-parents: found 3 work item(s) with dangling parent references.
  - WL-CHILD1: "…" (parentId = WL-GONE)
  - WL-CHILD2: "…" (parentId = WL-GONE)
  - WL-CHILD3: "…" (parentId = WL-GONE)

Grouped orphan summary (children per lost parent):
  - WL-GONE: 3 child(ren) [WL-CHILD1, WL-CHILD2, WL-CHILD3]
```

In `--json` mode the payload carries `items` (per child), `count` and `groups` (`{ parentId, count, childIds }`). `--apply` returns `fixed` (the detached ids with their previous parent) and writes the attribution comment on each.

**Retention and remediation.** Detaching is only the mechanical repair; the operator then applies the retention rule — **promote** when the child's subject is still live, **retire** when it is superseded, its target is gone, or the abandoned parent's feature was never delivered. See [DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md#orphan-retention-and-remediation).

### `doctor prefix` [options]

Preview (default) or apply a rename of the project's ID prefix, rewriting every
ID-bearing record in the SQLite store plus the `prefix:` entry in
`.worklog/config.yaml` (WL-0MVZ2U4E0003IVSZ). Prefixes are validated (non-empty,
ASCII alphanumeric, no `-`); only the substring before the first `-` changes, so
suffixes are preserved.

Options:

- `--to <prefix>` — Target prefix (defaults to the current prefix: pure report).
- `--apply` — Request the rename; prompts for an explicit `y` and fails closed
  (non-zero exit, zero writes) when stdin is not a TTY.
- `--confirm` — Apply the rename without prompting (required for
  non-interactive runs).
- `--prefix <prefix>` — Override the default prefix (optional).

Preview is the default: a bare `wl doctor prefix` (or `--to` without
`--apply`/`--confirm`) reports counts and sample renames and writes nothing. The
write path must be requested explicitly. `--apply` then runs the confirmation
gate: only an answer of `y` proceeds (`yes`, `n`, an empty answer and anything
else decline), and a non-interactive session without `--confirm` refuses.

Exit codes:

- `0` — preview rendered, rename applied, an interactive prompt declined, or an
  idempotent replay (the store already carries the target prefix).
- `1` — refusal or validation error: an invalid `--to` value, a write requested
  in a non-interactive session without `--confirm`, or a missing
  `.worklog/config.yaml`. Nothing is written on any non-zero exit.

Examples:

```sh
wl doctor prefix --to CC               # Preview counts + sample renames (no writes)
wl --json doctor prefix --to CC        # Machine-readable preview
wl doctor prefix --to CC --confirm     # Apply; writes .worklog/prefix-rename-<timestamp>.json
wl doctor prefix --to CC --apply       # Interactive apply (prompts for `y`)
```

The JSON report carries `success`, `dryRun`, `applied`, `fromPrefix`,
`toPrefix`, `counts` (`items`, `comments`, `dependencyEdges`, `auditRecords`),
`samples` (up to 10 `{ from, to }` pairs), `renamedCount` and `renameMapPath`
(`null` unless this run wrote). Re-running a completed rename is an idempotent
no-op (`applied: false`, `renamedCount: 0`, `renameMapPath: null`). See
[DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md#renaming-the-project-prefix-wl-doctor-prefix).

### `re-sort` [options]

Recompute `sort_index` values for active work items (excluding completed/deleted) using the current database values.

Options:

- `--dry-run` — Print the updates without applying them.
- `--gap <gap>` — Integer gap between consecutive `sort_index` values (optional; default: `100`).
- `--recency <policy>` — Recency handling for score ordering: `prefer|avoid|ignore` (optional; default: `avoid`).
- `--prefix <prefix>` — Override the default prefix (optional).

Examples:

```sh
wl re-sort --dry-run
wl re-sort --gap 100
wl re-sort --recency prefer
```

### `unlock` [options]

Inspect or remove a stale worklog lock file. When a `wl` command crashes or is killed, it may leave behind a lock file that blocks subsequent commands. Use `wl unlock` to inspect the lock and remove it.

Options:

- `--force` — Remove the lock file without prompting for confirmation.
- `--json` — Output machine-readable JSON.

Examples:

```sh
wl unlock                # show lock status and suggest removal
wl unlock --force        # remove the lock file without prompting
wl --json unlock         # JSON output with lock metadata
```

JSON output includes `success`, `lockFound`, `removed`, and `lockInfo` (with `pid`, `hostname`, `acquiredAt`, `age`) when a lock file is present.

Notes:

- If no lock file exists, the command prints "No lock file found" and exits 0.
- If the lock file is corrupted (unparseable metadata), `--force` is required to remove it.
- If the lock is held by a still-running process, the command warns but still allows removal with confirmation or `--force`.

### `cleanup-worktree` [path] [options]

Kill tracked processes for a worktree path. Used to clean up orphaned processes
that were spawned during worktree operations.

Arguments:

- `path` — Path to the worktree to clean up (required unless `--all` is used).

Options:

- `--all` — Kill tracked processes for all worktrees.
- `--force` — Use `SIGKILL` instead of `SIGTERM`.
- `--json` — Output machine-readable JSON.

Examples:

```sh
wl cleanup-worktree /path/to/worktree
wl cleanup-worktree --all
wl cleanup-worktree /path/to/worktree --force
wl --json cleanup-worktree /path/to/worktree
```

Notes:

- Safe to run when no processes are tracked (no-op, exit 0).
- If neither a path nor `--all` is provided, the command prints an error and exits non-zero.

---

## Plugins

Plugin commands let you inspect installed extensions that add or alter CLI functionality. To list commands provided by plugins in your environment run `wl --help` (or `worklog --help`).

### `plugins`

List discovered plugins and their load status.

Example:

```sh
wl plugins
```

Worklog comes bundled with an example stats plugin installed.

- `stats` — Show custom work item statistics (example plugin provided in this repo).
 - `ampa` — AMPA plugin: manage AMPA containers and workspace tasks (start, stop, status, run, list, start-work, finish-work).

Examples:

```sh
wl ampa start                 # start AMPA services for this repo
wl ampa status                # show AMPA service status
wl ampa list                  # list available AMPA containers/tasks
wl ampa start-work WL-012     # attach/start AMPA work for a specific work item
```

---

## Other

Other commands cover repository bootstrap and local system status. Use these to initialize Worklog in a repo, check system health, or get help on a command.

### `init`

Initialize Worklog configuration in the repository (creates `.worklog` and default config). `wl init` also installs `AGENTS.md` in the project root with the canonical global-reference structure (`## Global agent guidance` pointing at `~/.pi/agent/AGENTS.md` plus a `## Project-specific guidance` placeholder). If `AGENTS.md` already contains the global reference, installation is skipped (idempotent, no prompt). If `AGENTS.md` exists without the reference, it prompts O/A/M — **O**verwrite (destructive), **A**dd reference above existing content, **M**anual (skip) — unless you pass `--agents-template` for unattended runs. When workflow templates are available, `wl init` prompts you to choose between no formal workflow, a basic Worklog-aware workflow, or manual management (unless you pass `--workflow-inline` for unattended runs).

When the **SorraAgents global install** is detected — `~/.pi/agent/AGENTS.md` is a symlink to `AGENTS_GLOBAL.md`, as installed by the canonical SorraAgents `scripts/install_pi.sh` — workflow setup is delegated to that install: `wl init` keeps the canonical global-reference structure in the project `AGENTS.md` and never inlines WORKFLOW content. In that path `--workflow-inline` is a no-op. Set `WL_SORRA_AGENTS_OVERRIDE=0` to force the standalone path or `=1` to force delegation (useful for automation and testing). See [AGENTS.md Install Model](docs/AGENTS-INSTALL.md) for the full install flow.

Options:

- `--project-name <name>` — Project name (optional).
- `--prefix <prefix>` — Issue ID prefix (optional).
- `--auto-export <yes|no>` — Auto-export data to JSONL after changes (optional).
- `--auto-sync <yes|no>` — Auto-sync data to git after changes (optional).
- `--agents-template <overwrite|append|skip>` — What to do when AGENTS.md exists (optional). Append inserts the global-agents reference at the top while keeping existing content below.
- `--workflow-inline <yes|no>` — Answer the workflow prompt (yes chooses the basic workflow option; no chooses no formal workflow). Omit to prompt interactively. No-op when the SorraAgents global install is detected (workflow setup is then delegated to `~/.pi/agent/AGENTS.md`).
- `--stats-plugin-overwrite <yes|no>` — Overwrite existing stats plugin if present (optional).

Example:

```sh
wl init
wl init --project-name "My Project" --prefix PROJ --auto-export yes --auto-sync no
```

### `status` [options]

Show Worklog system and database status (counts, configuration values).

Options:

- `--prefix <prefix>`
- `--json`

Human output includes a "Sync:" section with the last sync timestamp (ISO format) or "Never" if no sync has been performed.

JSON output includes a `lastSync` field with the ISO timestamp string, or `null` if no sync has been performed.

Example:

```sh
wl status
```

Example (JSON):

```sh
wl --json status
```

### `interview` [options] <id>

Walk through the outstanding clarifying questions on a work item interactively,
capturing answers and clearing the `needsProducerReview` flag.

The command reads the work item's clarifying-questions appendix (written by the
`intake` and `plan` skills) and prompts for every question that is still
outstanding — that is, questions with no answer or an explicit
`*(awaiting producer)*` placeholder. Answers are written back into the
appendix in place, so surrounding markup (`Source:` lines, attribution,
quotes, bold markers) is preserved.

Both appendix styles are recognised:

- the canonical bullet appendix (`## Appendix: Clarifying questions` with
  `- Q: "…" — Answer (user): "…"` entries), and
- the legacy numbered form (`1. **Q:** …` / `**A:** …`).

A question the agent has already answered is never re-asked. Besides the
canonical `Answer`, `Assumption` and single-letter `A` markers, the parser
recognises the recorded-answer forms `Decision`, `Resolved`, `Resolution`,
`Confirmed`, `Recommended`, `Answered`, `Chosen` and `Preferred option`
(with an optional attribution and short label such as `Assumption A1`).
Closing bold markers may sit either side of the colon (`**Answer (user)**:`
as well as `**Answer (user):**`), a marker or its attribution may wrap
across a line break, and a marker that ends its line takes the answer value
from the following line(s).

Answers are persisted after each response, so an interrupted session can be
resumed by re-running the command: only the questions that remain outstanding
are asked. `needsProducerReview` is cleared once every question has an answer.

#### LLM-assisted question extraction

The deterministic parser needs a recognised appendix heading and readable
Q/A markup. When it finds nothing — the item was written in free prose, for
example — the command can fall back to the local LLM to extract the
outstanding questions:

```sh
wl interview WL-ABC123 --llm
```

The opt-in can also be set in the configuration file:

```yaml
interview:
  intelligent: true
```

`--llm` and `interview.intelligent: true` are equivalent; `--llm` wins when
both are present. `--no-llm` disables all LLM use, including extraction.

When enabled — and only when the deterministic parser found no questions —
the command sends the description (truncated to 8 KiB) to the configured chat
provider with a 15 s timeout and asks for a JSON array of
`[{"question": "..."}]`. Each returned question is shown in the same prompt
loop as a parsed question, and **only questions the operator answers
(confirms)** are written back — through the deterministic re-serialiser, never
from raw model output. When the description has no clarifying section the
canonical `## Appendix: Clarifying questions` heading is inserted; when one
exists the confirmed questions are merged into it, keeping re-runs idempotent.

If no provider is configured, or the request fails, times out or returns
malformed JSON, the command degrades to the deterministic-only behaviour
described below, after printing a brief
`LLM unavailable — using structured evidence.` notice so the operator knows
the questions did not come from the model.

#### In-flight progress feedback

Both LLM paths (question extraction and the producer-review explanation) can
block for up to 15 s. To make that visible, the command prints a static
`Thinking…` status message immediately before each request.

- When stdout is a TTY, an animated spinner is rendered on the same line and
  is cleared deterministically before any subsequent output or prompt, so it
  never interleaves with the readline prompt.
- When stdout is not a TTY (piped or captured), only the static message is
  written — no spinner frames and no control characters — keeping captured
  output clean.
- In `--json` mode no status or spinner is emitted at all; stdout stays
  byte-for-byte valid JSON.
- When the command falls back to structured evidence (the LLM is unavailable,
  times out or errors), it prints `LLM unavailable — using structured
  evidence.` once and clears the spinner. An explicit `--no-llm` opt-out does
  not print this notice.

No LLM request is issued — and therefore no feedback is shown — when the
deterministic parser already found clarifying questions.

#### When there are no questions to answer

If no clarifying-questions section is found (or it contains no parseable
questions) but the item is still flagged for producer review, the command
explains **why** the item is flagged — naming the triggering evidence — and
only then what the producer must do to clear the flag.

The explanation is produced by the local LLM proxy's `compact` model, prompted
with an instruction to first state the reason (citing the triggering evidence)
and then the action, plus item context:

- the **producer-review provenance** from the single shared rule
  (`@worklog/shared/producer-review-provenance`): **flag source**, **flag age**,
  **deciding evidence** reference and the **clearing command**;
- the **latest audit result** (verdict, summary and a bounded raw-output
  excerpt) — the strongest signal for review-gated items;
- the **unmet acceptance criteria**;
- the description; and
- the two most recent comments.

The audit block is placed ahead of the description so it survives the overall
context bound (`MAX_PROMPT_CONTEXT_BYTES`, 8 KiB) when the description is very
large. The summary and raw-output excerpt are individually bounded so a single
large audit cannot dominate the prompt.

When the LLM is disabled (`--no-llm`) or unreachable the command falls back
to the **structured evidence** (printing the `LLM unavailable — using
structured evidence.` notice for the unreachable case, but not for an
explicit `--no-llm` opt-out), in priority order:

1. the provenance block from the shared rule — `Flag source`, `Flag age`,
   `Deciding evidence` and the `Clearing command` (`wl reviewed <id> false`);
2. the latest audit result (verdict and summary);
3. a durable audit-gap waiver (`auditWaiver`);
4. the unmet acceptance criteria;
5. the two most recent comments (`<author>: <first line>`);
6. a generic actionable line (`wl reviewed <id> false`) as a last resort.

The rendered explanation preserves intentional line breaks and short Markdown
structure — it is no longer collapsed into a single line — but collapses runs
of spaces and repeated blank lines, and is bounded by a documented maximum
(`MAX_EXPLANATION_LENGTH`, 8192 characters, and `MAX_EXPLANATION_LINES`, 512
lines). Truncation is marked with a trailing ellipsis.

The explanation is advisory only — it never mutates the description or clears
the flag.

After printing the explanation the command asks
`Clear the needsProducerReview flag? (y/N)` (default **No**); answering `y`
clears the flag via the store, anything else leaves it flagged. This prompt
only appears in the `noSection`/`noQuestions` cases; the **`allAnswered`
path is unchanged** (`WL-0MU55UDBJ008DJ67`) and still clears the flag
automatically without prompting. No prompt is shown — and the flag is never
mutated — in `--json` mode or other non-interactive contexts.

Options:

- `--prefix <prefix>` — Operate on a specific prefix (optional).
- `--json` — Non-interactive mode: prints JSON with
  `needsProducerReview` (boolean), `producerReviewExplanation` (string or
  `null`; multi-line explanations are preserved), `producerReviewProvenance`
  (object or `null` when the item is not flagged), `noSection`,
  `noQuestions`, `total`, `outstanding` and `allAnswered`. The
  `producerReviewProvenance` object is built from the single shared rule
  (`@worklog/shared/producer-review-provenance`, never re-derived in the
  command) and carries `source` (the flag source, e.g. `audit-reject`,
  `question-loop` or `ambiguous`), `flagAgeMs` (age measured from the deciding
  evidence, or `null` when unknown), `flagAge` (human rendering such as
  `2d 3h` or `unknown`), `evidenceKind`, `evidenceReference` (stable locator
  such as `audit:<iso>` or `comment:<id>`) and `clearingCommand` (the exact
  command that clears the flag, `wl reviewed <id> false`). Performs no
  prompts, no mutation, no progress/status output and (with `--no-llm`) no
  LLM call.
- `--no-llm` — Disable all LLM use (the producer-review explanation and the
  LLM-assisted question extraction) and use the structured fallback instead
  (default: explanation on, extraction off unless enabled).
- `--llm` — Enable LLM-assisted clarifying-question extraction when the
  deterministic parser finds no questions. Equivalent to
  `interview.intelligent: true`; the flag wins when both are set (default:
  off).
- `--model <model>` — Override the chat model used for the explanation and
  extraction.

> Without `--json`, the command requires interactive (TTY) input.

Examples:

```sh
wl interview WL-ABC123
wl interview WL-ABC123 --no-llm
wl --json interview WL-ABC123
```

#### `llm` configuration

The chat provider used for the explanation is configured under the `llm`
section of `.worklog/config.yaml`, mirroring `embedding`:

```yaml
llm:
  baseUrl: http://192.168.0.199:8000/v1
  model: compact
  apiKey: optional-key
  timeoutMs: 15000
```

Defaults: `baseUrl` `http://192.168.0.199:8000/v1`, `model` `compact`,
`timeoutMs` `15000`. Environment variables `LLM_BASE_URL`, `LLM_MODEL`,
`LLM_API_KEY` and `LLM_TIMEOUT_MS` are used as fallbacks; config values take
precedence over environment variables.

#### `interview` configuration

The `interview` section opts in to LLM-assisted question extraction without
requiring the `--llm` flag:

```yaml
interview:
  intelligent: true
```

An absent section (or `intelligent: false`) leaves extraction off. The
provider itself is configured under `llm` (see above).

### `help` [command]

Show help for a specific command.

Example:

```sh
wl help create
```

### `completion` [shell]

Generate shell completion scripts for bash and zsh. Outputs a completion
script to stdout that provides tab-completion for all `wl` subcommands,
options, and dynamic work-item IDs.

Arguments:

- `shell` — Target shell: `bash` or `zsh`.

Examples:

```sh
# Source directly (current shell only)
source <(wl completion bash)
source <(wl completion zsh)

# Write to file for permanent installation
wl completion bash > ~/.wl-completion.bash
echo "source ~/.wl-completion.bash" >> ~/.bashrc

# JSON output
wl --json completion bash
```

Features:
- Static completions for all subcommands and their options
- Dynamic work-item ID completion for commands like `show`, `update`, `delete`, `close`, etc.
- Shell name completion for the `completion` subcommand itself (bash, zsh)
- The bash script uses `_init_completion` and registers via `complete -F`
- The zsh script uses `compdef` and `_arguments` with a dynamic `_wl_ids` helper

---

## Examples and scripting tips

- Use JSON mode (`--json`) when scripting or integrating with other tools; parse the output with `jq`:

```sh
wl --json list -s open | jq .workItems
```

- Use `--format` to change human output verbosity:

```sh
wl -F concise show WL-ABC123    # compact summary
wl -F full show WL-ABC123       # full detail
```

- When you have multiple data sets in a repository use `--prefix` to select the workspace scope.

## Where to look for examples in this repository

+ `README.md` — quick start and first-run setup
+ `EXAMPLES.md` — practical command examples and scripts
+ `DATA_SYNCING.md` — detailed sync and GitHub workflows

## Related documentation

- `README.md` — project overview, quick start, and documentation index
- `CONFIG.md` — configuration system and setup options
- `DATA_FORMAT.md` — JSONL data format, storage architecture, and field reference
- `API.md` — REST API endpoints and usage
- `PLUGIN_GUIDE.md` — plugin development and examples
- `GIT_WORKFLOW.md` — recommended git workflow for syncing JSONL data
- `MULTI_PROJECT_GUIDE.md` — using prefixes and multi-project setups
- `IMPLEMENTATION_SUMMARY.md` — design notes and implementation details
- `tests/README.md` — testing guide for running and authoring tests
- `MIGRATING_FROM_BEADS.md` — migration notes for users coming from Beads

If you find a command that's missing an example or you need an example tailored to your repository (prefixes, repo names, or CI usage), open an issue or ask for a focused example and I will add it.

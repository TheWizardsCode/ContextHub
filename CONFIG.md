# Configuration

Worklog uses a two-tier configuration system with team defaults and local overrides.

## Read-cache state boundedness (F9 — WL-0MVFRRQ9W003KEFL)

Worklog caches repeat JSON read results in the cache directory (`~/.cache/wl` by
default). For freshness it keeps one tiny **state counter** per worklog dir ever
seen at `<cache-dir>/state/<sha256(dir)>.json` (a few dozen bytes each). Without
maintenance that directory grows without bound — a long-lived host accumulated
~219,000 files / ~880 MB.

The store is now bounded and prunable:

- **TTL** — counters untouched for 7 days are prunable.
- **Bound** — the directory is kept at ≤ 1,000 counters (LRU by mtime).
- **Live-counters protected** — a counter modified within the last 30 seconds is
  never removed, so a concurrent writer's cache cannot be reset (a pruned
  counter reads back as 0, which never matches a stored fingerprint — pruning
  can only cause a recompute, never a stale read).
- **Opportunistic pruning** — writes (`bumpStateCounter`) run a rate-limited
  check (every 20th write) and prune the directory back under the bound with no
  daemon.
- **Maintenance path** — `wl doctor cache` reports, `wl doctor cache --prune`
  reclaims; bare `wl doctor` flags pending cache state alongside other findings.

Configuration (safe defaults for a Raspberry-Pi-class host):

| Env var | Default | Meaning |
|---|---|---|
| `WL_CACHE_DIR` | `$XDG_CACHE_HOME/wl` (`~/.cache/wl`) | Cache directory (entries + `state/`) |
| `WL_CACHE_DISABLED` | unset | `1` bypasses the read cache entirely |
| `WL_CACHE_TTL_MS` | `30000` | Cache-entry TTL safety net |
| `WL_STATE_MAX_FILES` | `1000` | Max state-counter files to keep |
| `WL_STATE_TTL_MS` | `604800000` (7 d) | Counters untouched longer than this are pruned |

See [`CLI.md`](CLI.md#read-cache-environment-variables) for the full read-cache
environment list and [`CLI.md`](CLI.md#startup-architecture-fast-path-vs-heavy-graph)
for the fast-path/heavy-graph startup model that the cache serves.

Example for a very small host:

```sh
# Smaller bound and a 4-day TTL for a memory/disk constrained host
WL_STATE_MAX_FILES=500 WL_STATE_TTL_MS=345600000 wl doctor cache --prune
```

## First-Time Setup

Initialize your project configuration:

```bash
wl init
```

This will prompt you for:

- **Project name**: A descriptive name for your project
- **Issue ID prefix**: A short prefix for your issue IDs (e.g., WI, PROJ, TASK)
- **Auto-sync**: Enable automatic git sync after changes (optional)

`wl init` installs `AGENTS.md` in the project root with the canonical global-reference structure: a `## Global agent guidance` section pointing at the global `~/.pi/agent/AGENTS.md` file, plus a `## Project-specific guidance` placeholder for the project owner to fill in (never a copy of the global instruction set). If `AGENTS.md` already exists, it prompts before adding the global reference and preserves the existing content (unless you pass `--agents-template` for unattended runs). When workflow templates are available, `wl init` prompts you to choose between no formal workflow, a basic Worklog-aware workflow, or manual management (unless you pass `--workflow-inline` for unattended runs).

**Note:** If you haven't installed the CLI globally, you can use `npm run cli -- init` for development.

### Unattended Initialization

You can run `wl init` in unattended mode by supplying all required values on the command line:

```bash
wl init --project-name "My Project" --prefix PROJ --auto-export yes --auto-sync no --agents-template append --workflow-inline yes --stats-plugin-overwrite no
```

- `--workflow-inline yes` selects the basic workflow option. Use `--workflow-inline no` to skip workflow setup.
- `--agents-template append` inserts the canonical global-agents reference at the top of your local `AGENTS.md` while preserving existing content below it.

### Example

```
Project name: MyProject
Issue ID prefix: MP
```

This will create issues with IDs like `MP-0J8L1JQ3H8ZQ2K6D`, `MP-0J8L1JQ3H8ZQ2K6E`, etc.

## Scheduled-prompts config (`.worklog/scheduled-prompts.json`)

`wl init` provisions a project-local scheduled-prompts config file at
`.worklog/scheduled-prompts.json` (create-if-absent — re-running `wl init`
never clobbers an existing file, so user edits and any legacy `lastTriggeredAt`
field are preserved). The file is consumed by the herdr plugin's downtime
worker: the worker dispatches each due prompt's text in a pi agent pane during
local-LLM idle time on a best-effort cadence (WL-0MSS1Q5ER007QDKX). The file is
**versioned** (the worklog `.gitignore` allow-lists it) and holds only the
schedule; dispatcher run data lives in the ignored
`.worklog/scheduled-prompts.state.json` (WL-0MYA3QORU00430W0), which `wl init`
provisions create-if-absent as an empty `{ "version": 1, "entries": {} }`
document (the dispatcher fails closed on an absent or malformed state file).

The base set provisioned on a fresh init is the canonical **daily
maintenance-routines** set (WL-0MVIDWJ090090J3Q), which the
`/skill:maintenance-routines` skill keeps in step
([SKILL.md](skill/maintenance-routines/SKILL.md)):

```json
{
  "entries": [
    {
      "id": "/skill:test",
      "prompt": "/skill:test",
      "intervalDays": 1,
      "time": "07:00",
      "priority": "high"
    },
    {
      "id": "/skill:standup",
      "prompt": "/skill:standup",
      "intervalDays": 1,
      "time": "08:00",
      "priority": "high"
    },
    {
      "id": "/skill:refactor",
      "prompt": "/skill:refactor",
      "intervalDays": 1,
      "time": "09:00",
      "priority": "high"
    }
  ]
}
```

Each entry carries:

- `id` — stable entry id (used for the pane name `Downtime <id>` — set it
  to the command/skill itself, e.g. `/skill:refactor`, so the pane name
  clearly identifies the scheduled command — and the rolling dispatch-log
  marker),
- `prompt` — any text the pi agent pane can run (e.g. `/skill:refactor`),
- `intervalDays` — best-effort frequency in whole days (a delayed dispatch
  never fires more often than the frequency),
- `time` — *(optional)* wall-clock `HH:MM`; the entry is due only at/after
  that local time once the interval has elapsed,
- `priority` — *(optional)* `low` | `medium` | `high` | `critical`: the
  dispatch request priority, conveyed to the pane as
  `HERDR_REQUEST_PRIORITY` (→ the `X-Priority` provider request header).
  **Absent defaults to `high`** so scheduled maintenance sessions are served
  even during peak periods; set `low`/`medium` on an entry that should be
  polite. An invalid value skips the whole entry (fail-closed, logged).
- a legacy `lastTriggeredAt` — ISO-8601 UTC datetime of the last dispatch —
  is read as a first-run migration seed only; live run data lives in the
  ignored `.worklog/scheduled-prompts.state.json`
  (`{ "version": 1, "entries": { "<id>": { "lastTriggeredAt": "<iso>" } } }`),
  which the dispatcher updates instead of the tracked schedule.

Add, remove, or adjust entries by editing the file directly — no code
changes needed. The schedule file is version-tracked (allow-listed in the
worklog `.gitignore` section); the run-data state file stays ignored under
`.worklog/`. See the herdr
downtime-worker docs in `packages/herdr/README.md` for the dispatch
semantics (freeze gating, fail-closed absent/malformed handling, cooldown
interaction).

## Retired herdr settings keys (backward compatible)

The herdr plugin retired its fast/cheap mode-switch machinery
(WL-0MVE1NZ4J000H5NH). The three keys that drove it —
`modeSwitchEnabled`, `modeSwitchIdleThresholdMs`, `modeSwitchPollIntervalMs`
in `~/.config/herdr/` settings — are no longer read or written. Existing
settings files that still contain them keep loading (unknown keys are
ignored, no migration needed); saving the settings drops the keys.

Per-request priority replaces the global mode: the herdr plugin maps a
dispatched work item's priority to `low|medium|high` and conveys it as the
pane-launch environment variable `HERDR_REQUEST_PRIORITY`, which the Worklog
pi extension sends as the `X-Priority` provider request header (fail-open:
unset/invalid → no header, the proxy applies its own `medium` default). This
is an environment variable, not a Worklog config key.

## Host-wide dispatch budget (herdr downtime worker)

The herdr downtime worker limits how many agent panes one **machine** runs at
once, across every herdr instance and project (WL-0MVXWQFGV000D2AB). The
**implement tier**'s budget is machine-scoped — **not** a per-instance
`~/.config/herdr/worklog-plugin.json` key — so it cannot drift per instance;
the authoritative record is the ledger
`~/.herdr/downtime/dispatch-budget.json` (one entry per in-flight dispatch)
with the cap configured beside it. The **audit tier** is deliberately
**cross-machine** and proxy-owned (WL-0MW95GBEG005ERHS): see *Audit tier —
proxy-owned budget* below.

| Setting | Default | Range / meaning |
|---|---|---|
| `budget.json` → `<kind>` (any `DowntimeSkillKind`: `implement`, `audit`, `plan`, `intake`, `risk-effort`) | `implement` `2`, `audit` `1`; other kinds uncapped | clamp `0`–`32`; a kind absent from the file is **uncapped** (never refused, never counted, never recorded); `0` disables that kind host-wide. The legacy `maxImplement` / `maxAudit` keys are still read as aliases for `implement` / `audit` |
| `budget.json` → `maxImplement` (legacy alias) | `2` | clamp `0`–`32`; `0` disables the implement kind host-wide |
| `budget.json` → `maxAudit` (legacy alias) | `1` | clamp `0`–`32`; **not** the audit-admission authority — it is the one-release legacy cap (`HERDR_AUDIT_LOCAL_BUDGET=1`) and the local observability/divergence figure. `0` disables the legacy audit kind host-wide |
| `HERDR_HOST_MAX_<KIND>` (`HERDR_HOST_MAX_IMPLEMENT`, `HERDR_HOST_MAX_AUDIT`, `HERDR_HOST_MAX_PLAN`, `HERDR_HOST_MAX_INTAKE`, `HERDR_HOST_MAX_RISK_EFFORT`) | unset | Overrides that kind's `budget.json` cap; clamped `0`–`32`; empty/invalid values keep the file/default figure (with a warning). `HERDR_HOST_MAX_AUDIT` is implement-tier-only for audit admission — the proxy owns the default audit cap |
| `HERDR_AUDIT_LOCAL_BUDGET` | unset | **One-release** flag (`=1`) restoring the pre-proxy audit decision (`maxAudit` + local ledger, never consulting the proxy); removed in the release after the proxy side (`LP-0MW95FYMH006XYNK`) ships |
| `HERDR_AUDIT_LEAK_GRACE_WINDOW_MS` | `600000` (10 min) | How long a "proxy reports a live audit / local ledger has 0" disagreement must persist before it is recorded as leaked-slot EVIDENCE on the `audit-budget-divergence` entry. A positive millisecond value wins; absent/blank/invalid keeps the default. A recovery budget only — the proxy stays authoritative, so it never admits a dispatch or releases a genuinely live lease |
| `HERDR_COORDINATION_DIR` | `~/.herdr/downtime` | Machine coordination directory holding the ledger and `budget.json` |

`budget.json` shape (a map over kinds; every key optional, an absent kind is
**uncapped**, and an absent file yields the defaults above):

```json
{ "implement": 2, "audit": 1, "plan": 3 }
```

Resolution order: `budget.json` (kind-named key, then its legacy `max*` alias)
→ the built-in defaults for `implement` / `audit` → the `HERDR_HOST_MAX_<KIND>`
env override → the `0..32` clamp. **`0` is a per-kind kill switch**, not
"unlimited": that kind never dispatches on this host. A malformed
`budget.json` (not an object, non-numeric, negative) falls back to the default
for a defaulted kind (`implement` / `audit`), leaves any other kind uncapped,
and records a warning rather than throwing; an unresolvable coordination
directory degrades to "no ledger" (dispatch behaves exactly as before the
budget existed).

### Budget relief while a pane waits for a model (WL-0MWTAD9NV000IVK5)

When a capped kind has at least one pane parked in a machine-wide model
cooldown (`~/.herdr/downtime/model-cooldowns.json`, an **active** entry for an
`implement`/`audit` pane), that kind's admission cap is raised to **exactly
2x** its configured cap for as long as the cooldown is active. Relief is per
kind, a **total live** cap (blocked panes stay counted), never revives a
disabled tier, and touches no other gate. It ends immediately when the last
matching cooldown expires or is cleared, with no restart. The multiplier is a
fixed constant — no setting or env var can raise it.

| Setting | Default | Meaning |
|---|---|---|
| `downtimeBudgetReliefEnabled` (`~/.config/herdr/worklog-plugin.json`) | `true` | Relay kill switch: `false` always uses the configured cap. |

An unreadable/corrupt cooldown file grants **no** relief (fail closed) and the
decision entry records `budgetRelief.reason = 'model-cooldown-unreadable'`.
The audit tier's relief is scoped to the one-release legacy local-budget path
(`HERDR_AUDIT_LOCAL_BUDGET=1`); the proxy lease remains authoritative. See
[docs/dev/downtime-dispatcher.md](docs/dev/downtime-dispatcher.md#host-budget-relief-while-a-pane-waits-for-a-model-wl-0mwtad9nv000ivk5).

The default `implement: 2` is deliberately conservative: it bounds
**in-flight agent work per machine** (operator intent), not LLM capacity — the
proxy free-slot and prefill gates remain the inner limiter, and the budget can
only reduce concurrency below them. Only `audit` keeps the over-hold counting
rule (fresh entries with no live-pane requirement); every other kind frees its
slot as soon as the pane leaves the machine-wide live pane list.

Fail directions differ by path by design: dispatcher-fired work **fails
closed** on a damaged ledger — corrupt or unreadable bytes refuse with
`host-budget-corrupt`, a lock or I/O failure while reserving with
`host-budget-unknown`, and in both cases the ledger stays byte-identical
(WL-0MWFJD8ZO000J1R8) — with recovery only via the explicit
`--repair-budget-ledger` flag, while a hand-fired `/skill:<kind>` shortcut
**fails open with a visible notice** (a human owns the decision). Hand-fired
over-quota dispatches open the confirmation dialog — for any capped kind; an
uncapped kind never prompts — and a proceed records `override: { "by": "user" }`
on the ledger entry. See
[`docs/dev/downtime-dispatcher.md`](docs/dev/downtime-dispatcher.md#host-wide-dispatch-budget--gate-table-defaults-and-scope)
for the gate table, reason tokens, audit-cap unification and the rolling-window
out-of-scope note.

### Audit tier — proxy-owned budget (WL-0MW95GBEG005ERHS)

Audit admission is **proxy-derived** and therefore **cross-machine**: the proxy
owns the audit budget and the live audit-lease registry, and herdr queries
`GET {proxyUrl}/llama/local/audit/availability` for the verdict. This is what
stops two ContextHub hosts from each believing they are under their own cap
while contending for the one local `llama-server` GPU.

- The URL is `downtimeProxyUrl` in `~/.config/herdr/worklog-plugin.json`
  (default `http://192.168.0.199:8000`) — the same URL the status poller and
  reserve client use; it is a plugin setting, not a Worklog config key.
- A saturated proxy is a neutral skip with the proxy's own token
  **`audit-budget-saturated`**; an unreachable / `404` / unparsable read
  **fails closed** as **`audit-budget-unknown`**. A proxy/local disagreement is
  logged with both sides' evidence as `audit-budget-divergence`.
- A leaked proxy lease (the proxy keeps reporting a live audit while the local
  ledger holds 0) is detected once the disagreement persists past the
  `HERDR_AUDIT_LEAK_GRACE_WINDOW_MS` grace window (default 10 minutes) and gets
  one bounded, idempotent self-heal: the SAME still-served stale lease is
  released via the shared `DELETE /llama/local/audit/lease/{session_id}` verb,
  recording `audit-budget-leak-healed`; a heal that cannot proceed fails closed
  and records the distinct `audit-budget-leak-escalated` token. Both are
  additive evidence emitted at most once per episode — the proxy refusal and
  the shared `audit-budget-saturated` token are unchanged.
- The local `dispatch-budget.json` audit entries and `budget.json` `maxAudit`
  are **observability only** for admission (header/dialog/sweep) and can never
  refuse an audit. **To raise the audit cap, change the proxy's audit-budget
  configuration** (sibling llm item `LP-0MW95FYMH006XYNK`) — raising
  `maxAudit` has no effect on default audit admission.
- **Lease lifetime and renewal cadence (WL-0MXMH5WB10025E19,
  WL-0MXM21EC800532WG):** a dispatched audit's proxy lease is acquired on
  admission and renewed by the pane sweep for as long as its pane is live, so
  the shipped 1 h proxy TTL is no longer a dispatch cadence (it bounds only an
  unreleased crashed/aborted lease). The renewal cadence is a
  **constant, not a configuration knob**: default 10 minutes, floored at 60 s,
  overridden by the
  proxy's served `expiresAt` last-third rule, with a 144-renewal episode bound
  that escalates as evidence (`audit-lease-renewal-bounded`) without releasing
  anything. The internal `auditLeaseRenewIntervalMs` config field exists only
  for tests/wiring and is not read from `worklog-plugin.json`, `budget.json` or
  an environment variable; no operator setting or CONFIG knob ships.
- **Fallback for one release:** `HERDR_AUDIT_LOCAL_BUDGET=1` restores the
  pre-proxy `maxAudit` + local-ledger decision (with the `host-budget-audit` /
  `host-budget-unknown` tokens and an `audit-budget-legacy` warning entry).

The **implement tier** (`maxImplement`, `HERDR_HOST_MAX_IMPLEMENT` and the
per-instance-free machine ledger) is unchanged.

## Configuration Override System

The system loads configuration in this order:

1. First loads `.worklog/config.defaults.yaml` if it exists (team defaults)
2. Then loads `.worklog/config.yaml` if it exists (your overrides)
3. Values in `config.yaml` override those in `config.defaults.yaml`

### Default Configuration

`.worklog/config.defaults.yaml` is committed to version control and contains the team's default settings.

### Local Configuration

`.worklog/config.yaml` is **not** committed to version control. It contains user-specific overrides.

**For teams**: Commit `.worklog/config.defaults.yaml` to share default settings. Team members can then create their own `.worklog/config.yaml` to override specific values as needed.

**For individual users**: If no defaults file exists, just use `wl init` to create your local `config.yaml`.

If no configuration exists at all, the system defaults to using `WI` as the prefix.

## Sync fetch timeout (`syncFetchTimeoutMs`)

`wl sync` materialises the remote worklog ref with `git fetch` (and
`git ls-remote` fallbacks) while holding the store mutation lock. Those network
calls run under an explicit wall-clock bound so a stalled fetch cannot wedge
the lock indefinitely: on expiry the whole git process tree is terminated, the
lock is released, and `wl sync` exits non-zero with a diagnostic naming the
command, the timeout and this knob.

```yaml
# .worklog/config.yaml
# Wall-clock stall bound for the worklog ref fetch, in milliseconds.
# Default: 300000 (5 minutes).
syncFetchTimeoutMs: 300000
```

Resolution order is config > environment > default:

1. `syncFetchTimeoutMs` in `.worklog/config.yaml` (a positive finite number of
   milliseconds; `0`, negatives and strings are rejected at load time).
2. `WL_SYNC_FETCH_TIMEOUT_MS` environment variable (invalid values ignored).
3. Default **300000 ms (5 minutes)**, declared in `src/sync-defaults.ts`.

This is a **stall** bound, not a throughput ceiling: a genuinely slow but
progressing fetch of a large JSONL is not killed while it keeps moving within
the bound. Operators on very slow links can raise it. The `--if-idle` skip path
is unaffected.

## Sync push timeout (`syncPushTimeoutMs`)

`wl sync` (and every command that auto-syncs, such as `wl delete` or
`wl update`) publishes the worklog ref with `git push` — both the incremental
push and the force-push used by `wl doctor foreign-items --apply --push`. That
network call runs under a wall-clock bound so a stalled uplink cannot leave the
terminal hanging indefinitely: on expiry the whole git process tree (git, ssh,
`pack-objects`) is terminated, the local JSONL is retained for the next retry,
and the command fails with a diagnostic naming the command, the timeout and
this knob.

```yaml
# .worklog/config.yaml
# Wall-clock stall bound for the worklog ref push, in milliseconds.
# Default: 1200000 (20 minutes).
syncPushTimeoutMs: 1200000
```

Resolution order is config > environment > default:

1. `syncPushTimeoutMs` in `.worklog/config.yaml` (a positive finite number of
   milliseconds; `0`, negatives and strings are rejected at load time).
2. `WL_SYNC_PUSH_TIMEOUT_MS` environment variable (invalid values ignored).
3. Default **1200000 ms (20 minutes)**, declared in `src/sync-defaults.ts`.

This is a **stall** bound, not a throughput ceiling: a slow but progressing
push is not killed while it keeps moving within the bound. The default is
deliberately generous because a legitimate full-snapshot push has been
observed taking about 620 s (10 m 20 s) on a slow uplink; it is roughly twice
that, while an indefinite stall is still cut short. A push that does hit the
bound is not lost — the local JSONL is retained and the next successful push
publishes it. Operators on very slow links can raise the ceiling.

## Push concurrency limit (`syncMaxConcurrentPushes`)

`wl sync` publishes the worklog ref to the remote host. Several stores syncing
at once used to push to the same host simultaneously, saturating a home uplink
and starving every other upload (the 2026-12-10 RCA). Pushes to one remote host
are therefore single-flight by default: a sync that finds the host's push
semaphore busy **defers** its push — it exits 0, keeps its local JSONL and
export watermarks, and the next sync publishes the same records. Nothing is
lost; only the timing moves.

Operators on a shared or fat uplink can raise the limit:

```yaml
# .worklog/config.yaml
# Concurrent pushes allowed to one remote host. Default: 1 (single-flight).
syncMaxConcurrentPushes: 2
```

Resolution order is config > environment > default:

1. `syncMaxConcurrentPushes` in `.worklog/config.yaml` (a positive integer;
   `0`, negatives, fractions, `NaN` and strings are rejected at load time).
2. `WL_SYNC_MAX_CONCURRENT_PUSHES` environment variable (invalid values —
   zero, negative, fractional or non-numeric — are ignored so a typo cannot
   disable the limit).
3. Default **1**, declared in `src/sync-defaults.ts`.

`resolveSyncMaxConcurrentPushes()` in `src/config.ts` is the single source of
the limit; the push semaphore takes its value from there rather than reading
the config field or the environment variable itself. Local and `file://`
remotes are never limited (there is no uplink to contend for).

For the semaphore's lock location, the deferral contract and troubleshooting
persistent deferrals, see
[Push Serialisation (Per-Host Semaphore)](DATA_SYNCING.md#push-serialisation-per-host-semaphore)
in DATA_SYNCING.md (documentation: WL-0MXII08DM008COOR).

## Cross-repo project discovery (`projectsRoot`)

`projectsRoot` tells `wl` which directory holds the sibling project checkouts it
may consult for **cross-repo dependencies** (a work item in this project blocked
by a work item in another project's store). Discovery is implemented once, in
`src/cross-repo/project-registry.ts`, and is exposed by `wl project list`.

```yaml
# .worklog/config.yaml
projectsRoot: /home/me/projects

# Recorded prefix → project mappings, written by `wl project add`.
projects:
  SA:
    path: /home/me/projects/SorraAgents
    gitUrl: git@github.com:example/SorraAgents.git
```

- **Default:** the parent directory of the current checkout (its git root when
  run from a subdirectory). Set `projectsRoot` only when projects live
  elsewhere.
- **Discovery rule:** one scan of the immediate subdirectories of
  `projectsRoot`. A candidate is a project when it is **not hidden**, is a
  **git repository** and holds a **genuine** worklog store
  (`.worklog/initialized` or `.worklog/worklog.db`). Worktree-shaped stubs that
  only carry the tracked `.worklog/config.yaml`, non-git folders and hidden
  folders are excluded. The prefix comes from each project's own
  `.worklog/config.yaml`.
- **Ambiguity:** when two projects declare the same prefix the scan reports
  that prefix as `ambiguous` with both paths instead of picking an owner.
- **Fail-open:** a missing or unreadable `projectsRoot` produces an empty list
  plus a warning — never an error.
- **Memoised:** the scan result is cached per process for the resolved root.

Inspect the discovered map with:

```sh
wl project list
wl --json project list
```

The `projects` map records the mappings written by `wl project add` (see
[`CLI.md`](CLI.md#project-subcommands)); discovery itself derives the map from
the sibling stores. `wl project add` clones a missing project into the
projects root and adds only its `projects.<PREFIX>` entry, preserving every
other key in `.worklog/config.yaml`.

## Project CTA (Call-to-Action)

The optional `cta` field declares a project-specific call-to-action — a
free-form **Markdown** string that report consumers (for example the ship
skill's CHANGELOG section and release notifications) can surface. It is
typically used by game projects to invite players to try a build and give
feedback.

```yaml
# .worklog/config.yaml
cta: "[Play the alpha release](https://example.github.io/my-project/). Provide feedback in [Discord](https://discord.gg/gUKQTFkzQ4)"
```

- **Optional.** When absent, the resolver returns `null` and report output is
  unchanged (no behaviour change).
- **Markdown / YAML-safe.** The value is a Markdown string; **quote it** in
  YAML (as above) so link syntax such as `[label](url)` survives the
  round-trip. A present non-string value fails config validation.
- **Two-tier override.** Like every other field, a `cta` in
  `.worklog/config.yaml` overrides a `cta` in `.worklog/config.defaults.yaml`.

Consumers read the merged value through the exported `resolveProjectCta()`
resolver in `src/config.ts`, or directly from the loaded `WorklogConfig`
(`config.cta`):

```ts
import { loadConfig, resolveProjectCta } from './config.js';

const config = loadConfig();
const cta = resolveProjectCta(config); // string | null
```

## GitHub Settings

Optional GitHub settings (edit `.worklog/config.yaml` manually):

- `githubRepo`: `owner/name` for GitHub Issue mirroring
- `githubLabelPrefix`: label prefix (default `wl:`)
- `githubImportCreateNew`: create work items from unmarked issues (default `true`)

See [DATA_SYNCING.md](DATA_SYNCING.md) for full sync workflow details (git-backed + GitHub Issues).

## Agent Onboarding (AGENTS.md)

AGENTS.md (the repository-facing onboarding/instructions file) is installed or updated by `wl init` when you consent during initialization. `wl init` is the canonical setup command: it writes config, attempts to install hooks, and can add the Worklog-aware AGENTS.md template into your repository. The installed template contains only a reference to the global `~/.pi/agent/AGENTS.md` (which carries the core work-item workflow and coding disciplines) plus a `## Project-specific guidance` placeholder — project-specific rules are added by the project owner, never by copying the global file.

If you prefer to manage onboarding files manually, create an `AGENTS.md` in your project root with guidance for agents and contributors (the `templates/AGENTS.md` in the Worklog package is a good starting point). If you want concise Copilot guidance, add a `.github/copilot-instructions.md` file pointing at your AGENTS.md and key commands.

## Git Hooks

Worklog can install lightweight Git hooks to keep the local JSONL data in sync automatically:

- **Pre-push hook**: Installed by `wl init` when possible. Runs `wl sync` before pushes so your exported `.worklog/worklog-data.jsonl` is merged and pushed. To skip, set `WORKLOG_SKIP_PRE_PUSH=1`. The hook avoids recursion when pushing the internal worklog ref.
- **Post-pull hooks**: `post-merge`, `post-checkout`, and `post-rewrite` are also attempted by `wl init`. They run `wl sync` after pull/merge/checkout events so the local database is refreshed/merged from the updated JSONL automatically. To skip, set `WORKLOG_SKIP_POST_PULL=1`.

Notes:

- The installer is conservative: it will not overwrite existing user hooks. If a hook file already exists, Worklog will skip installing its hook for that file and report the reason during `wl init`.
- Hooks are simple shell scripts that call the Worklog CLI if it is available on your PATH; if not found they are no-ops and will not block Git operations.

See [GIT_WORKFLOW.md](GIT_WORKFLOW.md) for detailed hook configuration and team workflow patterns.

## Windows Notes

On Windows, global installs can require an updated PATH and a new shell session.

```powershell
npm config get prefix
```

Ensure the returned prefix directory is on your PATH (and for most setups, the `prefix` root contains the generated `wl.cmd`/`worklog.cmd` shims). After updating PATH, open a new PowerShell/CMD/Git Bash session and verify:

```powershell
where wl
wl --help
```

If you are developing locally and want a reliable no-global-install path on Windows, use:

```bash
npm run cli -- <command>
```

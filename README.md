# Worklog

A [Herdr](https://herdr.dev) extension that assists with the management and orchestration of teams of AI agents. It browses and selects work from the backlog, dispatches agents into panes, tracks their live status, and releases claims abandoned by agents that have gone away.

At the heart of that orchestration is **Worklog**: a lightweight, Git-friendly issue tracker that also serves as the project's history. Every work item records its description, acceptance criteria, and comment trail, so each agent gets the relevant context for the job it is given. Track hierarchical work items with a CLI or REST API — all backed by SQLite with JSONL-based Git syncing.

## Features

- **Herdr Orchestration**: Browse and select work items, dispatch Pi agent panes, track live agent status, and self-heal abandoned `in_progress` claims from a Herdr pane (see [Herdr plugin](packages/herdr/README.md))
- **AI Agent Integration**: Pi agent plugin modules that auto-load into every session — activity indicator, session health, model/provider display, guardrails, error recovery (`/retry`), and skill-path tool (see [Pi extension](packages/tui/extensions/README.md)).
- **Maintenance-Routines Skill**: Creates and maintains the daily automated routines — `/skill:test` 07:00, `/skill:standup` 08:00, `/skill:refactor` 09:00, all dispatched at high request priority — in `.worklog/scheduled-prompts.json` (see [skill/maintenance-routines/SKILL.md](skill/maintenance-routines/SKILL.md)).
- **Hierarchical Work Items**: Parent-child relationships for organizing epics, features, and tasks
- **Plugin System**: Extend the CLI with custom commands (see [Plugin Guide](PLUGIN_GUIDE.md))
- **CLI + API**: Manage work items from the command line or a REST API
- **Git-Friendly Syncing**: JSONL format enables seamless team collaboration via Git with automatic conflict resolution
- **Multi-Project Support**: Custom prefixes for issue IDs per project
- **Cross-Repo Dependencies**: Block a work item on a work item in another project's store — sibling projects are discovered automatically, a missing one is cloned via `wl project add`, and an unresolvable foreign blocker keeps the dependent blocked instead of silently unblocking it. Recorded cross-repo edges survive `wl sync` (full and delta); only edges foreign at both ends are dropped, with a diagnostic (see [Cross-repo dependencies](MULTI_PROJECT_GUIDE.md#cross-repo-dependencies))

## Installation

```bash
npm install
npm run build
npm link       # or: npm install -g .
```

After installing, `worklog` and `wl` are available globally. For development without global install, use `npm run cli -- <command>`.

### Rebuilding and relinking the global CLI

`dist/` is gitignored build output and the global `wl` runs it through the npm
link chain, so `git pull` (or a source edit) leaves the installed CLI executing
stale code. Rebuild, verify and relink in one step:

```bash
npm run install:wl     # rebuild, verify freshness, relink /usr/local/bin/wl
npm run check:wl       # verify only — no build, no writes
```

If `/usr/local` is root-owned, build as yourself and elevate only the relink:

```bash
npm run build
sudo bash scripts/install-wl.sh --no-build
```

Both modes are idempotent and fail loudly with the remedy. `wl --version` also
warns on stderr when the loaded build predates `src/` (silence with
`WL_IGNORE_STALE_BUILD=1`; it does not make `--check` pass). Full procedure,
link chain and troubleshooting: [docs/dev/wl-rebuild-and-relink.md](docs/dev/wl-rebuild-and-relink.md).

## Quick Start

```bash
# Initialize your project
wl init

# Create your first work item
wl create -t "My first task" -d "Let's get started!"

# See it in the list
wl list

# Update its status
wl update <id> -s in-progress

# Add a comment
wl comment add <id> -c "Making progress" -a "Your Name"

# Mark it complete
wl update <id> -s completed

# View hierarchy (create children with -P <parent-id>)
wl create -t "Sub-task" -P <parent-id>
wl show <parent-id> -c
```

### Working with Your Team

```bash
# Sync work items via Git (pull, merge, push)
wl sync

# Mirror to GitHub Issues (optional)
wl github push          # add --verbose for a per-item synced list + timing breakdown
wl github import
```

### Pi agent plugin

The repository includes a Pi extension that auto-loads into every pi session
(via a global symlink under `~/.pi/agent/extensions`). It provides the
agent-side capabilities that complement the Herdr plugin: an activity
indicator and session health/model display in the pi footer, guardrails that
protect worklog database files, a `skill_path` tool, automatic error recovery
(`/retry`), and proactive Local Proxy model lease release. Work item titles in
the footer resolve across sibling projects (an ID from another project's
worklog is looked up with the project's own `--worklog-dir`, via the same
prefix-to-sibling scan the skills layer uses — see
[`docs/wl-integration.md`](docs/wl-integration.md)). Work item browsing
and management is provided by the [Herdr plugin](packages/herdr/).

Install the extension globally:

```bash
npm run install:pi-extension
```

> **Installer guards.** `scripts/install-pi-extension.sh` only points the global
> symlink at a checkout it can actually load. It is a safe no-op (exit `0`, no
> mutation of `~/.pi/agent/extensions`) when either of the following holds:
>
> - **Worktree context** — `REPO_ROOT` contains the `.worklog/worktrees/` path
>   segment (as created by `/skill:implement`). This prevents an unbuilt,
>   short-lived worktree from repointing — and then breaking — the machine-global
>   extension once the worktree is removed.
> - **Unbuilt checkout** — `dist/wl-integration/spawn.js` is absent. The
>   extension resolves this compiled output at runtime, so installing from an
>   unbuilt checkout would produce a broken extension. Run `npm run build`
>   first.
>
> Because the guards exit `0` rather than failing, `npm install` in a worktree
> still succeeds and leaves the existing global symlink untouched.

For a single-command install of all integrations (herdr plugin + Pi extension):

```bash
npm run install
```

Then start (or restart) `pi` and run:

```text
/reload
```

### Customizing Your Workflow

You can get a lot of value from using Worklog as a memory for your agents. But you can go further by building a personal workflow. Worklog brings a minimal workflow installed via `wl init`, and you can customize it in your `AGENTS.md`. For inspiration, see the [Sorra Agents Repository](https://github.com/sorratheorc/sorraagents).

## Documentation

### Getting Started

| Document | Description |
|----------|-------------|
| [CONFIG.md](CONFIG.md) | Configuration system, `wl init`, and setup options |
| [CLI.md](CLI.md) | Complete CLI command reference |
| [EXAMPLES.md](EXAMPLES.md) | Practical usage examples |

### Core Concepts

| Document | Description |
|----------|-------------|
| [DATA_FORMAT.md](DATA_FORMAT.md) | JSONL data format, storage architecture, and field reference (including the `acceptance_criterion` record type) |
| [docs/dev/acceptance-criteria.md](docs/dev/acceptance-criteria.md) | Acceptance criteria as first-class records: table shape and status vocabulary, the `wl ac` CLI contract, the back-fill and strip migrations, and the audit-fingerprint schema-3 change |
| [DATA_SYNCING.md](DATA_SYNCING.md) | Git-backed syncing and GitHub Issue mirroring |
| [docs/design/incremental-sync.md](docs/design/incremental-sync.md) | Incremental (delta) sync architecture: delta format, full-snapshot cadence, fallback, backward compatibility (WL-0MSAKUBKW006FN8Q) |
| [GIT_WORKFLOW.md](GIT_WORKFLOW.md) | Team collaboration patterns and Git hooks |

### Features

| Document | Description |
|----------|-------------|
| [Maintenance-Routines Skill](skill/maintenance-routines/SKILL.md) | Creates/maintains the daily scheduled maintenance routines (test 07:00, standup 08:00, refactor 09:00) at high request priority in `.worklog/scheduled-prompts.json` |
| [PLUGIN_GUIDE.md](PLUGIN_GUIDE.md) | Plugin development guide and API reference |
| [LOCAL_LLM.md](LOCAL_LLM.md) | Configure local LLM providers (Ollama, Foundry) and the direct `llm.*` chat config used by `wl interview` |
| [MULTI_PROJECT_GUIDE.md](MULTI_PROJECT_GUIDE.md) | Multi-project setup with custom prefixes and [cross-repo dependencies](MULTI_PROJECT_GUIDE.md#cross-repo-dependencies) |
| [API.md](API.md) | REST API endpoints and usage |
| [docs/FILE_PATH_CONVENTION.md](docs/FILE_PATH_CONVENTION.md) | File path convention for work item descriptions |
| [docs/CROSS_PROJECT_POLLUTION_CLEANUP.md](docs/CROSS_PROJECT_POLLUTION_CLEANUP.md) | Detecting and removing cross-project worklog pollution (`wl doctor foreign-items`) |
| [DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md#healing-hybrid-rows-wl-doctor-repair) | Healing live+attribution hybrid rows (`wl doctor repair`, dry-run-first) |
| [DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md#reporting-audit-gaps-wl-doctor-audit-gaps) | Reporting and waiving audit gaps: `wl doctor audit-gaps`, `wl audit-waive` / `wl audit-unwaive` |
| [DOCTOR_AND_MIGRATIONS.md](DOCTOR_AND_MIGRATIONS.md#missing-git-hooks-hooksnot-installed) | Missing worklog git hooks (`wl init` before `git init`): `wl doctor` detection and `wl doctor --fix` installation |
| [docs/SYNC_IDENTITY_GATE.md](docs/SYNC_IDENTITY_GATE.md) | Refusing foreign/empty-author commits on sync (`--allow-foreign-author`, polluted-ref recovery) |
| [docs/AGENTS-INSTALL.md](docs/AGENTS-INSTALL.md) | How `wl init` installs AGENTS.md / workflow guidance and how local rules relate to the global agent file |
| [docs/machine-maintenance-cron.md](docs/machine-maintenance-cron.md) | Machine maintenance cron installers: audit-debug log sweep (`scripts/install-audit-log-hygiene.sh`) and downtime watchdog (`scripts/install-downtime-watchdog.sh`) |

### Reference

| Document | Description |
|----------|-------------|
| [IMPLEMENTATION_SUMMARY.md](IMPLEMENTATION_SUMMARY.md) | Architecture overview and file structure |
| [MIGRATING_FROM_BEADS.md](MIGRATING_FROM_BEADS.md) | Migration guide from Beads issue tracker |
| [AGENTS.md](AGENTS.md) | AI agent onboarding and workflow instructions |
| [tests/README.md](tests/README.md) | Test suite documentation |
| [examples/README.md](examples/README.md) | Example plugins |

### Internal / Development

| Document | Description |
|----------|-------------|
| [docs/opencode-to-pi-migration.md](docs/opencode-to-pi-migration.md) | Migration guide from OpenCode to Pi framework |
| [docs/migrations.md](docs/migrations.md) | Database migration system |
| [docs/prd/sort_order_PRD.md](docs/prd/sort_order_PRD.md) | Sort order product requirements |
| [docs/validation/status-stage-inventory.md](docs/validation/status-stage-inventory.md) | Status/stage validation rules |
| [docs/SKILL_AUTHORING.md](docs/SKILL_AUTHORING.md) | Skill authoring guide with script best practices |
| [docs/dev/wl-process-healthcheck.md](docs/dev/wl-process-healthcheck.md) | wl process healthcheck watchdog usage (cron/systemd, thresholds) |
| [docs/dev/audit-debug-log-retention.md](docs/dev/audit-debug-log-retention.md) | Audit debug log retention policy + runbook: sweep locations/thresholds, dry-run/`--apply`/`--check`, cron install/removal, safety guarantees |
| [docs/dev/audit-child-lifecycle.md](docs/dev/audit-child-lifecycle.md) | Audit lifecycle contract: when a `No` verdict demotes vs. preserves, the delivered-evidence gate (merge-gate markers, fully delivered child chains), `--preserve-lifecycle` / `--demote-delivered`, and producer recovery runbooks |
| [docs/dev/downtime-dispatcher.md](docs/dev/downtime-dispatcher.md) | Leader-election + shared-coordination downtime dispatcher architecture (herdr); critical-first dispatch tier + freeze split-by-skill; **single pane-creation architecture map + workspace/tab/pane naming contract** (one workspace per project, item-ID tabs, create-or-reuse) |
| [docs/dev/test-suite-baseline.md](docs/dev/test-suite-baseline.md) | **Test gates** reference (which suites each gate runs, canonical full suite, and the separate opt-in `herdr` profile: `run_tests.py --type herdr` / `--group herdr`), plus test file-count and suite runtime baselines (reproducible commands + metrics) |
| [docs/dev/pi-durable-migration-evaluation.md](docs/dev/pi-durable-migration-evaluation.md) | Evaluation of porting ContextHub to `@earendil-works/pi-durable`: a feature-by-feature mapping, the features that do not map well, and the **do-not-port** recommendation with top risks and unknowns |
| [docs/pane-triage-skill.md](docs/pane-triage-skill.md) | Approval-gated pane-triage skill and the cross-language pane-close bridge that exposes the shared classifier to Python skills |

## Tutorials

Step-by-step guides for learning Worklog:

| Tutorial | Audience | Description |
|----------|----------|-------------|
| [Your First Work Item](docs/tutorials/01-your-first-work-item.md) | New users | Install, init, create, update, and close work items |
| [Team Collaboration](docs/tutorials/02-team-collaboration.md) | Team leads | Git sync, GitHub mirroring, multi-user workflow |
| [Building a Plugin](docs/tutorials/03-building-a-plugin.md) | Developers | Plugin API, database access, testing |
| [Planning an Epic](docs/tutorials/05-planning-an-epic.md) | Project leads | Epics, child items, dependencies, wl next |

See [docs/tutorials/README.md](docs/tutorials/README.md) for the full tutorial index.

## Shell Completion

Worklog ships with shell completion scripts for **bash** and **zsh**. The `wl completion` command generates a completion script that provides tab-completion for all subcommands, options, and dynamic work-item IDs.

### Bash

```bash
# Source directly (current shell only)
source <(wl completion bash)

# Permanent installation
wl completion bash > ~/.wl-completion.bash
echo "source ~/.wl-completion.bash" >> ~/.bashrc
```

### Zsh

```zsh
# Source directly (current shell only)
source <(wl completion zsh)

# Permanent installation
wl completion zsh > ~/.wl-completion.zsh
echo "source ~/.wl-completion.zsh" >> ~/.zshrc
```

> **Note:** Dynamic work-item ID completion (e.g., `wl show <TAB>`) calls `wl list --json` in the background to fetch open work items. This may add a slight delay on first tab press in large repositories.

## Development

```bash
npm run build         # Build the project (shared + herdr plugin + CLI)
npm run typecheck     # Type-check root, packages/shared and packages/herdr
npm run dev           # Development mode with auto-reload
npm test              # Run all tests
npm run test:watch    # Tests in watch mode
npm run test:coverage # Tests with coverage report
```

### Vitest Configuration

The project uses [Vitest](https://vitest.dev/) with the following settings in `vitest.config.ts`:

- **Pool:** `'forks'` (child processes) — supports tests that use `process.chdir()` for temp directory setup
- **maxWorkers:** `6` — measured parallelism cap for the canonical suite on the 16-core shared dev host (median wall-clock ~230 s → ~130–142 s vs the old 4, aggregate test time also drops; see [docs/dev/test-suite-baseline.md](docs/dev/test-suite-baseline.md#test-suite-parallelism-maxworkers-4--6-wl-0mvhvztya003tnn0) for the 4/6/8 evidence — WL-0MVHVZTYA003TNN0)
- **Exclusions:** Worktree directories (`.worklog/worktrees/**`) are excluded to prevent duplicate test file discovery
- **Projects:** two, both extending the base config — `suite` (everything else) and `startup-budget-measured` (`tests/cli/startup-import-budget.test.ts` alone, `maxWorkers: 1`, `sequence.groupOrder: 1`, so a plain `vitest run` benchmarks the CLI *after* the parallel suite drains; see [docs/dev/wl-startup-import-budget.md](docs/dev/wl-startup-import-budget.md#isolation-from-the-rest-of-the-suite-wl-0mwigck0e009gglg) — WL-0MWIGCK0E009GGLG)

See [tests/README.md](tests/README.md) for detailed testing documentation.

**Shared-build precondition.** `tests/**` load `@worklog/shared` from
`packages/shared/dist` (gitignored build output), so a run against a build older
than `packages/shared/src` would exercise stale shared code. Vitest therefore
runs a once-per-run preflight (`tests/global-setup.ts`) that aborts before any
test file with one message naming the resolved `packages/shared` directory, the
artefact mtimes and the remedy — `npm run build:shared` from that repository
root. It never rebuilds for you. See
[docs/dev/pre-push-hook.md](docs/dev/pre-push-hook.md#shared-build-precondition-for-full-suite-evidence-wl-0mw8g1x3v007cgae).

### Test Suite Runtime

Test runtime is dominated by **per-spawn TypeScript transpilation**, not by
assertion work. A test that needs real process isolation spawns the CLI, and
`tsx src/cli.ts` re-transpiles the whole `src/` import graph on every process
start: measured **2.5–8 s per spawn** on a loaded host, versus **1.1–1.6 s**
for a pre-compiled build. That is why the CLI suite used to take 8–12 minutes
and why its runtime swung by ~50 % with host load.

Two rules keep the suite fast:

1. **Prefer the in-process harness.** `execAsync('tsx <cliPath> …')` from
   `tests/cli/cli-helpers.ts` runs the CLI *in-process* (`cli-inproc.ts`), so
   it pays no process start at all. Use it for any command that does not need
   a fresh process.
2. **When a real process is unavoidable, spawn the bundle.** Use
   `runCliProcess()` / `cliInvocation()` from `tests/cli/cli-bundle.ts`
   instead of spawning `tsx src/cli.ts` directly. It builds `src/cli.ts` once
   per test process with esbuild — same entry, same command graph, ~5× cheaper
   per spawn — and transparently falls back to `tsx` if the build fails.

Use a *real* `tsx`/`dist` spawn only when the test must observe the real entry
point or measure startup cost (`tests/cli/startup-import-budget.test.ts`,
`tests/cli/entry-point-split.test.ts`).

The in-process harness's own per-call cost is budgeted: `bench/inproc-harness-budget.json`
records the measured per-scenario medians and `tests/cli/inproc-harness-budget.test.ts`
fails on a lost/edited baseline or an order-of-magnitude regression. Regenerate
deliberately with `npm run benchmark:inproc-harness -- --update-budget`; the
numbers and the re-scope decision behind them are in
[docs/dev/test-suite-baseline.md](docs/dev/test-suite-baseline.md#budget-guard-harness-per-call-cost-is-ratcheted-wl-0mvwxg3uw00250v5).

`npm run test:timings` writes a per-test timing report to `test-timings.json`;
the current baseline and the latest top-20 slow-test table are recorded in
[docs/dev/test-suite-baseline.md](docs/dev/test-suite-baseline.md).

### Test Mock Patterns

Work item tests under `tests/cli/` and `tests/unit/` demonstrate the mock
patterns used by this project:

- **Comprehensive `node:fs` mock:** Rather than stubbing only the few fs functions used directly by the code under test, the mock covers the broader set that may be called during module initialization, preventing cascading errors and heap OOM during import.
- **Stale-import grep guard:** `tests/unit/icons.test.ts` fails the build if any file imports from the removed `icons.js` wrapper paths, preventing the deprecated `icons.ts` files from drifting back in.
- **Infinite loop guard:** `custom()` mocks return a terminating shortcut instead of `null` to break long-running TUI loops, preventing infinite-loop-based OOM in test mocks.

## License

MIT

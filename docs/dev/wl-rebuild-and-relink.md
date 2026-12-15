# Rebuilding and relinking the global `wl` (WL-0MXIH6IE0007NN60)

One procedure for the thing every operator does by hand now and then: make the
`wl` on `PATH` run the code in this checkout. It covers the **rebuild** (the
gitignored `dist/`), the **verification** (is that build fresh, and does the
link resolve to it?) and the **relink** (`/usr/local/bin/wl`).

Parent: WL-0MXI99CRR0030TC9 (installed `wl` was an eight-day-stale build).
Verified commands from the rebuild item: WL-0MXIH78DG004DAX6.

## Why this is needed

`dist/` is gitignored build output, and `/usr/local/bin/wl` reaches it through
the npm link chain:

```text
/usr/local/bin/wl          -> ../lib/node_modules/worklog/dist/cli.js
/usr/local/lib/node_modules/worklog -> <checkout>            (npm link)
                                <checkout>/dist/cli.js       (tsc output)
```

So `git pull` does not change the CLI, `wl --version` cannot reveal the gap
(the version string is baked into the same stale build), and a hand-run
`npm link` from a **linked worktree** creates a link that dangles as soon as
that worktree is deleted. On 2026-12-10 the installed CLI was eight days and 21
source files behind `dev`, including the fix for a sync storm that was being
diagnosed against behaviour that no longer existed.

## Quick reference

```bash
npm run install:wl     # rebuild, verify, relink, verify  (scripts/install-wl.sh)
npm run check:wl       # verify only: no build, no writes
```

Equivalent direct invocations, for when npm scripts are inconvenient:

```bash
bash scripts/install-wl.sh              # build + verify + relink + verify
bash scripts/install-wl.sh --check      # read-only rehearsal
bash scripts/install-wl.sh --no-build   # verify + relink only
bash scripts/install-wl.sh --help
```

If `/usr/local` is root-owned (the usual case), the build runs as you and only
the relink needs elevation; the script fails loudly and says so:

```bash
npm run build
sudo bash scripts/install-wl.sh --no-build
```

Every mode is idempotent: an already-correct link is reported
(`already linked: …`) and left untouched, so re-running is always safe.

## What the script does

1. **Resolves the main checkout.** `git worktree list --porcelain` always lists
   the main checkout first; the link must never target a linked worktree.
2. **Builds** (`npm run build` — shared package, herdr plugin, `tsc`, version
   generation) unless `--check`/`--no-build` was passed.
3. **Verifies build freshness** with the shared comparison in
   [`src/lib/build-freshness.ts`](../../src/lib/build-freshness.ts), loaded from
   the build output (`dist/lib/build-freshness.js`). There is no second
   mtime-walk implementation: the same `findStaleBuild()` backs the runtime
   warning and `bench/wl-startup-perf.ts`.
4. **Relinks** idempotently, reproducing the `npm link` layout above: the
   `worklog` package link and the `wl`/`worklog` bin aliases
   (`package.json` → `bin: ./dist/cli.js`).
5. **Verifies the link** with `readlink -f` against the checkout's
   `dist/cli.js`, then smoke-tests the relinked command with
   `<bin-dir>/wl --version` so a resolvable-but-broken link also fails loudly.

`--check` performs steps 1, 3 and 5 only, so it is a complete rehearsal that
mutates nothing — that is the dry run AC4 asks for, and it is pinned by
[`tests/scripts/install-wl.test.ts`](../../tests/scripts/install-wl.test.ts).

> **Why `postbuild` does not chain this script.** `npm run build` runs in CI,
> in linked worktrees and on machines where `/usr/local/lib/node_modules` is
> not writable. Repointing a machine-global symlink must be a deliberate,
> operator-invoked step, not a side effect of every build (and a worktree build
> must never relink at all). `npm run install:wl` is the deliberate path; it is
> documented here and referenced from the script header, the README and
> [`CLI.md`](../../CLI.md).

## Freshness, the staleness guard and `WL_IGNORE_STALE_BUILD`

The procedure and the runtime warning answer the same question, so they share
one implementation:

| Surface | What it does | Source of truth |
|---|---|---|
| `scripts/install-wl.sh` (all modes) | Fails when `dist/cli.js` predates a non-generated `src/**/*.ts` | `dist/lib/build-freshness.js` ← `src/lib/build-freshness.ts` |
| `wl --version` / `-V` | Prints one warning line to **stderr** when the loaded build is stale; stdout stays the bare version, so `--json` parsers are unaffected | [`src/lib/stale-build-guard.ts`](../../src/lib/stale-build-guard.ts) |
| `npm run benchmark:wl-startup` (`--target auto`) | Falls back to the `tsx` `src` entry instead of asserting against a stale build | `isDistFresh()` re-exported from `src/lib/build-freshness.ts` |

The generated `src/version.ts` (rewritten by `scripts/generate-version.cjs`
*after* `tsc`) and `*.d.ts` files are excluded from the comparison, otherwise
every fresh build would look stale.

`WL_IGNORE_STALE_BUILD=1` silences the **warning** for deliberate cases (for
example a pinned build). It does **not** make `--check` pass: the script asks
the comparison directly, so a silenced warning can never masquerade as a fresh
build. The guard's cost on the `--version` fast path and the import-budget
ratchet are recorded in
[`docs/dev/wl-startup-import-budget.md`](wl-startup-import-budget.md#stale-build-warning-on---version-wl-0mxih5khf003qtfg).

## Verifying by hand

```bash
# 1. The build is at least as new as every non-generated source file:
npm run check:wl

# 2. The link chain lands on this checkout's build:
readlink -f /usr/local/bin/wl          # -> <checkout>/dist/cli.js
readlink -f /usr/local/bin/worklog     # same target
readlink -f /usr/local/lib/node_modules/worklog   # -> <checkout>

# 3. The command responds, and is silent about staleness after a fresh build:
wl --version
```

`find src -name '*.ts' -newer dist/cli.js | wc -l` legitimately returns **1**
for `src/version.ts` right after a build; the guard counts the **non-generated**
newer files, which must be 0 (`npm run check:wl` reports that verdict).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `…/wl resolves to '…', expected '…'` | Link points at another checkout, a worktree, or an older install | `bash scripts/install-wl.sh --no-build` (sudo if needed) |
| `…/wl is missing` | Never installed, or a prefix cleanup removed it | Same as above |
| `dist/cli.js is older than 'src/…'` | Source pulled/edited without a rebuild | `npm run install:wl` (or `npm run build`) |
| `no build found at …/dist/cli.js` | Fresh clone / `dist/` deleted | `npm run install:wl` |
| `cannot create symlink … permission denied` | `/usr/local` is root-owned | `npm run build && sudo bash scripts/install-wl.sh --no-build` |
| `refusing to build/relink from a linked worktree` | Ran from `.worklog/worktrees/…` | Run from the main checkout, or use `--check` for a read-only verdict |
| `'<path>' exists and is not a symlink` | A real file/directory occupies the link path | Inspect and remove it manually, then re-run |
| `wl` not found after relinking | `<bin-dir>` is not on `PATH` | Put `/usr/local/bin` on `PATH` or set `WL_WL_BIN_DIR` to a directory that is |

## Environment overrides and exit codes

| Variable | Default | Purpose |
|---|---|---|
| `WL_WL_BIN_DIR` | `/usr/local/bin` | Where the `wl`/`worklog` symlinks are checked and created |
| `WL_WL_GLOBAL_MODULES_DIR` | `npm root -g` (fallback `/usr/local/lib/node_modules`) | Global `node_modules` receiving the `worklog` package link |

Exit codes: `0` success, `1` build/freshness/link failure (the message names
the remedy), `2` usage error.

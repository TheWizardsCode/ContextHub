#!/usr/bin/env bash
# install-wl.sh — rebuild and relink the globally installed `wl` CLI
#
# Procedure and troubleshooting: docs/dev/wl-rebuild-and-relink.md
#
# `dist/` is gitignored build output and `/usr/local/bin/wl` runs it through
# the global npm link, so `git pull && npm run build` is not enough on its own
# and neither is a link that points at the wrong checkout. This is the single
# command that rebuilds, verifies and relinks the installed CLI.
#
# Usage:
#   scripts/install-wl.sh             # rebuild, verify, relink, verify
#   scripts/install-wl.sh --check     # verify only: no build, no writes
#   scripts/install-wl.sh --no-build  # verify + relink only (build assumed)
#   scripts/install-wl.sh --help
#
# Freshness is judged with the shared comparison in
# src/lib/build-freshness.ts (via the build output dist/lib/build-freshness.js),
# the same one behind the `wl --version` stale-build warning in
# src/lib/stale-build-guard.ts. `WL_IGNORE_STALE_BUILD=1` silences that warning
# at runtime, but it does NOT make `--check` pass: this script asks the
# comparison directly. See docs/dev/wl-startup-import-budget.md.
#
# Environment overrides (mainly for tests and non-standard prefixes):
#   WL_WL_BIN_DIR             where the `wl`/`worklog` symlinks live
#                             (default: /usr/local/bin)
#   WL_WL_GLOBAL_MODULES_DIR  global node_modules that receives the `worklog`
#                             package link (default: `npm root -g`, falling
#                             back to /usr/local/lib/node_modules)
#
# Exit codes: 0 success, 1 build/freshness/link failure, 2 usage error.
set -euo pipefail

usage() {
  sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

MODE="build"
SAW_CHECK="false"
SAW_NO_BUILD="false"
for arg in "$@"; do
  case "$arg" in
    --check)
      SAW_CHECK="true"
      ;;
    --no-build)
      SAW_NO_BUILD="true"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "install-wl: error: unknown argument '$arg' (try --help)" >&2
      exit 2
      ;;
  esac
done
if [ "${SAW_CHECK}" = "true" ] && [ "${SAW_NO_BUILD}" = "true" ]; then
  echo "install-wl: error: --check and --no-build are mutually exclusive" >&2
  exit 2
fi
if [ "${SAW_CHECK}" = "true" ]; then MODE="check"; fi
if [ "${SAW_NO_BUILD}" = "true" ]; then MODE="relink"; fi

info() { printf '%s\n' "$*"; }
fail() { printf 'install-wl: error: %s\n' "$*" >&2; exit 1; }

# ── Checkout resolution (worktree-safe) ────────────────────────────────
# The global link must always point at the MAIN checkout: a link into a linked
# worktree dangles as soon as `implement.py finish`/`drive` removes the tree,
# silently breaking `wl` machine-wide. Resolve the main checkout (always listed
# first by `git worktree list --porcelain`) and remember whether this
# invocation runs from a linked worktree, where mutation is refused.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd -P)"
IS_LINKED_WORKTREE="false"
if command -v git >/dev/null 2>&1 \
   && git -C "${SCRIPT_DIR}" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  MAIN_CHECKOUT="$(git -C "${SCRIPT_DIR}" worktree list --porcelain 2>/dev/null \
    | awk '/^worktree /{sub(/^worktree /, ""); print; exit}')"
  if [ -n "${MAIN_CHECKOUT}" ] && [ -d "${MAIN_CHECKOUT}" ]; then
    SCRIPT_CHECKOUT="$(git -C "${SCRIPT_DIR}" rev-parse --show-toplevel 2>/dev/null || true)"
    if [ -n "${SCRIPT_CHECKOUT}" ] && [ "${SCRIPT_CHECKOUT}" != "${MAIN_CHECKOUT}" ]; then
      IS_LINKED_WORKTREE="true"
    fi
    REPO_ROOT="${MAIN_CHECKOUT}"
  fi
fi

DIST_ENTRY="${REPO_ROOT}/dist/cli.js"
BIN_DIR="${WL_WL_BIN_DIR:-/usr/local/bin}"
GLOBAL_MODULES_DIR="${WL_WL_GLOBAL_MODULES_DIR:-}"
if [ -z "${GLOBAL_MODULES_DIR}" ]; then
  GLOBAL_MODULES_DIR="$(npm root -g 2>/dev/null || true)"
  if [ -z "${GLOBAL_MODULES_DIR}" ]; then
    GLOBAL_MODULES_DIR="/usr/local/lib/node_modules"
  fi
fi

# ── Build freshness (shared comparison, never re-derived) ──────────────
# Emits one compact JSON object:
#   {"state":"fresh"} | {"state":"stale","newestSource":"src/…"} |
#   {"state":"missing"} | {"state":"unavailable"}
freshness_json() {
  WLI_ROOT="${REPO_ROOT}" node --input-type=module -e '
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.WLI_ROOT;
const entry = path.join(root, "dist", "cli.js");
const emit = (value) => process.stdout.write(JSON.stringify(value));
if (!fs.existsSync(entry)) {
  emit({ state: "missing" });
} else {
  try {
    const mod = await import(
      pathToFileURL(path.join(root, "dist", "lib", "build-freshness.js")).href
    );
    const stale = mod.findStaleBuild(root);
    if (stale === null) {
      emit({ state: "fresh" });
    } else {
      emit({
        state: "stale",
        newestSource: path.relative(root, stale.newestSource.path).split(path.sep).join("/"),
      });
    }
  } catch {
    // The build predates the shared freshness module — it cannot be judged.
    emit({ state: "unavailable" });
  }
}
' || fail "cannot evaluate build freshness (node is required on PATH)"
}

verify_build_freshness() {
  local json state newest
  json="$(freshness_json)"
  case "${json}" in
    *'"state":"fresh"'*)
      info "build is fresh: ${DIST_ENTRY} is at least as new as every non-generated src/**/*.ts"
      ;;
    *'"state":"stale"'*)
      newest="${json#*\"newestSource\":\"}"
      newest="${newest%%\"*}"
      fail "dist/cli.js is older than '${newest}' — rebuild with 'npm run build' (or run this script without --check/--no-build)"
      ;;
    *'"state":"missing"'*)
      fail "no build found at ${DIST_ENTRY} — rebuild with 'npm run build' (or run this script without --check/--no-build)"
      ;;
    *)
      fail "cannot judge build freshness: ${REPO_ROOT}/dist/lib/build-freshness.js is absent from the build — rebuild with 'npm run build'"
      ;;
  esac
}

# ── Link verification ──────────────────────────────────────────────────
# `readlink -f` resolves the whole chain, exactly the chain an operator
# inspects by hand. A missing target or a wrong checkout is a hard failure.
expected_real_target() {
  readlink -f "${DIST_ENTRY}" 2>/dev/null || printf '%s\n' "${DIST_ENTRY}"
}

check_bin_link() {
  local name="$1"
  local link_path="${BIN_DIR}/${name}"
  local resolved
  if [ ! -e "${link_path}" ]; then
    fail "${link_path} is missing — the global '${name}' command is not installed; relink with 'scripts/install-wl.sh --no-build' (sudo if ${BIN_DIR} is root-owned)"
  fi
  resolved="$(readlink -f "${link_path}" 2>/dev/null || true)"
  if [ "${resolved}" != "$(expected_real_target)" ]; then
    fail "${link_path} resolves to '${resolved:-<unresolvable>}', expected '$(expected_real_target)'; relink with 'scripts/install-wl.sh --no-build' (sudo if ${BIN_DIR} is root-owned)"
  fi
  info "link ok: ${link_path} -> ${resolved}"
}

verify_links() {
  [ -f "${DIST_ENTRY}" ] || fail "no build found at ${DIST_ENTRY} — rebuild with 'npm run build'"
  check_bin_link wl
  check_bin_link worklog
  verify_cli_smoke
}

# Prove the relinked command actually runs (not merely resolves).
verify_cli_smoke() {
  local version_output version_stderr
  version_stderr="$(mktemp)"
  if ! version_output="$("${BIN_DIR}/wl" --version 2>"${version_stderr}")"; then
    local errtext
    errtext="$(cat "${version_stderr}")"
    rm -f "${version_stderr}"
    fail "'${BIN_DIR}/wl --version' failed (exit non-zero): ${errtext:-no stderr}"
  fi
  if [ -s "${version_stderr}" ]; then
    info "note: the installed CLI wrote to stderr: $(tr '\n' ' ' < "${version_stderr}")"
  fi
  rm -f "${version_stderr}"
  info "installed CLI responds: ${BIN_DIR}/wl --version -> ${version_output}"
}

# ── Relink (idempotent, npm-link layout) ───────────────────────────────
link_target() {
  local link_path="$1"
  local target="$2"
  local resolved
  if [ -L "${link_path}" ]; then
    resolved="$(readlink -f "${link_path}" 2>/dev/null || true)"
    if [ "${resolved}" = "$(readlink -f "${target}" 2>/dev/null || printf '%s\n' "${target}")" ]; then
      info "already linked: ${link_path} -> ${target}"
      return 0
    fi
  elif [ -e "${link_path}" ]; then
    fail "'${link_path}' exists and is not a symlink — refusing to replace it; remove it manually and re-run"
  fi
  if ! ln -sfn "${target}" "${link_path}" 2>/dev/null; then
    fail "cannot create symlink '${link_path}' -> '${target}' (permission denied?); re-run with sudo: sudo bash ${SCRIPT_DIR}/install-wl.sh --no-build"
  fi
  info "linked: ${link_path} -> ${target}"
}

relink() {
  [ -f "${DIST_ENTRY}" ] || fail "no build found at ${DIST_ENTRY} — rebuild with 'npm run build'"
  mkdir -p "${GLOBAL_MODULES_DIR}" "${BIN_DIR}" 2>/dev/null \
    || fail "cannot create '${GLOBAL_MODULES_DIR}' or '${BIN_DIR}' (permission denied?); re-run with sudo"
  # Same layout `npm link` produces: the package link to the checkout, and the
  # bin aliases to the package's `bin` entry (package.json: ./dist/cli.js).
  link_target "${GLOBAL_MODULES_DIR}/worklog" "${REPO_ROOT}"
  link_target "${BIN_DIR}/wl" "${DIST_ENTRY}"
  link_target "${BIN_DIR}/worklog" "${DIST_ENTRY}"
}

# ── Build ──────────────────────────────────────────────────────────────
build() {
  command -v npm >/dev/null 2>&1 || fail "npm not found on PATH — cannot rebuild"
  info "building in ${REPO_ROOT} (npm run build)"
  ( cd "${REPO_ROOT}" && npm run build ) \
    || fail "build failed — fix the compile error, then re-run this script"
}

# ── Flow ───────────────────────────────────────────────────────────────
case "${MODE}" in
  check)
    if [ "${IS_LINKED_WORKTREE}" = "true" ]; then
      info "linked worktree: verifying the main checkout ${REPO_ROOT} (read-only)"
    fi
    verify_build_freshness
    verify_links
    info "OK: build is fresh and ${BIN_DIR}/wl resolves to ${DIST_ENTRY}"
    ;;
  build|relink)
    if [ "${IS_LINKED_WORKTREE}" = "true" ]; then
      fail "refusing to build/relink from a linked worktree (${SCRIPT_DIR}) — the global wl link must not point into a tree that will be deleted; run this from the main checkout ${REPO_ROOT}"
    fi
    if [ "${MODE}" = "build" ]; then
      build
    fi
    verify_build_freshness
    relink
    verify_links
    info "OK: ${BIN_DIR}/wl is relinked to a fresh build (${DIST_ENTRY})"
    ;;
esac

#!/usr/bin/env bash
# install-downtime-watchdog.sh — idempotent cron installer for the machine-level
# downtime-dispatch watchdog (WL-0MXZCT9X80089SKP, parent WL-0MXYMK2K1005ONZC).
#
# Installs exactly one managed crontab entry that runs
# scripts/downtime-watchdog.ts hourly (dry-run by default) and keeps its own
# cron log bounded. Modelled on install-audit-log-hygiene.sh.
#
# Actions
#   (default)      install the managed entry (idempotent)
#   --remove       remove the managed entry, preserving unrelated entries
#   --rotate-log   rotate <coordination dir>/watchdog-cron.log when over the cap
#   --dry-run      print the intended change and write nothing
#   -h, --help     show this help
#
# Environment overrides (primarily test seams)
#   CRONTAB                  crontab command to use (default: crontab)
#   HOME                     user home (log location; crontab subject)
#   WATCHDOG_CRON_SCHEDULE   cron schedule (default: "17 * * * *" — hourly)
#   WATCHDOG_COORDINATION_DIR  coordination dir (default: HERDR_COORDINATION_DIR
#                            or $HOME/.herdr/downtime; sets the default log dir)
#   WATCHDOG_LOG_FILE        cron stdout/stderr log (default: <coordination
#                            dir>/watchdog-cron.log)
#   WATCHDOG_LOG_MAX_BYTES   log cap in bytes before rotation (default: 5242880)
#   TSX_CMD                  tsx runner for the watchdog script (default: "npx tsx")
#   WATCHDOG_CRON_ARGS       extra args for the watchdog command; re-run the
#                            installer with e.g. "--apply --allow-root <path>"
#                            to enable remediation (default: "--dry-run")
#
# The managed entry is tagged with a stable marker comment so install/remove
# are idempotent and never touch unrelated crontab lines.
#
# Kill switch: the presence of <coordination dir>/watchdog-disabled makes the
# watchdog skip remediation (diagnosis still runs) — see
# packages/herdr/src/downtime-watchdog.remediation.ts.
#
# Runbook: docs/dev/downtime-dispatcher.md — Watchdog cron installer and enablement
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$SCRIPT_DIR/install-downtime-watchdog.sh"
WATCHDOG_SCRIPT="$SCRIPT_DIR/downtime-watchdog.ts"

CRONTAB_CMD="${CRONTAB:-crontab}"
TSX_CMD="${TSX_CMD:-npx tsx}"
SCHEDULE="${WATCHDOG_CRON_SCHEDULE:-17 * * * *}"
COORDINATION_DIR="${WATCHDOG_COORDINATION_DIR:-${HERDR_COORDINATION_DIR:-$HOME/.herdr/downtime}}"
LOG_FILE="${WATCHDOG_LOG_FILE:-$COORDINATION_DIR/watchdog-cron.log}"
LOG_MAX_BYTES="${WATCHDOG_LOG_MAX_BYTES:-5242880}"
WATCHDOG_ARGS="${WATCHDOG_CRON_ARGS:---dry-run}"

MARKER="# managed by install-downtime-watchdog.sh (worklog downtime watchdog)"

# Hourly watchdog run appending to the bounded cron log; the rotation runs
# even if the watchdog fails (`;`), so the log cannot run away.
CRON_CMD="cd '$SCRIPT_DIR/..' && $TSX_CMD '$WATCHDOG_SCRIPT' $WATCHDOG_ARGS >> '$LOG_FILE' 2>&1 ; '$SELF' --rotate-log >/dev/null 2>&1"
CRON_LINE="$SCHEDULE $CRON_CMD"

ACTION="install"
DRY_RUN=0

usage() {
    cat <<'EOF'
install-downtime-watchdog.sh — idempotent cron installer for the machine-level
downtime-dispatch watchdog (hourly, dry-run by default).

Usage: install-downtime-watchdog.sh [--remove | --rotate-log] [--dry-run]

  (default)      install the managed hourly watchdog entry (idempotent)
  --remove       remove the managed entry, preserving unrelated entries
  --rotate-log   rotate the cron log when it exceeds the cap
  --dry-run      print the intended change and write nothing
  -h, --help     show this help

Environment overrides: CRONTAB, HOME, WATCHDOG_CRON_SCHEDULE,
WATCHDOG_COORDINATION_DIR, WATCHDOG_LOG_FILE, WATCHDOG_LOG_MAX_BYTES,
TSX_CMD, WATCHDOG_CRON_ARGS.

Enablement: the default entry runs the watchdog in --dry-run (report only).
To enable the bounded, allow-listed remediation, re-run the installer with
WATCHDOG_CRON_ARGS="--apply --allow-root <worklog-root>" (the allow list is
fail-closed: no root is charged unless named).

Kill switch: create <coordination dir>/watchdog-disabled (default
~/.herdr/downtime/watchdog-disabled) to skip watchdog remediation while
diagnosis keeps running; remove the file to re-enable.

Runbook: docs/dev/downtime-dispatcher.md — Watchdog cron installer and enablement.
EOF
}

read_crontab() {
    "$CRONTAB_CMD" -l 2>/dev/null || true
}

write_crontab() {
    local content="$1"
    if [ -n "$content" ]; then
        printf '%s\n' "$content" | "$CRONTAB_CMD" -
    else
        printf '' | "$CRONTAB_CMD" -
    fi
}

# Drop the marker line and the command line that immediately follows it.
strip_managed() {
    awk -v marker="$MARKER" '
        $0 == marker { skip = 1; next }
        skip { skip = 0; next }
        { print }
    ' <<<"$1"
}

managed_block() {
    printf '%s\n%s' "$MARKER" "$CRON_LINE"
}

do_install() {
    local current clean desired
    current="$(read_crontab)"
    clean="$(strip_managed "$current")"
    if [ -n "$clean" ]; then
        desired="$(printf '%s\n%s' "$clean" "$(managed_block)")"
    else
        desired="$(managed_block)"
    fi

    if [ -n "$current" ] && [ "$desired" = "$current" ]; then
        echo "already installed: managed downtime watchdog cron entry is present."
        return 0
    fi

    if [ "$DRY_RUN" -eq 1 ]; then
        echo "[dry-run] would install managed crontab entry:"
        echo "  $CRON_LINE"
        return 0
    fi

    mkdir -p "$(dirname "$LOG_FILE")"
    write_crontab "$desired"
    echo "installed managed downtime watchdog cron entry:"
    echo "  $CRON_LINE"
}

do_remove() {
    local current desired
    current="$(read_crontab)"
    if ! grep -qF -- "$MARKER" <<<"$current"; then
        echo "not installed: no managed downtime watchdog cron entry found."
        return 0
    fi

    if [ "$DRY_RUN" -eq 1 ]; then
        echo "[dry-run] would remove managed downtime watchdog cron entry."
        return 0
    fi

    desired="$(strip_managed "$current")"
    write_crontab "$desired"
    echo "removed managed downtime watchdog cron entry."
}

do_rotate() {
    local size
    if [ ! -f "$LOG_FILE" ]; then
        echo "nothing to rotate: $LOG_FILE does not exist."
        return 0
    fi
    size="$(wc -c <"$LOG_FILE" | tr -d ' ')"
    if [ "$size" -le "$LOG_MAX_BYTES" ]; then
        echo "no rotation: $LOG_FILE is $size bytes (cap $LOG_MAX_BYTES)."
        return 0
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
        echo "[dry-run] would rotate $LOG_FILE ($size bytes > cap $LOG_MAX_BYTES)."
        return 0
    fi
    mv -f "$LOG_FILE" "$LOG_FILE.1"
    : >"$LOG_FILE"
    echo "rotated $LOG_FILE ($size bytes > cap $LOG_MAX_BYTES) to $LOG_FILE.1"
}

for arg in "$@"; do
    case "$arg" in
        --remove) ACTION="remove" ;;
        --rotate-log) ACTION="rotate" ;;
        --dry-run) DRY_RUN=1 ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "error: unknown argument: $arg" >&2
            echo "try --help" >&2
            exit 2
            ;;
    esac
done

case "$ACTION" in
    install) do_install ;;
    remove) do_remove ;;
    rotate) do_rotate ;;
    *)
        echo "error: unknown action: $ACTION" >&2
        exit 2
        ;;
esac
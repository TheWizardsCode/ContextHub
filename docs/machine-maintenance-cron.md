# Machine Maintenance Cron Installers

Two idempotent installers add a single managed crontab entry for a
machine-level maintenance sweep. Each entry is tagged with a stable marker
comment: installing twice is a no-op, and `--remove` deletes only the managed
line, leaving unrelated crontab entries untouched. Both installers keep their
own cron log bounded by rotating it once it exceeds the cap.

| Installer | Schedule (default) | Runs |
|-----------|--------------------|------|
| `scripts/install-audit-log-hygiene.sh` | `17 3 * * *` (daily) | `scripts/prune_audit_debug_logs.py --apply` |
| `scripts/install-downtime-watchdog.sh` | `17 * * * *` (hourly) | `scripts/downtime-watchdog.ts` (dry-run by default) |

## Install the audit-debug log sweep

```bash
scripts/install-audit-log-hygiene.sh            # install the managed entry
scripts/install-audit-log-hygiene.sh --dry-run  # print the intended change
scripts/install-audit-log-hygiene.sh --remove   # remove the managed entry
scripts/install-audit-log-hygiene.sh --rotate-log  # rotate the cron log now
```

The sweep prunes `~/.audit_debug` debug logs according to the retention policy
in [docs/dev/audit-debug-log-retention.md](dev/audit-debug-log-retention.md);
its cron log is `~/.audit_debug/hygiene-cron.log`.

## Install the downtime watchdog

```bash
scripts/install-downtime-watchdog.sh            # install the managed entry
scripts/install-downtime-watchdog.sh --dry-run  # print the intended change
scripts/install-downtime-watchdog.sh --remove   # remove the managed entry
```

The watchdog runs in **dry-run mode by default** — it diagnoses a stalled
downtime dispatcher and escalates over Discord but takes no action. Re-run the
installer with `WATCHDOG_CRON_ARGS="--apply --allow-root <path>"` to enable the
allow-listed remediation for a named root. The cron log lives in the downtime
coordination directory (`$HERDR_COORDINATION_DIR/downtime/watchdog-cron.log` by
default). The watchdog's fault classes, remediation allow-list and escalation
rules are documented in
[docs/dev/downtime-dispatcher.md](dev/downtime-dispatcher.md).

## Environment overrides

Both installers accept the same override families, primarily as test seams:

- `CRONTAB` — crontab command to use (default `crontab`)
- `HOME` — user home used for the crontab subject and the default log path
- `<PREFIX>_CRON_SCHEDULE` — cron schedule (`HYGIENE_CRON_SCHEDULE`,
  `WATCHDOG_CRON_SCHEDULE`)
- `<PREFIX>_LOG_FILE`, `<PREFIX>_LOG_MAX_BYTES` — cron log path and rotation
  cap (default 5 MiB)

Run either installer with `--help` for the full list.

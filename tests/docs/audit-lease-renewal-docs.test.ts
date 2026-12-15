/**
 * Documentation contract for audit-lease renewal lifetime and failure modes
 * (WL-0MXMH6RVU003YZY6, parent WL-0MXM21EC800532WG AC8).
 *
 * This item is documentation-only, so the documented contract IS the behaviour
 * under test. The suite pins what an operator or maintainer must be able to
 * find without re-deriving it from source:
 *
 *  - the audit-lease lifetime (acquire-on-admission, pane-sweep renewal, stop
 *    with the pane) and the cadence (default 10 min, 60 s floor, renewal bound,
 *    served-`expiresAt` rule, relationship to the shipped 1 h proxy TTL),
 *  - the failure-mode table (`unreachable`, `timeout`, `404` → re-acquire,
 *    `audit-lease-renewal-bounded` escalation) plus the explicit never-release
 *    and never-stop-a-running-audit guarantees,
 *  - the four decision-log evidence tokens beside `audit-budget-divergence` and
 *    the module-table row naming the renewal module and its exports,
 *  - removal of the stale "bounded by the proxy's own expiry" claim in the
 *    dispatcher docs, herdr README and `index.ts`,
 *  - the pane-aware local evidence description with its freshness fallback and
 *    `local.source` provenance field,
 *  - CONFIG.md's no-knob decision (the cadence is a constant).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

const DISPATCHER_DOC = path.join(REPO_ROOT, 'docs', 'dev', 'downtime-dispatcher.md');
const HERDR_README = path.join(REPO_ROOT, 'packages', 'herdr', 'README.md');
const CONFIG_DOC = path.join(REPO_ROOT, 'CONFIG.md');
const INDEX_SRC = path.join(REPO_ROOT, 'packages', 'herdr', 'src', 'index.ts');
const LEASE_SRC = path.join(
  REPO_ROOT,
  'packages',
  'herdr',
  'src',
  'downtime-worker.audit-lease.ts',
);
const RENEW_SRC = path.join(
  REPO_ROOT,
  'packages',
  'herdr',
  'src',
  'downtime-worker.audit-lease-renew.ts',
);

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

/** Flatten Markdown whitespace so a paragraph reflow cannot break a claim. */
function flatten(text: string): string {
  return text.replace(/\s+/g, ' ');
}

const dispatcherDoc = read(DISPATCHER_DOC);
const flatDispatcher = flatten(dispatcherDoc);
const readme = read(HERDR_README);
const configDoc = read(CONFIG_DOC);
const indexSrc = read(INDEX_SRC);
const leaseSrc = read(LEASE_SRC);
const renewSrc = read(RENEW_SRC);

describe('audit-lease renewal lifetime and failure modes documentation', () => {
  it('names the renewal module and its exports in the module table', () => {
    expect(dispatcherDoc).toContain('| `downtime-worker.audit-lease-renew.ts` |');
    expect(dispatcherDoc).toContain('`runAuditLeaseRenewPass`');
    expect(dispatcherDoc).toContain('`maybeRunAuditLeaseRenewPass`');
    expect(dispatcherDoc).toContain('`resetAuditLeaseRenewEpisodes`');
  });

  it('documents the lease lifetime, cadence bounds, TTL relationship and stop-with-pane rule', () => {
    // Acquire on admission, renew by the pane sweep for the audit's lifetime.
    expect(flatDispatcher).toContain('acquire-on-admission');
    expect(flatDispatcher).toContain('pane sweep');
    // Default 10-minute cadence, 60 s floor, 144-renewal episode bound.
    expect(flatDispatcher).toContain('DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS');
    expect(flatDispatcher).toContain('AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS');
    expect(flatDispatcher).toContain('60 s');
    expect(flatDispatcher).toContain('DEFAULT_AUDIT_LEASE_RENEWAL_BOUND');
    expect(flatDispatcher).toContain('144');
    // Served-expiresAt rule: due within the last third of the served TTL.
    expect(flatDispatcher).toContain('served-`expiresAt` rule');
    expect(flatDispatcher).toContain('last third');
    // The shipped 1 h proxy TTL is no longer a dispatch cadence.
    expect(flatDispatcher).toContain('1 h proxy TTL');
    expect(flatDispatcher).toContain('no longer a dispatch cadence');
    // Renewal stops when the pane stops being live.
    expect(flatDispatcher).toContain('stops when the pane stops being live');
  });

  it('documents every renewal failure mode and the never-release guarantee', () => {
    expect(flatDispatcher).toContain('`unreachable`');
    expect(flatDispatcher).toContain('`timeout`');
    expect(flatDispatcher).toContain('`http-404`');
    expect(flatDispatcher).toContain('404');
    expect(flatDispatcher).toContain('re-acquire');
    expect(flatDispatcher).toContain('`audit-lease-renewal-bounded`');
    // Explicit fail-closed guarantees.
    expect(flatDispatcher).toContain('renewal never releases a lease');
    expect(flatDispatcher).toContain('never stops a running audit');
  });

  it('lists the four renewal evidence tokens beside audit-budget-divergence with what each proves', () => {
    const gateTable = flatDispatcher.slice(
      flatDispatcher.indexOf('| audit (either path) |'),
      flatDispatcher.indexOf('| any capped kind | ledger exists'),
    );
    expect(gateTable).toContain('`audit-budget-divergence`');
    expect(gateTable).toContain('`audit-lease-renewed`');
    expect(gateTable).toContain('`audit-lease-renew-failed`');
    expect(gateTable).toContain('`audit-lease-renewal-bounded`');
    expect(gateTable).toContain('`audit-lease-lapse-observed`');
    // Each token states what it proves.
    expect(flatDispatcher).toContain('kept an already-held lease alive');
    expect(flatDispatcher).toContain('a renew attempt failed');
    expect(flatDispatcher).toContain('exceeded its renewal bound');
    expect(flatDispatcher).toContain('the lease is lost');
  });

  it('removes the stale proxy-expiry claim everywhere it appeared', () => {
    expect(dispatcherDoc).not.toContain("bounded by the proxy's own expiry");
    expect(readme).not.toContain("bounded by the proxy's own expiry");
    expect(indexSrc).not.toContain('a leaked lease is bounded by the proxy');
    // The real backstops are named.
    expect(flatDispatcher).toContain('pane-close reaper');
    expect(flatDispatcher).toContain('bounded leak self-heal');
    expect(indexSrc).toContain('renewal sweep');
  });

  it('describes the pane-aware local evidence with its freshness fallback and provenance field', () => {
    const localSection = flatDispatcher.slice(
      flatDispatcher.indexOf('**Pane-aware local evidence'),
      flatDispatcher.indexOf('**Leaked-slot evidence'),
    );
    expect(localSection).toContain('pane-aware');
    expect(localSection).toContain('freshness');
    expect(localSection).toContain('`local.source`');
    expect(localSection).toContain('`pane-aware`');
    expect(localSection).toContain('`freshness`');
    expect(localSection).toContain('provenance');
  });

  it('CONFIG.md states the renewal cadence is a constant with no operator knob', () => {
    expect(configDoc).toContain('constant, not a configuration knob');
    expect(configDoc).toContain('auditLeaseRenewIntervalMs');
    expect(configDoc).toContain('/llama/local/audit/availability');
    // The stale `/audit/status` path must not return as the shipped endpoint.
    expect(configDoc).not.toContain('/llama/local/audit/status');
  });

  it('pins the documented constants to the shipped source values', () => {
    expect(leaseSrc).toContain('DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS = 10 * 60_000');
    expect(leaseSrc).toContain('AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS = 60_000');
    expect(leaseSrc).toContain('DEFAULT_AUDIT_LEASE_RENEWAL_BOUND = 144');
    expect(renewSrc).toContain('export async function runAuditLeaseRenewPass');
    expect(renewSrc).toContain('export function maybeRunAuditLeaseRenewPass');
    expect(renewSrc).toContain('export function resetAuditLeaseRenewEpisodes');
  });
});

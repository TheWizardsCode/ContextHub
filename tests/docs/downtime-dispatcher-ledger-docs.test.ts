/**
 * Dispatch-budget ledger documentation completeness
 * (WL-0MWKRKRXZ0019947 — restore the sections a bad merge dropped).
 *
 * The bad merge `485b764c7` silently removed the ledger contract from
 * `docs/dev/downtime-dispatcher.md` while the shipped code kept it, so a
 * maintainer could not read how a slot is released, why a damaged ledger is
 * refused, or where the audit trail lives. This suite pins the restored
 * sections *and* cross-checks their load-bearing claims against the shipped
 * sources, so the same content cannot be dropped again by a merge — or drift
 * away from the code — without failing a test.
 *
 * Assertions are deliberately coarse: they name a section, a token or a
 * symbol, never a sentence the prose may legitimately reword.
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
const BUDGET_SRC = path.join(REPO_ROOT, 'packages', 'herdr', 'src', 'host-dispatch-budget.ts');
const ADMISSION_SRC = path.join(REPO_ROOT, 'packages', 'herdr', 'src', 'host-dispatch-budget.admission.ts');
const AUDIT_SRC = path.join(REPO_ROOT, 'packages', 'herdr', 'src', 'host-dispatch-budget.audit.ts');
const REPAIR_SRC = path.join(REPO_ROOT, 'packages', 'herdr', 'src', 'host-dispatch-budget.repair.ts');
const CLI_SRC = path.join(REPO_ROOT, 'packages', 'herdr', 'src', 'pane-close-cli.ts');

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

const dispatcherDoc = read(DISPATCHER_DOC);
const budgetSrc = read(BUDGET_SRC);
const admissionSrc = read(ADMISSION_SRC);
const auditSrc = read(AUDIT_SRC);
const repairSrc = read(REPAIR_SRC);
const cliSrc = read(CLI_SRC);

describe('dispatch-budget ledger docs (WL-0MWKRKRXZ0019947)', () => {
  it('restores the release-identity contract and its two refusal reasons', () => {
    expect(dispatcherDoc).toContain(
      '**Release identity (WL-0MWFJD5T4003OM91).**',
    );
    expect(dispatcherDoc).toContain('`(itemId, kind)`');
    expect(dispatcherDoc).toContain("reason: 'identity-mismatch'");
    expect(dispatcherDoc).toContain("reason: 'incomplete-identity'");
    expect(dispatcherDoc).toContain('the `attemptId` that `reserve` minted');

    // Cross-check: the reasons the doc names are the shipped literals.
    expect(budgetSrc).toContain("'identity-mismatch'");
    expect(budgetSrc).toContain("'incomplete-identity'");
    expect(budgetSrc).toContain('attemptId');
  });

  it('restores the no-repair-on-read rule and the explicit operator repair', () => {
    expect(dispatcherDoc).toContain(
      '**A damaged ledger is never repaired by a read (WL-0MWFJD8ZO000J1R8).**',
    );
    expect(dispatcherDoc).toContain('host-budget-corrupt');
    expect(dispatcherDoc).toContain('byte-identical');
    expect(dispatcherDoc).toContain('--repair-budget-ledger');

    // Cross-check: corrupt bytes refuse with the reported token and the repair
    // really is an operator action, not an admission side effect.
    expect(auditSrc).toContain('dispatch-budget.log');
    expect(admissionSrc).toContain('host-budget-corrupt');
    expect(cliSrc).toContain('--repair-budget-ledger');
  });

  it('restores the append-only audit-trail contract for every mutation op', () => {
    expect(dispatcherDoc).toContain("#### The ledger's audit trail (WL-0MWFJDGXQ001OXP8)");
    expect(dispatcherDoc).toContain('~/.herdr/downtime/dispatch-budget.log');
    for (const op of ['reserve', 'confirm', 'release', 'reap', 'sweep', 'repair']) {
      expect(dispatcherDoc).toContain(op);
      // Cross-check: every documented op is a real `BudgetAuditOp` member.
      expect(auditSrc).toMatch(new RegExp(`\\| '${op}'`));
    }
    // The trail's documented fields are the on-disk shape's fields.
    for (const field of ['at', 'op', 'kind', 'itemId', 'paneId', 'instanceId', 'reason', 'actor', 'liveBefore', 'liveAfter']) {
      expect(auditSrc).toMatch(new RegExp(`\\b${field}\\??:`));
    }
  });

  it('restores the module-table rows with their shipped exported symbols', () => {
    expect(dispatcherDoc).toMatch(
      /\| `host-dispatch-budget\.audit\.ts` \|.*`appendBudgetAuditLine`.*`budgetAuditTrailPath`/,
    );
    expect(dispatcherDoc).toMatch(
      /\| `host-dispatch-budget\.repair\.ts` \|.*`decodeBudgetPaneLabel`.*`planBudgetRepair`.*`repairBudgetLedgerFromPanes`/,
    );
    for (const [src, symbol] of [
      [auditSrc, 'appendBudgetAuditLine'],
      [auditSrc, 'budgetAuditTrailPath'],
      [auditSrc, 'readBudgetAuditTrail'],
      [auditSrc, 'budgetAuditRotatedFiles'],
      [repairSrc, 'decodeBudgetPaneLabel'],
      [repairSrc, 'planBudgetRepair'],
      [repairSrc, 'repairBudgetLedgerFromPanes'],
    ] as const) {
      expect(src).toMatch(new RegExp(`export function ${symbol}\\b`));
    }
  });

  it('restores the machine-dir file-table rows for the ledger and its trail', () => {
    expect(dispatcherDoc).toMatch(
      /\| `~\/\.herdr\/downtime\/dispatch-budget\.log` \| \*\*Append-only audit trail\*\*/,
    );
    // The ledger row keeps the release identity: attemptId plus the key.
    expect(dispatcherDoc).toMatch(
      /\| `~\/\.herdr\/downtime\/dispatch-budget\.json` \|.*attemptId\?.*key `\(itemId, kind\)`/,
    );
  });

  it('keeps the post-merge per-kind contract the same table carries', () => {
    // The restore must not revert the kind-general ledger (WL-0MW50EHZ6007QBPB).
    expect(dispatcherDoc).toContain('one entry per in-flight capped dispatch of any kind');
    expect(dispatcherDoc).toContain('uncapped kinds are never recorded');
  });

  it('restores the RCA procedure that reads the trail, rotations included', () => {
    expect(dispatcherDoc).toContain('**RCA procedure when the counter disagrees with reality.**');
    expect(dispatcherDoc).toContain('grep -h . ~/.herdr/downtime/dispatch-budget.log*');
  });
});

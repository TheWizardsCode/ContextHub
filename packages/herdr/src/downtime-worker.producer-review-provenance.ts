/**
 * packages/herdr/src/downtime-worker.producer-review-provenance.ts — thin
 * herdr re-export of the shared producer-review provenance RULE
 * (SA-0MY36817D0022LQD, child of SA-0MXV4BN2J004P5HD).
 *
 * The single implementation lives in `@worklog/shared/producer-review-provenance`
 * so the `wl` CLI and the batched herdr interview consume ONE rule. The herdr
 * importers (`downtime-worker.provenance-audit*.ts`, `producer-interview-snapshot.ts`)
 * and the pinned suite (`downtime-worker.producer-review-provenance.test.ts`)
 * keep importing this path; no rule logic may live here. The canonical rule
 * text is documented in `docs/dev/downtime-dispatcher.md` → *Producer-review
 * provenance*.
 */

export * from '@worklog/shared/producer-review-provenance';

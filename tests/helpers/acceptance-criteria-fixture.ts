/**
 * Shared CLI-fixture prose acceptance criteria (WL-0MX9I8TPS00127GV).
 *
 * The in-review guard refuses a transition into `in_review` for an item with
 * no `acceptance_criteria` rows and no parseable prose criteria (audits read
 * the table, so a row-less item cannot be audited). Fixtures that put an item
 * into review therefore carry this section in the item's description, which the
 * guard back-fills into rows on the transition.
 *
 * It lives here rather than in each test file so a future change to the fixture
 * prose does not churn a dozen copies, and so the reason for the section is
 * documented in one place.
 *
 * Note: real newlines are intentional — the section must be multi-line for the
 * shared extractor to recognise the heading and its bullet.
 */
export const IN_REVIEW_AC_SECTION = [
  '## Acceptance Criteria',
  '',
  '- The fixture behaviour under test is delivered and verifiable.',
].join('\n');

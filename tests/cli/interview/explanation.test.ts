/**
 * Tests for the producer-review explanation path (WL-0MUUAMP7M008Z4GK,
 * WL-0MUX2W8IN005RW66, WL-0MVAMS4RO000H3B0 F1).
 *
 * Split verbatim from tests/cli/interview.test.ts (WL-0MVXY35EN004KL85);
 * assertions, fixtures and describe titles are unchanged.
 */

import { describe, it, expect, vi } from 'vitest';

function comment(author: string, body: string): any {
  return {
    id: `C-${author}`,
    workItemId: 'WL-TEST-1',
    author,
    comment: body,
    createdAt: new Date().toISOString(),
    references: [],
  };
}

/** A chat client stub whose `complete` returns `response` (or throws). */
function fakeChatClient(response: string | Error): any {
  return {
    available: true,
    complete: vi.fn(async () => {
      if (response instanceof Error) throw response;
      return response;
    }),
  };
}

// ── Restored producer-review flag flow (WL-0MVAMS4RO000H3B0 F1) ─────────
// RED-pinned contract: the flag explain/clear flow was removed with
// `needsProducerReview` (WL-0MV85WFYU0071YQ9). These specs pin the restored
// interface. They are wrapped in `it(...)` so the gated suite stays
// green while the contract is failing; F5 (theme/interview/shortcuts restore)
// flips `it(` → `it(`.
//
// Documented interface (function names/signatures, per the item's AC):
//   buildProducerReviewExplanation(item, opts) → Promise<string|null>
//   buildProducerReviewExplanationResult(item, opts) → { text, usedLlm } | null
//   buildExplanationPrompt(item, comments, auditResult) → string
//   buildFallbackExplanation(item, comments, auditResult) → string
//   renderExplanation(text, maxChars?, maxLines?) → string
//   PRODUCER_REVIEW_INSTRUCTION : string
//   MAX_PROMPT_CONTEXT_BYTES : number
//   MAX_AUDIT_RAW_OUTPUT_BYTES : number
// (`comment` and `fakeChatClient` helpers are already defined above.)

function flaggedItem(description: string, flagged = true): any {
  return {
    id: 'WL-TEST-1',
    title: 'Sample',
    description,
    needsProducerReview: flagged,
  } as any;
}

/** Load the interview module namespace (helpers may not exist yet). */
async function loadInterview(): Promise<Record<string, any>> {
  return import('../../../src/commands/interview.js');
}

describe('buildProducerReviewExplanation (RED-contract, restored)', () => {
  const comments = [
    comment('bob', 'Second comment\nwith a second line'),
    comment('alice', 'First comment'),
  ];

  it('returns null when the item is not flagged for producer review', async () => {
    const m = await loadInterview();
    const result = await m.buildProducerReviewExplanation(flaggedItem('desc', false), {
      comments,
      chatClient: fakeChatClient('unused'),
    });
    expect(result).toBeNull();
  });

  it('preserves intentional line breaks in the LLM explanation', async () => {
    const m = await loadInterview();
    const client = fakeChatClient('Reason: AC3 unmet\nAction: fix rendering');
    const result = await m.buildProducerReviewExplanation(flaggedItem('desc'), {
      comments,
      chatClient: client,
    });
    expect(result).toBe('Reason: AC3 unmet\nAction: fix rendering');
    expect(result!.split('\n').length).toBeGreaterThan(1);
    expect(client.complete).toHaveBeenCalledTimes(1);
  });

  it('skips the LLM and uses the two most recent comments when --no-llm', async () => {
    const m = await loadInterview();
    const client = fakeChatClient('unused');
    const result = await m.buildProducerReviewExplanation(flaggedItem('desc'), {
      comments,
      chatClient: client,
      noLlm: true,
    });
    expect(client.complete).not.toHaveBeenCalled();
    expect(result).toContain('bob: Second comment');
    expect(result).toContain('alice: First comment');
  });

  it('falls back silently when the LLM call fails', async () => {
    const m = await loadInterview();
    const client = fakeChatClient(new Error('network unavailable'));
    const result = await m.buildProducerReviewExplanation(flaggedItem('desc'), {
      comments,
      chatClient: client,
    });
    expect(client.complete).toHaveBeenCalledTimes(1);
    expect(result).toContain('bob: Second comment');
  });

  it('uses a generic actionable fallback when there are no comments', async () => {
    const m = await loadInterview();
    const result = await m.buildProducerReviewExplanation(flaggedItem('desc'), {
      comments: [],
      noLlm: true,
    });
    expect(result).toContain('WL-TEST-1');
  });

  it('builds the prompt from the instruction and the two most recent comments', async () => {
    const m = await loadInterview();
    const client = fakeChatClient('ok');
    const older = comment('old', 'Ancient history');
    await m.buildProducerReviewExplanation(flaggedItem('desc'), {
      comments: [...comments, older],
      chatClient: client,
    });
    const prompt = client.complete.mock.calls[0][0] as string;
    expect(prompt).toContain(m.PRODUCER_REVIEW_INSTRUCTION);
    expect(prompt).toContain('alice: First comment');
    expect(prompt).toContain('bob: Second comment');
    expect(prompt).not.toContain('Ancient history');
  });
});

describe('buildProducerReviewExplanationResult (RED-contract, restored)', () => {
  it('reports usedLlm true when the LLM returns an explanation', async () => {
    const m = await loadInterview();
    const result = await m.buildProducerReviewExplanationResult(flaggedItem('desc'), {
      comments: [comment('alice', 'First comment')],
      chatClient: fakeChatClient('LLM reason'),
    });
    expect(result).toEqual({ text: 'LLM reason', usedLlm: true });
  });

  it('reports usedLlm false when the LLM throws (timeout/error)', async () => {
    const m = await loadInterview();
    const result = await m.buildProducerReviewExplanationResult(flaggedItem('desc'), {
      comments: [comment('alice', 'First comment')],
      chatClient: fakeChatClient(new Error('Chat API request timed out')),
    });
    expect(result?.usedLlm).toBe(false);
    expect(result?.text).toBeTruthy();
  });

  it('returns null for an unflagged item', async () => {
    const m = await loadInterview();
    const result = await m.buildProducerReviewExplanationResult(flaggedItem('desc', false), {
      comments: [comment('alice', 'First comment')],
      chatClient: fakeChatClient('unused'),
    });
    expect(result).toBeNull();
  });
});

describe('renderExplanation + buildFallbackExplanation + buildExplanationPrompt (RED-contract, restored)', () => {
  it('renderExplanation preserves line breaks but collapses runs of spaces', async () => {
    const m = await loadInterview();
    const rendered = m.renderExplanation('Line one\n\nLine two   with   spaces');
    expect(rendered).toBe('Line one\n\nLine two with spaces');
    expect(rendered.split('\n').length).toBeGreaterThan(1);
  });

  it('renderExplanation bounds the explanation by length', async () => {
    const m = await loadInterview();
    const bounded = m.renderExplanation('x'.repeat(5000), 100, 50);
    expect(bounded.length).toBeLessThanOrEqual(100);
  });

  it('buildFallbackExplanation reports the audit verdict and summary when an audit result exists', async () => {
    const m = await loadInterview();
    const auditResult = {
      readyToClose: false,
      auditedAt: '2026-10-04T21:00:00.000Z',
      author: 'audit-runner',
      summary: 'AC3 unmet: the explanation is still collapsed to one line',
      rawOutput: 'VERDICT: not ready\nAC3: unmet',
    };
    const fallback = m.buildFallbackExplanation(flaggedItem('desc'), [comment('bob', 'Second comment')], auditResult);
    expect(fallback).toContain('not ready to close');
    expect(fallback).toContain(auditResult.summary);
  });

  it('buildExplanationPrompt includes the audit summary as first-class prompt context', async () => {
    const m = await loadInterview();
    const auditResult = {
      readyToClose: false,
      auditedAt: '2026-10-04T21:00:00.000Z',
      author: 'audit-runner',
      summary: 'AC3 unmet: rendering still truncates',
      rawOutput: 'VERDICT: not ready\nAC3: unmet',
    };
    const prompt = m.buildExplanationPrompt(flaggedItem('desc'), [comment('alice', 'First comment')], auditResult);
    expect(prompt).toContain(auditResult.summary);
    expect(prompt).toContain('Latest audit result:');
    expect(prompt).toContain('not ready to close');
  });
});

// ── Producer-review explanation evidence (test-first contract) ──────────
// Parent: "Producer Interview fails to explain why a review is needed"
// (SA-0MXV4BN2J004P5HD); test-first child SA-0MY368250000BC3Y.
//
// Contract the implementation child (SA-0MY36831R008TCFU) must satisfy:
//
//   buildExplanationPrompt(item, comments, auditResult, context?)
//   buildFallbackExplanation(item, comments, auditResult, context?)
//   ProducerReviewExplanationDeps gains optional
//     acceptanceCriteria?: ReadonlyArray<AcceptanceCriterion>
//     now?: number
//   where context = { acceptanceCriteria?, now? }.
//
//   - Each context section (audit block, description, comments, unmet
//     acceptance criteria) is byte-bounded INDEPENDENTLY so a 19 KB
//     description cannot truncate away the audit block or the comments, and
//     the total prompt stays within MAX_PROMPT_CONTEXT_BYTES.
//   - Comment bodies are included (bounded) rather than reduced to their
//     first line.
//   - The prompt and the structured fallback name the unmet acceptance
//     criteria (from the AC rows read from the store), the provenance
//     source (`audit-reject`), the flag age rendered by the shared rule
//     (`2d 3h` for a 51-hour-old audit) and the exact clearing command
//     (`wl reviewed <id> false`).
//
// Every spec below is RED-pinned with `it.fails(` while the behaviour is
// absent (the configured suite stays green); the implementation child flips
// `it.fails(` → `it(`.

const AUDITED_AT = '2026-12-21T10:38:04.335Z';
const FLAG_AGE_MS = (2 * 24 + 3) * 60 * 60 * 1000; // 2d 3h
const EVIDENCE_NOW = Date.parse(AUDITED_AT) + FLAG_AGE_MS;
const UNMET_AC_TEXT =
  'A driven child resolves its owning worklog store without a caller-side shim';

/** The `SA-0MWROFAG800719G4` evidence shape: summary set, rawOutput null. */
function summaryLessAudit(): any {
  return {
    readyToClose: false,
    auditedAt: AUDITED_AT,
    author: 'rgardler',
    summary: 'Approved by manual review',
    rawOutput: null,
  };
}

function evidenceCriteria(): any[] {
  return [
    {
      id: 'WL-TEST-A1',
      workItemId: 'WL-TEST-1',
      position: 0,
      text: UNMET_AC_TEXT,
      status: 'unmet',
      originalText: null,
      modificationJustification: null,
    },
    {
      id: 'WL-TEST-A2',
      workItemId: 'WL-TEST-1',
      position: 1,
      text: 'Same-project children keep resolving the repository store',
      status: 'met',
      originalText: null,
      modificationJustification: null,
    },
  ];
}

function longDescription(length = 19740): string {
  const head = '# Task\n\n';
  return head + 'x'.repeat(Math.max(0, length - head.length));
}

function datedComment(author: string, body: string, createdAt: string): any {
  return { ...comment(author, body), createdAt };
}

const recentComments = [
  datedComment(
    'reviewer',
    'Deciding evidence: AC1 is unmet\nSecond line: the driven child cannot resolve its owning store',
    '2026-12-21T12:00:00.000Z',
  ),
  datedComment(
    'auditor',
    'Audit report excerpt\nSecond line: audit-reject evidence lives here',
    '2026-12-21T11:00:00.000Z',
  ),
];

describe('producer-review explanation evidence (RED-pinned, SA-0MY368250000BC3Y)', () => {
  it.fails('keeps the audit block and recent comment bodies in a 19 KB-description prompt', async () => {
    const m = await loadInterview();
    expect(longDescription(19740).length).toBe(19740);
    const prompt = m.buildExplanationPrompt(
      flaggedItem(longDescription(19740)),
      recentComments,
      summaryLessAudit(),
      { acceptanceCriteria: evidenceCriteria(), now: EVIDENCE_NOW },
    );
    expect(prompt).toContain('Latest audit result:');
    expect(prompt).toContain('not ready to close');
    expect(prompt).toContain('Description:');
    expect(prompt).toContain('Most recent comments:');
    expect(prompt).toContain('Second line: the driven child cannot resolve its owning store');
    expect(prompt).toContain('Second line: audit-reject evidence lives here');
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(m.MAX_PROMPT_CONTEXT_BYTES);
  });

  it.fails('names the unmet acceptance criteria in the prompt for a summary-less failing audit', async () => {
    const m = await loadInterview();
    const prompt = m.buildExplanationPrompt(
      flaggedItem(longDescription()),
      recentComments,
      summaryLessAudit(),
      { acceptanceCriteria: evidenceCriteria(), now: EVIDENCE_NOW },
    );
    expect(prompt).toMatch(/unmet/i);
    expect(prompt).toContain(UNMET_AC_TEXT);
  });

  it.fails('names the unmet acceptance criteria in the structured fallback for a summary-less failing audit', async () => {
    const m = await loadInterview();
    const fallback = m.buildFallbackExplanation(
      flaggedItem(longDescription()),
      recentComments,
      summaryLessAudit(),
      { acceptanceCriteria: evidenceCriteria(), now: EVIDENCE_NOW },
    );
    expect(fallback).toMatch(/unmet/i);
    expect(fallback).toContain(UNMET_AC_TEXT);
  });

  it.fails('structured fallback alone names the flag source, flag age and clearing command', async () => {
    const m = await loadInterview();
    const result = await m.buildProducerReviewExplanation(flaggedItem(longDescription()), {
      comments: recentComments,
      auditResult: summaryLessAudit(),
      acceptanceCriteria: evidenceCriteria(),
      now: EVIDENCE_NOW,
      noLlm: true,
    });
    expect(typeof result).toBe('string');
    expect(result).toContain('audit-reject');
    expect(result).toContain('2d 3h');
    expect(result).toContain('wl reviewed WL-TEST-1 false');
    expect(result).toContain(UNMET_AC_TEXT);
  });

  it.fails('prompt names the flag source, flag age and clearing command', async () => {
    const m = await loadInterview();
    const prompt = m.buildExplanationPrompt(
      flaggedItem(longDescription()),
      recentComments,
      summaryLessAudit(),
      { acceptanceCriteria: evidenceCriteria(), now: EVIDENCE_NOW },
    );
    expect(prompt).toContain('audit-reject');
    expect(prompt).toContain('2d 3h');
    expect(prompt).toContain('wl reviewed WL-TEST-1 false');
  });

  it.fails('preserves bounded comment bodies rather than only their first line', async () => {
    const m = await loadInterview();
    const hugeBody =
      'Opening evidence line\n' +
      'body-content-'.repeat(2000) +
      '\nClosing evidence line';
    const comments = [datedComment('reviewer', hugeBody, '2026-12-21T12:00:00.000Z')];
    const prompt = m.buildExplanationPrompt(
      flaggedItem(longDescription()),
      comments,
      summaryLessAudit(),
      { acceptanceCriteria: evidenceCriteria(), now: EVIDENCE_NOW },
    );
    expect(prompt).toContain('Opening evidence line');
    expect(prompt).toContain('body-content-');
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(m.MAX_PROMPT_CONTEXT_BYTES);
  });
});

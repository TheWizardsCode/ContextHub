/**
 * src/interview/explanation.ts — producer-review explanation: evidence
 * formatting, prompt construction, rendering, structured fallback and the
 * bounded LLM call.
 *
 * Responsibility: explain why `needsProducerReview` is set and what clears it,
 * using the LLM when available and structured evidence otherwise.
 *
 * Responsibility split: the flag provenance rule (source, deciding evidence,
 * age, clearing command) belongs to the single shared implementation in
 * `@worklog/shared/producer-review-provenance`, which the batched herdr
 * interview and `wl interview` both consume. This module owns only the
 * explanation surface — prompt construction, LLM call, structured fallback
 * and rendering — and delegates every provenance verdict to that shared rule
 * rather than re-deriving it, so the interactive and batched explanations
 * cannot disagree (SA-0MY36831R008TCFU).
 *
 * Evidence sections (audit block, unmet acceptance criteria, comment bodies,
 * description) are each byte-bounded independently so a long description can
 * never truncate away the audit or comments; the whole prompt stays within
 * `MAX_PROMPT_CONTEXT_BYTES`.
 *
 * Extracted verbatim from src/commands/interview.ts (WL-0MVXY379W000CE8J).
 */

import type { AcceptanceCriterion, Comment, WorkItem } from '../types.js';
import type { ChatClient } from '../lib/llm.js';
import {
  classifyProducerReviewProvenance,
  formatProducerReviewAge,
} from '@worklog/shared/producer-review-provenance';
import { unmetAcceptanceCriteria } from '../commands/ac.js';

/**
 * Instruction sent to the LLM when explaining the `needsProducerReview`
 * flag. The model must first state **why** the item is flagged (citing the
 * triggering evidence) and only then what the producer must do to clear it
 * (WL-0MUUAMP7M008Z4GK AC1).
 */
export const PRODUCER_REVIEW_INSTRUCTION =
  'Explain why the needsProducerReview flag is set, citing the triggering ' +
  'evidence (the latest audit verdict and summary, review or audit comments, ' +
  'or the item description), and then explain what the producer needs to do ' +
  'in order to remove the needsProducerReview flag';

/** Maximum size (bytes) of the whole explanation prompt. */
export const MAX_PROMPT_CONTEXT_BYTES = 8192;

/** Maximum bytes of the audit summary embedded in the explanation prompt. */
export const MAX_AUDIT_SUMMARY_BYTES = 2048;

/** Maximum bytes of the audit raw-output excerpt embedded in the prompt. */
export const MAX_AUDIT_RAW_OUTPUT_BYTES = 2048;

/** Maximum length (characters) of the rendered explanation. */
export const MAX_EXPLANATION_LENGTH = 8192;

/**
 * Maximum number of lines in the rendered explanation. The render keeps
 * intentional line breaks (AC3) but caps how many are surfaced so a runaway
 * LLM response cannot flood the console.
 */
export const MAX_EXPLANATION_LINES = 512;

/** Default timeout (ms) for the explanation LLM call. */
export const EXPLANATION_TIMEOUT_MS = 15000;

// Per-section byte budgets for the prompt. Their sum stays well inside
// MAX_PROMPT_CONTEXT_BYTES once the instruction prefix and section labels are
// added, so a single long section can never evict another (SA-0MY36831R008TCFU
// AC2).
const MAX_PROMPT_HEADER_BYTES = 384;
const MAX_PROMPT_PROVENANCE_BYTES = 768;
const MAX_PROMPT_AUDIT_BYTES = 2048;
const MAX_PROMPT_CRITERIA_BYTES = 1024;
const MAX_PROMPT_COMMENTS_BYTES = 1536;
const MAX_PROMPT_DESCRIPTION_BYTES = 1536;

// Effective audit sub-section caps (the exported constants keep their public
// values; the combined audit block fits MAX_PROMPT_AUDIT_BYTES).
const PROMPT_AUDIT_SUMMARY_BYTES = Math.min(MAX_AUDIT_SUMMARY_BYTES, 1024);
const PROMPT_AUDIT_RAW_OUTPUT_BYTES = Math.min(MAX_AUDIT_RAW_OUTPUT_BYTES, 768);

// Structured-fallback section budgets (renderExplanation bounds the total).
const MAX_FALLBACK_AUDIT_BYTES = 2048;
const MAX_FALLBACK_CRITERIA_BYTES = 1024;
const MAX_FALLBACK_COMMENTS_BYTES = 1536;

/**
 * The subset of a persisted audit result consumed by the explanation. This is
 * structurally compatible with `PersistentStore#getAuditResult`, so callers
 * pass the row returned by the store directly (WL-0MUUAMP7M008Z4GK AC2/AC4).
 */
export interface ProducerReviewAuditContext {
  /** Whether the latest audit judged the item ready to close. */
  readyToClose: boolean;
  /** ISO 8601 timestamp of the audit, when known. */
  auditedAt?: string | null;
  /** Human-readable audit summary, when present. */
  summary?: string | null;
  /** Machine-readable audit output, when present. */
  rawOutput?: string | null;
  /** Audit author/provenance, when known. */
  author?: string | null;
}

/**
 * Dependencies for {@link buildProducerReviewExplanation}. The chat client is
 * injected so callers (and tests) never make network calls implicitly.
 */
export interface ProducerReviewExplanationDeps {
  /** Newest-first comments for the item (`getCommentsForWorkItem` order). */
  comments: Comment[];
  /**
   * Latest persisted audit result, when one exists. Included as first-class
   * prompt context and as the primary structured fallback signal.
   */
  auditResult?: ProducerReviewAuditContext | null;
  /** Acceptance-criteria rows read from the store (for the unmet detail). */
  acceptanceCriteria?: ReadonlyArray<AcceptanceCriterion>;
  /** Evaluation instant (ms since epoch) for the flag age; defaults to now. */
  now?: number;
  /** Chat client to use; `null`/`undefined` disables the LLM path. */
  chatClient?: ChatClient | null;
  /** When true, skip the LLM entirely and use the structured fallback. */
  noLlm?: boolean;
  /** Per-call timeout override in milliseconds. */
  timeoutMs?: number;
}

/** Optional evidence context shared by the prompt and the structured fallback. */
interface ExplanationEvidenceContext {
  acceptanceCriteria?: ReadonlyArray<AcceptanceCriterion>;
  now?: number;
}

/**
 * Render an explanation readably for the console: keep intentional line
 * breaks and short Markdown structure, but collapse runs of spaces/tabs and
 * repeated blank lines, then bound the result by a documented character
 * length and line count (WL-0MUUAMP7M008Z4GK AC3). Truncation is marked with
 * a trailing ellipsis line.
 */
export function renderExplanation(
  text: string,
  maxLength: number = MAX_EXPLANATION_LENGTH,
  maxLines: number = MAX_EXPLANATION_LINES,
): string {
  const source = (text ?? '').replace(/\r\n?/g, '\n');
  const collapsed: string[] = [];
  for (const raw of source.split('\n')) {
    const line = raw.replace(/[ \t]+/g, ' ').replace(/\s+$/, '');
    // Collapse runs of blank lines to a single blank line.
    if (line === '' && collapsed[collapsed.length - 1] === '') continue;
    collapsed.push(line);
  }
  while (collapsed.length > 0 && collapsed[0] === '') collapsed.shift();
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') collapsed.pop();

  const joined = collapsed.join('\n');
  const overLines = collapsed.length > maxLines;
  const overLength = joined.length > maxLength;
  const truncated = overLines || overLength;

  const kept = overLines
    ? collapsed.slice(0, Math.max(1, maxLines - 1))
    : collapsed;
  let result = kept.join('\n');
  // Reserve two characters for the newline + ellipsis appended below.
  const budget = truncated ? Math.max(1, maxLength - 2) : maxLength;
  if (result.length > budget) result = result.slice(0, budget);
  result = result.replace(/\s+$/, '');

  if (!truncated) return result;
  return result.length > 0 ? `${result}\n…` : '…';
}

/** Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting a char. */
function truncateBytes(text: string, maxBytes: number): string {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (!text || limit === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(limit, buf.length);
  // Walk back over UTF-8 continuation bytes so the cut lands on a boundary.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Delegate to the one shared provenance rule for one flagged item. Kept as a
 * thin adapter (input mapping only) so no provenance logic is duplicated here.
 */
function provenanceVerdict(
  item: WorkItem,
  comments: Comment[],
  auditResult: ProducerReviewAuditContext | null | undefined,
  now: number,
) {
  return classifyProducerReviewProvenance({
    item,
    comments: comments.map((c) => ({
      id: c.id,
      author: c.author,
      comment: c.comment,
      createdAt: c.createdAt,
    })),
    audit: auditResult
      ? {
          readyToClose: auditResult.readyToClose,
          auditedAt: auditResult.auditedAt ?? null,
        }
      : null,
    now,
  });
}

/** The bounded provenance block: source, age, deciding evidence, clearing. */
function formatProvenanceLines(
  verdict: ReturnType<typeof provenanceVerdict>,
): string[] {
  return [
    `Flag source: ${verdict.source}`,
    `Flag age: ${formatProducerReviewAge(verdict.flagAgeMs)}`,
    `Deciding evidence: ${verdict.evidence.reference}`,
    `Clearing command: wl reviewed ${verdict.id} false`,
  ];
}

/**
 * Bound the audit block: verdict, provenance, summary and raw-output excerpt.
 * The summary/raw output are individually capped so one large audit cannot
 * dominate the prompt; the combined block is then capped as one section.
 */
function formatAuditPromptContext(audit: ProducerReviewAuditContext): string {
  const lines = [
    `Verdict: ${audit.readyToClose ? 'ready to close' : 'not ready to close'}`,
    `Audited at: ${audit.auditedAt ?? 'unknown'}`,
    `Audit author: ${audit.author ?? 'unknown'}`,
  ];
  const summary = audit.summary?.trim();
  if (summary) {
    lines.push('Summary:', truncateBytes(summary, PROMPT_AUDIT_SUMMARY_BYTES));
  }
  const raw = audit.rawOutput?.trim();
  if (raw) {
    lines.push(
      'Raw output (excerpt):',
      truncateBytes(raw, PROMPT_AUDIT_RAW_OUTPUT_BYTES),
    );
  }
  return truncateBytes(lines.join('\n'), MAX_PROMPT_AUDIT_BYTES);
}

/** Bounded unmet-AC section (partial/modified criteria are not yet met). */
function formatAcceptanceCriteria(
  criteria: ReadonlyArray<AcceptanceCriterion> | undefined,
  maxBytes: number,
): string {
  const unmet = unmetAcceptanceCriteria(criteria);
  if (unmet.length === 0) return '';
  const lines = ['Unmet acceptance criteria:'];
  for (const criterion of unmet) {
    lines.push(`- [${criterion.status}] ${criterion.text}`);
  }
  return truncateBytes(lines.join('\n'), maxBytes);
}

/** Bounded recent comment bodies (full body, not just the first line). */
function formatCommentBodies(comments: Comment[], maxBytes: number): string {
  const recent = comments
    .filter((c) => (c.comment ?? '').trim().length > 0)
    .slice(0, 2);
  if (recent.length === 0) return '';
  const overhead =
    recent.reduce((total, c) => total + Buffer.byteLength(`${c.author}: `, 'utf8'), 0) +
    (recent.length - 1) * 2;
  const perComment = Math.max(0, Math.floor((maxBytes - overhead) / recent.length));
  const rendered = recent.map(
    (c) =>
      `${c.author}: ${truncateBytes((c.comment ?? '').trim(), perComment)}`,
  );
  return truncateBytes(rendered.join('\n\n'), maxBytes);
}

/**
 * Build the LLM prompt: the fixed instruction plus independently bounded item
 * context — provenance, the latest audit result, unmet acceptance criteria,
 * recent comment bodies and the description — with the whole prompt kept
 * within {@link MAX_PROMPT_CONTEXT_BYTES}.
 *
 * Every section has its own byte budget, so a very long description can never
 * remove the audit block or the comments. The description is placed last so
 * the final whole-prompt guard can only ever trim that section
 * (SA-0MY36831R008TCFU AC2).
 */
export function buildExplanationPrompt(
  item: WorkItem,
  comments: Comment[],
  auditResult?: ProducerReviewAuditContext | null,
  context?: ExplanationEvidenceContext,
): string {
  const now = context?.now ?? Date.now();
  const verdict = provenanceVerdict(item, comments, auditResult, now);

  const sections: string[] = [
    truncateBytes(`Work item: ${item.id} — ${item.title}`, MAX_PROMPT_HEADER_BYTES),
    '',
    'Producer-review provenance:',
    truncateBytes(formatProvenanceLines(verdict).join('\n'), MAX_PROMPT_PROVENANCE_BYTES),
  ];
  if (auditResult) {
    sections.push('', 'Latest audit result:', formatAuditPromptContext(auditResult));
  }
  const criteria = formatAcceptanceCriteria(
    context?.acceptanceCriteria,
    MAX_PROMPT_CRITERIA_BYTES,
  );
  if (criteria) {
    sections.push('', criteria);
  }
  sections.push(
    '',
    'Most recent comments:',
    formatCommentBodies(comments, MAX_PROMPT_COMMENTS_BYTES) || '(none)',
    '',
    'Description:',
    truncateBytes(item.description ?? '', MAX_PROMPT_DESCRIPTION_BYTES),
  );

  const prefix = `${PRODUCER_REVIEW_INSTRUCTION}.\n\n`;
  const contextBudget = Math.max(
    0,
    MAX_PROMPT_CONTEXT_BYTES - Buffer.byteLength(prefix, 'utf8'),
  );
  return `${prefix}${truncateBytes(sections.join('\n'), contextBudget)}`;
}

/** The generic, last-resort actionable line. */
function genericFallback(item: WorkItem): string {
  return (
    `No structured evidence found in the description, comments or audit result; ` +
    `review the item and clear the flag with \`wl reviewed ${item.id} false\` ` +
    `once the blocker is resolved.`
  );
}

/**
 * Structured fallback used when the LLM is unavailable/disabled.
 *
 * Names the flag provenance (source, deciding evidence reference, flag age)
 * from the shared rule, the deciding evidence itself — the latest audit
 * verdict/summary/raw output, the unmet acceptance criteria, a durable
 * audit-gap waiver and the bounded recent comment bodies — and the exact
 * clearing command. This is sufficient on its own to satisfy the "why"
 * requirement (SA-0MY36831R008TCFU AC1/AC5); LLM prose is additive.
 */
export function buildFallbackExplanation(
  item: WorkItem,
  comments: Comment[],
  auditResult?: ProducerReviewAuditContext | null,
  context?: ExplanationEvidenceContext,
): string {
  const now = context?.now ?? Date.now();
  const verdict = provenanceVerdict(item, comments, auditResult, now);
  const lines: string[] = [
    `Flag source: ${verdict.source}`,
    `Flag age: ${formatProducerReviewAge(verdict.flagAgeMs)}`,
    `Deciding evidence: ${verdict.evidence.reference}`,
  ];

  if (auditResult) {
    const verdictText = auditResult.readyToClose
      ? 'ready to close'
      : 'not ready to close';
    const attribution = auditResult.author ? ` (audited by ${auditResult.author})` : '';
    lines.push(`Latest audit verdict: ${verdictText}${attribution}.`);
    if (auditResult.auditedAt) lines.push(`Audited at: ${auditResult.auditedAt}`);
    const summary = auditResult.summary?.trim();
    if (summary) {
      lines.push(truncateBytes(summary, MAX_FALLBACK_AUDIT_BYTES));
    }
    const raw = auditResult.rawOutput?.trim();
    if (raw) {
      lines.push(
        'Raw output (excerpt):',
        truncateBytes(raw, MAX_FALLBACK_AUDIT_BYTES),
      );
    }
  } else {
    const waiver = item.auditWaiver;
    const waiverReason = waiver?.reason?.trim();
    if (waiver && waiverReason) {
      const author = waiver.author ? ` by ${waiver.author}` : '';
      lines.push(`Audit gap waived${author}: ${waiverReason}`);
    }
  }

  const criteria = formatAcceptanceCriteria(
    context?.acceptanceCriteria,
    MAX_FALLBACK_CRITERIA_BYTES,
  );
  if (criteria) lines.push('', criteria);

  const recent = formatCommentBodies(comments, MAX_FALLBACK_COMMENTS_BYTES);
  if (recent) lines.push('', 'Recent comments:', recent);

  if (!auditResult && !recent && !item.auditWaiver?.reason?.trim()) {
    lines.push('', genericFallback(item));
  }

  lines.push('', `Clearing command: wl reviewed ${item.id} false`);
  return lines.join('\n');
}

/**
 * Result of {@link buildProducerReviewExplanationResult}. `usedLlm` reports
 * whether the text came from the LLM (true) or the structured fallback
 * (false), so the caller can surface a brief fallback notice
 * (WL-0MUX2W8IN005RW66).
 */
export interface ProducerReviewExplanationResult {
  text: string;
  usedLlm: boolean;
}

/**
 * Produce the producer-review explanation **plus** a signal of whether the
 * LLM path was actually used.
 *
 * Behaves exactly like {@link buildProducerReviewExplanation} but returns
 * `{ text, usedLlm }` instead of a bare string: `usedLlm` is `false` when the
 * item is not flagged (result `null`), the LLM is disabled/unavailable, or
 * the request fails, times out or returns an empty response. The public
 * {@link buildProducerReviewExplanation} keeps its string contract and
 * delegates here, so existing callers are unaffected
 * (WL-0MUX2W8IN005RW66).
 */
export async function buildProducerReviewExplanationResult(
  item: WorkItem,
  deps: ProducerReviewExplanationDeps,
): Promise<ProducerReviewExplanationResult | null> {
  if (!item.needsProducerReview) return null;

  const evidenceContext: ExplanationEvidenceContext = {
    acceptanceCriteria: deps.acceptanceCriteria,
    now: deps.now,
  };

  if (!deps.noLlm && deps.chatClient?.available) {
    try {
      const response = await deps.chatClient.complete(
        buildExplanationPrompt(item, deps.comments, deps.auditResult, evidenceContext),
        { timeoutMs: deps.timeoutMs ?? EXPLANATION_TIMEOUT_MS },
      );
      const rendered = renderExplanation(response);
      if (rendered.length > 0) return { text: rendered, usedLlm: true };
    } catch {
      // Silent fallback — the explanation is advisory; never surface an error.
    }
  }

  return {
    text: renderExplanation(
      buildFallbackExplanation(item, deps.comments, deps.auditResult, evidenceContext),
    ),
    usedLlm: false,
  };
}

/**
 * Produce a bounded, readable explanation of **why** the item requires
 * producer review and what clears the flag.
 *
 * Returns `null` when the item is not flagged. Otherwise it calls the injected
 * chat client (unless `noLlm` is set or the client is unavailable) and falls
 * back silently to the structured evidence — audit verdict/summary, unmet
 * acceptance criteria, waiver, bounded comments — on any failure (network
 * error, non-2xx, timeout or empty response). The explanation is advisory: it
 * never mutates the item.
 */
export async function buildProducerReviewExplanation(
  item: WorkItem,
  deps: ProducerReviewExplanationDeps,
): Promise<string | null> {
  const result = await buildProducerReviewExplanationResult(item, deps);
  return result ? result.text : null;
}

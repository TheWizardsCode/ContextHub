/**
 * Interview command - Interactive walkthrough of outstanding interview
 * questions on a work item, capturing responses and clearing the
 * producer review flag.
 *
 * The command walks the "Clarifying questions" appendix of a work item
 * description (written by the intake/plan skills), extracts outstanding
 * questions, prompts the producer for each answer, writes the answers back
 * into the description and clears `needsProducerReview`.
 *
 * Question detection is deliberately tolerant of the formats observed in
 * practice:
 *
 *   ## Appendix: Clarifying questions
 *   - Q: "Who is the primary user?" — Answer (user): "Support engineers".
 *     Source: interactive reply.
 *
 * as well as the legacy numbered form:
 *
 *   1. **Q: What is the escape hatch?**
 *      **A: Documented in the runbook.**
 *
 * Recorded answers written by agents and producers are recognised too
 * (`Answer`/`Assumption`/`A` plus `Decision`, `Resolved`, `Resolution`,
 * `Confirmed`, `Recommended`, `Answered`, `Chosen`, `Preferred option`),
 * including closing-bold-before-colon, wrapped markers and values on the
 * following line, so a question already answered in the appendix is not
 * passed to the producer again (`src/interview/qa.ts`).
 *
 * Answers are written back in place so surrounding markup (Source lines,
 * attribution, quotes) is preserved losslessly.
 *
 * When the item is flagged for producer review but there is nothing to
 * interview (no section, or no parseable questions), the command explains
 * **why** it is flagged — drawing on the persisted audit result, the review
 * comments and the description — and then offers to clear the flag. The
 * explanation is produced by the local LLM when available and silently falls
 * back to the structured evidence otherwise; it is advisory and never mutates
 * the item (WL-0MUUAMP7M008Z4GK).
 *
 * Responsibility split for producer-review provenance: the command is a
 * consumer only. The provenance rule (source, deciding evidence, flag age,
 * clearing command) lives once in `@worklog/shared/producer-review-provenance`
 * — shared with the batched herdr interview — and this command passes its
 * verdict straight into the `--json` payload; the explanation wording lives in
 * `src/interview/explanation.ts`. Neither file re-derives the rule.
 *
 * Multi-second LLM requests are made visible: the command prints a static
 * `Thinking…` status (plus a TTY-only spinner) before each request and clears
 * it before any subsequent output or prompt, suppressing all feedback in
 * `--json` mode. When a request is unavailable, times out or errors and the
 * command falls back to structured evidence, it prints a brief
 * `LLM unavailable — using structured evidence.` notice
 * (WL-0MUX2W8IN005RW66).
 *
 * When the item is **not** flagged (or before explaining) and the operator
 * opts in with `--llm` or `interview.intelligent: true`, the command falls
 * back to the local LLM to extract questions from natural prose when the
 * deterministic parser finds none. Extracted questions are confirmed one by
 * one through the same prompt loop and only confirmed answers are written
 * back through the deterministic re-serialiser; an unavailable/failing LLM
 * degrades to the deterministic-only behaviour (after the same brief
 * fallback notice) (WL-0MUH7ACKJ0024VGF, WL-0MUX2W8IN005RW66).
 *
 * WL-0MU55UDBJ008DJ67
 *
 * ## Module layout
 *
 * This file is the command entry point (Commander registration and the
 * readline prompt loop) **and** the public barrel for the `wl interview`
 * backend. The behaviour lives in cohesive modules under `src/interview/`:
 *
 * - `section.ts` — clarifying-section heading detection and extraction.
 * - `qa.ts` — Q/A parsing, answer-region computation, lossless rebuild.
 * - `explanation.ts` — producer-review explanation (LLM + structured fallback).
 * - `extraction.ts` — LLM-assisted question extraction and section insert/merge.
 * - `loop.ts` — interactive walkthrough (prompt, persist, outcome accounting).
 *
 * The dependency direction is one-way: `commands/interview.ts` → `interview/*`
 * → `lib/*`; no `src/interview/*` module imports this barrel, and the family
 * import graph is acyclic. The full public surface is re-exported below and
 * frozen by `tests/interview/split-guard.test.ts` (WL-0MVGKGXN80006V9P).
 */

import type { PluginContext } from '../plugin-types.js';
import { withStoreMutationLock } from '../mutation-lock.js';
import type { InterviewOptions } from '../cli-types.js';
import type { WorkItem, Comment } from '../types.js';
import { OpenAIChatClient, type ChatClient } from '../lib/llm.js';
import {
  startLlmProgress,
  LLM_FALLBACK_NOTICE,
  type LlmProgressHandle,
  type ProgressWriteStream,
} from '../lib/progress-feedback.js';
import {
  resolveLlmConfig,
  isIntelligentInterviewEnabled,
} from '../config.js';
import * as readline from 'readline';

export * from '../interview/section.js';
export * from '../interview/qa.js';
export * from '../interview/explanation.js';
export * from '../interview/extraction.js';
export * from '../interview/loop.js';

import { extractClarifyingSection } from '../interview/section.js';
import { parseQAPairs } from '../interview/qa.js';
import {
  buildProducerReviewExplanationResult,
  type ProducerReviewExplanationResult,
} from '../interview/explanation.js';
import { EXTRACTION_TIMEOUT_MS } from '../interview/extraction.js';
import { buildProducerReviewProvenancePayload } from '@worklog/shared/producer-review-provenance';
import {
  runInterview,
  type InterviewOutcome,
  type InterviewStore,
} from '../interview/loop.js';

// ── Interactive input ────────────────────────────────────────────────────

/**
 * Interactive input via a single readline interface driven by its async
 * iterator. This drains piped stdin line-by-line (a raw `stdin.once('data')`
 * consumer would swallow a multi-line piped chunk as a single answer and
 * hang on EOF), and does not lose the interface between questions (per-
 * prompt interfaces throw ERR_USE_AFTER_CLOSE once the stream ends). On EOF
 * mid-session the loop ends, so an interrupted/piped session degrades
 * gracefully — already-recorded answers are still persisted.
 */
function createPromptLoop(): {
  next: (message: string) => Promise<string>;
  close: () => void;
} {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const iterator = rl[Symbol.asyncIterator]();
  return {
    next: async (message: string) => {
      process.stdout.write(message + ' ');
      const { value, done } = await iterator.next();
      if (done) return '';
      return String(value ?? '').trim();
    },
    close: () => rl.close(),
  };
}

// ── Command registration ─────────────────────────────────────────────────

/** The shape returned by {@link createPromptLoop} — one shared iterator. */
export interface InterviewPromptLoop {
  next: (message: string) => Promise<string>;
  close: () => void;
}

/** Injectable dependencies for the interview command (used by tests). */
export interface InterviewCommandDeps {
  /**
   * Build the chat client used for the producer-review explanation and the
   * LLM-assisted question extraction. Return `null` to disable the LLM path.
   * Defaults to an `OpenAIChatClient` over the resolved LLM config.
   */
  chatClientFactory?: (options: { model?: string }) => ChatClient | null;
  /**
   * Create the interactive prompt loop. Overridable so tests never open a
   * real readline interface (mirrors the {@link InterviewIO} pattern).
   */
  promptLoopFactory?: () => InterviewPromptLoop;
  /**
   * Confirm whether the `needsProducerReview` flag should be cleared.
   * Defaults to a `readline` `(y/N)` prompt on stdin/stdout.
   */
  clearPrompt?: (message: string) => Promise<boolean>;
  /**
   * Sink for in-flight LLM progress feedback (defaults to `process.stdout`).
   * Tests inject a capturing stream to assert the status message, spinner and
   * fallback notice without writing to the real terminal
   * (WL-0MUX2W8IN005RW66).
   */
  progressOutStream?: ProgressWriteStream;
}

/**
 * Ask a yes/no question on the terminal, defaulting to **No** on anything
 * other than an explicit `y`/`yes` (parent AC1/AC3).
 */
export async function defaultClearPrompt(message: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>(resolve => {
      rl.question(message, resolve);
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Whether the operator explicitly passed `--llm`.
 *
 * Commander stores `--llm` and `--no-llm` on the same `llm` key whose default
 * is `true`, so the only reliable signal is the option source. When running
 * under Commander, `getOptionValueSource('llm') === 'cli'` means the operator
 * set it (and `options.llm !== false` distinguishes `--llm` from `--no-llm`).
 * The in-process test harness invokes the action without a Commander command
 * and reports only an explicit `--llm` as `options.llm === true`.
 */
function isExplicitLlmRequested(
  options: InterviewOptions,
  command?: { getOptionValueSource?: (name: string) => string },
): boolean {
  if (command && typeof command.getOptionValueSource === 'function') {
    return (
      command.getOptionValueSource('llm') === 'cli' && options.llm !== false
    );
  }
  return options.llm === true;
}

export default function register(
  ctx: PluginContext,
  deps: InterviewCommandDeps = {},
): void {
  const { program, output, utils } = ctx;

  const chatClientFactory =
    deps.chatClientFactory ??
    ((options: { model?: string }): ChatClient => {
      const config = utils.getConfig();
      return new OpenAIChatClient({
        ...(config ? resolveLlmConfig(config) ?? {} : {}),
        hasExplicitConfig: true,
        ...(options.model ? { model: options.model } : {}),
      });
    });

  const promptLoopFactory = deps.promptLoopFactory ?? createPromptLoop;
  const clearPrompt = deps.clearPrompt ?? defaultClearPrompt;
  const progressStream: ProgressWriteStream =
    deps.progressOutStream ?? process.stdout;

  program
    .command('interview <id>')
    .description(
      'Walk through outstanding interview questions on a work item interactively, capturing answers and clearing the producer review flag',
    )
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--json', 'Non-interactive JSON output (no prompts, no mutation)')
    .option('--no-llm', 'Disable all LLM use (explanation and question extraction)')
    .option(
      '--llm',
      'Enable LLM-assisted clarifying-question extraction when the deterministic parser finds none',
    )
    .option('--model <model>', 'Override the chat model for the explanation')
    .action(async (
      id: string,
      options: InterviewOptions,
      command?: { getOptionValueSource?: (name: string) => string },
    ) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);

      const normalizedId = utils.normalizeCliId(id, options.prefix) || id;
      const item: WorkItem | null = db.get(normalizedId);
      if (!item) {
        output.error(`Work item not found: ${normalizedId}`, {
          success: false,
          error: 'work-item-not-found',
        });
        process.exit(1);
      }

      const jsonMode = options.json === true || utils.isJsonMode();
      // Commander maps `--no-llm` to `options.llm === false`; the test harness
      // passes the kebab-cased `noLlm`. Accept either spelling.
      const noLlm = options.noLlm === true || options.llm === false;

      // Enablement for LLM question extraction: explicit `--llm` (highest
      // priority) or the `interview.intelligent: true` config opt-in;
      // `--no-llm` disables all LLM use. Provider settings come from `llm.*`.
      const config = utils.getConfig();
      const intelligent = isIntelligentInterviewEnabled(config);
      const llmFallbackEnabled =
        !noLlm && (isExplicitLlmRequested(options, command) || intelligent);
      const chatClient = noLlm
        ? null
        : chatClientFactory({ model: options.model });

      const section = extractClarifyingSection(item.description);
      const pairs = section ? parseQAPairs(section.content) : [];
      const noSection = section === null;
      const noQuestions = section !== null && pairs.length === 0;
      const outstanding = pairs.filter(p => p.unanswered).length;
      const allAnswered = !noSection && !noQuestions && outstanding === 0;

      // ── LLM progress feedback (WL-0MUX2W8IN005RW66) ──────────────────
      // A static "Thinking…" status plus a TTY-only spinner is shown around
      // every LLM request; the fallback notice is printed once when the LLM
      // is unavailable or a request fails and structured evidence is used.
      let activeProgress: LlmProgressHandle | null = null;
      let fallbackNoticeEmitted = false;

      /** Begin in-flight feedback for a request about to be issued. */
      const beginProgress = (): void => {
        if (jsonMode || activeProgress) return;
        activeProgress = startLlmProgress({ outStream: progressStream });
      };

      /** Stop/clear feedback, printing the fallback notice on failure. */
      const endProgress = (result?: { usedLlm?: boolean }): void => {
        if (!activeProgress) return;
        const handle = activeProgress;
        activeProgress = null;
        const fallback = result?.usedLlm === false;
        handle.stop({ fallback: fallback && !fallbackNoticeEmitted });
        if (fallback) fallbackNoticeEmitted = true;
      };

      /** Print the fallback notice when no request was issued (unavailable). */
      const noticeFallbackWithoutRequest = (): void => {
        if (jsonMode || fallbackNoticeEmitted) return;
        try {
          progressStream.write(`${LLM_FALLBACK_NOTICE}\n`);
        } catch {
          // Console feedback must never break the command.
        }
        fallbackNoticeEmitted = true;
      };

      /** Read the explanation evidence once so explanation and provenance share `now`. */
      const explanationDeps = () => ({
        comments: db.getCommentsForWorkItem(item.id),
        auditResult: db.getAuditResult(item.id),
        acceptanceCriteria: db.getAcceptanceCriteria(item.id),
        now: Date.now(),
        chatClient,
        noLlm,
      });

      /** Explanation for the flagged no-question cases, else null. */
      const explanationFor = async (
        providedDeps?: ReturnType<typeof explanationDeps>,
      ): Promise<string | null> => {
        if (!item.needsProducerReview || !(noSection || noQuestions)) return null;
        const deps = providedDeps ?? explanationDeps();
        // `--json` must remain byte-for-byte valid: never emit progress.
        if (jsonMode) {
          const result = await buildProducerReviewExplanationResult(item, deps);
          return result ? result.text : null;
        }
        const willAttempt = !noLlm && chatClient?.available === true;
        if (willAttempt) beginProgress();
        let result: ProducerReviewExplanationResult | null = null;
        try {
          result = await buildProducerReviewExplanationResult(item, deps);
        } finally {
          if (willAttempt) endProgress({ usedLlm: result?.usedLlm ?? false });
        }
        if (!willAttempt && result && !result.usedLlm && !noLlm) {
          noticeFallbackWithoutRequest();
        }
        return result ? result.text : null;
      };

      // ── Non-interactive JSON mode: no prompts, no mutation ───────────
      if (jsonMode) {
        const evidence = item.needsProducerReview ? explanationDeps() : null;
        const explanation = await explanationFor(evidence ?? undefined);
        // Structured provenance from the ONE shared rule
        // (SA-0MY3683YZ008T21G): never re-derived in this command.
        const producerReviewProvenance = evidence
          ? buildProducerReviewProvenancePayload({
              item,
              comments: evidence.comments,
              audit: evidence.auditResult,
              now: evidence.now,
            })
          : null;
        output.json({
          success: true,
          workItemId: item.id,
          needsProducerReview: item.needsProducerReview,
          producerReviewExplanation: explanation,
          producerReviewProvenance,
          noSection,
          noQuestions,
          total: pairs.length,
          outstanding,
          allAnswered,
        });
        return;
      }

      // ── Step 1: Show brief summary ───────────────────────────────────
      console.log(`\n=== Interview: ${item.id} ===`);
      console.log(`Title:     ${item.title}`);
      console.log(`Status:    ${item.status}`);
      console.log(`Stage:     ${item.stage}`);
      console.log(
        `Review:    ${item.needsProducerReview ? 'needs review' : 'not flagged'}\n`,
      );

      // ── Step 2: Interactive walkthrough ──────────────────────────────
      const prompts = promptLoopFactory();
      let outcome: InterviewOutcome;
      // Serialise each persisted answer/flag update against a concurrent
      // `wl sync` without holding the store lock across interactive prompts.
      const lockedStore: InterviewStore = {
        update: (itemId, updates) =>
          withStoreMutationLock(ctx.dataPath, () => db.update(itemId, updates)),
      };
      try {
        outcome = await runInterview(
          item,
          lockedStore,
          { prompt: (message: string) => prompts.next(message) },
          {
            llmFallback: llmFallbackEnabled,
            chatClient,
            timeoutMs: EXTRACTION_TIMEOUT_MS,
            onLlmStart: beginProgress,
            onLlmSettled: endProgress,
          },
        );
      } finally {
        prompts.close();
      }

      /**
       * Print the explanation (when the item is flagged and there is nothing
       * to interview), then offer to clear the flag. Returns true when the
       * flag was cleared. Never called in `--json` mode.
       */
      const explainAndOfferClear = async (): Promise<void> => {
        const explanation = await explanationFor();
        if (!explanation) {
          console.log('Nothing to interview. Exiting.');
          return;
        }
        console.log('');
        console.log('Why this item needs producer review:');
        console.log(explanation);
        console.log('');
        const shouldClear = await clearPrompt('Clear the needsProducerReview flag? (y/N)');
        if (shouldClear) {
          withStoreMutationLock(ctx.dataPath, () => db.update(item.id, { needsProducerReview: false }));
          console.log('   needsProducerReview cleared.');
        } else {
          console.log('   needsProducerReview remains flagged.');
        }
      };

      // ── Step 3: Report outcome ───────────────────────────────────────
      if (outcome.extracted > 0) {
        console.log('');
        if (outcome.allAnswered) {
          console.log(
            `✅ ${outcome.recorded} of ${outcome.extracted} LLM-extracted question(s) confirmed for ${normalizedId}.`,
          );
          console.log('   needsProducerReview cleared.');
        } else if (outcome.recorded > 0) {
          console.log(
            `📝 ${outcome.recorded} of ${outcome.extracted} LLM-extracted question(s) confirmed for ${normalizedId}.`,
          );
          console.log(
            `   ${outcome.outstanding} question(s) skipped — needsProducerReview remains flagged.`,
          );
        } else {
          console.log(
            `The LLM suggested ${outcome.extracted} question(s); none were confirmed.`,
          );
        }
        return;
      }
      if (outcome.noSection) {
        console.log('No clarifying-questions section found.');
        await explainAndOfferClear();
        return;
      }
      if (outcome.noQuestions) {
        console.log('No interview questions found in the clarifying section.');
        await explainAndOfferClear();
        return;
      }
      if (outcome.recorded === 0 && outcome.allAnswered) {
        console.log('All questions already have answers.');
        if (item.needsProducerReview) {
          console.log('   needsProducerReview cleared.');
        }
        return;
      }

      console.log('');
      if (outcome.allAnswered) {
        console.log(`✅ ${outcome.recorded} answer(s) recorded for ${normalizedId}.`);
        console.log('   needsProducerReview cleared.');
      } else {
        console.log(`📝 ${outcome.recorded} answer(s) recorded for ${normalizedId}.`);
        console.log(
          `   ${outcome.outstanding} question(s) still outstanding — rerun \`interview\` to resume.`,
        );
      }
    });
}

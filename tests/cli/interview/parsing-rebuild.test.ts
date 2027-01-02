/**
 * Tests for interview clarifying-section extraction, Q/A parsing and lossless
 * re-serialisation (WL-0MU55UDBJ008DJ67).
 *
 * Split verbatim from tests/cli/interview.test.ts (WL-0MVXY35EN004KL85);
 * assertions, fixtures and describe titles are unchanged.
 */

import { describe, it, expect } from 'vitest';
import {
  extractClarifyingSection,
  parseQAPairs,
  rebuildQAPairs,
  rebuildDescription,
} from '../../../src/commands/interview.js';

describe('extractClarifyingSection', () => {
  it('returns null when section is absent', () => {
    expect(extractClarifyingSection('Some description')).toBeNull();
    expect(extractClarifyingSection('## Other Section')).toBeNull();
  });

  it('extracts the canonical "Clarifying Questions & Answers" heading', () => {
    const desc = 'Intro\n\n## Clarifying Questions & Answers\n\n## Risks';
    const result = extractClarifyingSection(desc);
    expect(result).not.toBeNull();
    expect(result!.header).toBe('## Clarifying Questions & Answers');
    expect(result!.content).toBe('');
    expect(result!.start).toBe(2);
    expect(result!.end).toBe(4);
  });

  it('recognises the intake-skill appendix heading variants', () => {
    const variants = [
      '## Appendix: Clarifying questions',
      '## Appendix: Clarifying Questions',
      '# Appendix: Clarifying questions',
      '## Clarifying questions',
      '### Appendix: Clarifying questions',
      '## Appendix: Clarifying questions & answers',
    ];
    for (const heading of variants) {
      const desc = `Intro\n\n${heading}\n\n- Q: "Q?" — Answer: "A".\n\n## Next`;
      const result = extractClarifyingSection(desc);
      expect(result, heading).not.toBeNull();
      expect(result!.header, heading).toBe(heading);
      expect(result!.content, heading).toContain('Answer: "A"');
    }
  });

  it('extracts section with content before the next section', () => {
    const desc = `
Title here

Some description text

## Clarifying Questions & Answers

1. **Q: What format should the replay output be in?**
   **A: The replay outputs to stdout as markdown.**

2. **Q: Should partial interviews be resumable?**
   **A: Yes, by tracking answered question indices.**

## Risks & Assumptions

Some risk text here.
`.trim();
    const result = extractClarifyingSection(desc);
    expect(result).not.toBeNull();
    expect(result!.header).toBe('## Clarifying Questions & Answers');
    expect(result!.content).toContain('What format should the replay output be in?');
    expect(result!.content).toContain('Should partial interviews be resumable?');
    expect(result!.start).toBeGreaterThan(0);
    expect(result!.end).toBeLessThan(result!.start + 10);
  });
});

// ── Q/A pair parsing: numbered format ────────────────────────────────────

describe('parseQAPairs (numbered format)', () => {
  it('returns empty array for empty content', () => {
    expect(parseQAPairs('')).toEqual([]);
    expect(parseQAPairs('Some prose text.')).toEqual([]);
  });

  it('parses a single unanswered question', () => {
    const content = '1. **Q: What is the question?**\n  **A:**';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].number).toBe(1);
    expect(pairs[0].question).toBe('What is the question?');
    expect(pairs[0].answer).toBe('');
    expect(pairs[0].unanswered).toBe(true);
    expect(pairs[0].startLine).toBe(0);
    expect(pairs[0].endLine).toBe(1);
  });

  it('parses a single answered question', () => {
    const content = '1. **Q: What is the question?**\n  **A: The answer goes here.**';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('What is the question?');
    expect(pairs[0].answer).toBe('The answer goes here.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('parses multiple mixed Q/A pairs', () => {
    const content = `1. **Q: Unanswered question?**
  **A:**

2. **Q: Already answered?**
  **A: Yes, this was answered.**

3. **Q: Another unanswered?**
  **A:**`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(3);
    expect(pairs[0].question).toBe('Unanswered question?');
    expect(pairs[0].unanswered).toBe(true);
    expect(pairs[1].question).toBe('Already answered?');
    expect(pairs[1].answer).toBe('Yes, this was answered.');
    expect(pairs[1].unanswered).toBe(false);
    expect(pairs[2].question).toBe('Another unanswered?');
    expect(pairs[2].unanswered).toBe(true);
  });

  it('parses bold "A (user):" attribution on the answer line', () => {
    const content = `1. **Q:** SA-123 proposes a per-project file. What is the relationship?
   **A (user):** Sibling / related but separate.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].answer).toBe('Sibling / related but separate.');
    expect(pairs[0].unanswered).toBe(false);
  });
});

// ── Q/A pair parsing: canonical bullet format ────────────────────────────

describe('parseQAPairs (canonical bullet appendix)', () => {
  it('parses an inline quoted Q/A pair with a Source trailer', () => {
    const content =
      '- Q: "Who is the primary user?" — Answer (user): "Internal support engineers". Source: interactive reply.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Who is the primary user?');
    expect(pairs[0].answer).toBe('Internal support engineers');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('detects an inline "*(awaiting producer)*" placeholder as unanswered', () => {
    const content =
      '- **Q (OPEN QUESTION):** Should this be migrated? — **Answer:** *(awaiting producer)*. Context: awaiting reply.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toContain('Should this be migrated?');
    expect(pairs[0].unanswered).toBe(true);
  });

  it('does not eat a placeholder asterisk when the marker has no bold closer', () => {
    const content =
      '- Q: "Who is the primary user?" — Answer (user): *(awaiting producer)*. Source: interactive reply.';
    const pairs = parseQAPairs(content);
    expect(pairs[0].answer).toBe('*(awaiting producer)*');
    expect(pairs[0].unanswered).toBe(true);
    expect(rebuildQAPairs(pairs)).toBe(content);

    pairs[0].answer = 'Internal engineers';
    pairs[0].unanswered = false;
    const answered = rebuildQAPairs(pairs);
    expect(answered).toContain(
      'Answer (user): Internal engineers. Source: interactive reply.',
    );
    expect(answered).not.toContain('*Internal');
  });

  it('parses a bold multiline Q/A pair with a Source line', () => {
    const content = `- **Q:** "Where should the new repository be hosted?"
  **Answer (user):** "Same GitHub organization as OpenCode"
  **Source:** Interactive reply. Final: yes.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Where should the new repository be hosted?');
    expect(pairs[0].answer).toBe('Same GitHub organization as OpenCode');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('parses a multiline question with the answer on a later continuation line', () => {
    const content = `- **Q (OPEN QUESTION):** The start-work code now lives in the ampa repository,
  and the fix is already committed there on origin/dev.
  — **Answer:** *(awaiting producer)*. Context: awaiting reply.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toContain('The start-work code now lives');
    expect(pairs[0].unanswered).toBe(true);
  });

  it('parses several bullet pairs and skips prose-only questions', () => {
    const content = `- Q: "Scope?" — Answer (user): "Repo-wide". Source: reply.
- Q: "Duplicate?" — Answer (user): "No". Source: reply.
- No clarifying questions were required for the third area.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(2);
    expect(pairs[0].question).toBe('Scope?');
    expect(pairs[1].question).toBe('Duplicate?');
  });

  it('treats a TBD answer as outstanding', () => {
    const content = '- Q: "Threshold?" — Answer: TBD pending confirmation. Source: inference.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].unanswered).toBe(true);
  });

  it('does not truncate question text containing em dashes (WL-0MUKCGV3X0030W6K)', () => {
    // Question text with em dashes that are part of the content, not qualifiers
    const content =
      '- **Q:** 4. Crash behaviour — destroyed and respawn (like enemy) — **Answer:** *(awaiting producer)*.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      '4. Crash behaviour — destroyed and respawn (like enemy)',
    );
    expect(pairs[0].unanswered).toBe(true);
  });

  it('captures the full multi-line question ending in an OPEN QUESTION marker (WL-0MUKCGV3X0030W6K)', () => {
    // Reproduces the intake appendix from AH-0MUAYB2XR007N10W, where the
    // answer placeholder sits on a continuation line and the question spans
    // two lines. Previously only the first line was surfaced.
    const content = `- **Q (round 1 follow-up):** Crash behaviour — destroyed and respawn (like enemy
  collisions) or something else? — **OPEN QUESTION**, context: not yet answered.
  Interim assumption: destroy + reuse the shared player-hit lifecycle (see
  Assumptions). Source: wl comment \`AH-C0MUB8JD13004UD9E\`.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'Crash behaviour — destroyed and respawn (like enemy collisions) or something else?',
    );
    expect(pairs[0].unanswered).toBe(true);
  });

  it('round-trips a multi-line OPEN QUESTION appendix losslessly', () => {
    const content = `- **Q (round 1 follow-up):** Crash behaviour — destroyed and respawn (like enemy
  collisions) or something else? — **OPEN QUESTION**, context: not yet answered.
  Interim assumption: destroy + reuse the shared player-hit lifecycle. Source: reply.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('captures a multi-line question with no answer marker at all', () => {
    const content = `- **Q:** A question that spans
  several lines with no marker?`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'A question that spans several lines with no marker?',
    );
    expect(pairs[0].unanswered).toBe(true);
  });

  it('parses inline-numbered Q markers with bold answer attribution', () => {
    const content = `- **Q1**: "What is the timeout?" — **Answer** (user): "120s". Source: reply.
- **Q2:** "And the scope?"`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(2);
    expect(pairs[0].number).toBe(1);
    expect(pairs[0].question).toBe('What is the timeout?');
    expect(pairs[0].answer).toBe('120s');
    expect(pairs[0].unanswered).toBe(false);
    expect(pairs[1].number).toBe(2);
    expect(pairs[1].question).toBe('And the scope?');
    expect(pairs[1].unanswered).toBe(true);
  });

  it('parses bare (unbulleted) bold Q markers', () => {
    const content = `**Q**: "Which header marker?"

**Q**: "Second question?" — **Answer (user):** "Yes".`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(2);
    expect(pairs[0].question).toBe('Which header marker?');
    expect(pairs[0].unanswered).toBe(true);
    expect(pairs[1].question).toBe('Second question?');
    expect(pairs[1].answer).toBe('Yes');
  });

  it('parses parenthesised and dash qualifiers in Q markers', () => {
    const content = `- **Q1 (scope):** Should it be split?
  **Answer (operator):** "all recommended" → keep.
- **Q2 — Delete vs close:** Should agents delete?
  **Answer (user):** "close".`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(2);
    expect(pairs[0].question).toBe('Should it be split?');
    expect(pairs[0].answer).toBe('all recommended');
    expect(pairs[1].question).toBe('Should agents delete?');
    expect(pairs[1].answer).toBe('close');
  });

  it('detects an inline answer on a continuation line', () => {
    const content = `- **Q1 (scope):** Should the item cover hermetic tests +
  cleanup, or split? — **Answer (operator):** "all recommended" → keep.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'Should the item cover hermetic tests + cleanup, or split?',
    );
    expect(pairs[0].answer).toBe('all recommended');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('round-trips a mixed-format appendix losslessly', () => {
    const content = `Here are the questions.

- **Q1 (scope):** Should it be split?
  **Answer (operator):** "all recommended" → keep.
- Q: "Who is the user?" — Answer (user): *(awaiting producer)*. Source: reply.

**Q3**: "Bare marker?"
  — **Answer:** "Answered". Source: reply.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(3);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });
});

// ── Inline answers without a dash separator (WL-0MXDS3PUK007J699) ────────

describe('parseQAPairs (no-dash inline answers)', () => {
  it('parses a whitespace-separated full-word "Answer:" on the question line (AC1)', () => {
    const pairs = parseQAPairs('Q1: Is the retry limit 3? Answer: Yes, it is 3.');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Is the retry limit 3?');
    expect(pairs[0].answer).toBe('Yes, it is 3.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('parses a no-dash "Answer:" trailing a continuation line (AC1)', () => {
    const content = `- **Q:** Should the retry limit apply to
  background jobs as well? Answer: Yes, to both.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'Should the retry limit apply to background jobs as well?',
    );
    expect(pairs[0].answer).toBe('Yes, to both.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('parses a no-dash single-letter "A:" after sentence punctuation (AC2)', () => {
    const pairs = parseQAPairs('Q2: Do we log? A: No');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Do we log?');
    expect(pairs[0].answer).toBe('No');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('parses a no-dash single-letter "A:" after two or more spaces (AC2)', () => {
    const pairs = parseQAPairs('Q2: Do we log?  A: No');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Do we log?');
    expect(pairs[0].answer).toBe('No');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('does not treat "Option A: foo" prose as an inline answer (AC3)', () => {
    const pairs = parseQAPairs('Q1: Which deployment option fits? Option A: foo');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'Which deployment option fits? Option A: foo',
    );
    expect(pairs[0].answer).toBe('');
    expect(pairs[0].unanswered).toBe(true);
  });

  it('does not treat the bare word "Answer" in prose as an inline answer (AC3)', () => {
    const pairs = parseQAPairs('Q1: What does the Answer field mean?');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('What does the Answer field mean?');
    expect(pairs[0].answer).toBe('');
    expect(pairs[0].unanswered).toBe(true);
  });

  it('does not treat a backticked `Answer:` quoted in question prose as a marker (AC3)', () => {
    const content = `- Q: "Is the \`Answer:\` form in scope?"
  - Answer: In scope.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Is the `Answer:` form in scope?');
    expect(pairs[0].answer).toBe('In scope.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it.each([
    ['em dash', 'Q1: Is the retry limit 3? — Answer: Yes'],
    ['en dash', 'Q1: Is the retry limit 3? – Answer: Yes'],
    ['hyphen', 'Q1: Is the retry limit 3? - Answer: Yes'],
    ['em dash with a single-letter marker', 'Q1: Is the retry limit 3? — A: Yes'],
  ])('still parses the %s dash-separated form (AC4)', (_label, content) => {
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Is the retry limit 3?');
    expect(pairs[0].answer).toBe('Yes');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('round-trips no-dash inline answers losslessly and rewrites only the value (AC5)', () => {
    const content = `# Clarifying questions
- Q: Is the retry limit 3? Answer: Yes, it is 3.
- Q: Do we log? A: No`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(2);
    expect(rebuildQAPairs(pairs)).toBe(content);

    pairs[0].answer = 'No, it is 5.';
    const rebuilt = rebuildQAPairs(pairs);
    expect(rebuilt).toContain('Is the retry limit 3?');
    expect(rebuilt).toContain('No, it is 5.');
    expect(rebuilt).toContain('Do we log? A: No');
    expect(rebuilt).not.toContain('Yes, it is 3.');
  });
});

// ── Answer-format tolerance (WL-0MXOU10OH0033AUV) ───────────────────────

describe('parseQAPairs (answer-format tolerance)', () => {
  it('recognises a bold label closed before the colon (inline)', () => {
    const content = '- **Q**: "Question?" — **Answer (user)**: "Yes indeed."';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Question?');
    expect(pairs[0].answer).toBe('Yes indeed.');
    expect(pairs[0].unanswered).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('recognises a bold label closed before the colon (own line)', () => {
    const content = '1. **Q:** Proceed?\n  **Answer (operator)**: yes';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].answer).toBe('yes');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('recognises an answer marker split across a line wrap', () => {
    const content =
      '- **Q:** Which repo?\n  — **Answer (agent,\n  routine):** SorraAgents';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Which repo?');
    expect(pairs[0].answer).toBe('SorraAgents');
    expect(pairs[0].unanswered).toBe(false);
    expect(pairs[0].needsScaffold).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('recognises an Assumption marker as an answer', () => {
    const content =
      '- **Q:** Proceed?\n  — **Assumption (agent, research):** yes, proceed';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].answer).toBe('yes, proceed');
    expect(pairs[0].unanswered).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('recognises an answer value on the line(s) after an end-of-line marker', () => {
    const content =
      '- **Q:** Which label?\n  — **Answer (agent):**\n  the label is foo';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Which label?');
    expect(pairs[0].answer).toBe('the label is foo');
    expect(pairs[0].unanswered).toBe(false);
    expect(pairs[0].needsScaffold).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);

    pairs[0].answer = 'the label is bar';
    pairs[0].unanswered = false;
    const rebuilt = rebuildQAPairs(pairs);
    expect(rebuilt).toContain('— **Answer (agent):**');
    expect(rebuilt).toContain('the label is bar');
    expect(rebuilt).not.toContain('the label is foo');
  });

  it('captures a multi-line answer value after an end-of-line marker', () => {
    const content =
      '- **Q:** Which label?\n  — **Answer (agent):**\n  the label is\n  foo bar';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].unanswered).toBe(false);
    expect(pairs[0].answer).toContain('the label is');
    expect(pairs[0].answer).toContain('foo bar');
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('keeps an empty marker followed by a blank line unanswered', () => {
    const content = `1. **Q:** Unanswered?
  **A:**

2. **Q:** Answered?
  **A: Yes.`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(2);
    expect(pairs[0].unanswered).toBe(true);
    expect(pairs[1].unanswered).toBe(false);
    expect(pairs[1].answer).toBe('Yes.');
  });

  it('does not treat "**Q1=…**"-style prose as a question start', () => {
    const content =
      '- **Q1=B** (split by repo) or merge?\n- Q: "Real?" — **Answer (user):** "merge".';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Real?');
    expect(pairs[0].answer).toBe('merge');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('does not treat prose words beginning with Q as question starts', () => {
    const pairs = parseQAPairs('- Quality: is fine, no questions here.');
    expect(pairs).toHaveLength(0);
  });

  it('recognises a marker wrapped from the question line', () => {
    const content =
      '- **Q:** Could we use the flag? — **Answer (agent,\n  routine):** possible.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Could we use the flag?');
    expect(pairs[0].answer).toBe('possible.');
    expect(pairs[0].unanswered).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('recognises a wrap where the marker token ends the question line', () => {
    const content =
      '- **Q:** Should it be re-parented? — **Answer\n  (agent assumption A3):** no.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Should it be re-parented?');
    expect(pairs[0].answer).toBe('no.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('recognises a continuation-line wrap starting mid-line', () => {
    const content =
      '- Q: "Is a test group worth adding so these tests run on\n  changed-scope gates?" — **Answer (agent assumption A4, optional within this\n  item):** yes if it is a one-line config addition.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'Is a test group worth adding so these tests run on changed-scope gates?',
    );
    expect(pairs[0].answer).toBe('yes if it is a one-line config addition.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('recognises a continuation-line marker ending its line with the value below', () => {
    const content =
      '- Q: Which worklog owns the fix, given the item is filed\n  in ContextHub but the code lives elsewhere? — **Answer (agent, routine):**\n  SorraAgents, per the umbrella decision.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'Which worklog owns the fix, given the item is filed in ContextHub but the code lives elsewhere?',
    );
    expect(pairs[0].answer).toBe('SorraAgents, per the umbrella decision.');
    expect(pairs[0].unanswered).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('round-trips a mixed tolerance-format appendix losslessly', () => {
    const content = `- **Q:** Which repo? — **Answer (agent)**: SorraAgents. Source: reply.
- **Q:** Which label?
  — **Assumption (agent,
  research):** the label is foo
- **Q:** Proceed? — **Answer (user):** "Yes"`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(3);
    expect(pairs.every(p => !p.unanswered)).toBe(true);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });
});

// ── Agent-recorded answers (manual-review follow-up, WL-0MXOU10OH0033AUV) ─

// A manual review of WL-0MXOU10OH0033AUV found that questions an agent had
// answered in the Appendix were still reported as outstanding by `wl
// interview`, so the producer was re-asked. The canonical marker tokens were
// recognised, but the recorded-answer shapes below were not.

describe('parseQAPairs (agent-recorded answers)', () => {
  it('recognises an answer that follows a bold question closed before it', () => {
    const content =
      '- **Q1 — Scope of drag-to-scroll (list / detail / both):** Answer (operator): **both list and detail areas**. Source: reply.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'Scope of drag-to-scroll (list / detail / both)',
    );
    expect(pairs[0].answer).toContain('both list and detail areas');
    expect(pairs[0].unanswered).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('recognises an Assumption marker that carries a short label', () => {
    const content =
      '- Q: What exactly is a "slot" here?\n  — Assumption A1 (agent, from repo evidence): the shared proxy slots.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('What exactly is a "slot" here?');
    expect(pairs[0].answer).toBe('the shared proxy slots.');
    expect(pairs[0].unanswered).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('recognises `Assumption adopted:` as an answer marker', () => {
    const content =
      '- **Q:** Should the repair be a new subcommand?** — Assumption adopted: a `wl doctor` subcommand.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].answer).toBe('a `wl doctor` subcommand.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('recognises a wrapped marker that is not introduced by a dash', () => {
    const content =
      '- **Q3 — Does the plan need child features?** Answer (agent, documented\n  decision): **No.** One pure function plus tests.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Does the plan need child features?');
    expect(pairs[0].answer).toContain('No.');
    expect(pairs[0].unanswered).toBe(false);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it.each([
    ['Decision', '— **Decision (agent, from repo evidence):** `run_cached`.'],
    ['Resolved', '— **Resolved (agent):** reuse the shared helper.'],
    ['Resolution', '— Resolution (agent research): waivers live on the audited item.'],
    ['Confirmed', '— Confirmed (user@acme, Option A): "Option A".'],
    ['Answered', '— **Answered (producer, 2026-11-19): adopt.** The fallback follows.'],
    ['Recommended', '— **Recommended (agent):** not now.'],
    ['Chosen', '**Chosen: keep the barrel** re-exporting the existing surface.'],
    ['Preferred option', 'Preferred option: explicit `check=False`.** Rationale below.'],
  ])('recognises the %s marker token', (_label, tail) => {
    const content = `- **Q:** Which option?** ${tail}`;
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Which option?');
    expect(pairs[0].unanswered).toBe(false);
    expect(pairs[0].answer.length).toBeGreaterThan(0);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('recognises a bold answer marker terminated by a full stop', () => {
    const content =
      '- **Q:** How does this interact with project skills?** — **ANSWER (research).** They are whole-skill replacements.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe(
      'How does this interact with project skills?',
    );
    expect(pairs[0].answer).toBe('They are whole-skill replacements.');
    expect(pairs[0].unanswered).toBe(false);
  });

  it('recognises an attributed marker followed by a full stop', () => {
    const content =
      '- **Q:** Fix the test or fix production? Answer (agent, repo research; final: production flow). Test-side stubbing hides a regression.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Fix the test or fix production?');
    expect(pairs[0].unanswered).toBe(false);
    expect(pairs[0].answer).toContain('Test-side stubbing');
  });

  it('does not treat question prose containing a marker word as an answer', () => {
    const pairs = parseQAPairs('Q1: Which decision: A or B?');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].question).toBe('Which decision: A or B?');
    expect(pairs[0].answer).toBe('');
    expect(pairs[0].unanswered).toBe(true);
  });

  it('leaves an agent assumption pending producer confirmation outstanding', () => {
    const content =
      '- **Q:** May the fallback spend tokens? — Agent assumption pending confirmation: no.';
    const pairs = parseQAPairs(content);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].unanswered).toBe(true);
  });
});

// ── Q/A pair rebuilding ──────────────────────────────────────────────────

describe('rebuildQAPairs', () => {
  it('round-trips numbered Q/A pairs', () => {
    const content = `1. **Q: Question one?**
  **A: Answer one.**

2. **Q: Question two?**
  **A:**`;
    const pairs = parseQAPairs(content);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('round-trips the canonical bullet format losslessly', () => {
    const content =
      '- Q: "Primary user?" — Answer (user): "Support". Source: interactive reply.\n' +
      '- Q: "Scope?" — Answer (user): "Repo-wide". Source: reply.';
    const pairs = parseQAPairs(content);
    expect(rebuildQAPairs(pairs)).toBe(content);
  });

  it('preserves Source metadata when an answer is replaced', () => {
    const content =
      '- Q: "Primary user?" — Answer (user): "Support". Source: interactive reply.';
    const pairs = parseQAPairs(content);
    pairs[0].answer = 'Internal engineers';
    pairs[0].unanswered = false;
    const rebuilt = rebuildQAPairs(pairs);
    expect(rebuilt).toContain('Internal engineers');
    expect(rebuilt).toContain('Source: interactive reply.');
    expect(rebuilt).not.toContain('"Support"');
  });

  it('preserves the multiline Source line when a placeholder is replaced', () => {
    const content = `- **Q:** "Where?"
  **Answer:** *(awaiting producer)*
  **Source:** interactive reply.`;
    const pairs = parseQAPairs(content);
    expect(pairs[0].unanswered).toBe(true);
    pairs[0].answer = 'Acme org';
    pairs[0].unanswered = false;
    const rebuilt = rebuildQAPairs(pairs);
    expect(rebuilt).toContain('Acme org');
    expect(rebuilt).toContain('**Source:** interactive reply.');
    expect(rebuilt).not.toContain('awaiting producer');
  });

  it('preserves answer content including punctuation', () => {
    const pairs = parseQAPairs(`1. **Q: Question?**\n  **A: It costs £5.00.**`);
    const rebuilt = rebuildQAPairs(pairs);
    const reparsed = parseQAPairs(rebuilt);
    expect(reparsed[0].answer).toBe('It costs £5.00.');
  });
});

describe('rebuildDescription', () => {
  it('rebuilds the full description with updated content', () => {
    const original = `# Title

Some description.

## Clarifying Questions & Answers

1. **Q: Old question?**
  **A: Old answer.**

## Risks

Some risk text.
`.trim();

    const section = extractClarifyingSection(original);
    const newPairs = parseQAPairs(section!.content);
    newPairs[0].answer = 'New answer!';
    newPairs[0].unanswered = false;
    const updatedContent = rebuildQAPairs(newPairs);
    const rebuilt = rebuildDescription(original, section, updatedContent);

    expect(rebuilt).toContain('New answer!');
    expect(rebuilt).toContain('Old question');
    expect(rebuilt).toContain('Some risk text');
  });

  it('handles a section at the end of the description', () => {
    const original = `# Title

Some description.

## Clarifying Questions & Answers

1. **Q: Last question?**
  **A:**`.trim();

    const section = extractClarifyingSection(original);
    expect(section).not.toBeNull();
    expect(section!.end).toBe(original.split('\n').length);

    const newPairs = parseQAPairs(section!.content);
    newPairs[0].answer = 'Done!';
    newPairs[0].unanswered = false;
    const updatedContent = rebuildQAPairs(newPairs);
    const rebuilt = rebuildDescription(original, section, updatedContent);

    expect(rebuilt).toContain('Done!');
  });

  it('returns original when section is null', () => {
    expect(rebuildDescription('No section', null, 'new content')).toBe('No section');
  });
});

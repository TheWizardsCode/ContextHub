/**
 * src/interview/qa.ts — Q/A pair parsing, answer-region computation and
 * lossless re-serialisation for the clarifying-questions appendix.
 *
 * Responsibility: parse the appendix into Q/A pairs and rebuild it verbatim,
 * rewriting only the answer value when one is replaced.
 *
 * Extracted verbatim from src/commands/interview.ts (WL-0MVXY36EA009TH9Q).
 */

import type { ClarifyingSection } from './section.js';

/**
 * Tokens that introduce a recorded answer in a clarifying appendix.
 *
 * `Answer`, `Assumption` and the single-letter `A` are the canonical tokens
 * (`skill/interview/SKILL.md`). `Decision`, `Resolved`, `Resolution`,
 * `Confirmed`, `Recommended`, `Answered`, `Chosen` and `Preferred option`
 * are the agent- and producer-recorded variants observed in the live
 * worklogs: they record an answer with the agent's or producer's reasoning
 * and were previously left as outstanding, so `wl interview` re-asked the
 * producer a question that had already been answered
 * (WL-0MXOU10OH0033AUV manual-review follow-up).
 */
const ANSWER_TOKEN =
  '(?:Preferred[ \\t]+option|Answer|Assumption|Decision|Resolved|Resolution|Confirmed|Recommended|Answered|Chosen|A)';
/**
 * Optional short label between the marker token and its attribution, e.g.
 * `Assumption A1 (agent, …):` or `Assumption adopted: …`.
 */
const ANSWER_LABEL = '(?:[ \\t]+(?:A\\d+|adopted))?';
/**
 * The terminator after the marker's optional attribution: a colon (closing
 * bold may sit either side), a bold-wrapped full stop
 * (`**ANSWER (research).**`), or a full stop directly after an attribution
 * (`Answer (agent, …).`).
 */
const ANSWER_TERMINATOR =
  '(?:\\*{0,2}\\s*:\\*{0,2}\\s*|\\*{1,2}[ \\t]*\\.\\*{1,2}\\s*|(?<=\\))[ \\t]*\\.[ \\t]*)';
/**
 * Regex set for recognising an answer marker with a given token pattern.
 *
 * - `inline` — a marker sharing the question line (group `[1]` attribution,
 *   `[2]` answer tail);
 * - `line` — a marker starting its own line (group `[1]` indent, `[2]`
 *   attribution, `[3]` answer tail);
 * - `wrapped` — an own-line marker whose attribution or colon wraps onto a
 *   following line;
 * - `wrappedInline` — a separator and marker token on one line whose
 *   attribution or colon lands on a following line.
 */
interface AnswerPatterns {
  inline: RegExp;
  line: RegExp;
  wrapped: RegExp;
  wrappedInline: RegExp;
}

function createAnswerPatterns(token: string): AnswerPatterns {
  return {
    inline: new RegExp(
      // Separator between the question and the marker: start of the
      // remaining text (a bold question closed before the marker), a dash,
      // two or more spaces/tabs, a space after sentence punctuation or a
      // closing bold/quote marker, or the single-space no-dash form for the
      // canonical Answer/Assumption tokens.
      '(?:^|\\s*[—–-]\\s*|\\s{2,}|(?<=[.?!;:"*])[ \\t]|[ \\t](?=\\*{0,2}(?:Answer|Assumption)(?!\\w)))' +
        '\\*{0,2}' +
        token +
        '(?!\\w)\\*{0,2}' +
        ANSWER_LABEL +
        '\\*{0,2}' +
        '(?:\\s*\\(([^)]*)\\))?' +
        ANSWER_TERMINATOR +
        '([\\s\\S]*)$',
      'i',
    ),
    line: new RegExp(
      '^(\\s*)[—–-]?\\s*\\*{0,2}' +
        token +
        '(?!\\w)\\*{0,2}' +
        ANSWER_LABEL +
        '\\*{0,2}' +
        '(?:\\s*\\(([^)]*)\\))?' +
        ANSWER_TERMINATOR +
        '([\\s\\S]*)$',
      'i',
    ),
    wrapped: new RegExp(
      '^[ \\t]*[—–-]?[ \\t]*\\*{0,2}' +
        token +
        '(?!\\w)\\*{0,2}' +
        ANSWER_LABEL +
        '(?:\\s*\\([^)]*\\))?[ \\t]*:\\*{0,2}',
      'i',
    ),
    wrappedInline: new RegExp(
      '(?:[—–-][ \\t]*|(?<=[.?!;:"*])[ \\t]+|[ \\t]{2,})' +
        '\\*{0,2}' +
        token +
        '(?!\\w)\\*{0,2}' +
        ANSWER_LABEL +
        '(?:\\s*\\([^)]*\\))?[ \\t]*:\\*{0,2}',
      'i',
    ),
  };
}

/**
 * Canonical marker tokens (`Answer`, `Assumption`, single-letter `A`).
 * Consulted first so an existing recorded answer is never displaced by a
 * wider token (e.g. a `**Recommended:**` line preceding the producer's
 * `**Answer:**`).
 */
const CANONICAL_ANSWER_PATTERNS = createAnswerPatterns(
  '(?:Answer|Assumption|A)',
);
/**
 * Wider marker tokens, consulted only when no canonical marker was found in
 * the pair's region (WL-0MXOU10OH0033AUV).
 */
const WIDE_ANSWER_PATTERNS = createAnswerPatterns(ANSWER_TOKEN);

/**
 * Does this text begin with an answer marker? Used by `parseQuestionStart`
 * to tell a dash-qualifier (`**Q1 — Scope:** Answer (operator): …`, where
 * the pre-colon text is the question) from a labelled question
 * (`**Q2 — Delete vs close:** Should agents delete?`).
 */
const ANSWER_MARKER_START_RE = new RegExp(
  '^\\*{0,2}' +
    ANSWER_TOKEN +
    '(?!\\w)\\*{0,2}' +
    ANSWER_LABEL +
    '(?:\\s*\\([^)]*\\))?' +
    '(?:\\*{0,2}\\s*:\\*{0,2}|\\*{1,2}[ \\t]*\\.\\*{1,2})',
  'i',
);

/** An explicit "awaiting producer" placeholder. */
const PLACEHOLDER_RE = /^\*{0,2}\(?\s*awaiting producer\s*\)?\*{0,2}/i;
/**
 * An explicit "OPEN QUESTION" placeholder used by the intake/plan skills
 * to mark a question that the producer has not yet answered, e.g.
 * `— **OPEN QUESTION**, context: ...`.
 */
const OPEN_QUESTION_RE = /^\*{0,2}\(?OPEN\s+QUESTION\)?\*{0,2}/i;
/**
 * An inline `— **OPEN QUESTION**` answer marker on a continuation line,
 * capturing the placeholder token itself in group 1.
 */
const INLINE_OPEN_QUESTION_RE =
  /\s*[—–-]\s*(\*{0,2}\(?OPEN\s+QUESTION\)?\*{0,2})/i;
/** A "TBD" answer is treated as outstanding. */
const TBD_RE = /^\*{0,2}(?:tbd|to be determined)\b/i;
/** Trailing attribution metadata that shares the answer line. */
const META_TAIL_RE = /\s+\*{0,2}(?:Source|Final)\*{0,2}\s*:/i;
/** Scaffold appended when a question has no answer marker at all. */
const INSERT_WRAPPER = '\n  **Answer (producer):** ';

/**
 * A parsed clarifying question/answer pair.
 *
 * `before` and `after` bracket the answer value within the section content
 * so that rebuilding is lossless: `before + answer + after` reproduces the
 * original text when `answer` is unchanged.
 */
export interface ClarifyingQAPair {
  number: number;
  question: string;
  answer: string;
  unanswered: boolean;
  startLine: number;
  endLine: number;
  before: string;
  after: string;
  /**
   * True when the question had no answer marker, so an answer scaffold is
   * inserted only once the producer actually answers.
   */
  needsScaffold: boolean;
}

interface AnswerRegion {
  start: number;
  end: number;
  value: string;
  unanswered: boolean;
  hasMarker: boolean;
}

/** Collapse a raw question fragment into a single clean line. */
function cleanQuestion(raw: string): string {
  let text = (raw ?? '').replace(/\s+/g, ' ').trim();
  // Strip a leading em/en dash separator (`**Q3 — Does …?**`) left behind
  // when the question text follows the dash marker.
  text = text.replace(/^[—–]\s*/, '');
  // Strip paired bold/quote decoration (Q markers are frequently wrapped
  // around the whole question, e.g. `**Q1: ...?**`).
  for (let i = 0; i < 2; i++) {
    text = text.replace(/^\*+/, '').replace(/\*+$/, '').trim();
    text = text.replace(/^"+/, '').replace(/"+$/, '').trim();
  }
  return text;
}

/** Result of recognising a question-start line. */
interface QuestionStart {
  number?: number;
  remainder: string;
  remainderStart: number;
  /**
   * Set when the line's `— qualifier` was consumed as a label but turned out
   * to be the question text itself because an answer marker follows the
   * closing colon (`**Q1 — Scope:** Answer (operator): …`).
   */
  qualifier?: string;
}

/**
 * Recognise a question-start line and return the question text after the
 * marker. Supports numbered lists (`1. **Q:**`), bullets (`- **Q:**`,
 * `- Q: "..."`), bare `**Q**:` lines, optional inline numbering (`Q1` or
 * `Q1.`), and `(qualifier)` / `— qualifier` forms.
 */
function parseQuestionStart(
  line: string,
  lineOffset: number,
): QuestionStart | null {
  let pos = 0;
  const indent = line.match(/^\s*/)?.[0] ?? '';
  pos += indent.length;
  let rest = line.slice(indent.length);

  let number: number | undefined;

  const bullet = rest.match(/^(?:(\d+)[.)]|[-*])\s+/);
  if (bullet) {
    if (bullet[1]) number = parseInt(bullet[1], 10);
    pos += bullet[0].length;
    rest = rest.slice(bullet[0].length);
  }

  const bold = rest.match(/^\*{1,2}/);
  if (bold) {
    pos += bold[0].length;
    rest = rest.slice(bold[0].length);
  }

  if (!/^Q/i.test(rest)) return null;
  pos += 1;
  rest = rest.slice(1);

  const digits = rest.match(/^(\d+)/);
  if (digits) {
    number = parseInt(digits[1], 10);
    pos += digits[1].length;
    rest = rest.slice(digits[1].length);
  }

  // The marker must be followed by a delimiter so prose words beginning
  // with "Q" (e.g. "Quality:", "Question:", "Q1=…") are not mistaken for
  // markers. A bare `Q` with an empty remainder is still a valid marker.
  // The previous `^[…]|$` form was dead code: `$` is a zero-width assertion
  // that matches at the end of every candidate string, so the guard never
  // rejected anything (WL-0MXOU10OH0033AUV).
  if (rest !== '' && !/^[\s:*()\-—–]/.test(rest)) return null;

  const paren = rest.match(/^\s*\([^)]*\)/);
  if (paren) {
    pos += paren[0].length;
    rest = rest.slice(paren[0].length);
  }
  const dash = rest.match(/^\s*[—–-]\s*[^*:]+?(?=\*{0,2}\s*:)/);
  if (dash) {
    pos += dash[0].length;
    rest = rest.slice(dash[0].length);
  }
  const close = rest.match(/^\s*\*{0,2}\s*:?\s*\*{0,2}\s?/);
  if (close) {
    pos += close[0].length;
    rest = rest.slice(close[0].length);
  }

  // A `— qualifier` followed by a colon and then an answer marker is the
  // question itself, not a label: `**Q1 — Scope of drag:** Answer
  // (operator): …`. Hand the consumed text back as the question so the
  // answer text is not mistaken for the question (WL-0MXOU10OH0033AUV).
  if (dash && ANSWER_MARKER_START_RE.test(rest)) {
    const qualifier = dash[0].replace(/^\s*[—–-]\s*/, '').trim();
    return {
      number,
      remainder: rest,
      remainderStart: lineOffset + pos,
      qualifier,
    };
  }

  return { number, remainder: rest, remainderStart: lineOffset + pos };
}

/**
 * Locate the answer value inside a raw answer region and decide whether it
 * is outstanding. Offsets are absolute within `content`; everything outside
 * `[start, end)` (quotes, bold markers, attribution) is preserved verbatim.
 */
function computeAnswerRegion(
  content: string,
  rawStart: number,
  rawEnd: number,
): AnswerRegion {
  let s = rawStart;
  let e = rawEnd;
  const isWs = (ch: string) =>
    ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';

  while (s < e && isWs(content[s])) s++;
  while (e > s && isWs(content[e - 1])) e--;

  if (s >= e) {
    return { start: s, end: s, value: '', unanswered: true, hasMarker: true };
  }

  // Detect placeholders before stripping bold markers so the whole token is
  // replaced when the producer answers.
  const raw = content.slice(s, e);
  const placeholder = raw.match(PLACEHOLDER_RE) ?? raw.match(OPEN_QUESTION_RE);
  if (placeholder) {
    return {
      start: s,
      end: s + placeholder[0].length,
      value: placeholder[0],
      unanswered: true,
      hasMarker: true,
    };
  }
  if (TBD_RE.test(raw)) {
    return { start: s, end: e, value: raw, unanswered: true, hasMarker: true };
  }

  // Bold markers are formatting, not content.
  while (s < e && content[s] === '*') s++;
  while (e > s && content[e - 1] === '*') e--;

  // Strip surrounding quotes.
  if (s < e && content[s] === '"') {
    const closing = content.indexOf('"', s + 1);
    if (closing !== -1 && closing < e) {
      s += 1;
      e = closing;
    } else {
      s += 1;
    }
  }

  // Placeholders/TBD may sit inside quotes.
  const inner = content.slice(s, e);
  const innerPlaceholder =
    inner.match(PLACEHOLDER_RE) ?? inner.match(OPEN_QUESTION_RE);
  if (innerPlaceholder) {
    return {
      start: s,
      end: s + innerPlaceholder[0].length,
      value: innerPlaceholder[0],
      unanswered: true,
      hasMarker: true,
    };
  }
  if (TBD_RE.test(inner)) {
    return { start: s, end: e, value: inner, unanswered: true, hasMarker: true };
  }

  // Drop trailing "Source:"/"Final:" metadata that shares the answer line.
  const meta = content.slice(s, e).search(META_TAIL_RE);
  if (meta >= 0) {
    e = s + meta;
    while (e > s && (content[e - 1] === ' ' || content[e - 1] === '\t')) e--;
  }

  const value = content.slice(s, e).trim();
  return { start: s, end: e, value, unanswered: value === '', hasMarker: true };
}

/**
 * Parse Q/A pairs from the clarifying section content.
 *
 * Returns every question found (answered and outstanding). Line/offset
 * information is retained so answers can be written back losslessly.
 */
export function parseQAPairs(content: string): ClarifyingQAPair[] {
  const lines = content.split('\n');
  const lineStart: number[] = [];
  {
    let offset = 0;
    for (const line of lines) {
      lineStart.push(offset);
      offset += line.length + 1;
    }
  }
  const contentLen = content.length;

  /**
   * Extend an empty answer region across the following non-blank lines: a
   * marker that ends its line carries its value on the following line(s)
   * (WL-0MXOU10OH0033AUV). Stops at the first blank line or `limit`.
   */
  const extendEmptyValueEnd = (
    fromLine: number,
    end: number,
    limit: number,
  ): { end: number; lastLine: number } => {
    let valueEnd = end;
    let lastLine = fromLine - 1;
    for (let k = fromLine; k < lines.length && lineStart[k] < limit; k++) {
      if (lines[k].trim() === '') break;
      valueEnd = lineStart[k] + lines[k].length;
      lastLine = k;
    }
    return { end: valueEnd, lastLine };
  };

  /** Line index containing absolute offset `off`. */
  const lineOfOffset = (off: number): number => {
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStart[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  /**
   * Locate a dash-introduced answer marker whose attribution or colon wraps
   * onto the following line(s) (WL-0MXOU10OH0033AUV), searching a bounded
   * candidate from `startOffset`. Returns absolute offsets or null.
   */
  const findWrappedMarker = (
    startOffset: number,
    limit: number,
    cap: number,
    wrappedInlineRe: RegExp,
  ): { start: number; markerEnd: number } | null => {
    const candidate = content.slice(
      startOffset,
      Math.min(limit, startOffset + cap),
    );
    const m = candidate.match(wrappedInlineRe);
    if (!m || (m[0].match(/\n/g)?.length ?? 0) < 1) return null;
    const start = startOffset + (m.index ?? 0);
    return { start, markerEnd: start + m[0].length };
  };

  /**
   * Answer region for a wrapped marker ending at `markerEnd` (just after
   * its colon): the value runs over the colon line and any following
   * non-blank lines within `limit`.
   */
  const wrappedRegion = (
    markerEnd: number,
    limit: number,
  ): { start: number; end: number; line: number } => {
    const colonLine = lineOfOffset(markerEnd - 1);
    const ext = extendEmptyValueEnd(
      colonLine,
      lineStart[colonLine] + lines[colonLine].length,
      limit,
    );
    return { start: markerEnd, end: ext.end, line: ext.lastLine };
  };

  interface Start {
    line: number;
    number: number;
    remainder: string;
    remainderStart: number;
    qualifier?: string;
  }

  const starts: Start[] = [];
  let counter = 0;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseQuestionStart(lines[i], lineStart[i]);
    if (!parsed) continue;
    counter += 1;
    starts.push({
      line: i,
      number: parsed.number ?? counter,
      remainder: parsed.remainder,
      remainderStart: parsed.remainderStart,
      qualifier: parsed.qualifier,
    });
  }
  if (starts.length === 0) return [];

  /**
   * Resolve one pair's question text, answer region and last answer line by
   * scanning with `patterns`. A returned region with `hasMarker === false`
   * means no answer marker (and no OPEN QUESTION placeholder) was found, so
   * the caller can retry with the wider marker vocabulary.
   */
  const resolvePair = (
    cur: Start,
    sliceEnd: number,
    nextLine: number,
    patterns: AnswerPatterns,
  ): { question: string; region: AnswerRegion; answerLine: number } => {
    let answerLine = cur.line;

    const inline = cur.remainder.match(patterns.inline);
    const inlineOpen = inline
      ? null
      : cur.remainder.match(INLINE_OPEN_QUESTION_RE);
    if (inline || inlineOpen) {
      const isOpen = !inline;
      const match = (inline ?? inlineOpen)!;
      const markerIdx = match.index ?? 0;
      const markerLen = match[0].length;
      const placeholder = isOpen ? (match[1] ?? '') : '';
      const tail = isOpen ? '' : (match[2] ?? '');
      let question = cleanQuestion(cur.remainder.slice(0, markerIdx));
      if (markerIdx === 0 && cur.qualifier) {
        question = cleanQuestion(cur.qualifier);
      }
      const rawStart =
        cur.remainderStart +
        markerIdx +
        markerLen -
        (isOpen ? placeholder.length : tail.length);
      let rawEnd = cur.remainderStart + markerIdx + markerLen;
      if (!isOpen && tail.trim() === '') {
        // The marker ends its line: the value (if any) sits on the
        // following line(s) (WL-0MXOU10OH0033AUV).
        const ext = extendEmptyValueEnd(cur.line + 1, rawEnd, sliceEnd);
        rawEnd = ext.end;
        answerLine = ext.lastLine;
      }
      return {
        question,
        region: computeAnswerRegion(content, rawStart, rawEnd),
        answerLine,
      };
    }

    let found: {
      line: number;
      start: number;
      end: number;
      before: string;
    } | null = null;
    let foundAnswerLine: number | null = null;
    let foundQuestion: string | null = null;

    // A marker that starts on the question line but whose attribution or
    // colon wraps onto the following line(s) (WL-0MXOU10OH0033AUV).
    const qWrapped = findWrappedMarker(
      cur.remainderStart,
      sliceEnd,
      300,
      patterns.wrappedInline,
    );
    if (qWrapped && qWrapped.start - cur.remainderStart < cur.remainder.length) {
      const reg = wrappedRegion(qWrapped.markerEnd, sliceEnd);
      foundQuestion = cleanQuestion(
        cur.remainder.slice(0, qWrapped.start - cur.remainderStart),
      );
      if (foundQuestion === '' && cur.qualifier) {
        foundQuestion = cleanQuestion(cur.qualifier);
      }
      found = { line: cur.line, start: reg.start, end: reg.end, before: '' };
      foundAnswerLine = reg.line;
    }

    for (
      let j = cur.line + 1;
      !found && j < lines.length && lineStart[j] < sliceEnd;
      j++
    ) {
      const am = lines[j].match(patterns.line);
      if (am) {
        const tail = am[3] ?? '';
        const markerEnd = lineStart[j] + am[0].length;
        let valueEnd = markerEnd;
        let valueLine = j;
        if (tail.trim() === '') {
          // The marker ends its line: the value (if any) sits on the
          // following line(s) (WL-0MXOU10OH0033AUV).
          const ext = extendEmptyValueEnd(j + 1, markerEnd, sliceEnd);
          valueEnd = ext.end;
          valueLine = ext.lastLine;
        }
        found = {
          line: j,
          start: markerEnd - tail.length,
          end: valueEnd,
          before: '',
        };
        foundAnswerLine = valueLine;
        break;
      }
      // An answer may also trail a continuation of the question on the
      // same line (e.g. `... cleanup, or split? — **Answer:** ...`).
      const im = lines[j].match(patterns.inline);
      if (im) {
        const tail = im[2] ?? '';
        const idx = im.index ?? 0;
        const markerEnd = lineStart[j] + idx + im[0].length;
        let valueEnd = markerEnd;
        let valueLine = j;
        if (tail.trim() === '') {
          // The marker ends its line: the value (if any) sits on the
          // following line(s) (WL-0MXOU10OH0033AUV).
          const ext = extendEmptyValueEnd(j + 1, markerEnd, sliceEnd);
          valueEnd = ext.end;
          valueLine = ext.lastLine;
        }
        found = {
          line: j,
          start: markerEnd - tail.length,
          end: valueEnd,
          before: lines[j].slice(0, idx),
        };
        foundAnswerLine = valueLine;
        break;
      }
      // An unresolved question uses an inline `— **OPEN QUESTION**`
      // placeholder, which may sit on a continuation line.
      const om = lines[j].match(INLINE_OPEN_QUESTION_RE);
      if (om) {
        const placeholder = om[1] ?? '';
        const idx = om.index ?? 0;
        found = {
          line: j,
          start: lineStart[j] + idx + om[0].length - placeholder.length,
          end: lineStart[j] + idx + om[0].length,
          before: lines[j].slice(0, idx),
        };
        break;
      }
      // A marker whose attribution is split across a line wrap: the
      // marker token and its colon land on different lines
      // (WL-0MXOU10OH0033AUV). Matched from the line start across at
      // most one wrap, with the candidate capped to keep the lookahead
      // short.
      const headEnd = Math.min(sliceEnd, lineStart[j] + 160);
      const wm = content.slice(lineStart[j], headEnd).match(patterns.wrapped);
      if (wm && (wm[0].match(/\n/g)?.length ?? 0) <= 2) {
        const reg = wrappedRegion(lineStart[j] + wm[0].length, sliceEnd);
        found = {
          line: j,
          start: reg.start,
          end: reg.end,
          before: '',
        };
        foundAnswerLine = reg.line;
        break;
      }
      // A marker starting on this continuation line but whose attribution
      // or colon wraps onto the following line(s) (WL-0MXOU10OH0033AUV).
      // Only accepted when the match starts on this line; later lines are
      // reached by their own iteration.
      const cw = findWrappedMarker(
        lineStart[j],
        sliceEnd,
        160,
        patterns.wrappedInline,
      );
      if (cw && cw.start - lineStart[j] < lines[j].length) {
        const reg = wrappedRegion(cw.markerEnd, sliceEnd);
        found = {
          line: j,
          start: reg.start,
          end: reg.end,
          before: lines[j].slice(0, cw.start - lineStart[j]),
        };
        foundAnswerLine = reg.line;
        break;
      }
    }

    if (found) {
      let question: string;
      if (foundQuestion !== null) {
        question = foundQuestion;
      } else {
        const preceding = lines.slice(cur.line + 1, found.line);
        const continuation = [...preceding, found.before].join(' ');
        question = cleanQuestion(`${cur.remainder} ${continuation}`);
      }
      return {
        question,
        region: computeAnswerRegion(content, found.start, found.end),
        answerLine: foundAnswerLine ?? found.line,
      };
    }

    // No answer marker: treat every line up to the next question as part of
    // the question so multi-line questions are not truncated.
    const continuation = lines.slice(cur.line + 1, nextLine).join(' ');
    return {
      question: cleanQuestion(`${cur.remainder} ${continuation}`),
      region: {
        start: sliceEnd,
        end: sliceEnd,
        value: '',
        unanswered: true,
        hasMarker: false,
      },
      answerLine,
    };
  };

  const pairs: ClarifyingQAPair[] = [];
  for (let idx = 0; idx < starts.length; idx++) {
    const cur = starts[idx];
    const sliceStart = idx === 0 ? 0 : lineStart[cur.line];
    const sliceEnd =
      idx === starts.length - 1 ? contentLen : lineStart[starts[idx + 1].line];
    const nextLine =
      idx + 1 < starts.length ? starts[idx + 1].line : lines.length;

    // Canonical Answer/Assumption markers take precedence so a wider marker
    // token (e.g. a `**Recommended:**` line before the recorded `Answer`) can
    // never displace an existing recorded answer. The wider vocabulary is a
    // fallback consulted only when no canonical marker was found.
    let resolved = resolvePair(
      cur,
      sliceEnd,
      nextLine,
      CANONICAL_ANSWER_PATTERNS,
    );
    if (!resolved.region.hasMarker) {
      resolved = resolvePair(cur, sliceEnd, nextLine, WIDE_ANSWER_PATTERNS);
    }
    const { question, region, answerLine } = resolved;

    let before: string;
    let after: string;
    if (region.hasMarker) {
      before = content.slice(sliceStart, region.start);
      after = content.slice(region.end, sliceEnd);
    } else {
      // No answer marker: keep the text exact and insert the scaffold only
      // when an answer is actually recorded (see `rebuildQAPairs`).
      before = content.slice(sliceStart, sliceEnd);
      after = '';
    }

    pairs.push({
      number: cur.number,
      question,
      answer: region.value,
      unanswered: region.unanswered,
      startLine: cur.line,
      endLine: Math.max(cur.line, answerLine),
      before,
      after,
      needsScaffold: !region.hasMarker,
    });
  }

  return pairs;
}

/**
 * Rebuild the clarifying section content from Q/A pairs. Lossless when
 * answers are unchanged; when an answer is replaced, only the answer value
 * is rewritten and surrounding markup is preserved.
 */
export function rebuildQAPairs(pairs: ClarifyingQAPair[]): string {
  return pairs
    .map(
      p =>
        p.before +
        (p.needsScaffold && !p.unanswered ? INSERT_WRAPPER : '') +
        p.answer +
        p.after,
    )
    .join('');
}

/**
 * Rebuild the full description with the updated clarifying section.
 */
export function rebuildDescription(
  description: string,
  section: ClarifyingSection | null,
  newContent: string,
): string {
  if (!section) return description;

  const lines = description.split('\n');
  const before = lines.slice(0, section.start + 1); // header line
  const after = lines.slice(section.end); // next section or end

  return [...before, newContent, ...after].join('\n').trim();
}

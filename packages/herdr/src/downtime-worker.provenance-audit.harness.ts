/**
 * packages/herdr/src/downtime-worker.provenance-audit.harness.ts — the
 * read-only snapshot/diff and replay-stability helpers for the producer-review
 * provenance audit (WL-0MWU74TXN000L77Z, child 1 of WL-0MWTWQSN8005FK5P).
 *
 * ## Why this module exists
 *
 * The audit must be provably read-only (parent AC4) and a `--now` replay must
 * be byte-stable (parent AC3). Both are properties of the whole command, but
 * they are checked with two small, general helpers so the implementation
 * slices cannot assert them differently per module:
 *
 * 1. **Read-only snapshot/diff** — capture the two things the audit must never
 *    change (the item/flag payload and the raw bytes of
 *    `<root>/.worklog/downtime-dispatches.log`) and report whether two captures
 *    are byte-identical.
 * 2. **Replay stability** — two serialisations produced at the SAME frozen
 *    instant are byte-identical; two produced at DIFFERENT instants differ only
 *    in their age fields. The helper is deliberately generic (it takes the age
 *    field names as an argument) so it is not tied to the not-yet-written
 *    provenance modules (child AC4).
 *
 * ## Pure, not a reader
 *
 * This module performs no I/O of its own: the caller reads the payload and the
 * log bytes and hands them in. That keeps the harness usable from a unit test
 * with in-memory data and keeps the read-only guarantee a property of the
 * caller's seam, not of this helper. No `wl`, no `node:fs`, no spawn.
 */

/** The state the audit must leave untouched. */
export interface ReadOnlyStateSnapshot {
  /** The item/flag payload as read (any JSON-serialisable value). */
  items: unknown;
  /** The raw bytes of `<root>/.worklog/downtime-dispatches.log`. */
  dispatchLog: string;
}

/** A captured snapshot plus its deterministic serialisation. */
export interface ReadOnlyStateCapture {
  snapshot: ReadOnlyStateSnapshot;
  /** Deterministic (key-sorted) serialisation of the whole capture. */
  serialised: string;
}

/** Whether two captures are byte-identical, per component and overall. */
export interface ReadOnlyStateComparison {
  identical: boolean;
  itemsIdentical: boolean;
  dispatchLogIdentical: boolean;
}

/** How two replay serialisations relate. */
export interface ReplayComparison {
  /** True when the two serialisations are byte-identical. */
  byteIdentical: boolean;
  /** The subset of `ageFields` whose values differ between the two sides. */
  differingAgeFields: string[];
  /**
   * True when masking `ageFields` makes the two serialisations byte-identical,
   * i.e. the only possible differences are in the age fields themselves.
   */
  onlyAgeFieldsDiffer: boolean;
}

/** Canonicalise a JSON value: object keys sorted, `undefined` object keys dropped. */
function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : canonicalise(entry)));
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) continue;
      result[key] = canonicalise(entry);
    }
    return result;
  }
  return value;
}

/**
 * Deterministic JSON: keys sorted recursively so equal data serialises to equal
 * bytes regardless of insertion order. Two runs of the same window are then
 * diffable, which is what "byte-stable output" means (parent AC3).
 */
export function stableSerialise(value: unknown): string {
  return JSON.stringify(canonicalise(value));
}

/**
 * Capture the read-only state. The caller supplies the payload and log bytes it
 * read; the harness only serialises them deterministically.
 */
export function captureReadOnlyState(snapshot: ReadOnlyStateSnapshot): ReadOnlyStateCapture {
  return { snapshot, serialised: stableSerialise(snapshot) };
}

/**
 * Compare two captures. A read-only audit run must produce `identical: true`
 * between the before and after captures (parent AC4).
 */
export function compareReadOnlyState(
  before: ReadOnlyStateCapture,
  after: ReadOnlyStateCapture,
): ReadOnlyStateComparison {
  const itemsIdentical =
    stableSerialise(before.snapshot.items) === stableSerialise(after.snapshot.items);
  const dispatchLogIdentical = before.snapshot.dispatchLog === after.snapshot.dispatchLog;
  return {
    identical: before.serialised === after.serialised,
    itemsIdentical,
    dispatchLogIdentical,
  };
}

/**
 * Recursively replace every value held under one of `fieldNames` with a fixed
 * marker, so a comparison can ignore fields that are expected to vary (the age
 * fields across two frozen instants). Arrays are traversed; object keys are
 * preserved.
 */
export function maskFields(
  value: unknown,
  fieldNames: ReadonlyArray<string>,
  marker: unknown = '<masked>',
): unknown {
  const names = new Set(fieldNames);
  const walk = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map((item) => walk(item));
    if (entry !== null && typeof entry === 'object') {
      const source = entry as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(source)) {
        const child = source[key];
        if (child === undefined) continue;
        result[key] = names.has(key) ? marker : walk(child);
      }
      return result;
    }
    return entry;
  };
  return walk(value);
}

/** Collect every value stored under `fieldName`, depth-first (stable order). */
function collectFieldValues(value: unknown, fieldName: string): unknown[] {
  const collected: unknown[] = [];
  const walk = (entry: unknown): void => {
    if (Array.isArray(entry)) {
      for (const item of entry) walk(item);
      return;
    }
    if (entry !== null && typeof entry === 'object') {
      const source = entry as Record<string, unknown>;
      for (const key of Object.keys(source)) {
        if (key === fieldName) collected.push(source[key]);
        walk(source[key]);
      }
    }
  };
  walk(value);
  return collected;
}

/**
 * Compare two serialisations produced at DIFFERENT frozen instants. A
 * provenance replay at the same `--now` must be byte-identical; a replay at a
 * later `--now` may change only its age fields. Everything else must stay
 * byte-identical after the age fields are masked (child AC4).
 */
export function compareReplay(
  a: unknown,
  b: unknown,
  ageFields: ReadonlyArray<string>,
): ReplayComparison {
  const byteIdentical = stableSerialise(a) === stableSerialise(b);
  const onlyAgeFieldsDiffer =
    stableSerialise(maskFields(a, ageFields)) === stableSerialise(maskFields(b, ageFields));
  const differingAgeFields = ageFields.filter((field) => {
    const left = stableSerialise(collectFieldValues(a, field));
    const right = stableSerialise(collectFieldValues(b, field));
    return left !== right;
  });
  return { byteIdentical, differingAgeFields, onlyAgeFieldsDiffer };
}

/**
 * True when two serialisations produced at the SAME frozen instant are
 * byte-identical. Convenience wrapper over {@link stableSerialise} so a replay
 * test reads as intent, not as a `JSON.stringify` comparison.
 */
export function sameInstantSerialisations(a: unknown, b: unknown): boolean {
  return stableSerialise(a) === stableSerialise(b);
}

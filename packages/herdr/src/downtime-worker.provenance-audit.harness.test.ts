/**
 * packages/herdr/src/downtime-worker.provenance-audit.harness.test.ts — unit
 * tests for the read-only snapshot/diff and replay-stability helpers
 * (WL-0MWU74TXN000L77Z, child 1 of WL-0MWTWQSN8005FK5P).
 *
 * The harness is generic on purpose (child AC4): it is proved here against
 * synthetic data, not against the not-yet-written provenance modules, so the
 * implementation slices reuse exactly the helper behaviour pinned below.
 */

import { describe, expect, it } from 'vitest';
import {
  captureReadOnlyState,
  compareReadOnlyState,
  compareReplay,
  maskFields,
  sameInstantSerialisations,
  stableSerialise,
} from './downtime-worker.provenance-audit.harness.js';

describe('stableSerialise', () => {
  it('is byte-identical regardless of object key insertion order', () => {
    expect(stableSerialise({ b: 2, a: 1 })).toBe(stableSerialise({ a: 1, b: 2 }));
  });

  it('sorts keys recursively and preserves array order', () => {
    const value = { z: [{ y: 1, x: 2 }], a: { d: 3, c: 4 } };
    expect(stableSerialise(value)).toBe('{"a":{"c":4,"d":3},"z":[{"x":2,"y":1}]}');
  });

  it('drops undefined object keys but keeps nested arrays intact', () => {
    expect(stableSerialise({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(stableSerialise([1, undefined, 3])).toBe('[1,null,3]');
  });
});

describe('captureReadOnlyState / compareReadOnlyState', () => {
  const before = captureReadOnlyState({
    items: [{ id: 'WL-A', needsProducerReview: true }],
    dispatchLog: '{"itemId":"WL-A"}\n',
  });

  it('reports two captures of identical state as byte-identical', () => {
    const after = captureReadOnlyState({
      items: [{ needsProducerReview: true, id: 'WL-A' }],
      dispatchLog: '{"itemId":"WL-A"}\n',
    });
    expect(compareReadOnlyState(before, after)).toEqual({
      identical: true,
      itemsIdentical: true,
      dispatchLogIdentical: true,
    });
  });

  it('detects a changed item/flag payload', () => {
    const after = captureReadOnlyState({
      items: [{ id: 'WL-A', needsProducerReview: false }],
      dispatchLog: '{"itemId":"WL-A"}\n',
    });
    expect(compareReadOnlyState(before, after)).toEqual({
      identical: false,
      itemsIdentical: false,
      dispatchLogIdentical: true,
    });
  });

  it('detects a changed dispatch-log byte (even a single byte)', () => {
    const after = captureReadOnlyState({
      items: [{ id: 'WL-A', needsProducerReview: true }],
      dispatchLog: '{"itemId":"WL-A"}\n ',
    });
    expect(compareReadOnlyState(before, after)).toEqual({
      identical: false,
      itemsIdentical: true,
      dispatchLogIdentical: false,
    });
  });
});

describe('maskFields', () => {
  it('replaces named fields at any depth while keeping the structure', () => {
    const masked = maskFields(
      { rows: [{ id: 'WL-A', flagAgeMs: 123, nested: { flagAgeMs: 456 } }], flagAgeMs: 1 },
      ['flagAgeMs'],
    );
    expect(masked).toEqual({
      rows: [{ id: 'WL-A', flagAgeMs: '<masked>', nested: { flagAgeMs: '<masked>' } }],
      flagAgeMs: '<masked>',
    });
  });

  it('leaves unmasked data byte-identical', () => {
    const value = { id: 'WL-A', source: 'question-loop' };
    expect(stableSerialise(maskFields(value, ['flagAgeMs']))).toBe(stableSerialise(value));
  });
});

describe('compareReplay', () => {
  const at = (flagAgeMs: number, id = 'WL-A') => ({
    now: '2026-11-23T12:00:00.000Z',
    rows: [{ id, source: 'question-loop', flagAgeMs, group: 'can-clear-now' }],
  });

  it('treats two serialisations at the same frozen instant as byte-identical', () => {
    expect(compareReplay(at(1000), at(1000), ['flagAgeMs'])).toEqual({
      byteIdentical: true,
      differingAgeFields: [],
      onlyAgeFieldsDiffer: true,
    });
  });

  it('treats a later instant as changing ONLY the age field', () => {
    const comparison = compareReplay(at(1000), at(4000), ['flagAgeMs']);
    expect(comparison.byteIdentical).toBe(false);
    expect(comparison.differingAgeFields).toEqual(['flagAgeMs']);
    expect(comparison.onlyAgeFieldsDiffer).toBe(true);
  });

  it('flags a non-age difference as NOT only-age-fields-differing', () => {
    const comparison = compareReplay(at(1000), at(1000, 'WL-B'), ['flagAgeMs']);
    expect(comparison.byteIdentical).toBe(false);
    expect(comparison.onlyAgeFieldsDiffer).toBe(false);
  });

  it('names every differing age field, not just the first', () => {
    const a = { rows: [{ id: 'WL-A', flagAgeMs: 1, age: 2 }] };
    const b = { rows: [{ id: 'WL-A', flagAgeMs: 3, age: 4 }] };
    expect(compareReplay(a, b, ['flagAgeMs', 'age']).differingAgeFields).toEqual([
      'flagAgeMs',
      'age',
    ]);
  });
});

describe('sameInstantSerialisations', () => {
  it('is true for equal data and false for a difference', () => {
    expect(sameInstantSerialisations({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(sameInstantSerialisations({ a: 1 }, { a: 2 })).toBe(false);
  });
});

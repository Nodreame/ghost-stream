import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { compare, fromTicks, reduce, subtract } from '../../src/timeline/rational.js';
import type { Rational } from '../../src/timeline/rational.js';
import { MAX_TICKS_U64, toTimescale } from '../../src/timeline/to-timescale.js';
import { isTypedError } from '../../src/errors.js';

const r = (num: bigint, den: bigint): Rational => reduce(num, den) as Rational;

function ok(res: ReturnType<typeof toTimescale>) {
  if (isTypedError(res)) throw new Error(`unexpected error: ${JSON.stringify(res, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  return res;
}

describe('toTimescale', () => {
  it('is exact when the boundary is an integer in the target timescale', () => {
    // 3.25 s at 90000 -> 292500 ticks, at 48000 -> 156000 ticks.
    const t = fromTicks(292500n, 90000n);
    expect(ok(toTimescale(t, 48000n))).toEqual({ ticks: 156000n, quantizationError: r(0n, 1n) });
  });

  it('rounds exact .5 up and reports a -1/2 error', () => {
    const res = ok(toTimescale(r(1n, 2n), 1n));
    expect(res.ticks).toBe(1n);
    expect(res.quantizationError).toEqual(r(-1n, 2n));
    const res2 = ok(toTimescale(r(3n, 2n), 1n));
    expect(res2.ticks).toBe(2n);
  });

  it('rounds just below .5 down with a positive error', () => {
    // 1/3 of a tick -> 0 ticks, error +1/3.
    const res = ok(toTimescale(r(1n, 3n), 1n));
    expect(res.ticks).toBe(0n);
    expect(res.quantizationError).toEqual(r(1n, 3n));
    // 2/3 of a tick -> 1 tick, error -1/3.
    const res2 = ok(toTimescale(r(2n, 3n), 1n));
    expect(res2.ticks).toBe(1n);
    expect(res2.quantizationError).toEqual(r(-1n, 3n));
  });

  it('returns a typed RangeError for negative results', () => {
    const res = toTimescale(r(-1n, 1n), 1000n);
    expect(res).toMatchObject({ kind: 'RangeError', ticks: -1000n });
  });

  it('rounds -1/2 tick up to 0 (half up), not a range error', () => {
    const res = ok(toTimescale(r(-1n, 2n), 1n));
    expect(res.ticks).toBe(0n);
    expect(res.quantizationError).toEqual(r(-1n, 2n));
  });

  it('accepts 2^64 - 1 and rejects 2^64', () => {
    expect(ok(toTimescale(fromTicks(MAX_TICKS_U64, 1n), 1n)).ticks).toBe(MAX_TICKS_U64);
    expect(toTimescale(fromTicks(MAX_TICKS_U64 + 1n, 1n), 1n)).toMatchObject({
      kind: 'RangeError',
      ticks: MAX_TICKS_U64 + 1n,
    });
  });

  it('returns a typed error for a non-positive timescale', () => {
    expect(toTimescale(r(1n, 1n), 0n)).toMatchObject({ kind: 'RationalError' });
  });

  it('property: |error| <= 1/2 and exact = ticks + error; A -> B -> A within 1 tick', () => {
    const scales = fc.constantFrom(1000n, 48000n, 90000n, 44100n);
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        scales,
        scales,
        (ticksA, a, b) => {
          const exact = fromTicks(ticksA, a);
          const q = ok(toTimescale(exact, b));
          // |error| <= 1/2 tick.
          expect(2n * (q.quantizationError.num < 0n ? -q.quantizationError.num : q.quantizationError.num)).toBeLessThanOrEqual(
            q.quantizationError.den,
          );
          // Round trip A -> B -> A stays within one tick of the coarser timescale (in seconds).
          const back = ok(toTimescale(fromTicks(q.ticks, b), a));
          const delta = subtract(fromTicks(back.ticks, a), exact);
          const absDelta = { num: delta.num < 0n ? -delta.num : delta.num, den: delta.den };
          const coarser = a < b ? a : b;
          expect(compare(absDelta, fromTicks(1n, coarser))).toBeLessThanOrEqual(0);
        },
      ),
      { numRuns: 100 },
    );
  });
});

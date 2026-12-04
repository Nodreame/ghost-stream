import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  ZERO,
  add,
  compare,
  cumulativeBoundaries,
  fromTicks,
  parseDecimal,
  reduce,
  scale,
  subtract,
  tickTimeToRational,
  tryFromTicks,
  type Rational,
} from '../../src/timeline/rational.js';

const r = (num: bigint, den: bigint): Rational => ({ num, den });

describe('Rational operations (task 4.1)', () => {
  it('add/subtract/scale produce lowest-terms results with den > 0', () => {
    expect(add(r(1n, 3n), r(1n, 6n))).toEqual(r(1n, 2n));
    expect(subtract(r(1n, 3n), r(1n, 2n))).toEqual(r(-1n, 6n));
    expect(scale(r(-3n, 4n), -8n)).toEqual(r(6n, 1n));
    expect(subtract(r(1n, 2n), r(1n, 2n))).toEqual(ZERO);
  });

  it('compare is exact', () => {
    expect(compare(r(1n, 3n), r(2n, 6n))).toBe(0);
    expect(compare(r(-1n, 2n), r(1n, 3n))).toBe(-1);
    expect(compare(r(10n ** 30n + 1n, 10n ** 30n), r(1n, 1n))).toBe(1);
  });

  it('fromTicks keeps exact ticks/timescale, including 64-bit values', () => {
    expect(fromTicks(112500n, 90000n)).toEqual(r(5n, 4n));
    const big = 2n ** 64n - 1n;
    expect(fromTicks(big, 90000n).num * 90000n).toBe(big * fromTicks(big, 90000n).den);
    expect(tickTimeToRational({ ticks: 3n, timescale: 48000n })).toEqual(r(1n, 16000n));
    expect(tryFromTicks(1n, 0n)).toMatchObject({ kind: 'RationalError' });
    expect(() => fromTicks(1n, -1n)).toThrow(RangeError);
  });

  it('parseDecimal is exact and rejects malformed input', () => {
    expect(parseDecimal('2.000000')).toEqual(r(2n, 1n));
    expect(parseDecimal('3.25')).toEqual(r(13n, 4n));
    expect(parseDecimal('-0.5')).toEqual(r(-1n, 2n));
    expect(parseDecimal('.5')).toEqual(r(1n, 2n));
    expect(parseDecimal('0.1')).toEqual(r(1n, 10n));
    for (const bad of ['', '.', '-', 'abc', '1e3', '1.2.3', ' 1']) {
      expect(parseDecimal(bad)).toMatchObject({ kind: 'RationalError' });
    }
  });

  it('cumulativeBoundaries sums exact durations from an exact origin', () => {
    const third = r(1n, 3n);
    const b = cumulativeBoundaries(r(1n, 7n), [third, third, third]);
    expect(b).toHaveLength(4);
    expect(b[3]).toEqual(r(8n, 7n));
  });

  it('property: operations match cross-multiplied reference and stay reduced', () => {
    const rat = fc
      .tuple(fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }), fc.bigInt({ min: 1n, max: 10n ** 12n }))
      .map(([n, d]) => reduce(n, d) as Rational);
    fc.assert(
      fc.property(rat, rat, (a, b) => {
        const s = add(a, b);
        expect(s.den > 0n).toBe(true);
        expect(subtract(s, b)).toEqual(a);
        expect(compare(a, b)).toBe(-compare(b, a) || 0);
        expect(scale(a, 3n)).toEqual(add(a, add(a, a)));
      }),
      { numRuns: 100 },
    );
  });
});

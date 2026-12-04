/**
 * Feature: ghost-stream, Property 1
 *
 * P1: Rational boundary preservation and bounded, non-accumulating rounding.
 *
 * Validates: Requirements 24.1-24.6, 1.3, 1.4, 2.4, 4.1, 4.2, 4.3, 4.4, 4.6, 4.7
 *
 * Reporting (Requirement 24.6): every property runs through `fc.assert`, which on failure throws an
 * error whose message contains the `fast-check` seed and the shrunk counterexample. The last test in
 * this file pins that behaviour.
 *
 * ## Round trip A -> B -> A (Requirement 24.5)
 *
 * The requirement text says the return value is "within 1 tick of the original". The original is a
 * value in timescale A, so the property below is asserted in ticks of A. That bound is only
 * satisfiable for some timescale pairs. Rounding at B costs up to 1/2 B-tick = A/(2B) A-ticks and the
 * return rounding adds up to 1/2 A-tick, so the exact worst case is `A/(2B) + 1/2` A-ticks:
 *
 * - `B >= A`: always within 1 A-tick (for integer-tick originals the round trip is exact).
 * - `B < A`: can exceed 1 A-tick. E.g. 90000 -> 1000 -> 90000 can be off by 45 A-ticks, which is
 *   exactly 1/2 tick of the 1000 Hz timescale. Information is lost at the coarser timescale; no
 *   conversion algorithm can recover it.
 *
 * So the test asserts, for every generated pair, (a) the tight bound `A/(2B) + 1/2` A-ticks, (b)
 * "within 1 tick of the original (A)" whenever the bound permits it, and (c) within 1 tick of the
 * coarser timescale for all pairs. The pairs for which (b) is mathematically impossible are pinned by
 * an explicit example test instead of being dropped silently.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  ZERO,
  compare,
  cumulativeBoundaries,
  fromTicks,
  gcd,
  subtract,
  toTimescale,
} from '../../src/timeline/index.js';
import type { QuantizedTicks, Rational } from '../../src/timeline/index.js';
import { isTypedError } from '../../src/errors.js';
import { isParseError, parseMediaSegment, serializeMediaSegment, extractMdatPayloads } from '../../src/isobmff/index.js';
import type { ParsedSegment } from '../../src/isobmff/index.js';

const NUM_RUNS = 100;
const MAX_U64 = (1n << 64n) - 1n;

// ---------------------------------------------------------------------------------------------
// Generators and helpers
// ---------------------------------------------------------------------------------------------

/** The four timescales the requirement names. */
const namedScale = fc.constantFrom(1000n, 48000n, 90000n, 44100n);
/** Named timescales most of the time, an arbitrary positive timescale otherwise. */
const anyScale = fc.oneof(
  { weight: 4, arbitrary: namedScale },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 192000 }).map(BigInt) },
);

/** Frame/segment-like denominators that do not divide the named timescales evenly. */
const durationScale = fc.constantFrom(1000n, 48000n, 90000n, 44100n, 30000n, 24000n, 25n, 600n);

const abs = (r: Rational): Rational => ({ num: r.num < 0n ? -r.num : r.num, den: r.den });
const tick = (n: bigint, timescale: bigint): Rational => fromTicks(n, timescale);

function ok(res: QuantizedTicks | { kind: string }): QuantizedTicks {
  if (isTypedError(res)) throw new Error(`unexpected typed error: ${JSON.stringify(res, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  return res as QuantizedTicks;
}

/** `floor(exact + 1/2)` computed independently of the implementation. */
function expectedHalfUp(boundary: Rational, timescale: bigint): bigint {
  const num = 2n * boundary.num * timescale + boundary.den;
  const den = 2n * boundary.den;
  const q = num / den;
  return num % den < 0n ? q - 1n : q;
}

/** A list of exact positive durations (seconds). */
const durationList = (maxLength: number, minLength = 0) =>
  fc.array(
    fc.tuple(fc.bigInt({ min: 1n, max: 500_000n }), durationScale).map(([n, d]) => tick(n, d)),
    { minLength, maxLength, size: 'max' },
  );

// ---------------------------------------------------------------------------------------------
// Requirements 24.2: exact preservation
// ---------------------------------------------------------------------------------------------

describe('Feature: ghost-stream, Property 1 - rational boundary preservation', () => {
  it('preserves a boundary exactly whenever it is an integer in the target timescale (24.2)', () => {
    // Durations are whole A-ticks. Half of the generated lists are multiples of the smallest
    // A-tick count that is a whole B-tick count, so exact boundaries are common and not filtered for.
    const arb = fc
      .tuple(namedScale, namedScale)
      .chain(([a, b]) => {
        const unit = a / gcd(a, b);
        const anyTicks = fc.bigInt({ min: 1n, max: 2_000_000n });
        const alignedTicks = fc.bigInt({ min: 1n, max: 200_000n }).map((k) => k * unit);
        return fc.tuple(
          fc.constant(a),
          fc.constant(b),
          fc.array(fc.oneof(anyTicks, alignedTicks), { minLength: 1, maxLength: 300, size: 'max' }),
          fc.bigInt({ min: 0n, max: 10n ** 12n }),
        );
      });

    let exactCases = 0;
    fc.assert(
      fc.property(arb, ([a, b, durationTicks, originTicks]) => {
        const origin = tick(originTicks, a);
        const boundaries = cumulativeBoundaries(origin, durationTicks.map((d) => tick(d, a)));
        for (const x of boundaries) {
          const q = ok(toTimescale(x, b));
          const scaledNum = x.num * b;
          if (scaledNum % x.den === 0n) {
            exactCases++;
            expect(q.ticks).toBe(scaledNum / x.den);
            expect(q.quantizationError).toEqual({ num: 0n, den: 1n });
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
    // Guard against a vacuous property: the generator must actually produce exact boundaries.
    expect(exactCases).toBeGreaterThan(0);
  });

  it('is the identity for the same timescale and for exact multiples (24.2, 4.3)', () => {
    fc.assert(
      fc.property(namedScale, fc.bigInt({ min: 0n, max: MAX_U64 }), (a, n) => {
        const q = ok(toTimescale(tick(n, a), a));
        expect(q.ticks).toBe(n);
        expect(q.quantizationError).toEqual({ num: 0n, den: 1n });
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Requirement 24.3: bounded, non-accumulating rounding
// ---------------------------------------------------------------------------------------------

describe('Feature: ghost-stream, Property 1 - bounded, non-accumulating rounding', () => {
  const check = (durations: Rational[], b: bigint) => {
    const boundaries = cumulativeBoundaries(ZERO, durations);
    expect(boundaries).toHaveLength(durations.length + 1);
    boundaries.forEach((x, i) => {
      const q = ok(toTimescale(x, b));
      // |Quantization_Error| <= 1/2 tick at EVERY index, regardless of i (24.3, 4.4).
      expect(compare(abs(q.quantizationError), { num: 1n, den: 2n }), `index ${i}`).toBeLessThanOrEqual(0);
      // The rounding is half-up of the exact boundary, never of a running quantized sum (4.3, 4.6).
      expect(q.ticks, `index ${i}`).toBe(expectedHalfUp(x, b));
      // exact = ticks + error, in ticks of B.
      expect(compare(subtract({ num: x.num * b, den: x.den }, tick(q.ticks, 1n)), q.quantizationError)).toBe(0);
    });
  };

  it('keeps |Quantization_Error| <= 0.5 tick at every index for sequences up to length 1000 (24.3)', () => {
    fc.assert(
      fc.property(durationList(1000), anyScale, (durations, b) => {
        check(durations, b);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('holds for sequences of exactly 1000 durations at each named timescale (24.3)', () => {
    fc.assert(
      fc.property(durationList(1000, 1000), namedScale, (durations, b) => {
        expect(durations).toHaveLength(1000);
        check(durations, b);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('keeps the error of a boundary independent of how many boundaries precede it (24.3, 4.6)', () => {
    fc.assert(
      fc.property(durationList(1000, 1), anyScale, fc.nat(), (durations, b, cut) => {
        const k = cut % durations.length;
        const full = cumulativeBoundaries(ZERO, durations);
        const prefix = cumulativeBoundaries(ZERO, durations.slice(0, k));
        // Same exact boundary, same quantized result: position in the sequence does not matter.
        expect(full[k]).toEqual(prefix[k]);
        expect(ok(toTimescale(full[k]!, b))).toEqual(ok(toTimescale(prefix[k]!, b)));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Requirement 24.4: 64-bit tfdt write -> parse
// ---------------------------------------------------------------------------------------------

/** Concatenate byte arrays. */
function cat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0);
  return b;
}

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = cat(...payload);
  return cat(u32(8 + body.length), new TextEncoder().encode(type), body);
}

/**
 * Hand-built single-track fragment: `moof(mfhd, traf(tfhd, tfdt, trun)) mdat`, one 4-byte sample of
 * duration 1000, `tfdt` of the given version holding `value`. A v0 `tfdt` can only hold 32 bits.
 */
function buildFragment(version: 0 | 1, value: bigint): Uint8Array {
  const mfhd = box('mfhd', u32(0), u32(1));
  const tfhd = box('tfhd', u32(0x020018), u32(1), u32(1000), u32(4)); // default-base-is-moof | default duration | default size
  const tfdtValue = new Uint8Array(version === 1 ? 8 : 4);
  const dv = new DataView(tfdtValue.buffer);
  if (version === 1) dv.setBigUint64(0, value);
  else dv.setUint32(0, Number(value));
  const tfdt = box('tfdt', u32(version << 24), tfdtValue);
  const runBody = (dataOffset: number) => box('trun', u32(0x000001), u32(1), u32(dataOffset));
  const buildMoof = (dataOffset: number) => box('moof', mfhd, box('traf', tfhd, tfdt, runBody(dataOffset)));
  const moofSize = buildMoof(0).length;
  return cat(buildMoof(moofSize + 8), box('mdat', new Uint8Array([1, 2, 3, 4])));
}

function parseOk(bytes: Uint8Array): ParsedSegment {
  const parsed = parseMediaSegment(bytes);
  if (isParseError(parsed)) throw new Error(`parse failed: ${JSON.stringify(parsed)}`);
  return parsed;
}

/** Edge values plus uniformly generated values over the full unsigned 64-bit range. */
const tfdtValue = fc.oneof(
  { weight: 3, arbitrary: fc.bigInt({ min: 0n, max: MAX_U64 }) },
  {
    weight: 1,
    arbitrary: fc.constantFrom(0n, 1n, 0xffffffffn, 0x100000000n, (1n << 53n) - 1n, 1n << 53n, (1n << 63n) - 1n, 1n << 63n, MAX_U64 - 1n, MAX_U64),
  },
);

describe('Feature: ghost-stream, Property 1 - tfdt v1 round trip', () => {
  it('parses a hand-built version 1 tfdt to the identical BigInt over [0, 2^64 - 1] (24.4, 1.3, 1.4)', () => {
    fc.assert(
      fc.property(tfdtValue, (value) => {
        const tfdt = parseOk(buildFragment(1, value)).moofs[0]!.trafs[0]!.tfdt;
        expect(tfdt.version).toBe(1);
        expect(tfdt.baseMediaDecodeTime).toBe(value);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('writes with the serializer then parses back the identical BigInt, from a v1 or v0 starting point (24.4, 2.4)', () => {
    fc.assert(
      fc.property(tfdtValue, fc.constantFrom<0 | 1>(0, 1), (value, startVersion) => {
        const source = buildFragment(startVersion, 0n);
        const parsed = parseOk(source);
        parsed.moofs[0]!.trafs[0]!.tfdt.baseMediaDecodeTime = value;

        const written = serializeMediaSegment(parsed, extractMdatPayloads(parsed, source));
        const reparsed = parseOk(written);
        const tfdt = reparsed.moofs[0]!.trafs[0]!.tfdt;

        expect(tfdt.baseMediaDecodeTime).toBe(value);
        // Values above 2^32 - 1 can only be stored as version 1 (Requirement 2.4).
        if (value > 0xffffffffn) expect(tfdt.version).toBe(1);
        // The first sample's decode time follows the stored value (Requirement 1.3).
        expect(reparsed.moofs[0]!.trafs[0]!.truns[0]!.samples[0]!.decodeTime).toBe(value);
        // A second write/parse cycle is stable.
        const again = parseOk(serializeMediaSegment(reparsed, extractMdatPayloads(reparsed, written)));
        expect(again.moofs[0]!.trafs[0]!.tfdt.baseMediaDecodeTime).toBe(value);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects values outside [0, 2^64 - 1] instead of wrapping (4.7)', () => {
    const source = buildFragment(1, 0n);
    for (const bad of [-1n, MAX_U64 + 1n]) {
      const parsed = parseOk(source);
      parsed.moofs[0]!.trafs[0]!.tfdt.baseMediaDecodeTime = bad;
      expect(() => serializeMediaSegment(parsed, extractMdatPayloads(parsed, source))).toThrow(RangeError);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Requirement 24.5: A -> B -> A
// ---------------------------------------------------------------------------------------------

describe('Feature: ghost-stream, Property 1 - A -> B -> A round trip', () => {
  /** Convert exact seconds to A ticks via B ticks and return the exact distance from `exact` in A ticks. */
  const roundTripDistanceInATicks = (exact: Rational, a: bigint, b: bigint) => {
    const viaB = ok(toTimescale(exact, b));
    const back = ok(toTimescale(tick(viaB.ticks, b), a));
    const original = { num: exact.num * a, den: exact.den }; // exact value in A ticks
    return { distance: abs(subtract(tick(back.ticks, 1n), original)), backTicks: back.ticks };
  };

  /** Tight worst case in A ticks: A/(2B) + 1/2 = (A + B) / (2B). */
  const tightBound = (a: bigint, b: bigint): Rational => ({ num: a + b, den: 2n * b });
  const oneTick: Rational = { num: 1n, den: 1n };

  it('returns a value within 1 tick of the original, in the original timescale A, where that is attainable (24.5)', () => {
    // Rational originals: arbitrary exact seconds, not necessarily on an A-tick or B-tick.
    const rationalOriginal = fc
      .tuple(fc.bigInt({ min: 0n, max: 10n ** 12n }), fc.bigInt({ min: 1n, max: 10n ** 6n }))
      .map(([n, d]) => tick(n, d));

    fc.assert(
      fc.property(rationalOriginal, anyScale, anyScale, (exact, a, b) => {
        const { distance } = roundTripDistanceInATicks(exact, a, b);
        // (a) Tight worst case for every pair.
        expect(compare(distance, tightBound(a, b))).toBeLessThanOrEqual(0);
        // (b) Requirement 24.5 as written: within 1 tick of the original (timescale A) whenever B >= A.
        if (b >= a) expect(compare(distance, oneTick)).toBeLessThanOrEqual(0);
        // (c) For every pair, within 1 tick of the coarser timescale, measured in seconds.
        const coarser = a < b ? a : b;
        expect(compare({ num: distance.num, den: distance.den * a }, tick(1n, coarser))).toBeLessThanOrEqual(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('returns a tick count within 1 tick of the original for integer-tick originals at the named timescales (24.5)', () => {
    // Integer originals: the round trip distance is an integer, so the bound sharpens to
    // floor(A/(2B) + 1/2). That is <= 1 for every named pair except those whose target is 1000 Hz
    // from a much finer source (see the example test below).
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: MAX_U64 / 100_000n }), namedScale, namedScale, (ticksA, a, b) => {
        const { distance, backTicks } = roundTripDistanceInATicks(tick(ticksA, a), a, b);
        expect(distance.den).toBe(1n);
        const sharpened = (a + b) / (2n * b); // floor((A + B) / (2B)) = floor(A/(2B) + 1/2)
        expect(distance.num).toBeLessThanOrEqual(sharpened);
        if (a < 3n * b) {
          // Every named pair without a >= 3x downsample.
          expect(distance.num).toBeLessThanOrEqual(1n);
        }
        if (b >= a) expect(backTicks).toBe(ticksA);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('documents that "within 1 tick of the original (A)" is unattainable when B is much coarser than A (24.5)', () => {
    // 90000 Hz -> 1000 Hz -> 90000 Hz: one 1000 Hz tick is 90 ticks of 90000 Hz.
    const exact = tick(45n, 90000n); // 0.0005 s, exactly half a 1000 Hz tick
    const { distance } = roundTripDistanceInATicks(exact, 90000n, 1000n);
    expect(distance.num / distance.den).toBeGreaterThan(1n);
    // The worst case is exactly half a coarse tick: 45 A ticks.
    const worst = roundTripDistanceInATicks(tick(44n, 90000n), 90000n, 1000n).distance;
    expect(worst).toEqual({ num: 44n, den: 1n });
    expect(compare(distance, tightBound(90000n, 1000n))).toBeLessThanOrEqual(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Requirement 24.6: failure reporting
// ---------------------------------------------------------------------------------------------

describe('Feature: ghost-stream, Property 1 - failure reporting', () => {
  it('reports the fast-check seed and the shrunk counterexample when a property fails (24.6)', () => {
    let message = '';
    try {
      fc.assert(
        fc.property(fc.bigInt({ min: 0n, max: MAX_U64 }), (n) => n < 5n),
        { numRuns: NUM_RUNS, seed: 424242 },
      );
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('seed: 424242');
    expect(message).toMatch(/Counterexample: \[5n\]/);
  });
});

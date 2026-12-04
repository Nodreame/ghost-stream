import { describe, expect, it } from 'vitest';
import { isTypedError } from '../../src/errors.js';
import {
  MAX_TICKS_U64,
  computeCommonOriginAndBaseShift,
  fromBigInt,
  fromTicks,
  reduce,
  scale,
  subtract,
} from '../../src/timeline/index.js';
import type { BaseShiftResult, Rational } from '../../src/timeline/index.js';

const VIDEO = 90000n;
const AUDIO = 48000n;
const r = (num: bigint, den: bigint): Rational => reduce(num, den) as Rational;

function ok(res: ReturnType<typeof computeCommonOriginAndBaseShift>): BaseShiftResult {
  if (isTypedError(res)) throw new Error(`unexpected error: ${JSON.stringify(res, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  return res;
}

describe('computeCommonOriginAndBaseShift', () => {
  it('returns baseShift 0 when no output tick is negative', () => {
    const res = ok(
      computeCommonOriginAndBaseShift({
        tracks: [
          { trackId: 1, timescale: VIDEO, unshiftedTicks: [90000n, 270000n] },
          { trackId: 2, timescale: AUDIO, unshiftedTicks: [48000n, 144000n] },
        ],
      }),
    );
    expect(res.commonOrigin).toEqual(r(1n, 1n));
    expect(res.baseShiftSeconds).toEqual(r(0n, 1n));
    expect(res.perTrackTicks.get(1)).toBe(0n);
    expect(res.perTrackTicks.get(2)).toBe(0n);
    expect(res.outputTicks.get(1)).toEqual([0n, 180000n]);
    expect(res.outputTicks.get(2)).toEqual([0n, 96000n]);
  });

  it('uses one origin for all tracks and never zeroes a late-starting track on its own', () => {
    const res = ok(
      computeCommonOriginAndBaseShift({
        tracks: [
          { trackId: 1, timescale: VIDEO, unshiftedTicks: [0n, 180000n] },
          { trackId: 2, timescale: AUDIO, unshiftedTicks: [24000n, 120000n] }, // starts at 0.5 s
        ],
      }),
    );
    expect(res.commonOrigin).toEqual(r(0n, 1n));
    expect(res.outputTicks.get(2)?.[0]).toBe(24000n);
  });

  it('computes the worked baseShift for 90000/48000 with audio shifted negative', () => {
    // Video starts at 0 s; audio is 500 ticks (about 10.4 ms) early. g = gcd(90000, 48000) = 6000.
    // Audio needs ceil(500 * 6000 / 48000) = 63 units of 1/6000 s: 945 video ticks, 504 audio ticks.
    const res = ok(
      computeCommonOriginAndBaseShift({
        commonOrigin: r(0n, 1n),
        tracks: [
          { trackId: 1, timescale: VIDEO, unshiftedTicks: [0n, 180000n, 360000n] },
          { trackId: 2, timescale: AUDIO, unshiftedTicks: [-500n, 95500n, 191500n] },
        ],
      }),
    );
    expect(res.baseShiftSeconds).toEqual(r(63n, 6000n));
    expect(res.baseShiftSeconds).toEqual(r(21n, 2000n));
    expect(res.perTrackTicks.get(1)).toBe(945n);
    expect(res.perTrackTicks.get(2)).toBe(504n);
    expect(res.outputTicks.get(1)).toEqual([945n, 180945n, 360945n]);
    expect(res.outputTicks.get(2)).toEqual([4n, 96004n, 192004n]);
    // Smallest: one unit less would leave the audio start negative.
    expect(-500n + 62n * 8n).toBeLessThan(0n);
  });

  it('adds no quantization error and leaves AV_Delta exactly unchanged', () => {
    const origin = r(1n, 3n); // not an integer tick in either timescale, so quantization occurs
    const videoRaw = [0n, 180001n, 360002n];
    const audioRaw = [-700n, 95333n, 191777n];
    const res = ok(
      computeCommonOriginAndBaseShift({
        commonOrigin: origin,
        tracks: [
          { trackId: 1, timescale: VIDEO, unshiftedTicks: videoRaw },
          { trackId: 2, timescale: AUDIO, unshiftedTicks: audioRaw },
        ],
      }),
    );
    const vs = res.perTrackTicks.get(1) as bigint;
    const as = res.perTrackTicks.get(2) as bigint;
    expect(vs + as).toBeGreaterThan(0n); // a shift really happened
    const vOut = res.outputTicks.get(1) as bigint[];
    const aOut = res.outputTicks.get(2) as bigint[];
    const vErr = res.quantizationErrors.get(1) as Rational[];
    for (let i = 0; i < videoRaw.length; i++) {
      const exact = subtract(fromTicks(videoRaw[i] as bigint, VIDEO), origin);
      // exact ticks - recorded error = the pre-shift quantized tick; baseShift added nothing on top.
      const preShift = subtract(scale(exact, VIDEO), vErr[i] as Rational);
      expect(preShift).toEqual(fromBigInt((vOut[i] as bigint) - vs));
    }
    // AV_Delta (first audio minus first video) is identical with and without baseShift.
    const shifted = subtract(fromTicks(aOut[0] as bigint, AUDIO), fromTicks(vOut[0] as bigint, VIDEO));
    const unshifted = subtract(
      fromTicks((aOut[0] as bigint) - as, AUDIO),
      fromTicks((vOut[0] as bigint) - vs, VIDEO),
    );
    expect(shifted).toEqual(unshifted);
    for (let i = 1; i < aOut.length; i++) {
      const s = subtract(fromTicks(aOut[i] as bigint, AUDIO), fromTicks(vOut[i] as bigint, VIDEO));
      const u = subtract(
        fromTicks((aOut[i] as bigint) - as, AUDIO),
        fromTicks((vOut[i] as bigint) - vs, VIDEO),
      );
      expect(s).toEqual(u);
    }
  });

  it('returns a RangeError naming the track and tick value on overflow above 2^64 - 1', () => {
    const res = computeCommonOriginAndBaseShift({
      commonOrigin: r(0n, 1n),
      tracks: [
        { trackId: 1, timescale: VIDEO, unshiftedTicks: [0n] },
        { trackId: 7, timescale: AUDIO, unshiftedTicks: [MAX_TICKS_U64 + 1n] },
      ],
    });
    expect(res).toMatchObject({ kind: 'RangeError', trackId: 7, ticks: MAX_TICKS_U64 + 1n });
  });

  it('returns a RangeError when the required baseShift pushes another track above 2^64 - 1', () => {
    const res = computeCommonOriginAndBaseShift({
      commonOrigin: r(0n, 1n),
      tracks: [
        { trackId: 1, timescale: VIDEO, unshiftedTicks: [MAX_TICKS_U64] },
        { trackId: 2, timescale: AUDIO, unshiftedTicks: [-1n] },
      ],
    });
    // k = 1 unit (1/6000 s) = 15 video ticks.
    expect(res).toMatchObject({ kind: 'RangeError', trackId: 1, ticks: MAX_TICKS_U64 + 15n });
  });

  it('reports malformed input as a typed error instead of throwing', () => {
    expect(computeCommonOriginAndBaseShift({ tracks: [] })).toMatchObject({ kind: 'BaseShiftInputError' });
    expect(
      computeCommonOriginAndBaseShift({
        tracks: [{ trackId: 1, timescale: 0n, unshiftedTicks: [0n] }],
      }),
    ).toMatchObject({ kind: 'BaseShiftInputError' });
  });
});

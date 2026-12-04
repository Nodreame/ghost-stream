/**
 * Feature: ghost-stream, Property 6
 *
 * P6: A/V offset and drift invariance.
 *
 * Validates: Requirements 29.1, 29.2, 29.3, 29.4, 29.5, 29.6, 29.7, 29.8, 29.9, 1.9, 4.5, 4.8, 4.9, 4.10,
 * 7.4, 7.5, 10.1, 10.2, 10.3, 10.5, 10.7, 10.8, 10.9, 10.11
 *
 * Two layers are checked:
 *
 * 1. Pure arithmetic: `computeCommonOriginAndBaseShift` on generated tick arrays for several timescale
 *    pairs (always including 90000 / 48000), with signed rational shift `d`, offset and drift applied to
 *    one track or to all tracks. Skew is added in exact rational form (timescale `T * L`) so the single
 *    quantization still happens at the output boundary.
 * 2. End to end: `buildF3Recipe(offset, drift)` grafted onto `donor-av-beat`, read back from the serialized
 *    segment bytes and from `analyzeAvDelta`.
 *
 * AV_Delta of segment `k` is always computed from OUTPUT ticks plus the recorded quantization error
 * (`exact - quantized`, in output ticks), so it is exact. The oracle side (`expected...`) is computed from
 * the generated inputs alone, never from the code under test.
 *
 * Reporting (Requirement 29.9): every property runs through `fc.assert` with `verbose`, which on failure
 * throws an error whose message contains the `fast-check` seed and the shrunk counterexample. The last test
 * in this file pins that behaviour.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { loadDonorTemplate } from '../../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../../src/donor/index.js';
import { isTypedError } from '../../src/errors.js';
import { graftGhostStream } from '../../src/graft.js';
import type { GhostStreamOutput } from '../../src/graft.js';
import { isParseError, parseInitSegment, parseMediaSegment } from '../../src/isobmff/index.js';
import { analyzeAvDelta, buildF3Recipe } from '../../src/presets/f3.js';
import type { TimelineRecipe } from '../../src/recipe/index.js';
import { computeCommonOriginAndBaseShift } from '../../src/timeline/common-origin.js';
import type { BaseShiftResult, BaseShiftTrackInput } from '../../src/timeline/common-origin.js';
import {
  add,
  compare,
  equals,
  fromTicks,
  gcd,
  negate,
  reduceNonZero,
  scale,
  subtract,
} from '../../src/timeline/rational.js';
import type { Rational } from '../../src/timeline/rational.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';

const NUM_RUNS = 100;
const MAX_U64 = (1n << 64n) - 1n;
const ZERO: Rational = { num: 0n, den: 1n };
const FC_OPTIONS = { numRuns: NUM_RUNS, verbose: fc.VerbosityLevel.Verbose } as const;

// ---------------------------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------------------------

/** Timescale pairs `[video, audio]`. 90000 / 48000 appears in both orders and twice as often as the rest. */
const TIMESCALE_PAIRS: ReadonlyArray<readonly [bigint, bigint]> = [
  [90000n, 48000n],
  [90000n, 48000n],
  [48000n, 90000n],
  [90000n, 44100n],
  [48000n, 44100n],
  [1000n, 48000n],
  [90000n, 90000n],
];
const timescalePair = fc.constantFrom(...TIMESCALE_PAIRS);

const DENOMINATORS = [1n, 2n, 3n, 4n, 6n, 7n, 10n, 25n, 48n, 100n, 333n, 90000n] as const;

/** Signed exact rational with `|value| <= maxAbs` seconds and a mix of denominators (tick-aligned or not). */
function signedRational(maxAbs: number): fc.Arbitrary<Rational> {
  return fc.constantFrom(...DENOMINATORS).chain((den) =>
    fc
      .bigInt({ min: -BigInt(maxAbs) * den, max: BigInt(maxAbs) * den })
      .map((num) => reduceNonZero(num, den)),
  );
}

/** Non-decreasing tick positions: `first`, then `n - 1` strictly positive increments. */
function ticksFrom(first: bigint, increments: readonly bigint[]): bigint[] {
  const out = [first];
  for (const inc of increments) out.push(out[out.length - 1]! + inc);
  return out;
}

const SEGMENTS = fc.integer({ min: 2, max: 6 });

interface ArbitraryScenario {
  videoTs: bigint;
  audioTs: bigint;
  video: bigint[];
  audio: bigint[];
  offset: Rational;
  drift: Rational;
  d: Rational;
}

/** Independent per-track baselines (tracks may start at different times). */
const arbitraryScenario: fc.Arbitrary<ArbitraryScenario> = fc
  .tuple(timescalePair, SEGMENTS)
  .chain(([[videoTs, audioTs], n]) =>
    fc.record({
      videoTs: fc.constant(videoTs),
      audioTs: fc.constant(audioTs),
      video: fc
        .tuple(fc.bigInt({ min: 0n, max: 200_000n }), fc.array(fc.bigInt({ min: 1n, max: 400_000n }), { minLength: n - 1, maxLength: n - 1 }))
        .map(([first, incs]) => ticksFrom(first, incs)),
      audio: fc
        .tuple(fc.bigInt({ min: 0n, max: 200_000n }), fc.array(fc.bigInt({ min: 1n, max: 400_000n }), { minLength: n - 1, maxLength: n - 1 }))
        .map(([first, incs]) => ticksFrom(first, incs)),
      offset: signedRational(3),
      drift: signedRational(2),
      d: signedRational(5),
    }),
  );

interface AlignedScenario {
  videoTs: bigint;
  audioTs: bigint;
  /** Segment start times as whole multiples of `1 / gcd(videoTs, audioTs)` seconds, shared by both tracks. */
  steps: bigint[];
  offset: Rational;
  drift: Rational;
}

/** A/V-aligned baselines: both tracks start each segment at the same instant, so baseline AV_Delta is 0. */
const alignedScenario: fc.Arbitrary<AlignedScenario> = fc
  .tuple(timescalePair, SEGMENTS)
  .chain(([[videoTs, audioTs], n]) =>
    fc.record({
      videoTs: fc.constant(videoTs),
      audioTs: fc.constant(audioTs),
      steps: fc
        .tuple(fc.bigInt({ min: 0n, max: 5_000n }), fc.array(fc.bigInt({ min: 1n, max: 12_000n }), { minLength: n - 1, maxLength: n - 1 }))
        .map(([first, incs]) => ticksFrom(first, incs)),
      offset: signedRational(3),
      drift: signedRational(2),
    }),
  );

// ---------------------------------------------------------------------------------------------
// Arithmetic-layer helpers
// ---------------------------------------------------------------------------------------------

const VIDEO_ID = 1;
const AUDIO_ID = 2;

interface Track {
  trackId: number;
  ts: bigint;
  baseline: bigint[];
  /** Exact seconds added to segment `k` of this track before the Common_Origin is subtracted. */
  skew: (k: number) => Rational;
}

function lcm(a: bigint, b: bigint): bigint {
  return (a / gcd(a, b)) * b;
}

/** `value` of the (exact, unshifted) track time of segment `k`, in seconds, before origin subtraction. */
function exactTime(t: Track, k: number): Rational {
  return add(fromTicks(t.baseline[k]!, t.ts), t.skew(k));
}

function baselineOrigin(tracks: readonly Track[]): Rational {
  let origin: Rational | undefined;
  for (const t of tracks) {
    const start = fromTicks(t.baseline[0]!, t.ts);
    if (origin === undefined || compare(start, origin) < 0) origin = start;
  }
  return origin!;
}

/**
 * Feed `baseline + skew` to `computeCommonOriginAndBaseShift` exactly: segment `k` becomes the integer
 * `a_k * L + skew_k * L * ts` at timescale `ts * L`, where `L` is the lcm of the skew denominators.
 * The output timescale stays `ts`, so quantization happens once, at the output boundary.
 */
function toInput(t: Track): BaseShiftTrackInput {
  let l = 1n;
  const skews = t.baseline.map((_, k) => t.skew(k));
  for (const s of skews) l = lcm(l, s.den);
  return {
    trackId: t.trackId,
    timescale: t.ts * l,
    outputTimescale: t.ts,
    unshiftedTicks: t.baseline.map((a, k) => a * l + skews[k]!.num * (l / skews[k]!.den) * t.ts),
  };
}

function compute(tracks: readonly Track[], origin: Rational | undefined): BaseShiftResult {
  const result = computeCommonOriginAndBaseShift({
    tracks: tracks.map(toInput),
    ...(origin === undefined ? {} : { commonOrigin: origin }),
  });
  if ('kind' in result) throw new Error(`computeCommonOriginAndBaseShift failed: ${result.kind}: ${result.message}`);
  return result;
}

/** Exact output seconds of segment `k` of `trackId`: `(tick + quantizationError) / timescale`. */
function exactOutputSeconds(res: BaseShiftResult, t: Track, k: number): Rational {
  const tick = res.outputTicks.get(t.trackId)![k]!;
  const err = res.quantizationErrors.get(t.trackId)![k]!;
  return reduceNonZero(tick * err.den + err.num, err.den * t.ts);
}

/** AV_Delta per segment: audio minus video, from output ticks, including baseShift (it cancels). */
function avDeltas(res: BaseShiftResult, video: Track, audio: Track): Rational[] {
  return audio.baseline.map((_, k) => subtract(exactOutputSeconds(res, audio, k), exactOutputSeconds(res, video, k)));
}

function expectRationalArrays(actual: readonly Rational[], expected: readonly Rational[]): void {
  expect(actual.length).toBe(expected.length);
  actual.forEach((a, k) => {
    expect(equals(a, expected[k]!), `segment ${k}: got ${a.num}/${a.den}, expected ${expected[k]!.num}/${expected[k]!.den}`).toBe(true);
  });
}

/**
 * Requirement 29.5-29.8 and 4.8-4.10: every output tick >= 0, one baseShift for all tracks, the smallest
 * integer multiple of `1/gcd(timescales)` that does it, and 0 when nothing is negative.
 */
function expectJointMinimalBaseShift(res: BaseShiftResult, tracks: readonly Track[], origin: Rational): void {
  let g = 0n;
  for (const t of tracks) g = gcd(g, t.ts);
  // The shift is a whole, non-negative number of 1/g seconds.
  const units = res.baseShiftSeconds.num * g;
  expect(units % res.baseShiftSeconds.den).toBe(0n);
  expect(units >= 0n).toBe(true);
  let someOutputNegativeWithOneLessStep = false;
  for (const t of tracks) {
    // Identical across tracks: the same seconds value in every track's own timescale.
    const perTrack = res.perTrackTicks.get(t.trackId)!;
    expect(equals(fromTicks(perTrack, t.ts), res.baseShiftSeconds)).toBe(true);
    const oneStep = t.ts / g;
    for (const out of res.outputTicks.get(t.trackId)!) {
      expect(out >= 0n && out <= MAX_U64).toBe(true);
      if (units > 0n && out - oneStep < 0n) someOutputNegativeWithOneLessStep = true;
    }
  }
  // Smallest: one step less would leave some output negative (or the shift is already 0).
  if (units > 0n) expect(someOutputNegativeWithOneLessStep).toBe(true);
  // 0 when no unshifted tfdt is negative: exact non-negative times stay non-negative after quantization.
  const allExactNonNegative = tracks.every((t) =>
    t.baseline.every((_, k) => compare(subtract(exactTime(t, k), origin), ZERO) >= 0),
  );
  if (allExactNonNegative) expect(units).toBe(0n);
  // And a negative quantized tick before the shift is what forces a non-zero shift.
  const anyNegativeBeforeShift = tracks.some((t) =>
    res.outputTicks.get(t.trackId)!.some((out) => out - res.perTrackTicks.get(t.trackId)! < 0n),
  );
  expect(units > 0n).toBe(anyNegativeBeforeShift);
}

const videoTrack = (s: { videoTs: bigint }, baseline: bigint[], skew: (k: number) => Rational = () => ZERO): Track => ({
  trackId: VIDEO_ID,
  ts: s.videoTs,
  baseline,
  skew,
});
const audioTrack = (s: { audioTs: bigint }, baseline: bigint[], skew: (k: number) => Rational = () => ZERO): Track => ({
  trackId: AUDIO_ID,
  ts: s.audioTs,
  baseline,
  skew,
});

// ---------------------------------------------------------------------------------------------
// Layer 1: pure arithmetic
// ---------------------------------------------------------------------------------------------

describe('Feature: ghost-stream, Property 6 - arithmetic layer', () => {
  it('shifting all tracks by d leaves AV_Delta unchanged; audio-only shifts it by +d; video-only by -d (29.1-29.3, 4.5, 1.9)', () => {
    fc.assert(
      fc.property(arbitraryScenario, (s) => {
        const constant = (r: Rational) => () => r;
        const origin = baselineOrigin([videoTrack(s, s.video), audioTrack(s, s.audio)]);
        const oracle = s.audio.map((a, k) => subtract(fromTicks(a, s.audioTs), fromTicks(s.video[k]!, s.videoTs)));

        const base = [videoTrack(s, s.video), audioTrack(s, s.audio)] as const;
        const baseRes = compute(base, origin);
        expectRationalArrays(avDeltas(baseRes, base[0], base[1]), oracle);

        // All tracks shifted by d, same explicit origin: every AV_Delta unchanged.
        const both = [videoTrack(s, s.video, constant(s.d)), audioTrack(s, s.audio, constant(s.d))] as const;
        const bothRes = compute(both, origin);
        expectRationalArrays(avDeltas(bothRes, both[0], both[1]), oracle);
        expectJointMinimalBaseShift(bothRes, both, origin);

        // All tracks shifted by d, origin derived from the shifted streams: the origin moves by d too,
        // so the outputs are identical to the unshifted outputs (one common origin, never per-track).
        const derived = compute(both, undefined);
        expect(equals(derived.commonOrigin, add(origin, s.d))).toBe(true);
        for (const id of [VIDEO_ID, AUDIO_ID]) {
          expect(derived.outputTicks.get(id)).toEqual(baseRes.outputTicks.get(id));
        }
        expect(equals(derived.baseShiftSeconds, baseRes.baseShiftSeconds)).toBe(true);

        // Audio only shifted by d: AV_Delta + d exactly.
        const audioOnly = [videoTrack(s, s.video), audioTrack(s, s.audio, constant(s.d))] as const;
        const audioRes = compute(audioOnly, origin);
        expectRationalArrays(avDeltas(audioRes, audioOnly[0], audioOnly[1]), oracle.map((x) => add(x, s.d)));
        expectJointMinimalBaseShift(audioRes, audioOnly, origin);

        // Video only shifted by d: AV_Delta - d exactly.
        const videoOnly = [videoTrack(s, s.video, constant(s.d)), audioTrack(s, s.audio)] as const;
        const videoRes = compute(videoOnly, origin);
        expectRationalArrays(avDeltas(videoRes, videoOnly[0], videoOnly[1]), oracle.map((x) => subtract(x, s.d)));
        expectJointMinimalBaseShift(videoRes, videoOnly, origin);
      }),
      FC_OPTIONS,
    );
  });

  it('consecutive AV_Delta differences equal the drift; AV_Delta equals offset + drift x k with and without baseShift (29.4, 29.8, 10.8)', () => {
    fc.assert(
      fc.property(alignedScenario, (s) => {
        const g = gcd(s.videoTs, s.audioTs);
        const video = s.steps.map((m) => m * (s.videoTs / g));
        const audio = s.steps.map((m) => m * (s.audioTs / g));
        const skew = (k: number): Rational => add(s.offset, scale(s.drift, BigInt(k)));
        const tracks = [videoTrack(s, video), audioTrack(s, audio, skew)] as const;
        const origin = baselineOrigin(tracks);
        const res = compute(tracks, origin);
        const deltas = avDeltas(res, tracks[0], tracks[1]);

        expectRationalArrays(deltas, deltas.map((_, k) => skew(k)));
        for (let k = 1; k < deltas.length; k++) {
          expect(equals(subtract(deltas[k]!, deltas[k - 1]!), s.drift)).toBe(true);
        }
        expectJointMinimalBaseShift(res, tracks, origin);

        // Deltas read without the shift removed are the same as deltas with the shift removed (it cancels).
        const unshifted = deltas.map((_, k) =>
          subtract(
            subtract(exactOutputSeconds(res, tracks[1], k), res.baseShiftSeconds),
            subtract(exactOutputSeconds(res, tracks[0], k), res.baseShiftSeconds),
          ),
        );
        expectRationalArrays(unshifted, deltas);
      }),
      FC_OPTIONS,
    );
  });

  it('negative offset and negative drift make unshifted audio negative and force a joint, minimal, non-zero baseShift (29.5-29.7)', () => {
    // Offsets/drifts are forced negative enough that the audio goes below the video-aligned origin.
    const negatives = alignedScenario.chain((s) =>
      fc
        .tuple(
          fc.bigInt({ min: 1n, max: 3_000n }),
          fc.bigInt({ min: 0n, max: 2_000n }),
          fc.constantFrom(1n, 3n, 7n, 100n, 333n, 1000n),
        )
        .map(([o, dr, den]): AlignedScenario => ({
          ...s,
          offset: reduceNonZero(-o, den),
          drift: reduceNonZero(-dr, den),
          steps: s.steps.map((m, k) => (k === 0 ? 0n : m)),
        })),
    );
    fc.assert(
      fc.property(negatives, (s) => {
        const g = gcd(s.videoTs, s.audioTs);
        const video = s.steps.map((m) => m * (s.videoTs / g));
        const audio = s.steps.map((m) => m * (s.audioTs / g));
        const skew = (k: number): Rational => add(s.offset, scale(s.drift, BigInt(k)));
        const tracks = [videoTrack(s, video), audioTrack(s, audio, skew)] as const;
        const origin = baselineOrigin(tracks);
        const res = compute(tracks, origin);
        // Audio segment 0 sits at exactly offset < 0 relative to the origin, so a shift is required.
        expect(compare(res.baseShiftSeconds, ZERO) > 0).toBe(true);
        expectJointMinimalBaseShift(res, tracks, origin);
        expectRationalArrays(avDeltas(res, tracks[0], tracks[1]), audio.map((_, k) => skew(k)));
      }),
      FC_OPTIONS,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Layer 2: end to end on donor-av-beat
// ---------------------------------------------------------------------------------------------

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;
// Cached outside the property loop: loading and hash-verifying the donor once is enough.
const donor: DonorTemplate = (() => {
  const asset = getDonorFixture('donor-av-beat');
  const t = loadDonorTemplate(manifest, 'donor-av-beat', asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${t.kind}`);
  return t;
})();

const DONOR_VIDEO = [0n, 174720n, 347520n, 520320n];
const DONOR_AUDIO = [0n, 93184n, 185344n, 277504n];
const VIDEO_TS = 90000n;
const AUDIO_TS = 48000n;
const STEP_DIVISOR = gcd(VIDEO_TS, AUDIO_TS); // 6000: baseShift granularity is 1/6000 s

function graft(recipe: TimelineRecipe): GhostStreamOutput {
  const out = graftGhostStream(recipe, donor);
  if (isTypedError(out)) throw new Error(`graft failed: ${out.kind}`);
  return out;
}

/** `tfdt` of `trackId` per segment, read back from the serialized segment bytes. */
function readBackTfdts(out: GhostStreamOutput, trackId: number): bigint[] {
  const init = parseInitSegment(out.initSegment);
  if (isParseError(init)) throw new Error('init parse failed');
  return out.mediaSegments.map((bytes) => {
    const seg = parseMediaSegment(bytes!, init);
    if (isParseError(seg)) throw new Error('segment parse failed');
    return seg.moofs[0]!.trafs.find((t) => t.trackId === trackId)!.tfdt.baseMediaDecodeTime;
  });
}

/** F3 offsets and drifts large enough to go negative on audio (offset up to -3 s, drift down to -2 s per segment). */
const f3Skew = fc.record({ offset: signedRational(3), drift: signedRational(2) });

describe('Feature: ghost-stream, Property 6 - buildF3Recipe grafted onto donor-av-beat', () => {
  it('every output tfdt >= 0; one minimal joint baseShift; AV_Delta == offset + drift x k with or without baseShift (29.5-29.8, 10.1-10.3, 10.5, 10.7-10.9, 10.11, 7.4, 7.5)', () => {
    fc.assert(
      fc.property(f3Skew, fc.integer({ min: 0, max: 4000 }), ({ offset, drift }, extraSteps) => {
        const recipe = buildF3Recipe(offset, drift);
        const out = graft(recipe);
        const skew = (k: number): Rational => add(offset, scale(drift, BigInt(k)));

        // Every output tfdt, as written into the segment bytes, is at least 0.
        const video = readBackTfdts(out, VIDEO_ID);
        const audio = readBackTfdts(out, AUDIO_ID);
        for (const v of [...video, ...audio]) expect(v >= 0n).toBe(true);

        // One baseShift for both tracks: the same seconds value, and the recorded recipe value.
        const shift = recipe.baseShift;
        expect(equals(out.baseShift.seconds, shift)).toBe(true);
        expect(equals(out.baseShift.requiredMinimum, shift)).toBe(true);
        expect(equals(fromTicks(out.baseShift.perTrackTicks[VIDEO_ID]!, VIDEO_TS), shift)).toBe(true);
        expect(equals(fromTicks(out.baseShift.perTrackTicks[AUDIO_ID]!, AUDIO_TS), shift)).toBe(true);
        // Video carries no skew and no quantization: it is the donor baseline plus the joint shift.
        expect(video).toEqual(DONOR_VIDEO.map((t) => t + out.baseShift.perTrackTicks[VIDEO_ID]!));

        // baseShift is a whole multiple of 1/gcd(90000, 48000) s and is the smallest that works.
        const units = shift.num * STEP_DIVISOR;
        expect(units % shift.den).toBe(0n);
        expect(units >= 0n).toBe(true);
        if (units > 0n) {
          const oneStepVideo = VIDEO_TS / STEP_DIVISOR;
          const oneStepAudio = AUDIO_TS / STEP_DIVISOR;
          const stillNegative =
            video.some((v) => v - oneStepVideo < 0n) || audio.some((a) => a - oneStepAudio < 0n);
          expect(stillNegative).toBe(true);
        }
        // And 0 when no unshifted tfdt is negative (origin is 0: both donor tracks start at 0).
        const exactUnshifted = [
          ...DONOR_VIDEO.map((t) => fromTicks(t, VIDEO_TS)),
          ...DONOR_AUDIO.map((t, k) => add(fromTicks(t, AUDIO_TS), skew(k))),
        ];
        if (exactUnshifted.every((x) => compare(x, ZERO) >= 0)) expect(units).toBe(0n);

        // AV_Delta == offset + drift x k, exactly.
        const expected = DONOR_AUDIO.map((_, k) => skew(k));
        expectRationalArrays(analyzeAvDelta(out), expected);
        // ...and as read from the written ticks, within half an audio tick of quantization.
        const halfAudioTick = reduceNonZero(1n, 2n * AUDIO_TS);
        audio.forEach((a, k) => {
          const observed = subtract(fromTicks(a, AUDIO_TS), fromTicks(video[k]!, VIDEO_TS));
          const err = subtract(observed, expected[k]!);
          const abs = compare(err, ZERO) < 0 ? negate(err) : err;
          expect(compare(abs, halfAudioTick) <= 0).toBe(true);
        });

        // Any larger multiple of 1/6000 s (still valid) leaves every AV_Delta unchanged: the same value
        // the stream has without baseShift.
        const bigger: TimelineRecipe = {
          ...recipe,
          baseShift: add(shift, reduceNonZero(BigInt(extraSteps), STEP_DIVISOR)),
        };
        const biggerOut = graft(bigger);
        expectRationalArrays(analyzeAvDelta(biggerOut), expected);
        for (const v of [...readBackTfdts(biggerOut, VIDEO_ID), ...readBackTfdts(biggerOut, AUDIO_ID)]) {
          expect(v >= 0n).toBe(true);
        }
      }),
      FC_OPTIONS,
    );
  });

  it('shifting the audio skew by d changes every AV_Delta by exactly +d; consecutive differences equal the drift (29.2, 29.4, 10.2)', () => {
    fc.assert(
      fc.property(f3Skew, signedRational(5), ({ offset, drift }, d) => {
        const base = analyzeAvDelta(graft(buildF3Recipe(offset, drift)));
        const shifted = analyzeAvDelta(graft(buildF3Recipe(add(offset, d), drift)));
        expectRationalArrays(shifted, base.map((x) => add(x, d)));
        for (let k = 1; k < shifted.length; k++) {
          expect(equals(subtract(shifted[k]!, shifted[k - 1]!), drift)).toBe(true);
        }
      }),
      FC_OPTIONS,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Requirement 29.9: failure reporting
// ---------------------------------------------------------------------------------------------

describe('Feature: ghost-stream, Property 6 - failure reporting', () => {
  it('reports the fast-check seed and the shrunk counterexample when a property fails (29.9)', () => {
    let message = '';
    try {
      fc.assert(
        fc.property(fc.bigInt({ min: 0n, max: MAX_U64 }), (n) => n < 5n),
        { ...FC_OPTIONS, seed: 424242 },
      );
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('seed: 424242');
    expect(message).toMatch(/Counterexample: \[5n\]/);
  });
});

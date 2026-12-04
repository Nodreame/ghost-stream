/**
 * F3 preset: audio-to-video offset and progressive drift on `donor-av-beat` (Requirements 10.1, 10.2,
 * 10.3, 10.6, 10.7, 10.8, 10.11, 4.8).
 *
 * `buildF3Recipe(offset, drift)` returns a recipe whose tracks hold the donor's own, A/V-aligned `tfdt`
 * baseline and whose `f3 { offset, drift }` tells the Grafter to shift audio `tfdt` by
 * `offset + drift * k` seconds for segment index `k` (from 0). Both values are signed exact rationals.
 * Video is left at its baseline. When the skew would push any track below the Common_Origin, the recipe
 * records the ONE joint `baseShift` that `computeF3Timing` (which wraps `computeCommonOriginAndBaseShift`)
 * returns for it. The Grafter adds that value to every track, so audio and video are never normalized
 * on their own and every AV_Delta is unchanged (Requirements 10.7, 10.8, 10.11).
 *
 * `analyzeAvDelta` is a structural post-graft analysis. It reads output timing only and makes no
 * playback claim (Architecture Invariant 2).
 */
import { F3_AUDIO_TRACK_ID, F3_DONOR_ID, F3_VIDEO_TRACK_ID } from '../graft.js';
import type { GhostStreamOutput } from '../graft.js';
import type { TimelineRecipe } from '../recipe/index.js';
import { computeF3Timing } from '../timeline/f3-skew.js';
import { add, fromBigInt, reduceNonZero, subtract } from '../timeline/rational.js';
import type { Rational } from '../timeline/rational.js';

export const F3_RECIPE_VERSION = '1.0.0';
/** Evidence layer of {@link analyzeAvDelta} (Requirement 10.3). */
export const F3_EVIDENCE_LAYER = 'structural' as const;

const VIDEO_TIMESCALE = 90000;
const AUDIO_TIMESCALE = 48000;
/** `donor-av-beat` own `tfdt` per segment. Video and audio start at the same instants (AV_Delta 0). */
const VIDEO_TFDT_TICKS: readonly bigint[] = [0n, 174720n, 347520n, 520320n];
const AUDIO_TFDT_TICKS: readonly bigint[] = [0n, 93184n, 185344n, 277504n];
/** Sum of the donor video `trun` durations per segment (the recipe primary track), in 1/90000 s. */
const VIDEO_DURATION_TOTALS: readonly bigint[] = [174720n, 172800n, 172800n, 172800n];
/** `EXTINF` of every donor segment: 1.92 s. */
const EXTINF: Rational = { num: 48n, den: 25n };

/**
 * Build the F3 recipe for `offset` and `drift` (signed rational seconds, either may be negative).
 *
 * `baseShift` is 0 when no output `tfdt` would be negative, otherwise the smallest integer multiple of
 * `1/gcd(90000, 48000)` seconds that makes every track's every `tfdt` at least 0.
 *
 * Throws `RangeError` for a zero denominator or a value whose tick count leaves `[0, 2^64 - 1]`, both
 * of which are programmer errors for a preset builder.
 */
export function buildF3Recipe(offset: Rational, drift: Rational): TimelineRecipe {
  if (offset.den === 0n || drift.den === 0n) throw new RangeError('F3 offset and drift need a non-zero denominator');
  const f3 = {
    offset: reduceNonZero(offset.num, offset.den),
    drift: reduceNonZero(drift.num, drift.den),
  };

  const timing = computeF3Timing({
    tracks: [
      { trackId: F3_VIDEO_TRACK_ID, timescale: BigInt(VIDEO_TIMESCALE), baselineTicks: VIDEO_TFDT_TICKS },
      { trackId: F3_AUDIO_TRACK_ID, timescale: BigInt(AUDIO_TIMESCALE), baselineTicks: AUDIO_TFDT_TICKS },
    ],
    audioTrackId: F3_AUDIO_TRACK_ID,
    offset: f3.offset,
    drift: f3.drift,
  });
  if ('kind' in timing) throw new RangeError(timing.message);

  return {
    schemaVersion: 1,
    recipeVersion: F3_RECIPE_VERSION,
    faultExperiment: 'F3',
    donorId: F3_DONOR_ID,
    baseShift: timing.baseShiftSeconds,
    tracks: [
      { trackId: F3_VIDEO_TRACK_ID, timescale: VIDEO_TIMESCALE, tickBoundaries: [...VIDEO_TFDT_TICKS] },
      { trackId: F3_AUDIO_TRACK_ID, timescale: AUDIO_TIMESCALE, tickBoundaries: [...AUDIO_TFDT_TICKS] },
    ],
    segments: VIDEO_DURATION_TOTALS.map((total) => ({
      extinf: { num: EXTINF.num, den: EXTINF.den },
      sampleDurationTotal: total,
      discontinuity: false,
      gap: false,
    })),
    f3,
  };
}

/** Exact seconds of track timing `k`, with the recipe baseShift removed and the recorded rounding added back. */
function exactSeconds(output: GhostStreamOutput, trackId: number, k: number): Rational | null {
  const track = output.trackTimings.find((t) => t.trackId === trackId);
  const tick = track?.tfdtTicks[k];
  const error = track?.quantizationErrors[k];
  if (track === undefined || tick === undefined || error === undefined) return null;
  const withoutShift = tick - (output.baseShift.perTrackTicks[trackId] ?? 0n);
  const exactTicks = add(fromBigInt(withoutShift), error);
  return reduceNonZero(exactTicks.num, exactTicks.den * BigInt(track.donorTimescale));
}

/**
 * Signed AV_Delta per segment: first audio decode time minus first video decode time, in exact seconds,
 * tagged `structural` by {@link F3_EVIDENCE_LAYER} (Requirement 10.3).
 *
 * The one Common_Origin and the one `baseShift` apply to both tracks, so they cancel here: for a graft of
 * {@link buildF3Recipe} the result is `offset + drift * k` for every segment `k`, whatever `baseShift` is
 * (Requirement 10.8). Each track's recorded `tfdt` quantization error is added back to its integer `tfdt`,
 * so an offset or drift that falls between two audio ticks is still reported exactly.
 *
 * Returns `[]` when `output` lacks the `donor-av-beat` video or audio track timing.
 */
export function analyzeAvDelta(output: GhostStreamOutput): Rational[] {
  const video = output.trackTimings.find((t) => t.trackId === F3_VIDEO_TRACK_ID);
  const audio = output.trackTimings.find((t) => t.trackId === F3_AUDIO_TRACK_ID);
  if (video === undefined || audio === undefined) return [];
  const deltas: Rational[] = [];
  const count = Math.min(video.tfdtTicks.length, audio.tfdtTicks.length);
  for (let k = 0; k < count; k++) {
    const a = exactSeconds(output, F3_AUDIO_TRACK_ID, k);
    const v = exactSeconds(output, F3_VIDEO_TRACK_ID, k);
    if (a === null || v === null) break;
    deltas.push(subtract(a, v));
  }
  return deltas;
}

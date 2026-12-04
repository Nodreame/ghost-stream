/**
 * F3 audio skew applied before Common_Origin and baseShift (Requirements 10.1, 10.2, 10.7, 10.8, 10.11, 4.5, 4.8).
 *
 * Convention shared by the preset (`buildF3Recipe`), the Grafter and the Recipe_Extractor:
 * - A recipe's audio `tickBoundaries` are the UN-SKEWED baseline. The skew `offset + drift * k` (exact
 *   seconds, segment index `k` from 0) is NOT stored in them. It is carried by `recipe.f3` and added
 *   here, in exact rational form, so it is quantized once, at the output boundary.
 * - The Common_Origin is the earliest first baseline time over all tracks, taken BEFORE the skew. A
 *   negative offset or drift therefore pushes audio below the origin, and the one joint baseShift
 *   (Requirement 4.8) brings every track back to >= 0. Audio and video are never normalized on their own.
 *
 * Exactness trick: the audio tick `A_k` at timescale `T` plus the skew `N_k / L` seconds (`L` is the lcm
 * of the offset and drift denominators) equals `(A_k * L + N_k * T) / (T * L)`. Passing that integer to
 * {@link computeCommonOriginAndBaseShift} with timescale `T * L` keeps the sum exact until its single
 * quantization to the output timescale. Neither the baseline nor the skew is rounded beforehand.
 *
 * Pure TypeScript: no `node:*`, no DOM.
 */
import { computeCommonOriginAndBaseShift } from './common-origin.js';
import type {
  BaseShiftInputError,
  BaseShiftResult,
  BaseShiftTrackInput,
  TrackRangeError,
} from './common-origin.js';
import { compare, fromTicks, gcd } from './rational.js';
import type { Rational } from './rational.js';

export interface F3TimingTrack {
  readonly trackId: number;
  /** Timescale the baseline ticks are expressed in (the recipe track timescale). */
  readonly timescale: bigint;
  /** Timescale of the output ticks. Defaults to `timescale`. */
  readonly outputTimescale?: bigint;
  /** Per-segment `tfdt` baseline ticks. For the audio track these do NOT include the F3 skew. */
  readonly baselineTicks: readonly bigint[];
}

export interface F3TimingInput {
  readonly tracks: readonly F3TimingTrack[];
  /** The track the skew is added to. */
  readonly audioTrackId: number;
  /** Signed rational seconds. */
  readonly offset: Rational;
  /** Signed rational seconds added per segment index. */
  readonly drift: Rational;
}

function inputError(message: string): BaseShiftInputError {
  return { kind: 'BaseShiftInputError', message };
}

function lcm(a: bigint, b: bigint): bigint {
  return (a / gcd(a, b)) * b;
}

/**
 * Add the F3 skew to the audio track, subtract ONE Common_Origin from every track, quantize once at the
 * output timescale and add the one joint baseShift. Returns what {@link computeCommonOriginAndBaseShift}
 * returns, so callers read `outputTicks`, `baseShiftSeconds`, `perTrackTicks` and `quantizationErrors`
 * the same way for F3 as for every other experiment.
 */
export function computeF3Timing(
  input: F3TimingInput,
): BaseShiftResult | TrackRangeError | BaseShiftInputError {
  const { tracks, audioTrackId, offset, drift } = input;
  if (!tracks.some((t) => t.trackId === audioTrackId)) {
    return inputError(`F3 audio track ${audioTrackId} is not one of the tracks`);
  }
  if (offset.den <= 0n || drift.den <= 0n) return inputError('F3 offset and drift need a positive denominator');
  for (const t of tracks) {
    if (t.timescale <= 0n) return inputError(`track ${t.trackId}: timescale must be > 0`);
  }

  // Common_Origin from the baseline, before any skew.
  let origin: Rational | undefined;
  for (const t of tracks) {
    const first = t.baselineTicks[0];
    if (first === undefined) continue;
    const start = fromTicks(first, t.timescale);
    if (origin === undefined || compare(start, origin) < 0) origin = start;
  }
  if (origin === undefined) return inputError('no ticks to derive a Common_Origin from');

  const l = lcm(offset.den, drift.den);
  const offsetScaled = offset.num * (l / offset.den);
  const driftScaled = drift.num * (l / drift.den);

  const mapped: BaseShiftTrackInput[] = tracks.map((t) => {
    const outputTimescale = t.outputTimescale ?? t.timescale;
    if (t.trackId !== audioTrackId) {
      return { trackId: t.trackId, timescale: t.timescale, outputTimescale, unshiftedTicks: t.baselineTicks };
    }
    return {
      trackId: t.trackId,
      timescale: t.timescale * l,
      outputTimescale,
      unshiftedTicks: t.baselineTicks.map(
        (a, k) => a * l + (offsetScaled + driftScaled * BigInt(k)) * t.timescale,
      ),
    };
  });

  return computeCommonOriginAndBaseShift({ tracks: mapped, commonOrigin: origin });
}

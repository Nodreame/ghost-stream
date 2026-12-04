import type { TypedError } from '../errors.js';
import { compare, fromTicks, gcd, subtract } from './rational.js';
import type { Rational } from './rational.js';
import { MAX_TICKS_U64, quantizeHalfUp } from './to-timescale.js';
import type { TimelineRangeError } from './to-timescale.js';

/** A {@link TimelineRangeError} that names the offending track (Requirement 4.7). */
export type TrackRangeError = TimelineRangeError & { readonly trackId: number };

/** Malformed input (no tracks, duplicate track IDs, non-positive timescale, nothing to derive an origin from). */
export type BaseShiftInputError = TypedError<'BaseShiftInputError'> & { readonly message: string };

export interface BaseShiftTrackInput {
  readonly trackId: number;
  /** Ticks per second. Must be > 0. */
  readonly timescale: bigint;
  /**
   * Per-segment `tfdt` ticks before Common_Origin subtraction and baseShift. These are raw,
   * never per-track normalized values; they may be negative when a signed F3 offset was applied.
   */
  readonly unshiftedTicks: readonly bigint[];
  /**
   * Timescale of the OUTPUT ticks (for example the donor track timescale when the recipe timescale
   * differs, Requirement 7.4). Defaults to `timescale`. `unshiftedTicks` are always read in
   * `timescale`; the single quantization step, `gcd(...)` for baseShift and every returned tick
   * count use `outputTimescale`.
   */
  readonly outputTimescale?: bigint;
}

export interface BaseShiftInput {
  readonly tracks: readonly BaseShiftTrackInput[];
  /**
   * The ONE Common_Origin (exact seconds) subtracted from every track. When omitted it is the
   * minimum start time (first tick, as an exact rational) across all tracks that have ticks.
   */
  readonly commonOrigin?: Rational;
}

export interface BaseShiftResult {
  /** The single Common_Origin subtracted from every track, in exact seconds. */
  readonly commonOrigin: Rational;
  /** `k / gcd(all timescales)` seconds, `k >= 0` minimal; `0` when nothing would be negative (Requirement 4.9). */
  readonly baseShiftSeconds: Rational;
  /** baseShift as a whole tick count in each track's own timescale (Requirement 4.10). */
  readonly perTrackTicks: Map<number, bigint>;
  /** Final output ticks per track: `quantize(tick - Common_Origin) + baseShift`, all within `[0, 2^64 - 1]`. */
  readonly outputTicks: Map<number, bigint[]>;
  /** Quantization error of the Common_Origin subtraction per output tick (baseShift adds none). */
  readonly quantizationErrors: Map<number, Rational[]>;
}

function inputError(message: string): BaseShiftInputError {
  return { kind: 'BaseShiftInputError', message };
}

function rangeError(trackId: number, ticks: bigint, timescale: bigint): TrackRangeError {
  return {
    kind: 'RangeError',
    trackId,
    ticks,
    message: `track ${trackId}: tick count ${ticks} is outside [0, ${MAX_TICKS_U64}] at timescale ${timescale} and no baseShift can bring it into range`,
  };
}

/**
 * Apply one Common_Origin and one baseShift jointly to every track
 * (Requirements 4.5, 4.7, 4.8, 4.9, 4.10, 1.9).
 *
 * 1. Every tick value becomes `quantizeHalfUp(ticks/timescale - commonOrigin)` in its own track's
 *    timescale. The same exact origin is used for all tracks; no track is normalized on its own.
 * 2. `baseShift` is the smallest `k / g` seconds (`g = gcd(all timescales)`, integer `k >= 0`) that
 *    makes every track's every tick `>= 0`. In track `t` it equals `k * (timescale_t / g)` whole
 *    ticks, so it adds no quantization error and cancels in every AV_Delta.
 * 3. A `RangeError` naming the track and tick value is returned only when no baseShift can bring
 *    a value into `[0, 2^64 - 1]` (a value above the maximum before the shift, or one that the
 *    minimal required shift pushes above it).
 *
 * Never throws for expected failures.
 */
export function computeCommonOriginAndBaseShift(
  input: BaseShiftInput,
): BaseShiftResult | TrackRangeError | BaseShiftInputError {
  const { tracks } = input;
  if (tracks.length === 0) return inputError('at least one track is required');
  const seen = new Set<number>();
  for (const t of tracks) {
    if (t.timescale <= 0n) return inputError(`track ${t.trackId}: timescale must be > 0`);
    if (t.outputTimescale !== undefined && t.outputTimescale <= 0n) {
      return inputError(`track ${t.trackId}: outputTimescale must be > 0`);
    }
    if (seen.has(t.trackId)) return inputError(`duplicate trackId ${t.trackId}`);
    seen.add(t.trackId);
  }

  // Common_Origin: explicit, or the minimum start time across tracks (exact rational).
  let origin = input.commonOrigin;
  if (origin === undefined) {
    for (const t of tracks) {
      const first = t.unshiftedTicks[0];
      if (first === undefined) continue;
      const start = fromTicks(first, t.timescale);
      if (origin === undefined || compare(start, origin) < 0) origin = start;
    }
    if (origin === undefined) return inputError('no ticks to derive a Common_Origin from');
  }

  // Step 1: subtract the one origin, quantize at the output boundary.
  let g = 0n;
  for (const t of tracks) g = gcd(g, t.outputTimescale ?? t.timescale);

  const preShift = new Map<number, bigint[]>();
  const quantizationErrors = new Map<number, Rational[]>();
  let requiredK = 0n;
  for (const t of tracks) {
    const outTs = t.outputTimescale ?? t.timescale;
    const ticks: bigint[] = [];
    const errors: Rational[] = [];
    for (const raw of t.unshiftedTicks) {
      const q = quantizeHalfUp(subtract(fromTicks(raw, t.timescale), origin), outTs);
      if (q.ticks > MAX_TICKS_U64) return rangeError(t.trackId, q.ticks, outTs);
      ticks.push(q.ticks);
      errors.push(q.quantizationError);
      if (q.ticks < 0n) {
        // Smallest k with k * (outTs / g) + ticks >= 0, i.e. k >= -ticks * g / outTs.
        const need = -q.ticks * g;
        const k = (need + outTs - 1n) / outTs;
        if (k > requiredK) requiredK = k;
      }
    }
    preShift.set(t.trackId, ticks);
    quantizationErrors.set(t.trackId, errors);
  }

  // Step 2: add the one baseShift as whole ticks per track.
  const perTrackTicks = new Map<number, bigint>();
  const outputTicks = new Map<number, bigint[]>();
  for (const t of tracks) {
    const outTs = t.outputTimescale ?? t.timescale;
    const shift = requiredK * (outTs / g);
    perTrackTicks.set(t.trackId, shift);
    const shifted: bigint[] = [];
    for (const v of preShift.get(t.trackId) ?? []) {
      const out = v + shift;
      // The minimal k is the best case; any larger shift only increases `out`.
      if (out > MAX_TICKS_U64) return rangeError(t.trackId, out, outTs);
      shifted.push(out);
    }
    outputTicks.set(t.trackId, shifted);
  }

  return {
    commonOrigin: origin,
    baseShiftSeconds: fromTicks(requiredK, g),
    perTrackTicks,
    outputTicks,
    quantizationErrors,
  };
}

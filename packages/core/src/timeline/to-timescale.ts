import type { TypedError } from '../errors.js';
import { reduceNonZero } from './rational.js';
import type { Rational, RationalError } from './rational.js';

/** Largest tick count a 64-bit `tfdt` can carry: `2^64 - 1`. */
export const MAX_TICKS_U64 = (1n << 64n) - 1n;

/**
 * Typed range error (Requirement 4.7): a quantized tick count falls outside `[0, 2^64 - 1]`.
 * `trackId` is optional because `toTimescale` has no track context; callers that do
 * (for example the common-origin and baseShift computation) may attach it.
 */
export type TimelineRangeError = TypedError<'RangeError'> & {
  readonly trackId?: number;
  /** The out-of-range tick count (negative or above `2^64 - 1`). */
  readonly ticks: bigint;
  readonly message: string;
};

/** Result of quantizing an exact time to a target timescale. */
export interface QuantizedTicks {
  readonly ticks: bigint;
  /**
   * Signed `exact - quantized`, as a Rational in ticks of the target timescale
   * (Requirement 4.4). Always in `[-1/2, 1/2)` under round-half-up.
   */
  readonly quantizationError: Rational;
}

/** Floor division for BigInt with `den > 0`. */
function floorDiv(num: bigint, den: bigint): bigint {
  const q = num / den;
  return num % den < 0n ? q - 1n : q;
}

/**
 * Round-half-up quantization to `timescale` WITHOUT any range check. Negative and
 * above-`2^64 - 1` results are returned as-is so callers that apply a later
 * correction (for example baseShift, Requirement 4.8) can inspect them.
 * `timescale` must be > 0 (callers validate).
 */
export function quantizeHalfUp(value: Rational, timescale: bigint): QuantizedTicks {
  // Exact tick position as a fraction: value * timescale = exactNum / exactDen.
  const exactNum = value.num * timescale;
  const exactDen = value.den;
  // floor(exact + 1/2) = floor((2 * exactNum + exactDen) / (2 * exactDen)).
  const ticks = floorDiv(2n * exactNum + exactDen, 2n * exactDen);
  // exact - ticks = (exactNum - ticks * exactDen) / exactDen.
  const quantizationError = reduceNonZero(exactNum - ticks * exactDen, exactDen);
  return { ticks, quantizationError };
}

/**
 * Convert an exact time in seconds to ticks of `timescale` (ticks per second).
 *
 * The conversion is done in rational form (`value * timescale`) and quantized only here,
 * at the output boundary (Requirement 4.3). Rounding is half up, i.e. `floor(x + 1/2)`
 * (Requirement 4.4), so an exact `.5` rounds toward +infinity, including for negatives.
 *
 * Returns:
 * - `{ ticks, quantizationError }` on success;
 * - a `RangeError` typed error when `ticks` is outside `[0, 2^64 - 1]` (Requirement 4.7);
 * - a `RationalError` when `timescale <= 0`.
 *
 * Never throws for expected failures.
 */
export function toTimescale(
  value: Rational,
  timescale: bigint,
): QuantizedTicks | TimelineRangeError | RationalError {
  if (timescale <= 0n) return { kind: 'RationalError', message: 'timescale must be > 0' };

  const q = quantizeHalfUp(value, timescale);
  if (q.ticks < 0n || q.ticks > MAX_TICKS_U64) {
    return {
      kind: 'RangeError',
      ticks: q.ticks,
      message: `tick count ${q.ticks} is outside [0, ${MAX_TICKS_U64}] at timescale ${timescale}`,
    };
  }
  return q;
}

import type { TypedError } from '../errors.js';

/** Exact rational number. Always in lowest terms with `den > 0` (Requirement 4.1). */
export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

export type RationalError = TypedError<'RationalError'> & { readonly message: string };

/** Greatest common divisor of two BigInts; always non-negative. `gcd(0n, 0n) === 0n`. */
export function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** Reduce a fraction whose denominator is known to be non-zero. */
export function reduceNonZero(num: bigint, den: bigint): Rational {
  if (num === 0n) return { num: 0n, den: 1n };
  const g = gcd(num, den);
  let n = num / g;
  let d = den / g;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  return { num: n, den: d };
}

/** Reduce `num/den` to lowest terms with a positive denominator; zero denominators yield a typed error. */
export function reduce(num: bigint, den: bigint): Rational | RationalError {
  if (den === 0n) return { kind: 'RationalError', message: 'zero denominator' };
  return reduceNonZero(num, den);
}

// ---------------------------------------------------------------------------
// Task 4.1: full Rational operations (Requirements 4.1, 4.2, 4.6).
// Every function below returns values in lowest terms with `den > 0`.
// ---------------------------------------------------------------------------

/** Rational zero (`0/1`). */
export const ZERO: Rational = { num: 0n, den: 1n };
/** Rational one (`1/1`). */
export const ONE: Rational = { num: 1n, den: 1n };

/**
 * A `tfdt`-style time value: an exact `BigInt` tick count plus the timescale
 * (ticks per second) it is expressed in (Requirement 4.2).
 */
export interface TickTime {
  readonly ticks: bigint;
  readonly timescale: bigint;
}

/** Lift an integer to a Rational. */
export function fromBigInt(n: bigint): Rational {
  return { num: n, den: 1n };
}

/**
 * Exact seconds for `ticks / timescale`. `timescale` must be > 0; a violation is a
 * programmer error and throws a `RangeError`. Use {@link tryFromTicks} for untrusted input.
 */
export function fromTicks(ticks: bigint, timescale: bigint): Rational {
  if (timescale <= 0n) throw new RangeError('timescale must be > 0');
  return reduceNonZero(ticks, timescale);
}

/** Non-throwing variant of {@link fromTicks} that returns a typed error for `timescale <= 0`. */
export function tryFromTicks(ticks: bigint, timescale: bigint): Rational | RationalError {
  if (timescale <= 0n) return { kind: 'RationalError', message: 'timescale must be > 0' };
  return reduceNonZero(ticks, timescale);
}

/** Exact seconds for a {@link TickTime}. */
export function tickTimeToRational(t: TickTime): Rational {
  return fromTicks(t.ticks, t.timescale);
}

/** `a + b`, exact. */
export function add(a: Rational, b: Rational): Rational {
  return reduceNonZero(a.num * b.den + b.num * a.den, a.den * b.den);
}

/** `a - b`, exact. */
export function subtract(a: Rational, b: Rational): Rational {
  return reduceNonZero(a.num * b.den - b.num * a.den, a.den * b.den);
}

/** `-a`. */
export function negate(a: Rational): Rational {
  return { num: -a.num, den: a.den };
}

/** `a * k` for an integer factor `k`, exact. */
export function scale(a: Rational, k: bigint): Rational {
  return reduceNonZero(a.num * k, a.den);
}

/** Three-way comparison: `-1` if `a < b`, `0` if equal, `1` if `a > b`. Exact (cross-multiplication). */
export function compare(a: Rational, b: Rational): -1 | 0 | 1 {
  const l = a.num * b.den;
  const r = b.num * a.den;
  return l < r ? -1 : l > r ? 1 : 0;
}

/** True when `a` and `b` denote the same value. */
export function equals(a: Rational, b: Rational): boolean {
  return compare(a, b) === 0;
}

/** Sign of `a`: `-1`, `0`, or `1`. */
export function sign(a: Rational): -1 | 0 | 1 {
  return a.num < 0n ? -1 : a.num > 0n ? 1 : 0;
}

const DECIMAL_RE = /^([+-]?)(\d*)(?:\.(\d*))?$/;

/**
 * Parse a plain decimal string (e.g. `"2.000000"`, `"-0.5"`, `"3"`) into an exact Rational
 * without any floating-point step. No exponent form. At least one digit is required.
 */
export function parseDecimal(text: string): Rational | RationalError {
  const m = DECIMAL_RE.exec(text);
  const intPart = m?.[2] ?? '';
  const fracPart = m?.[3] ?? '';
  if (m === null || intPart.length + fracPart.length === 0) {
    return { kind: 'RationalError', message: `invalid decimal string: ${JSON.stringify(text)}` };
  }
  const num = BigInt(intPart + fracPart);
  const den = 10n ** BigInt(fracPart.length);
  return reduceNonZero(m[1] === '-' ? -num : num, den);
}

/**
 * Segment boundaries from an exact origin and exact per-segment durations.
 * Returns `durations.length + 1` boundaries: `origin`, `origin + d0`, `origin + d0 + d1`, ...
 * Each boundary is the exact cumulative rational sum; no previously quantized value
 * is ever summed, so rounding cannot accumulate (Requirement 4.6).
 */
export function cumulativeBoundaries(origin: Rational, durations: readonly Rational[]): Rational[] {
  const out: Rational[] = [origin];
  let acc = origin;
  for (const d of durations) {
    acc = add(acc, d);
    out.push(acc);
  }
  return out;
}

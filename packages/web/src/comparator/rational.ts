/**
 * Canonical text form of exact seconds, shared by the Sender_Expectation encoding and the structural
 * telemetry summaries. A value is `"<num>"` for an integer or `"<num>/<den>"` in lowest terms with
 * `den > 0`. BigInt never appears in JSON: every exact value is carried as this text.
 */
export interface Rat {
  readonly num: bigint;
  readonly den: bigint;
}

const RAT_RE = /^(-?\d+)(?:\/(\d+))?$/;

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/** Reduces `num/den`. Returns `null` for a zero denominator. */
export function makeRat(num: bigint, den: bigint): Rat | null {
  if (den === 0n) return null;
  const sign = den < 0n ? -1n : 1n;
  const g = gcd(num, den) || 1n;
  return { num: (sign * num) / g, den: (sign * den) / g };
}

/** Parses canonical or non-reduced rational text. Returns `null` when malformed. */
export function parseRatText(text: string): Rat | null {
  const m = RAT_RE.exec(text.trim());
  if (m === null) return null;
  return makeRat(BigInt(m[1]!), m[2] === undefined ? 1n : BigInt(m[2]));
}

export function ratText(r: Rat): string {
  return r.den === 1n ? r.num.toString() : `${r.num.toString()}/${r.den.toString()}`;
}

export function ratToSeconds(r: Rat): number {
  return Number(r.num) / Number(r.den);
}

export function ratsEqual(a: Rat, b: Rat): boolean {
  return a.num === b.num && a.den === b.den;
}

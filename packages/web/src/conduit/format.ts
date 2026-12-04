import type { Rational } from '@ghost-stream/core';

/** Exact rational seconds to a JS number, for drawing and readouts only. Never fed back into Core. */
export function ratToSeconds(r: Rational): number {
  return Number(r.num) / Number(r.den);
}

/** Two-decimal seconds, for example `3.25`. Tabular readouts use a fixed width of decimals. */
export function fmtS(seconds: number): string {
  return seconds.toFixed(2);
}

/** `[start, end)` with two decimals, the notation used for holes everywhere in the UI. */
export function fmtRange(start: number, end: number): string {
  return `[${fmtS(start)}, ${fmtS(end)})`;
}

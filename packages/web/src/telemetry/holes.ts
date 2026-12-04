import type { TimeRangeTuple } from './types';

/** Minimal `TimeRanges` shape, so tests can supply a plain fake. */
export interface TimeRangesLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

/**
 * Smallest gap between two consecutive `buffered` ranges that is reported as a hole, in seconds.
 *
 * Browsers already merge ranges separated by less than about one frame, and rounding of
 * timestamps leaves sub-millisecond seams, so anything at or below 50 ms is treated as contiguous.
 * The F1 hole is 1.25 s and the smallest A/V or segment-boundary effects of interest are far larger.
 */
export const HOLE_EPSILON_S = 0.05;

/** Copies a `TimeRanges` into plain `[start, end]` tuples. Never throws. */
export function readRanges(buffered: TimeRangesLike | null | undefined): TimeRangeTuple[] {
  const out: TimeRangeTuple[] = [];
  if (!buffered) return out;
  try {
    for (let i = 0; i < buffered.length; i++) {
      out.push([buffered.start(i), buffered.end(i)]);
    }
  } catch {
    // A detached media element can throw while the range list changes. Report what was readable.
  }
  return out;
}

/**
 * Holes are the intervals `[end of range i, start of range i+1)` whose width exceeds `epsilon`.
 * Ranges are expected sorted and non-overlapping, as `TimeRanges` guarantees.
 */
export function computeHoles(
  ranges: readonly TimeRangeTuple[],
  epsilon: number = HOLE_EPSILON_S,
): TimeRangeTuple[] {
  const holes: TimeRangeTuple[] = [];
  for (let i = 0; i + 1 < ranges.length; i++) {
    const end = ranges[i]![1];
    const nextStart = ranges[i + 1]![0];
    if (nextStart - end > epsilon) holes.push([end, nextStart]);
  }
  return holes;
}

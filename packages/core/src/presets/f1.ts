/**
 * F1 preset: TFDT clock jump with no `#EXT-X-DISCONTINUITY` (Requirements 8.1, 8.2, 8.3).
 *
 * `buildF1Recipe()` is a pure, fixed-value recipe for `donor-video-2s` (4 segments of 2.0 s, one video
 * track at timescale 1000). `analyzeF1Hole()` is a structural post-graft analysis: it reads the output
 * `tfdt` and `trun` sums only and makes no playback claim (Architecture Invariant 2).
 */
import type { GhostStreamOutput } from '../graft.js';
import type { TimelineRecipe } from '../recipe/index.js';
import { compare, fromTicks, subtract } from '../timeline/rational.js';
import type { Rational } from '../timeline/rational.js';

export const F1_DONOR_ID = 'donor-video-2s';
export const F1_RECIPE_VERSION = '1.0.0';

const VIDEO_TRACK_ID = 1;
/** `donor-video-2s` video track timescale (manifest `videoTimescale`). */
const TIMESCALE = 1000;
/** `tfdt` start per segment: 0, 3.25, 5.25, 7.25 s. Segment 2 jumps forward by 1.25 s. */
const TFDT_TICKS: readonly bigint[] = [0n, 3250n, 5250n, 7250n];
const SEGMENT_TICKS = 2000n;

/**
 * F1 recipe: 2.0 s segments whose `tfdt` starts are 0, 3.25, 5.25 and 7.25 s, with no discontinuity
 * and no gap tag on any segment. `baseShift` is 0 because every tick is already non-negative.
 */
export function buildF1Recipe(): TimelineRecipe {
  return {
    schemaVersion: 1,
    recipeVersion: F1_RECIPE_VERSION,
    faultExperiment: 'F1',
    donorId: F1_DONOR_ID,
    baseShift: { num: 0n, den: 1n },
    tracks: [{ trackId: VIDEO_TRACK_ID, timescale: TIMESCALE, tickBoundaries: [...TFDT_TICKS] }],
    segments: TFDT_TICKS.map(() => ({
      extinf: { num: 2n, den: 1n },
      sampleDurationTotal: SEGMENT_TICKS,
      discontinuity: false,
      gap: false,
    })),
  };
}

/** A structural timeline hole `[start, end)` in presentation seconds. */
export interface F1HoleAnalysis {
  /** End of the last sample before the jump, in seconds (inclusive lower bound of the hole). */
  start: Rational;
  /** `tfdt` of the segment after the jump, in seconds (exclusive upper bound of the hole). */
  end: Rational;
  /** `end - start`, in seconds. */
  duration: Rational;
  /** Index (0-based) of the segment that starts after the hole. */
  segmentIndex: number;
  evidenceLayer: 'structural';
}

/**
 * Report the first structural timeline hole in the primary track of `output`: the first segment `i`
 * whose `tfdt` is later than the end (`tfdt + sum(trun durations)`) of segment `i - 1`. A
 * preceding segment whose file is omitted (no recorded `trun` duration) is skipped.
 *
 * Returns `null` when the primary track is continuous or overlapping (for example after the
 * candidate patch is applied to the timeline, or for a non-F1 output). The result is tagged
 * `structural`: it is a statement about container timing, not about what a player does.
 */
export function analyzeF1Hole(output: GhostStreamOutput): F1HoleAnalysis | null {
  const track = output.trackTimings[0];
  if (track === undefined) return null;
  const ts = BigInt(track.donorTimescale);
  for (let i = 1; i < track.tfdtTicks.length; i++) {
    const prevDuration = track.sampleDurationTicks[i - 1]!;
    if (prevDuration === 0n) continue;
    const prevEnd = fromTicks(track.tfdtTicks[i - 1]! + prevDuration, ts);
    const start = fromTicks(track.tfdtTicks[i]!, ts);
    if (compare(start, prevEnd) > 0) {
      return {
        start: prevEnd,
        end: start,
        duration: subtract(start, prevEnd),
        segmentIndex: i,
        evidenceLayer: 'structural',
      };
    }
  }
  return null;
}

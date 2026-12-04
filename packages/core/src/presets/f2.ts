/**
 * F2 preset: phantom `#EXT-X-GAP` and its missing-segment counter-example (Requirements 9.1, 9.4).
 *
 * Both recipes use `donor-video-2s` with a continuous timeline (tfdt 0, 2, 4, 6 s). They differ in
 * the targeted segment only:
 * - phantom gap: `gap: true`, segment file present in the output;
 * - counter-example: `gap: false`, `sampleDurationTotal === OMITTED_SEGMENT_DURATION_TOTAL`, so the
 *   Grafter leaves the file out (`mediaSegments[i] === null`) while the playlist still lists its URI.
 */
import { OMITTED_SEGMENT_DURATION_TOTAL } from '../graft.js';
import type { TimelineRecipe } from '../recipe/index.js';

export const F2_DONOR_ID = 'donor-video-2s';
export const F2_RECIPE_VERSION = '1.0.0';

const VIDEO_TRACK_ID = 1;
/** `donor-video-2s` video track timescale (manifest `videoTimescale`). */
const TIMESCALE = 1000;
const SEGMENT_COUNT = 4;
const SEGMENT_TICKS = 2000n;

function checkIndex(targetSegmentIndex: number): void {
  if (!Number.isInteger(targetSegmentIndex) || targetSegmentIndex < 0 || targetSegmentIndex >= SEGMENT_COUNT) {
    throw new RangeError(
      `F2 target segment index must be an integer in [0, ${SEGMENT_COUNT - 1}], got ${String(targetSegmentIndex)}`,
    );
  }
}

function buildContinuousRecipe(
  targetSegmentIndex: number,
  target: { gap: boolean; sampleDurationTotal: bigint },
): TimelineRecipe {
  checkIndex(targetSegmentIndex);
  return {
    schemaVersion: 1,
    recipeVersion: F2_RECIPE_VERSION,
    faultExperiment: 'F2',
    donorId: F2_DONOR_ID,
    baseShift: { num: 0n, den: 1n },
    tracks: [
      {
        trackId: VIDEO_TRACK_ID,
        timescale: TIMESCALE,
        tickBoundaries: Array.from({ length: SEGMENT_COUNT }, (_, i) => BigInt(i) * SEGMENT_TICKS),
      },
    ],
    segments: Array.from({ length: SEGMENT_COUNT }, (_, i) => ({
      extinf: { num: 2n, den: 1n },
      sampleDurationTotal: i === targetSegmentIndex ? target.sampleDurationTotal : SEGMENT_TICKS,
      discontinuity: false,
      gap: i === targetSegmentIndex ? target.gap : false,
    })),
  };
}

/**
 * Phantom gap: the playlist tags segment `targetSegmentIndex` (0-based) with `#EXT-X-GAP` while its
 * file is present. Throws `RangeError` when the index is not an integer in `[0, 3]`.
 */
export function buildF2Recipe(targetSegmentIndex: number): TimelineRecipe {
  return buildContinuousRecipe(targetSegmentIndex, { gap: true, sampleDurationTotal: SEGMENT_TICKS });
}

/**
 * Counter-example: segment `targetSegmentIndex` (0-based) is listed in the playlist with no
 * `#EXT-X-GAP` tag and its file is omitted from the output. Throws `RangeError` when the index is
 * not an integer in `[0, 3]`.
 */
export function buildF2CounterExampleRecipe(targetSegmentIndex: number): TimelineRecipe {
  return buildContinuousRecipe(targetSegmentIndex, {
    gap: false,
    sampleDurationTotal: OMITTED_SEGMENT_DURATION_TOTAL,
  });
}

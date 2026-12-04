/**
 * F5 presets: absorbed large jump and `+2.00 s` version boundary (Requirements 12.1, 12.2).
 *
 * Both recipes use `donor-video-2s` (4 segments of 2.0 s, video timescale 1000) and carry NO
 * `#EXT-X-DISCONTINUITY` tag. A contiguous timeline would start segments at 0, 2, 4, 6 s. Each F5
 * recipe moves segment 2 and every later segment forward by the jump, as F1 does with 1.25 s:
 *
 * - absorbed jump (+30.0 s): 0, 32, 34, 36 s. The negative control paired with F1.
 * - boundary (+2.00 s, equal to the segment duration): 0, 4, 6, 8 s. Sits on the `>` vs `>=`
 *   threshold hypothesis for `hls.js` 1.6.13 vs 1.7.4, which stays a hypothesis until a runtime's recorded
 *   evidence supports it (Requirement 12.5). These builders make no playback claim.
 */
import type { TimelineRecipe } from '../recipe/index.js';

export const F5_DONOR_ID = 'donor-video-2s';
export const F5_RECIPE_VERSION = '1.0.0';

const VIDEO_TRACK_ID = 1;
/** `donor-video-2s` video track timescale (manifest `videoTimescale`); also the recipe timescale. */
const TIMESCALE = 1000;
const SEGMENT_COUNT = 4;
const SEGMENT_TICKS = 2000n;

/** Forward `tfdt` jump of the absorbed-jump preset: 30.0 s in ticks of 1/1000 s. */
export const F5_ABSORBED_JUMP_TICKS = 30_000n;
/** Forward `tfdt` jump of the boundary preset: 2.00 s, exactly one segment duration. */
export const F5_BOUNDARY_JUMP_TICKS = 2000n;

/** Segment `i` starts at `i * 2.0 s`, plus `jump` for every segment after the first. */
function buildF5Recipe(jumpTicks: bigint): TimelineRecipe {
  const tickBoundaries: bigint[] = [];
  for (let i = 0; i < SEGMENT_COUNT; i++) {
    tickBoundaries.push(BigInt(i) * SEGMENT_TICKS + (i === 0 ? 0n : jumpTicks));
  }
  return {
    schemaVersion: 1,
    recipeVersion: F5_RECIPE_VERSION,
    faultExperiment: 'F5',
    donorId: F5_DONOR_ID,
    baseShift: { num: 0n, den: 1n },
    tracks: [{ trackId: VIDEO_TRACK_ID, timescale: TIMESCALE, tickBoundaries }],
    segments: tickBoundaries.map(() => ({
      extinf: { num: 2n, den: 1n },
      sampleDurationTotal: SEGMENT_TICKS,
      discontinuity: false,
      gap: false,
    })),
  };
}

/** F5 absorbed-jump recipe: `tfdt` starts 0, 32, 34, 36 s (+30.0 s at segment 2), no discontinuity tag. */
export function buildF5AbsorbedJumpRecipe(): TimelineRecipe {
  return buildF5Recipe(F5_ABSORBED_JUMP_TICKS);
}

/** F5 boundary recipe: `tfdt` starts 0, 4, 6, 8 s (+2.00 s at segment 2, equal to the segment duration), no discontinuity tag. */
export function buildF5BoundaryRecipe(): TimelineRecipe {
  return buildF5Recipe(F5_BOUNDARY_JUMP_TICKS);
}

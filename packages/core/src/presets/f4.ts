/**
 * F4 preset: `EXTINF` vs media duration divergence (Requirements 11.1, 11.2).
 *
 * `buildF4Recipe()` sets each segment's playlist `EXTINF` and its media duration (the sum of `trun`
 * sample durations, `sampleDurationTotal`) independently, on `donor-video-2s`. The `tfdt` of every
 * segment is the cumulative MEDIA duration of the segments before it, so the media timeline itself is
 * continuous and the only fault is the disagreement between playlist and media bounds (no F1-style hole).
 * `analyzeBounds()` is a structural post-graft analysis and makes no playback claim (Architecture
 * Invariant 2): which segment a player picks on a cold or warm seek is measured elsewhere.
 */
import type { GhostStreamOutput } from '../graft.js';
import type { TimelineRecipe } from '../recipe/index.js';
import { ZERO, add, fromTicks } from '../timeline/rational.js';
import type { Rational } from '../timeline/rational.js';

export const F4_DONOR_ID = 'donor-video-2s';
export const F4_RECIPE_VERSION = '1.0.0';

const VIDEO_TRACK_ID = 1;
/** `donor-video-2s` video track timescale (manifest `videoTimescale`); also the recipe timescale. */
const TIMESCALE = 1000;
const SEGMENT_COUNT = 4;
const DEFAULT_EXTINF: Rational = { num: 2n, den: 1n };
/** Donor segment media duration: 2.0 s in ticks of {@link TIMESCALE}. */
const DEFAULT_MEDIA_TICKS = 2000n;

/** Canonical F4 media durations in ticks of 1/1000 s: segment 2 holds 3.0 s of media under `EXTINF` 2.0 s. */
export const F4_PRESET_MEDIA_DURATION_TICKS: readonly bigint[] = [2000n, 3000n, 2000n, 2000n];

/**
 * Build an F4 recipe for `donor-video-2s` (4 segments).
 *
 * @param extinfOverrides Per-segment `EXTINF` in seconds, by position. Missing entries default to 2.0 s.
 * @param mediaDurationOverrides Per-segment media duration (the `trun` duration sum), by position, in
 *   ticks of 1/1000 s (the donor video timescale). Missing entries default to 2000. The Grafter spreads
 *   the value exactly over the donor samples, so `mdat` bytes stay identical to the donor.
 *
 * With no overrides the recipe has no divergence. Use {@link buildF4PresetRecipe} for the canonical one.
 * Throws `RangeError` (programmer error) for more than 4 entries, a non-positive `EXTINF`, or a
 * media duration `<= 0` (`0n` is reserved by the Grafter to mark an omitted segment file).
 */
export function buildF4Recipe(
  extinfOverrides: readonly Rational[] = [],
  mediaDurationOverrides: readonly bigint[] = [],
): TimelineRecipe {
  if (extinfOverrides.length > SEGMENT_COUNT) {
    throw new RangeError(`F4 has ${SEGMENT_COUNT} segments, got ${extinfOverrides.length} EXTINF overrides`);
  }
  if (mediaDurationOverrides.length > SEGMENT_COUNT) {
    throw new RangeError(
      `F4 has ${SEGMENT_COUNT} segments, got ${mediaDurationOverrides.length} media duration overrides`,
    );
  }
  const extinf: Rational[] = [];
  const media: bigint[] = [];
  for (let i = 0; i < SEGMENT_COUNT; i++) {
    const e = extinfOverrides[i] ?? DEFAULT_EXTINF;
    if (e.den <= 0n || e.num <= 0n) throw new RangeError(`EXTINF override ${i} must be > 0`);
    const m = mediaDurationOverrides[i] ?? DEFAULT_MEDIA_TICKS;
    if (m <= 0n) throw new RangeError(`media duration override ${i} must be > 0`);
    extinf.push({ num: e.num, den: e.den });
    media.push(m);
  }

  // tfdt of segment i = media duration of segments 0..i-1, so the media timeline stays continuous.
  const tickBoundaries: bigint[] = [];
  let acc = 0n;
  for (const m of media) {
    tickBoundaries.push(acc);
    acc += m;
  }

  return {
    schemaVersion: 1,
    recipeVersion: F4_RECIPE_VERSION,
    faultExperiment: 'F4',
    donorId: F4_DONOR_ID,
    baseShift: { num: 0n, den: 1n },
    tracks: [{ trackId: VIDEO_TRACK_ID, timescale: TIMESCALE, tickBoundaries }],
    segments: extinf.map((e, i) => ({
      extinf: e,
      sampleDurationTotal: media[i]!,
      discontinuity: false,
      gap: false,
    })),
  };
}

/**
 * Canonical F4 preset: every `EXTINF` is 2.0 s while segment 2 holds 3.0 s of media. Playlist bounds
 * are 2, 4, 6, 8 s and media bounds are 2, 5, 7, 9 s, so a seek target of 4.5 s falls in segment 3 by
 * the playlist and in segment 2 by the media.
 */
export function buildF4PresetRecipe(): TimelineRecipe {
  return buildF4Recipe([], [...F4_PRESET_MEDIA_DURATION_TICKS]);
}

/** Cumulative bounds per segment, in exact seconds. Entry `i` is the END of segment `i` (its start is entry `i - 1`, or 0). */
export interface F4BoundsAnalysis {
  /** Cumulative `EXTINF` of segments `0..i` (what a player knows before it parses any media). */
  playlistBounds: Rational[];
  /** Cumulative sum of the primary track `trun` durations of segments `0..i` (what the parsed media says). */
  mediaBounds: Rational[];
  evidenceLayer: 'structural';
}

/**
 * Report cumulative playlist bounds (from `EXTINF`) and cumulative media bounds (from the output
 * `trun` duration sums of the primary track) for each segment. Both arrays have one entry per
 * playlist segment. An omitted segment file contributes 0 to the media bounds. Tagged `structural`.
 */
export function analyzeBounds(output: GhostStreamOutput): F4BoundsAnalysis {
  const track = output.trackTimings[0];
  const ts = BigInt(track?.donorTimescale ?? 1);

  const playlistBounds: Rational[] = [];
  const mediaBounds: Rational[] = [];
  let playlist = ZERO;
  let media = ZERO;
  output.playlist.segments.forEach((segment, i) => {
    playlist = add(playlist, segment.extinf);
    media = add(media, fromTicks(track?.sampleDurationTicks[i] ?? 0n, ts));
    playlistBounds.push(playlist);
    mediaBounds.push(media);
  });
  return { playlistBounds, mediaBounds, evidenceLayer: 'structural' };
}

/**
 * Recipe_Extractor (Requirement 5; task 6.2).
 *
 * `extractRecipe` derives a public {@link TimelineRecipe} from a {@link ParsedCustomerStream}.
 * That input type is the privacy boundary: it carries only per-track timescales (`mdhd`), per-segment
 * `tfdt` and summed sample durations (`tfhd`/`trun`/`trex`, already resolved by the ISO-BMFF parser),
 * and the playlist's `EXTINF` / `EXT-X-DISCONTINUITY` / `EXT-X-GAP` facts. It has no field for `mdat`
 * bytes, `udta`/`meta` contents, filenames, or URIs, so the extractor has no code path that could copy
 * them into the recipe (Requirement 5.2).
 *
 * {@link buildParsedCustomerStream} is the one place that reads parser output. It reads track IDs and
 * timescales, `tfdt`, and `SampleTiming.duration` only. It never reads `mdatByteRange`, `rawBoxes`,
 * `PlaylistSegment.uri`, `mapUri`, or `unmodeledTags`.
 *
 * Conventions:
 * - Every Fault_Experiment needs an `EXTINF` for every segment and a `tfdt` for every track in every
 *   segment (the recipe carries both for all of F1-F5). A missing one returns a {@link RecipeError} whose
 *   `field` names it, for example `segments[2].extinf` or `segments[1].tracks[trackId=2].tfdt`.
 * - `tickBoundaries` are raw customer `tfdt` values. No per-track zero-origin is applied (Requirement 1.9).
 * - F3: the audio track is `f3Tracks.audioTrackId`, the video track `f3Tracks.videoTrackId` (defaults: the
 *   first and second track of the stream). `offset` is the first AV_Delta and `drift` the mean per-segment
 *   change of AV_Delta, both exact rationals. The recipe's audio `tickBoundaries` are stored WITHOUT the
 *   skew (`raw - quantize(offset + drift * k)`), because the Grafter re-applies `offset + drift * k`
 *   (Requirement 10.1). The stored baseline is an integer tick count, so re-adding the exact skew gives the
 *   customer's raw audio `tfdt` to within the rounding of that baseline (at most half a tick).
 * - `baseShift` comes from `computeCommonOriginAndBaseShift` on the raw ticks of all tracks; it is 0 when no
 *   output tick would be negative (Requirements 4.8, 4.9, 5.8). For F3 it comes from `computeF3Timing`, the
 *   same function the Grafter uses: the Common_Origin is taken from the un-skewed baseline, so a negative
 *   offset or drift yields a positive baseShift instead of moving the origin onto the audio track.
 *
 * Pure TypeScript: no `node:*`, no DOM. Expected failures are returned, never thrown.
 */
import type { ParsedPlaylist } from '../hls/parse.js';
import type { ParsedInit, ParsedSegment } from '../isobmff/types.js';
import { computeCommonOriginAndBaseShift } from '../timeline/common-origin.js';
import type { BaseShiftResult } from '../timeline/common-origin.js';
import { computeF3Timing } from '../timeline/f3-skew.js';
import {
  ZERO,
  add,
  fromTicks,
  reduceNonZero,
  scale,
  subtract,
  type Rational,
} from '../timeline/rational.js';
import { MAX_TICKS_U64, quantizeHalfUp } from '../timeline/to-timescale.js';
import {
  normalizeRecipe,
  type FaultExperimentId,
  type RecipeError,
  type TimelineRecipe,
  type TimelineRecipeSegment,
  type TimelineRecipeTrack,
} from './index.js';

// ---------------------------------------------------------------------------
// Input: timing facts only
// ---------------------------------------------------------------------------

/** One track of the customer init segment: ID and `mdhd` timescale. */
export interface CustomerTrackTiming {
  readonly trackId: number;
  /** Ticks per second (`mdhd`). */
  readonly timescale: number;
}

/** One track's timing inside one customer media segment. */
export interface CustomerSegmentTrackTiming {
  readonly trackId: number;
  /** `tfdt` `baseMediaDecodeTime` of the first `traf` of this track; `null` when the segment has none. */
  readonly tfdt: bigint | null;
  /** Sum of resolved sample durations (`trun`, else `tfhd`, else `trex`) over every `traf` of this track. */
  readonly sampleDurationTotal: bigint;
}

/** One customer segment: playlist tags and per-track timing. No URI, filename, or payload. */
export interface CustomerSegmentTiming {
  /** Exact `EXTINF` seconds; `null` when the playlist gave none for this segment. */
  readonly extinf: Rational | null;
  readonly discontinuity: boolean;
  readonly gap: boolean;
  readonly tracks: readonly CustomerSegmentTrackTiming[];
}

/**
 * The extractor's only input. Built from box headers, `mdhd`/`tfhd`/`tfdt`/`trun`/`trex` timing, and
 * playlist tags. It deliberately has no place for `mdat` bytes, `udta`, `meta`, filenames, or URIs.
 */
export interface ParsedCustomerStream {
  /** Tracks in init-segment order. */
  readonly tracks: readonly CustomerTrackTiming[];
  /** Segments in playlist order. */
  readonly segments: readonly CustomerSegmentTiming[];
}

export interface ExtractRecipeOptions {
  /** Public donor ID. Default: `donor-av-beat` for F3, otherwise `donor-video-2s`. */
  readonly donorId?: string;
  /** Default `1.0.0`. */
  readonly recipeVersion?: string;
  /** F3 only. Default: first track is video, second track is audio. */
  readonly f3Tracks?: { readonly videoTrackId: number; readonly audioTrackId: number };
}

export const DEFAULT_RECIPE_VERSION = '1.0.0';

const FAULT_IDS: readonly FaultExperimentId[] = ['F1', 'F2', 'F3', 'F4', 'F5'];
const MAX_UINT32 = 0xffff_ffff;

const fail = (field: string, message: string): RecipeError => ({
  kind: 'RecipeError',
  field,
  message,
});

// ---------------------------------------------------------------------------
// Building the input from parser output
// ---------------------------------------------------------------------------

/**
 * Reduce parser output to a {@link ParsedCustomerStream}.
 *
 * `segments[i]` is the parsed media segment for `playlist.segments[i]`, or `null` when that segment's
 * file is absent (its `tfdt` is then reported missing by {@link extractRecipe}). URIs, filenames,
 * unmodeled tags, raw boxes, and `mdat` byte ranges are not read.
 */
export function buildParsedCustomerStream(
  init: ParsedInit,
  playlist: ParsedPlaylist,
  segments: ReadonlyArray<ParsedSegment | null>,
): ParsedCustomerStream | RecipeError {
  if (segments.length !== playlist.segments.length) {
    return fail(
      'segments',
      `playlist lists ${playlist.segments.length} segments but ${segments.length} parsed media segments were supplied`,
    );
  }
  const tracks: CustomerTrackTiming[] = init.tracks.map((t) => ({
    trackId: t.trackId,
    timescale: t.mdhdTimescale,
  }));

  const out: CustomerSegmentTiming[] = [];
  for (let i = 0; i < playlist.segments.length; i++) {
    const entry = playlist.segments[i];
    if (entry === undefined) continue;
    const media = segments[i] ?? null;
    const tfdt = new Map<number, bigint>();
    const total = new Map<number, bigint>();
    if (media !== null) {
      for (const moof of media.moofs) {
        for (const traf of moof.trafs) {
          if (!tracks.some((t) => t.trackId === traf.trackId)) continue;
          if (!tfdt.has(traf.trackId)) tfdt.set(traf.trackId, traf.tfdt.baseMediaDecodeTime);
          let sum = total.get(traf.trackId) ?? 0n;
          for (const trun of traf.truns) for (const s of trun.samples) sum += s.duration;
          total.set(traf.trackId, sum);
        }
      }
    }
    out.push({
      extinf: entry.extinf,
      discontinuity: entry.discontinuity,
      gap: entry.gap,
      tracks: tracks.map((t) => ({
        trackId: t.trackId,
        tfdt: tfdt.get(t.trackId) ?? null,
        sampleDurationTotal: total.get(t.trackId) ?? 0n,
      })),
    });
  }
  return { tracks, segments: out };
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/**
 * Extract the public {@link TimelineRecipe} for `faultExperiment` (`F1` to `F5`) from a customer stream
 * (Requirements 5.1, 5.2, 5.3, 5.6, 5.8). The result has passed {@link normalizeRecipe}, so every
 * rational is in lowest terms and the same timing structure always gives the same canonical JSON.
 *
 * Returns a {@link RecipeError} for an unknown fault ID, an empty stream, an invalid timescale, a missing
 * `EXTINF` or `tfdt` (naming it), a tick value outside `[0, 2^64 - 1]`, an F3 stream without two distinct
 * tracks, or a timeline for which Timeline_Arithmetic finds no valid baseShift.
 */
export function extractRecipe(
  customerStream: ParsedCustomerStream,
  faultExperiment: string,
  options: ExtractRecipeOptions = {},
): TimelineRecipe | RecipeError {
  if (!FAULT_IDS.includes(faultExperiment as FaultExperimentId)) {
    return fail('faultExperiment', 'expected one of F1, F2, F3, F4, F5');
  }
  const fault = faultExperiment as FaultExperimentId;
  const { tracks, segments } = customerStream;

  if (tracks.length === 0) return fail('tracks', 'customer stream has no tracks');
  if (segments.length === 0) return fail('segments', 'customer stream has no segments');
  for (let t = 0; t < tracks.length; t++) {
    const track = tracks[t];
    if (
      track === undefined ||
      !Number.isInteger(track.timescale) ||
      track.timescale < 1 ||
      track.timescale > MAX_UINT32
    ) {
      return fail(`tracks[${t}].timescale`, `expected an integer in [1, ${MAX_UINT32}]`);
    }
  }

  // Required timing: EXTINF per segment, tfdt per track per segment.
  const ticksByTrack = new Map<number, bigint[]>();
  for (const t of tracks) ticksByTrack.set(t.trackId, []);
  const extinfs: Rational[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === undefined) continue;
    if (seg.extinf === null) {
      return fail(`segments[${i}].extinf`, `missing EXTINF for segment ${i}`);
    }
    extinfs.push(seg.extinf);
    for (const t of tracks) {
      const timing = seg.tracks.find((x) => x.trackId === t.trackId);
      const tfdt = timing?.tfdt ?? null;
      if (tfdt === null) {
        return fail(
          `segments[${i}].tracks[trackId=${t.trackId}].tfdt`,
          `missing tfdt for track ${t.trackId} in segment ${i}`,
        );
      }
      if (tfdt < 0n || tfdt > MAX_TICKS_U64) {
        return fail(
          `segments[${i}].tracks[trackId=${t.trackId}].tfdt`,
          'tfdt must be within [0, 2^64-1]',
        );
      }
      ticksByTrack.get(t.trackId)?.push(tfdt);
    }
  }

  const shiftFailure = (e: { message: string; trackId?: number }): RecipeError =>
    fail(e.trackId !== undefined ? `tracks[trackId=${e.trackId}]` : 'tracks', e.message);

  // Common_Origin and baseShift over the raw ticks of every track (Requirements 4.5, 4.8, 4.9).
  // F3 computes its own below, from the un-skewed baseline, exactly as the Grafter does.
  let shift: BaseShiftResult | undefined;
  if (fault !== 'F3') {
    const generic = computeCommonOriginAndBaseShift({
      tracks: tracks.map((t) => ({
        trackId: t.trackId,
        timescale: BigInt(t.timescale),
        unshiftedTicks: ticksByTrack.get(t.trackId) ?? [],
      })),
    });
    if ('kind' in generic) return shiftFailure(generic);
    shift = generic;
  }

  // Recipe tracks. For F3 the audio track is stored without its skew.
  let f3: TimelineRecipe['f3'];
  const boundaries = new Map<number, bigint[]>();
  for (const t of tracks) boundaries.set(t.trackId, [...(ticksByTrack.get(t.trackId) ?? [])]);

  const primary = tracks[0];
  if (primary === undefined) return fail('tracks', 'customer stream has no tracks');
  let primaryTrackId = primary.trackId;

  if (fault === 'F3') {
    const videoId = options.f3Tracks?.videoTrackId ?? tracks[0]?.trackId;
    const audioId = options.f3Tracks?.audioTrackId ?? tracks[1]?.trackId;
    const video = tracks.find((t) => t.trackId === videoId);
    const audio = tracks.find((t) => t.trackId === audioId);
    if (video === undefined || audio === undefined || video.trackId === audio.trackId) {
      return fail('f3Tracks', 'F3 needs two distinct tracks (video and audio) in the customer stream');
    }
    const v = ticksByTrack.get(video.trackId) ?? [];
    const a = ticksByTrack.get(audio.trackId) ?? [];
    const deltas = a.map((tick, k) =>
      subtract(
        fromTicks(tick, BigInt(audio.timescale)),
        fromTicks(v[k] ?? 0n, BigInt(video.timescale)),
      ),
    );
    const first = deltas[0] ?? ZERO;
    const last = deltas[deltas.length - 1] ?? ZERO;
    const n = deltas.length;
    const drift =
      n > 1
        ? (() => {
            const d = subtract(last, first);
            return reduceNonZero(d.num, d.den * BigInt(n - 1));
          })()
        : ZERO;
    f3 = { offset: first, drift };

    const baseline: bigint[] = [];
    for (let k = 0; k < n; k++) {
      const skewTicks = quantizeHalfUp(
        add(first, scale(drift, BigInt(k))),
        BigInt(audio.timescale),
      ).ticks;
      const base = (a[k] ?? 0n) - skewTicks;
      if (base < 0n || base > MAX_TICKS_U64) {
        return fail(
          `tracks[trackId=${audio.trackId}].tickBoundaries[${k}]`,
          'audio tfdt minus the extracted F3 skew is outside [0, 2^64-1]',
        );
      }
      baseline.push(base);
    }
    boundaries.set(audio.trackId, baseline);
    primaryTrackId = video.trackId;

    // baseShift: the same computation the Grafter runs on this recipe (`computeF3Timing`): origin from
    // the un-skewed baseline, `offset + drift * k` added exactly to audio, one quantization, one joint
    // baseShift. A recipe extracted here therefore never fails the Grafter's baseShift check (10.9).
    const f3Shift = computeF3Timing({
      tracks: tracks.map((t) => ({
        trackId: t.trackId,
        timescale: BigInt(t.timescale),
        baselineTicks: boundaries.get(t.trackId) ?? [],
      })),
      audioTrackId: audio.trackId,
      offset: first,
      drift,
    });
    if ('kind' in f3Shift) return shiftFailure(f3Shift);
    shift = f3Shift;
  }
  if (shift === undefined) return fail('tracks', 'could not compute baseShift');

  const recipeTracks: TimelineRecipeTrack[] = tracks.map((t) => ({
    trackId: t.trackId,
    timescale: t.timescale,
    tickBoundaries: boundaries.get(t.trackId) ?? [],
  }));

  const recipeSegments: TimelineRecipeSegment[] = segments.map((seg, i) => ({
    extinf: extinfs[i] ?? ZERO,
    sampleDurationTotal:
      seg.tracks.find((x) => x.trackId === primaryTrackId)?.sampleDurationTotal ?? 0n,
    discontinuity: seg.discontinuity,
    gap: seg.gap,
  }));

  const recipe: Record<string, unknown> = {
    schemaVersion: 1,
    recipeVersion: options.recipeVersion ?? DEFAULT_RECIPE_VERSION,
    faultExperiment: fault,
    donorId: options.donorId ?? (fault === 'F3' ? 'donor-av-beat' : 'donor-video-2s'),
    baseShift: shift.baseShiftSeconds,
    tracks: recipeTracks,
    segments: recipeSegments,
  };
  if (f3 !== undefined) recipe['f3'] = f3;

  return normalizeRecipe(recipe);
}

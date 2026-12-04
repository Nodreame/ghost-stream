/**
 * Conduit model: per-segment lane data for the timeline graft conduit (task 16.4;
 * Requirements 18.4, 21.2).
 *
 * Two STRUCTURAL lanes are built here, from container and playlist facts only:
 *
 *  - Lane A, "Playlist expected": cumulative `EXTINF` boundaries of the parsed playlist.
 *  - Lane B, "Container sampled": per track, `tfdt` start plus the sum of sample durations (the
 *    decode timeline, exact `BigInt` ticks converted at the edge).
 *
 * Lane C, "Player presented", lives in `./presented.ts` because its only legal source is the
 * Telemetry_Collector. Nothing in this file imports telemetry, so a structural item can never be
 * mistaken for an observation (Architecture Invariant 2). Every item carries its `layer`.
 *
 * Inputs:
 *  - a `GhostStreamOutput` (public donor bytes, public timing): lane A uses Core's `analyzeBounds`,
 *    lane B uses `output.trackTimings`;
 *  - a `ParsedCustomerStream` (timing facts parsed from a sample VFS on the sender's machine, see
 *    `./sample.ts`): same lanes from the same facts.
 */
import { add, analyzeBounds, compare, fromTicks, subtract, ZERO } from '@ghost-stream/core';
import type { GhostStreamOutput, ParsedCustomerStream, Rational } from '@ghost-stream/core';
import { fmtRange, ratToSeconds } from './format';

export const LANE_TITLES = {
  expected: 'Playlist expected',
  sampled: 'Container sampled',
  presented: 'Player presented',
} as const;

/** Lane A item: where the playlist says a segment starts and ends. Structural. */
export interface ExpectedItem {
  readonly layer: 'structural';
  readonly startS: number;
  readonly endS: number;
  readonly extinfS: number | null;
  /** `#EXT-X-DISCONTINUITY` precedes this segment in the playlist. */
  readonly discontinuity: boolean;
  /** `#EXT-X-GAP` precedes this segment in the playlist. */
  readonly gap: boolean;
}

/** Lane B item: one track's container timing for one segment. Structural. */
export interface SampledItem {
  readonly layer: 'structural';
  readonly trackId: number;
  readonly timescale: number;
  /** `null` when the segment file (or its `tfdt`) is absent. */
  readonly tfdtTicks: bigint | null;
  readonly durationTicks: bigint;
  readonly startS: number | null;
  readonly endS: number | null;
}

/** A structural timeline hole `[startS, endS)` before a segment, on the primary track. */
export interface HoleItem {
  readonly layer: 'structural';
  readonly trackId: number;
  readonly startS: number;
  readonly endS: number;
  readonly durationS: number;
  /** Index of the segment that starts after the hole. */
  readonly segmentIndex: number;
  /** `[start, end)` text, for example `[2.00, 3.25)`. */
  readonly rangeText: string;
  /**
   * What the playlist says about the hole. `patch` means the Candidate_Patch's discontinuity is
   * present before this segment, `playlist-tag` means some other `#EXT-X-DISCONTINUITY` is. Both
   * are statements about the playlist, not about playback.
   */
  readonly bridgedBy: 'patch' | 'playlist-tag' | null;
}

/** Where the Candidate_Patch inserts (pending) or has inserted (applied) its discontinuity. Structural. */
export interface PatchMarker {
  readonly layer: 'structural';
  readonly tag: '#EXT-X-DISCONTINUITY';
  readonly segmentIndex: number;
  /** The real diff field from `applyCandidatePatch`, for example `segments[1].discontinuity`. */
  readonly field: string;
  readonly before: string;
  readonly after: string;
  /** `applied` only when the model's own playlist carries the tag at `segmentIndex`. */
  readonly status: 'pending' | 'applied';
}

export interface ConduitSegment {
  readonly index: number;
  /** Display name. Never a file name or URI, so no private path reaches the DOM. */
  readonly label: string;
  readonly expected: ExpectedItem;
  readonly sampled: readonly SampledItem[];
  /** Hole between the previous segment and this one on the primary track, or `null`. */
  readonly holeBefore: HoleItem | null;
}

export interface ConduitModel {
  readonly segments: readonly ConduitSegment[];
  readonly holes: readonly HoleItem[];
  readonly patch: PatchMarker | null;
  /** True when the patch marker is `applied` (the model describes the patched stream). */
  readonly patched: boolean;
  /** Largest time on any structural lane, seconds. The drawing axis runs from 0 to this. */
  readonly axisEndS: number;
  readonly primaryTrackId: number | null;
}

/** The subset of Core's `PatchDiff` this module reads. */
export interface PatchDiffLike {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface BuildConduitOptions {
  /** The real diff from `applyCandidatePatch`. Without it, no patch marker is drawn. */
  readonly patchDiff?: PatchDiffLike | null;
}

interface TrackSeries {
  readonly trackId: number;
  readonly timescale: number;
  readonly tfdt: ReadonlyArray<bigint | null>;
  readonly durations: readonly bigint[];
}

interface Normalized {
  readonly flags: ReadonlyArray<{ readonly discontinuity: boolean; readonly gap: boolean }>;
  readonly extinf: ReadonlyArray<Rational | null>;
  /** End of each segment on the playlist timeline. */
  readonly expectedEnds: readonly Rational[];
  readonly tracks: readonly TrackSeries[];
}

const isGhostOutput = (input: GhostStreamOutput | ParsedCustomerStream): input is GhostStreamOutput =>
  'trackTimings' in input;

function normalizeGhost(output: GhostStreamOutput): Normalized {
  const segments = output.playlist.segments;
  return {
    flags: segments.map((s) => ({ discontinuity: s.discontinuity, gap: s.gap })),
    extinf: segments.map((s) => s.extinf),
    expectedEnds: analyzeBounds(output).playlistBounds,
    tracks: output.trackTimings.map((t) => ({
      trackId: t.trackId,
      timescale: t.donorTimescale,
      tfdt: t.tfdtTicks,
      durations: t.sampleDurationTicks,
    })),
  };
}

function normalizeCustomer(stream: ParsedCustomerStream): Normalized {
  const ends: Rational[] = [];
  let cumulative = ZERO;
  for (const segment of stream.segments) {
    cumulative = add(cumulative, segment.extinf ?? ZERO);
    ends.push(cumulative);
  }
  return {
    flags: stream.segments.map((s) => ({ discontinuity: s.discontinuity, gap: s.gap })),
    extinf: stream.segments.map((s) => s.extinf),
    expectedEnds: ends,
    tracks: stream.tracks.map((track) => ({
      trackId: track.trackId,
      timescale: track.timescale,
      tfdt: stream.segments.map((s) => s.tracks.find((t) => t.trackId === track.trackId)?.tfdt ?? null),
      durations: stream.segments.map(
        (s) => s.tracks.find((t) => t.trackId === track.trackId)?.sampleDurationTotal ?? 0n,
      ),
    })),
  };
}

const DISCONTINUITY_FIELD = /^segments\[(\d+)\]\.discontinuity$/;

/** Builds the patch marker from the real Candidate_Patch diff, or `null` for a different patch kind. */
function patchMarker(diff: PatchDiffLike | null | undefined, flags: Normalized['flags']): PatchMarker | null {
  if (diff === null || diff === undefined) return null;
  const match = DISCONTINUITY_FIELD.exec(diff.field);
  if (match === null) return null;
  const segmentIndex = Number(match[1]);
  if (!Number.isInteger(segmentIndex) || segmentIndex >= flags.length) return null;
  return {
    layer: 'structural',
    tag: '#EXT-X-DISCONTINUITY',
    segmentIndex,
    field: diff.field,
    before: String(diff.before),
    after: String(diff.after),
    status: flags[segmentIndex]!.discontinuity ? 'applied' : 'pending',
  };
}

/** Pure: lanes A and B, holes, and the patch marker for one stream. Every item is `structural`. */
export function buildConduitModel(
  input: GhostStreamOutput | ParsedCustomerStream,
  options: BuildConduitOptions = {},
): ConduitModel {
  const norm = isGhostOutput(input) ? normalizeGhost(input) : normalizeCustomer(input);
  const marker = patchMarker(options.patchDiff, norm.flags);
  const primary = norm.tracks[0] ?? null;
  const segments: ConduitSegment[] = [];
  const holes: HoleItem[] = [];
  let axisEndS = 0;
  let prevEnd: Rational = ZERO;
  for (let i = 0; i < norm.flags.length; i++) {
    const end = norm.expectedEnds[i] ?? prevEnd;
    const flags = norm.flags[i]!;
    const extinf = norm.extinf[i] ?? null;
    const expected: ExpectedItem = {
      layer: 'structural',
      startS: ratToSeconds(prevEnd),
      endS: ratToSeconds(end),
      extinfS: extinf === null ? null : ratToSeconds(extinf),
      discontinuity: flags.discontinuity,
      gap: flags.gap,
    };
    prevEnd = end;
    axisEndS = Math.max(axisEndS, expected.endS);

    const sampled: SampledItem[] = norm.tracks.map((track) => {
      const tfdt = track.tfdt[i] ?? null;
      const duration = track.durations[i] ?? 0n;
      const ts = BigInt(track.timescale);
      const start = tfdt === null ? null : fromTicks(tfdt, ts);
      const endR = start === null ? null : add(start, fromTicks(duration, ts));
      const item: SampledItem = {
        layer: 'structural',
        trackId: track.trackId,
        timescale: track.timescale,
        tfdtTicks: tfdt,
        durationTicks: duration,
        startS: start === null ? null : ratToSeconds(start),
        endS: endR === null ? null : ratToSeconds(endR),
      };
      if (item.endS !== null) axisEndS = Math.max(axisEndS, item.endS);
      return item;
    });

    let holeBefore: HoleItem | null = null;
    if (primary !== null && i > 0) {
      const prevTfdt = primary.tfdt[i - 1] ?? null;
      const prevDuration = primary.durations[i - 1] ?? 0n;
      const tfdt = primary.tfdt[i] ?? null;
      // A previous segment with no recorded duration (omitted file) cannot define a hole edge.
      if (prevTfdt !== null && tfdt !== null && prevDuration > 0n) {
        const ts = BigInt(primary.timescale);
        const holeStart = fromTicks(prevTfdt + prevDuration, ts);
        const holeEnd = fromTicks(tfdt, ts);
        if (compare(holeEnd, holeStart) > 0) {
          const startS = ratToSeconds(holeStart);
          const endS = ratToSeconds(holeEnd);
          holeBefore = {
            layer: 'structural',
            trackId: primary.trackId,
            startS,
            endS,
            durationS: ratToSeconds(subtract(holeEnd, holeStart)),
            segmentIndex: i,
            rangeText: fmtRange(startS, endS),
            bridgedBy: !flags.discontinuity
              ? null
              : marker !== null && marker.segmentIndex === i && marker.status === 'applied'
                ? 'patch'
                : 'playlist-tag',
          };
          holes.push(holeBefore);
        }
      }
    }

    segments.push({ index: i, label: `Segment ${i + 1}`, expected, sampled, holeBefore });
  }

  return {
    segments,
    holes,
    patch: marker,
    patched: marker?.status === 'applied',
    axisEndS,
    primaryTrackId: primary?.trackId ?? null,
  };
}

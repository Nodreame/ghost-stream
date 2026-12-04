import {
  analyzeAvDelta,
  analyzeBounds,
  analyzeF1Hole,
  type GhostStreamOutput,
  type Rational,
} from '@ghost-stream/core';
import type { PayloadSummary } from '../telemetry';
import {
  holesText,
  indicesText,
  ratsText,
  type ExpectedHole,
} from './expectation';
import { makeRat, type Rat } from './rational';

/**
 * Structural measurements for the recipient side. Core's pure analyses of a received Ghost_Stream_Output
 * are turned into `{ analysis, summary }` pairs that the Workbench hands to
 * `TelemetryCollector.recordStructural`. The summary values use the same canonical text forms as the
 * Sender_Expectation, so the Comparator compares structural against structural by exact text.
 *
 * Only the output (public donor bytes and the public recipe timeline) is read here.
 */
export const STRUCTURAL_ANALYSES = {
  holes: 'holes',
  avDeltas: 'av-deltas',
  bounds: 'bounds',
  segmentTags: 'segment-tags',
} as const;

export interface StructuralMeasurement {
  readonly analysis: string;
  readonly summary: PayloadSummary;
}

export function toRat(r: Rational): Rat {
  const out = makeRat(r.num, r.den);
  if (out === null) throw new RangeError('rational with zero denominator');
  return out;
}

/** First timeline hole of the primary track, or none. `holes` is `''` when the track is continuous. */
export function measureHoles(output: GhostStreamOutput): StructuralMeasurement {
  const hole = analyzeF1Hole(output);
  const holes: ExpectedHole[] = hole === null ? [] : [{ start: toRat(hole.start), end: toRat(hole.end) }];
  return { analysis: STRUCTURAL_ANALYSES.holes, summary: { holes: holesText(holes), count: holes.length } };
}

/** Signed audio minus video decode-time delta per segment. */
export function measureAvDeltas(output: GhostStreamOutput): StructuralMeasurement {
  const deltas = analyzeAvDelta(output).map(toRat);
  return { analysis: STRUCTURAL_ANALYSES.avDeltas, summary: { deltas: ratsText(deltas), count: deltas.length } };
}

/** Cumulative playlist (`EXTINF`) and media (`trun`) bounds per segment. */
export function measureBounds(output: GhostStreamOutput): StructuralMeasurement {
  const bounds = analyzeBounds(output);
  return {
    analysis: STRUCTURAL_ANALYSES.bounds,
    summary: {
      playlist: ratsText(bounds.playlistBounds.map(toRat)),
      media: ratsText(bounds.mediaBounds.map(toRat)),
    },
  };
}

/** Segments tagged `#EXT-X-GAP` and segments listed in the playlist whose file is absent. */
export function measureSegmentTags(output: GhostStreamOutput): StructuralMeasurement {
  const gap: number[] = [];
  const missing: number[] = [];
  output.playlist.segments.forEach((segment, i) => {
    if (segment.gap) gap.push(i);
    if (output.mediaSegments[i] === null) missing.push(i);
  });
  return {
    analysis: STRUCTURAL_ANALYSES.segmentTags,
    summary: { gap: indicesText(gap), missing: indicesText(missing) },
  };
}

/** All four measurements, in a fixed order. */
export function measureAllStructural(output: GhostStreamOutput): StructuralMeasurement[] {
  return [measureHoles(output), measureAvDeltas(output), measureBounds(output), measureSegmentTags(output)];
}

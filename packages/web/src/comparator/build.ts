import type {
  F1HoleAnalysis,
  FaultExperimentId,
  GhostStreamOutput,
  SenderExpectation,
  TimelineRecipe,
} from '@ghost-stream/core';
import { analyzeAvDelta, analyzeBounds, analyzeF1Hole } from '@ghost-stream/core';
import {
  encodeSenderExpectation,
  ratSeconds,
  type ExpectedHole,
  type ExpectedItem,
} from './expectation';
import { makeRat, type Rat } from './rational';
import { toRat } from './structural';

/**
 * Sender-side builders for the Sender_Expectation that sender mode persists into a Repro_Pack.
 *
 * Inputs are Core's public analyses and the public recipe only. A builder never receives a customer
 * file, a customer filename, a CDN URL, or a telemetry record, and every string it writes comes from
 * fixed vocabulary in this file. The result is plain JSON (`JSON.stringify` works; exact values are
 * rational text).
 *
 * Predictions follow from the structure. They are stored as predictions, never as observations. A
 * caller that has real sender playback evidence passes it as `senderObservations`.
 */
export interface BuildOptions {
  /** Real sender-side observations, each filed under its own layer. */
  readonly senderObservations?: readonly ExpectedItem[];
}

function withObservations(
  fault: FaultExperimentId,
  predictions: readonly ExpectedItem[],
  notes: readonly string[],
  options: BuildOptions,
): SenderExpectation {
  return encodeSenderExpectation({
    faultExperiment: fault,
    predictions,
    notes,
    ...(options.senderObservations ? { senderObservations: options.senderObservations } : {}),
  });
}

function holeItems(holes: readonly ExpectedHole[]): ExpectedItem[] {
  return [{ layer: 'structural', type: 'holes', holes }];
}

/**
 * F1: a structural hole `[2.00, 3.25)` with no `#EXT-X-DISCONTINUITY`. The structure predicts the
 * player layer will show a `buffered` hole and the observable layer a presented-frame `mediaTime`
 * jump across it. `hole` is Core's `analyzeF1Hole(output)`; `null` predicts a continuous timeline.
 */
export function buildF1Expectation(hole: F1HoleAnalysis | null, options: BuildOptions = {}): SenderExpectation {
  if (hole === null) {
    return withObservations('F1', holeItems([]), ['F1: the primary track timeline is continuous.'], options);
  }
  const start = toRat(hole.start);
  const end = toRat(hole.end);
  return withObservations(
    'F1',
    [
      ...holeItems([{ start, end }]),
      { layer: 'player', type: 'bufferedHole', start: ratSeconds(start), end: ratSeconds(end) },
      { layer: 'observable', type: 'mediaTimeJump', from: ratSeconds(start), to: ratSeconds(end) },
    ],
    ['F1: tfdt jumps forward with no EXT-X-DISCONTINUITY.'],
    options,
  );
}

/**
 * F2: segment tags from the public recipe and output.
 * - Phantom gap (`#EXT-X-GAP` on a segment whose file exists): `fragGap` expected, no missing-URI error.
 * - Missing segment (listed, no `#EXT-X-GAP`, file absent): missing-URI error expected, no `fragGap`.
 * Any other mix predicts nothing at the player layer.
 */
export function buildF2Expectation(
  recipe: TimelineRecipe,
  output: GhostStreamOutput,
  options: BuildOptions = {},
): SenderExpectation {
  const gap = recipe.segments.flatMap((s, i) => (s.gap ? [i] : []));
  const missing = output.mediaSegments.flatMap((s, i) => (s === null ? [i] : []));
  const predictions: ExpectedItem[] = [{ layer: 'structural', type: 'segmentTags', gap, missing }];
  if (gap.length > 0 && missing.length === 0) {
    predictions.push({ layer: 'player', type: 'fragGap', present: true });
    predictions.push({ layer: 'player', type: 'missingUri', present: false });
  } else if (missing.length > 0 && gap.length === 0) {
    predictions.push({ layer: 'player', type: 'fragGap', present: false });
    predictions.push({ layer: 'player', type: 'missingUri', present: true });
  }
  return withObservations(
    'F2',
    predictions,
    ['F2: compare a phantom EXT-X-GAP with a genuinely missing segment.'],
    options,
  );
}

/** F3: signed A/V delta per segment from `analyzeAvDelta(output)`. Structural only. */
export function buildF3Expectation(deltas: readonly Rat[], options: BuildOptions = {}): SenderExpectation {
  return withObservations(
    'F3',
    [{ layer: 'structural', type: 'avDeltas', deltas }],
    ['F3: one common origin for all tracks; the A/V offset and drift stay in the decode timeline.'],
    options,
  );
}

/** F4: cumulative playlist and media bounds from `analyzeBounds(output)`. Structural only. */
export function buildF4Expectation(
  playlist: readonly Rat[],
  media: readonly Rat[],
  options: BuildOptions = {},
): SenderExpectation {
  return withObservations(
    'F4',
    [{ layer: 'structural', type: 'bounds', playlist, media }],
    ['F4: EXTINF bounds differ from parsed media bounds.'],
    options,
  );
}

/**
 * F5: the structural hole implied by the public recipe's forward `tfdt` jump (segment 1 start minus
 * segment 0 end of the primary track). The player-layer behavior of each runtime is NOT predicted:
 * the `+2.00 s` threshold difference between `hls.js` 1.6.13 and 1.7.4 is a hypothesis until recorded
 * evidence supports it.
 */
export function buildF5Expectation(recipe: TimelineRecipe, options: BuildOptions = {}): SenderExpectation {
  const hole = holeFromRecipe(recipe);
  return withObservations(
    'F5',
    holeItems(hole === null ? [] : [hole]),
    ['F5: runtime behavior is measured, not predicted; the threshold difference is a hypothesis.'],
    options,
  );
}

/** The `[segment 0 end, segment 1 start)` gap of the primary track in the recipe, or `null`. */
function holeFromRecipe(recipe: TimelineRecipe): ExpectedHole | null {
  const track = recipe.tracks[0];
  const first = recipe.segments[0];
  const secondStart = track?.tickBoundaries[1];
  const firstStart = track?.tickBoundaries[0];
  if (track === undefined || first === undefined || secondStart === undefined || firstStart === undefined) return null;
  const ts = BigInt(track.timescale);
  const start = makeRat(firstStart + first.sampleDurationTotal, ts);
  const end = makeRat(secondStart, ts);
  if (start === null || end === null) return null;
  return end.num * start.den > start.num * end.den ? { start, end } : null;
}

export interface BuildSenderExpectationInput {
  readonly recipe: TimelineRecipe;
  /** The grafted output of `recipe`. Public donor bytes only. */
  readonly output: GhostStreamOutput;
}

/**
 * Builds the expectation for one fault from the public recipe and its grafted output. Throws
 * `RangeError` (programmer error) when `fault` is not `input.recipe.faultExperiment`.
 */
export function buildSenderExpectation(
  fault: FaultExperimentId,
  input: BuildSenderExpectationInput,
  options: BuildOptions = {},
): SenderExpectation {
  const { recipe, output } = input;
  if (recipe.faultExperiment !== fault) {
    throw new RangeError(`recipe is for ${recipe.faultExperiment}, not ${fault}`);
  }
  switch (fault) {
    case 'F1':
      return buildF1Expectation(analyzeF1Hole(output), options);
    case 'F2':
      return buildF2Expectation(recipe, output, options);
    case 'F3':
      return buildF3Expectation(analyzeAvDelta(output).map(toRat), options);
    case 'F4': {
      const bounds = analyzeBounds(output);
      return buildF4Expectation(bounds.playlistBounds.map(toRat), bounds.mediaBounds.map(toRat), options);
    }
    case 'F5':
      return buildF5Expectation(recipe, options);
  }
}

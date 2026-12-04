/**
 * Patch_Engine: `applyCandidatePatch` (Requirements 8.4, 9.3, 10.5, 11.1, 13.1 - 13.5).
 *
 * A Candidate_Patch changes exactly ONE variable of a {@link GhostStreamOutput}, so that any change in
 * player behavior can be attributed to it. The engine needs no donor and no customer data: it edits the
 * structured output it is given (the playlist model, the recipe, and for F3 the audio `tfdt` bytes) and
 * never reads or writes an `mdat` payload. It is pure and deterministic: the input is never mutated, and
 * equal inputs give equal outputs.
 *
 * ## One transform per experiment
 *
 * | Fault | Patch                                              | `diff.field`                  | `before` -> `after`            |
 * | ----- | -------------------------------------------------- | ----------------------------- | ------------------------------ |
 * | F1    | insert one `#EXT-X-DISCONTINUITY` before a segment | `segments[i].discontinuity`   | `false` -> `true`              |
 * | F5    | same transform as F1 (F5 is F1's control)          | `segments[i].discontinuity`   | `false` -> `true`              |
 * | F2    | remove one `#EXT-X-GAP`                            | `segments[i].gap`             | `true` -> `false`              |
 * | F4    | set one `EXTINF` to that segment's media duration  | `segments[i].extinf`          | `Rational` -> `Rational`       |
 * | F3    | align the audio track to video (AV_Delta 0)        | `f3.offset/drift`             | `{offset, drift}` -> `{0, 0}`  |
 *
 * `i` is the 0-based segment index. `before`/`after` are plain values (`boolean`, `Rational`, or an
 * `{ offset, drift }` pair of `Rational`s).
 *
 * ## Target defaults ({@link PatchTarget})
 *
 * - F1, F5: `segmentIndex` defaults to {@link DEFAULT_DISCONTINUITY_SEGMENT_INDEX} (1, the segment after the jump).
 * - F2: defaults to the first segment with `#EXT-X-GAP`.
 * - F4: defaults to the first segment whose `EXTINF` differs from its media duration.
 * - F3: `segmentIndex` must be omitted. The F3 skew is `offset + drift * k` for every segment `k`, and a
 *   `TimelineRecipe` can only hold that one linear model, so the patch aligns the whole audio track and
 *   every segment whose audio `tfdt` was skewed is "targeted". A `segmentIndex` is a `PatchError`.
 *   `trackId`, when given, must be the audio track ({@link F3_AUDIO_TRACK_ID}).
 * - `trackId` is otherwise ignored, but a `trackId` the output does not have is a `PatchError`.
 *
 * ## What changes, what must not
 *
 * - The patched output keeps `output.recipe` truthful: the recipe is edited in the same field, so a regraft
 *   of the patched recipe reproduces the patched output (Requirement 13.6 verifies it like the broken one).
 *   F1/F2/F4/F5 also regenerate `playlistText` from the edited playlist model with `generatePlaylist`.
 *   F4 recomputes `#EXT-X-TARGETDURATION` from the new `EXTINF` values exactly as the Grafter does, because
 *   a playlist whose `EXTINF` exceeds its target duration is not valid HLS. It is derived, not a second variable.
 * - `mediaSegments` entries are the same byte arrays as in the input, except F3, where each segment whose
 *   audio `tfdt` changes is re-serialized: only the audio `tfdt` differs, the video `traf`, the `trun`s and
 *   the `mdat` payload are carried over untouched. Treat all output bytes as read-only.
 * - `baseShift` is NEVER touched. The F3 patch returns the very same `output.baseShift` object, and fails
 *   with a `PatchError` when the recipe `baseShift` would not suffice for the patched timeline. Its
 *   `requiredMinimum` field is carried over from the input, not recomputed.
 *
 * ## Idempotence (Requirement 13.4)
 *
 * When the targeted variable already has its patched value, the result is `{ output: <the input object>,
 * diff }` with `diff.before` equal to `diff.after`. Applying a patch twice with the same target therefore
 * equals applying it once. A target that names an existing segment which merely has no tag (F2) or no
 * divergence (F4) counts as "already patched". A target that cannot be resolved at all is a `PatchError`.
 *
 * ## Errors (Requirement 13.5)
 *
 * {@link PatchError} `target` names what could not be patched: `segment 7`, `track 9`, `#EXT-X-GAP tag`,
 * `EXTINF`, `fault experiment F2`, `f3`, `baseShift`.
 *
 * Imports: no telemetry, comparator, extractor or customer-parsing module (Architecture Invariants 1 and 2).
 */
import type { TypedError } from './errors.js';
import { F3_AUDIO_TRACK_ID } from './graft.js';
import type { GhostStreamOutput } from './graft.js';
import { generatePlaylist } from './hls/generate.js';
import type { ParsedPlaylist } from './hls/parse.js';
import {
  extractMdatPayloads,
  isParseError,
  parseInitSegment,
  parseMediaSegment,
  serializeMediaSegment,
} from './isobmff/index.js';
import type { FaultExperimentId, TimelineRecipe } from './recipe/index.js';
import { MAX_TICKS_U64, ZERO, compare, equals, fromTicks } from './timeline/index.js';
import type { Rational } from './timeline/index.js';
import { computeF3Timing } from './timeline/f3-skew.js';

/** F1 and F5 jump at the second segment; this is where the discontinuity goes when no target is given. */
export const DEFAULT_DISCONTINUITY_SEGMENT_INDEX = 1;

/** Which segment and/or track a patch applies to. See the module comment for per-experiment defaults. */
export interface PatchTarget {
  /** 0-based segment index. */
  segmentIndex?: number;
  trackId?: number;
}

/** The one changed field and its values. `before` equals `after` when the patch was a no-op (already patched). */
export interface PatchDiff {
  field: string;
  before: unknown;
  after: unknown;
}

export interface PatchResult {
  output: GhostStreamOutput;
  diff: PatchDiff;
}

/** The target of a patch does not exist or cannot be patched. `target` names it. */
export type PatchError = TypedError<'PatchError'> & {
  readonly target: string;
  readonly message: string;
};

const patchError = (target: string, message: string): PatchError => ({
  kind: 'PatchError',
  target,
  message,
});

const noop = (output: GhostStreamOutput, field: string, value: unknown): PatchResult => ({
  output,
  diff: { field, before: value, after: value },
});

// ---------------------------------------------------------------------------
// Copy helpers: the input is never mutated and the result shares no mutable structure with it
// (byte arrays excepted, which are read-only by convention).
// ---------------------------------------------------------------------------

const copyRational = (r: Rational): Rational => ({ num: r.num, den: r.den });

function cloneRecipe(recipe: TimelineRecipe): TimelineRecipe {
  const out: TimelineRecipe = {
    schemaVersion: recipe.schemaVersion,
    recipeVersion: recipe.recipeVersion,
    faultExperiment: recipe.faultExperiment,
    donorId: recipe.donorId,
    baseShift: copyRational(recipe.baseShift),
    tracks: recipe.tracks.map((t) => ({
      trackId: t.trackId,
      timescale: t.timescale,
      tickBoundaries: [...t.tickBoundaries],
    })),
    segments: recipe.segments.map((s) => ({
      extinf: copyRational(s.extinf),
      sampleDurationTotal: s.sampleDurationTotal,
      discontinuity: s.discontinuity,
      gap: s.gap,
    })),
  };
  if (recipe.f3 !== undefined) {
    out.f3 = { offset: copyRational(recipe.f3.offset), drift: copyRational(recipe.f3.drift) };
  }
  return out;
}

function clonePlaylist(playlist: ParsedPlaylist): ParsedPlaylist {
  return {
    version: playlist.version,
    targetDuration: playlist.targetDuration,
    mediaSequence: playlist.mediaSequence,
    playlistType: playlist.playlistType,
    mapUri: playlist.mapUri,
    endList: playlist.endList,
    segments: playlist.segments.map((s) => ({
      extinf: copyRational(s.extinf),
      uri: s.uri,
      discontinuity: s.discontinuity,
      gap: s.gap,
    })),
    unmodeledTags: playlist.unmodeledTags.map((t) => ({ afterSegmentIndex: t.afterSegmentIndex, raw: t.raw })),
  };
}

/** `Math.max(1, ceil(max EXTINF))`, the Grafter's `#EXT-X-TARGETDURATION` rule. */
function targetDurationFor(recipe: TimelineRecipe): number {
  let max = 0n;
  for (const s of recipe.segments) {
    const ceil = (s.extinf.num + s.extinf.den - 1n) / s.extinf.den;
    if (ceil > max) max = ceil;
  }
  return Math.max(1, Number(max));
}

// ---------------------------------------------------------------------------
// Target validation
// ---------------------------------------------------------------------------

/** Validate `index` against the segment count. */
function checkSegment(output: GhostStreamOutput, index: number): PatchError | null {
  const count = output.playlist.segments.length;
  if (!Number.isInteger(index) || index < 0 || index >= count || output.recipe.segments.length !== count) {
    return patchError(
      `segment ${String(index)}`,
      `segment ${String(index)} does not exist; the output has ${count} segments (indices 0 to ${count - 1})`,
    );
  }
  return null;
}

function checkTrack(output: GhostStreamOutput, trackId: number | undefined): PatchError | null {
  if (trackId === undefined || output.trackTimings.some((t) => t.trackId === trackId)) return null;
  return patchError(`track ${String(trackId)}`, `track ${String(trackId)} does not exist in the output`);
}

function checkFault(output: GhostStreamOutput, fault: FaultExperimentId): PatchError | null {
  if (output.recipe.faultExperiment === fault) return null;
  return patchError(
    `fault experiment ${fault}`,
    `the ${fault} patch does not apply to an output built for ${output.recipe.faultExperiment}`,
  );
}

/** Replace one playlist/recipe segment flag, regenerate the playlist text, and keep everything else. */
function withSegmentEdit(
  output: GhostStreamOutput,
  index: number,
  edit: { discontinuity?: boolean; gap?: boolean; extinf?: Rational },
): GhostStreamOutput {
  const recipe = cloneRecipe(output.recipe);
  const playlist = clonePlaylist(output.playlist);
  const r = recipe.segments[index]!;
  const p = playlist.segments[index]!;
  if (edit.discontinuity !== undefined) {
    r.discontinuity = edit.discontinuity;
    p.discontinuity = edit.discontinuity;
  }
  if (edit.gap !== undefined) {
    r.gap = edit.gap;
    p.gap = edit.gap;
  }
  if (edit.extinf !== undefined) {
    r.extinf = copyRational(edit.extinf);
    p.extinf = copyRational(edit.extinf);
    playlist.targetDuration = targetDurationFor(recipe);
  }
  return { ...output, recipe, playlist, playlistText: generatePlaylist(playlist) };
}

// ---------------------------------------------------------------------------
// F1 / F5: insert one #EXT-X-DISCONTINUITY
// ---------------------------------------------------------------------------

function patchDiscontinuity(output: GhostStreamOutput, target: PatchTarget): PatchResult | PatchError {
  const index = target.segmentIndex ?? DEFAULT_DISCONTINUITY_SEGMENT_INDEX;
  const bad = checkSegment(output, index);
  if (bad !== null) return bad;
  const field = `segments[${index}].discontinuity`;
  if (output.playlist.segments[index]!.discontinuity) return noop(output, field, true);
  return {
    output: withSegmentEdit(output, index, { discontinuity: true }),
    diff: { field, before: false, after: true },
  };
}

// ---------------------------------------------------------------------------
// F2: remove one #EXT-X-GAP
// ---------------------------------------------------------------------------

function patchGap(output: GhostStreamOutput, target: PatchTarget): PatchResult | PatchError {
  let index = target.segmentIndex;
  if (index === undefined) {
    index = output.playlist.segments.findIndex((s) => s.gap);
    if (index < 0) return patchError('#EXT-X-GAP tag', 'the output has no #EXT-X-GAP tag to remove');
  }
  const bad = checkSegment(output, index);
  if (bad !== null) return bad;
  const field = `segments[${index}].gap`;
  if (!output.playlist.segments[index]!.gap) return noop(output, field, false);
  return {
    output: withSegmentEdit(output, index, { gap: false }),
    diff: { field, before: true, after: false },
  };
}

// ---------------------------------------------------------------------------
// F4: correct one EXTINF to the segment's media duration
// ---------------------------------------------------------------------------

/** Media duration of segment `index` (the primary track `trun` sum) in exact seconds, or `null` when the file is omitted. */
function mediaDuration(output: GhostStreamOutput, index: number): Rational | null {
  const track = output.trackTimings[0];
  const ticks = track?.sampleDurationTicks[index];
  if (track === undefined || ticks === undefined || ticks === 0n) return null;
  return fromTicks(ticks, BigInt(track.donorTimescale));
}

function patchExtinf(output: GhostStreamOutput, target: PatchTarget): PatchResult | PatchError {
  let index = target.segmentIndex;
  if (index === undefined) {
    index = output.playlist.segments.findIndex((s, i) => {
      const media = mediaDuration(output, i);
      return media !== null && !equals(s.extinf, media);
    });
    if (index < 0) return patchError('EXTINF', 'no segment has an EXTINF that differs from its media duration');
  }
  const bad = checkSegment(output, index);
  if (bad !== null) return bad;
  const media = mediaDuration(output, index);
  if (media === null) {
    return patchError(
      `segment ${index}`,
      `segment ${index} has no media duration to correct EXTINF to (its file is omitted)`,
    );
  }
  const before = output.playlist.segments[index]!.extinf;
  const field = `segments[${index}].extinf`;
  if (equals(before, media)) return noop(output, field, copyRational(before));
  return {
    output: withSegmentEdit(output, index, { extinf: media }),
    diff: { field, before: copyRational(before), after: copyRational(media) },
  };
}

// ---------------------------------------------------------------------------
// F3: align the audio track to video (AV_Delta = 0)
// ---------------------------------------------------------------------------

const F3_FIELD = 'f3.offset/drift';

function patchAvAlignment(output: GhostStreamOutput, target: PatchTarget): PatchResult | PatchError {
  if (target.segmentIndex !== undefined) {
    const bad = checkSegment(output, target.segmentIndex);
    if (bad !== null) return bad;
    return patchError(
      `segment ${target.segmentIndex}`,
      'the F3 patch aligns the whole audio track; the recipe holds one linear skew (offset + drift x k), ' +
        'so a single segment cannot be patched on its own. Omit segmentIndex',
    );
  }
  if (target.trackId !== undefined && target.trackId !== F3_AUDIO_TRACK_ID) {
    return patchError(
      `track ${target.trackId}`,
      `the F3 patch changes the audio track ${F3_AUDIO_TRACK_ID} only and leaves every other track unchanged`,
    );
  }
  const f3 = output.recipe.f3;
  if (f3 === undefined) return patchError('f3', 'the output recipe has no F3 audio skew to remove');
  if (!output.trackTimings.some((t) => t.trackId === F3_AUDIO_TRACK_ID)) {
    return patchError(`track ${F3_AUDIO_TRACK_ID}`, `audio track ${F3_AUDIO_TRACK_ID} does not exist in the output`);
  }
  const before = { offset: copyRational(f3.offset), drift: copyRational(f3.drift) };
  if (f3.offset.num === 0n && f3.drift.num === 0n) return noop(output, F3_FIELD, before);

  // Recompute the audio ticks with the skew removed. The Common_Origin comes from the baseline and the
  // recipe baseShift (a whole tick count per track) is re-added unchanged, as the Grafter would.
  const count = output.playlist.segments.length;
  const tracks = [];
  for (const rt of output.recipe.tracks) {
    const timing = output.trackTimings.find((t) => t.trackId === rt.trackId);
    if (timing === undefined) return patchError(`track ${rt.trackId}`, `track ${rt.trackId} has no timing in the output`);
    tracks.push({
      trackId: rt.trackId,
      timescale: BigInt(rt.timescale),
      outputTimescale: BigInt(timing.donorTimescale),
      baselineTicks: rt.tickBoundaries.slice(0, count),
    });
  }
  const computed = computeF3Timing({ tracks, audioTrackId: F3_AUDIO_TRACK_ID, offset: ZERO, drift: ZERO });
  if ('kind' in computed) return patchError('f3', computed.message);
  if (compare(output.baseShift.seconds, computed.baseShiftSeconds) < 0) {
    return patchError('baseShift', 'the recipe baseShift is below the minimum for the patched timeline and must stay unchanged');
  }

  const baseShiftTicks = output.baseShift.perTrackTicks[F3_AUDIO_TRACK_ID] ?? 0n;
  const removedShift = computed.perTrackTicks.get(F3_AUDIO_TRACK_ID)!;
  const newTicks = computed.outputTicks.get(F3_AUDIO_TRACK_ID)!.map((v) => v - removedShift + baseShiftTicks);
  const newErrors = computed.quantizationErrors.get(F3_AUDIO_TRACK_ID)!;
  if (newTicks.some((v) => v < 0n || v > MAX_TICKS_U64)) {
    return patchError(`track ${F3_AUDIO_TRACK_ID}`, 'a patched audio tfdt would leave the range [0, 2^64 - 1]');
  }

  const rewritten = rewriteAudioTfdt(output, newTicks);
  if ('kind' in rewritten) return rewritten;

  const recipe = cloneRecipe(output.recipe);
  recipe.f3 = { offset: copyRational(ZERO), drift: copyRational(ZERO) };
  const primaryIsAudio = output.recipe.tracks[0]?.trackId === F3_AUDIO_TRACK_ID;
  const patched: GhostStreamOutput = {
    ...output,
    recipe,
    mediaSegments: rewritten,
    trackTimings: output.trackTimings.map((t) =>
      t.trackId === F3_AUDIO_TRACK_ID ? { ...t, tfdtTicks: newTicks, quantizationErrors: [...newErrors] } : t,
    ),
    quantizationErrors: primaryIsAudio ? [...newErrors] : output.quantizationErrors,
    // `baseShift` is the input object, untouched (Requirement 10.5).
  };
  return { output: patched, diff: { field: F3_FIELD, before, after: { offset: copyRational(ZERO), drift: copyRational(ZERO) } } };
}

/**
 * Copy `output.mediaSegments`, re-serializing only the segments whose audio `tfdt` differs from
 * `audioTicks`. Only `baseMediaDecodeTime` of the audio `traf` is edited; the `mdat` payload comes from the
 * same segment bytes and every other box is re-written from what was parsed.
 */
function rewriteAudioTfdt(
  output: GhostStreamOutput,
  audioTicks: readonly bigint[],
): Array<Uint8Array | null> | PatchError {
  const current = output.trackTimings.find((t) => t.trackId === F3_AUDIO_TRACK_ID)!.tfdtTicks;
  const init = parseInitSegment(output.initSegment);
  if (isParseError(init)) return patchError('init segment', 'the output init segment cannot be parsed');
  const segments = [...output.mediaSegments];
  for (let k = 0; k < segments.length; k++) {
    const bytes = segments[k];
    const next = audioTicks[k];
    if (bytes === null || bytes === undefined || next === undefined || next === current[k]) continue;
    const parsed = parseMediaSegment(bytes, init);
    if (isParseError(parsed)) return patchError(`segment ${k}`, `segment ${k} cannot be parsed`);
    let touched = false;
    for (const moof of parsed.moofs) {
      for (const traf of moof.trafs) {
        if (traf.trackId !== F3_AUDIO_TRACK_ID) continue;
        traf.tfdt.baseMediaDecodeTime = next;
        touched = true;
      }
    }
    if (!touched) return patchError(`track ${F3_AUDIO_TRACK_ID}`, `segment ${k} has no audio traf`);
    segments[k] = serializeMediaSegment(parsed, extractMdatPayloads(parsed, bytes), { init });
  }
  return segments;
}

// ---------------------------------------------------------------------------
// applyCandidatePatch
// ---------------------------------------------------------------------------

/**
 * Apply the one Candidate_Patch of `faultExperiment` to `output` (Requirements 13.1 - 13.5).
 *
 * Returns the patched output and the structured diff of the single changed field, or a {@link PatchError}
 * when the target segment, track or tag does not exist, or when `output` was built for another experiment.
 * Never throws for expected failures and never mutates `output`. See the module comment for the exact
 * transform, target defaults, and idempotence rule of each experiment.
 */
export function applyCandidatePatch(
  output: GhostStreamOutput,
  faultExperiment: FaultExperimentId,
  target: PatchTarget = {},
): PatchResult | PatchError {
  const wrongFault = checkFault(output, faultExperiment);
  if (wrongFault !== null) return wrongFault;
  const badTrack = checkTrack(output, target.trackId);
  if (badTrack !== null) return badTrack;
  switch (faultExperiment) {
    case 'F1':
    case 'F5':
      return patchDiscontinuity(output, target);
    case 'F2':
      return patchGap(output, target);
    case 'F3':
      return patchAvAlignment(output, target);
    case 'F4':
      return patchExtinf(output, target);
  }
}

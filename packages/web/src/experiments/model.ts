/**
 * Fault_Experiment model (task 16.5; Requirements 18.5, 8.2, 8.4, 9.x - 12.x, 13.2).
 *
 * `buildExperimentModel(faultId, donors)` grafts each preset case with Core (the public recipe and the
 * already-loaded public donor template, nothing else), applies the experiment's Candidate_Patch, runs
 * Core's structural analyses, and lists the Public_Timing_Disclosure. The result is pure data:
 *
 *  - every finding is tagged `structural`; none of them is a playback observation,
 *  - the model never reads telemetry (so it can never claim a fault was reproduced),
 *  - failures come back as a typed `ExperimentModelError`, never as a throw.
 *
 * Privacy boundary (Architecture Invariant 1): the only inputs are a public `TimelineRecipe` built by
 * a preset builder and a public `DonorTemplate`. The customer sample never reaches this module.
 */
import {
  add,
  analyzeAvDelta,
  analyzeBounds,
  analyzeF1Hole,
  applyCandidatePatch,
  compare,
  equals,
  graftGhostStream,
  isTypedError,
  publicTimingDisclosure,
  reduceNonZero,
  subtract,
} from '@ghost-stream/core';
import type {
  GhostStreamOutput,
  PatchDiff,
  PublicTimingDisclosureItem,
  Rational,
  TimelineRecipe,
  TypedError,
} from '@ghost-stream/core';
import type { DonorTemplates } from '../app-data/donors';
import { fmtRange, ratToSeconds } from '../conduit/format';
import { getExperiment } from './catalog';
import type { ExperimentCaseDescriptor, ExperimentParams, FaultId, PatchKind } from './catalog';

export interface StructuralFinding {
  readonly id: string;
  readonly layer: 'structural';
  readonly title: string;
  readonly value: string;
  readonly detail: string | null;
}

/** One line of the diff: `-` is the value before the patch, `+` the value after. */
export interface PatchLine {
  readonly sign: '-' | '+';
  readonly text: string;
}

/** The structured diff of the single changed field, as text. */
export interface PatchView {
  readonly kind: PatchKind;
  /** Core's field name, for example `segments[1].discontinuity`. */
  readonly field: string;
  readonly before: string;
  readonly after: string;
  /** `true` when the output already had the patched value (nothing changed). */
  readonly noop: boolean;
  /** What the patch does, in words. */
  readonly summary: string;
  readonly lines: readonly [PatchLine, PatchLine];
}

export interface CaseModel {
  readonly caseId: string;
  readonly title: string;
  readonly summary: string;
  readonly recipe: TimelineRecipe;
  readonly output: GhostStreamOutput;
  readonly findings: readonly StructuralFinding[];
  readonly disclosure: readonly PublicTimingDisclosureItem[];
  /** `null` when the experiment's patch does not apply to this case; see `patchNote`. */
  readonly patch: PatchView | null;
  readonly patchNote: string | null;
}

export interface ExperimentModel {
  readonly faultId: FaultId;
  readonly cases: readonly CaseModel[];
}

export type ExperimentModelStage = 'donor' | 'recipe' | 'graft' | 'patch';

export interface ExperimentModelError {
  readonly kind: 'ExperimentModelError';
  readonly faultId: FaultId;
  readonly caseId: string;
  readonly stage: ExperimentModelStage;
  readonly message: string;
  /** The Core error that caused it, when there is one. */
  readonly cause: TypedError | null;
}

export function isExperimentModelError(value: ExperimentModel | ExperimentModelError): value is ExperimentModelError {
  return (value as { kind?: unknown }).kind === 'ExperimentModelError';
}

// ---------------------------------------------------------------------------------------------
// Text helpers. Values are shown as exact rationals next to a rounded decimal, for readouts only.

/** `num/den`, or just `num` for an integer. */
export function ratText(r: Rational): string {
  return r.den === 1n ? r.num.toString() : `${r.num.toString()}/${r.den.toString()}`;
}

const secondsText = (r: Rational, digits = 2): string => `${ratToSeconds(r).toFixed(digits)} s`;

/** `+0.100 s` / `-0.100 s` / `0.000 s`. */
export function signedSecondsText(r: Rational, digits = 3): string {
  const v = ratToSeconds(r);
  const text = Math.abs(v).toFixed(digits);
  return v > 0 ? `+${text} s` : v < 0 ? `-${text} s` : `${text} s`;
}

function rationalPatchValue(r: Rational): string {
  return `${ratText(r)} s (${secondsText(r, 3)})`;
}

function patchValueText(value: unknown): string {
  if (typeof value === 'boolean') return String(value);
  if (isRational(value)) return rationalPatchValue(value);
  if (isAlignPair(value)) return `offset ${rationalPatchValue(value.offset)}, drift ${rationalPatchValue(value.drift)} per segment`;
  return String(value);
}

function isRational(value: unknown): value is Rational {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { num?: unknown }).num === 'bigint' &&
    typeof (value as { den?: unknown }).den === 'bigint'
  );
}

function isAlignPair(value: unknown): value is { offset: Rational; drift: Rational } {
  return (
    typeof value === 'object' &&
    value !== null &&
    isRational((value as { offset?: unknown }).offset) &&
    isRational((value as { drift?: unknown }).drift)
  );
}

function segmentNumber(field: string): number | null {
  const m = /segments\[(\d+)\]/.exec(field);
  return m === null ? null : Number(m[1]) + 1;
}

function patchSummary(kind: PatchKind, field: string): string {
  const n = segmentNumber(field);
  switch (kind) {
    case 'insert-discontinuity':
      return `Insert one #EXT-X-DISCONTINUITY before segment ${n ?? '?'}. No other field changes.`;
    case 'remove-gap':
      return `Remove the #EXT-X-GAP tag from segment ${n ?? '?'}. No other field changes.`;
    case 'align-audio':
      return 'Set the audio offset and drift to 0, so AV_Delta is 0 in every segment. Video, mdat and baseShift are unchanged.';
    case 'correct-extinf':
      return `Set segment ${n ?? '?'} EXTINF to its media duration. No other field changes.`;
  }
}

export function toPatchView(kind: PatchKind, diff: PatchDiff): PatchView {
  const before = patchValueText(diff.before);
  const after = patchValueText(diff.after);
  return {
    kind,
    field: diff.field,
    before,
    after,
    noop: before === after,
    summary: patchSummary(kind, diff.field),
    lines: [
      { sign: '-', text: `${diff.field}: ${before}` },
      { sign: '+', text: `${diff.field}: ${after}` },
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Structural findings. Each reads container or playlist facts of the grafted output only.

const finding = (id: string, title: string, value: string, detail: string | null = null): StructuralFinding => ({
  id,
  layer: 'structural',
  title,
  value,
  detail,
});

const segmentLabel = (index: number): string => `segment ${index + 1}`;

/** `0.00 · 3.25 · 5.25 · 7.25 s`. */
function tfdtStartsFinding(output: GhostStreamOutput): StructuralFinding | null {
  const track = output.trackTimings[0];
  if (track === undefined) return null;
  const ts = BigInt(track.donorTimescale);
  const starts = track.tfdtTicks.map((ticks) => (Number(ticks) / Number(ts)).toFixed(2));
  return finding('tfdt-starts', 'tfdt segment starts', `${starts.join(' · ')} s`, `primary track ${track.trackId}`);
}

function discontinuityTagFinding(output: GhostStreamOutput): StructuralFinding {
  const tagged = output.playlist.segments.flatMap((s, i) => (s.discontinuity ? [i] : []));
  return finding(
    'discontinuity-tag',
    '#EXT-X-DISCONTINUITY',
    tagged.length === 0 ? 'none in the playlist' : `before ${tagged.map((i) => segmentLabel(i)).join(', ')}`,
  );
}

function holeFindings(output: GhostStreamOutput, jump: boolean): StructuralFinding[] {
  const hole = analyzeF1Hole(output);
  const out: StructuralFinding[] = [];
  if (hole === null) {
    out.push(finding('hole', 'Timeline hole', 'no structural hole'));
  } else {
    const range = fmtRange(ratToSeconds(hole.start), ratToSeconds(hole.end));
    out.push(
      finding(
        'hole',
        'Timeline hole',
        `${range} · ${secondsText(hole.duration)}`,
        `from the end of ${segmentLabel(hole.segmentIndex - 1)} to the tfdt of ${segmentLabel(hole.segmentIndex)}`,
      ),
    );
    if (jump) out.push(finding('jump', 'Forward tfdt jump', `+${secondsText(hole.duration)}`));
  }
  const starts = tfdtStartsFinding(output);
  if (starts !== null) out.push(starts);
  out.push(discontinuityTagFinding(output));
  return out;
}

function f2Findings(output: GhostStreamOutput): StructuralFinding[] {
  const out: StructuralFinding[] = [];
  const gapped = output.playlist.segments.flatMap((s, i) => (s.gap ? [i] : []));
  const missing = output.mediaSegments.flatMap((bytes, i) => (bytes === null ? [i] : []));
  out.push(
    finding(
      'gap-tag',
      '#EXT-X-GAP',
      gapped.length === 0 ? 'no tag in the playlist' : `on ${gapped.map((i) => segmentLabel(i)).join(', ')}`,
    ),
  );
  for (const i of gapped) {
    const file = output.segmentFileNames[i] ?? `s${i + 1}.m4s`;
    const present = output.mediaSegments[i] !== null && output.mediaSegments[i] !== undefined;
    out.push(
      finding(
        'phantom-gap',
        'Tagged segment file',
        present ? `${file} present in the output` : `${file} absent from the output`,
        present ? 'phantom gap: the tag marks a segment that exists' : 'the tagged segment is also absent',
      ),
    );
  }
  for (const i of missing) {
    const file = output.segmentFileNames[i] ?? `s${i + 1}.m4s`;
    out.push(
      finding(
        'missing-segment',
        'Missing segment file',
        `${file} absent from the output`,
        'the playlist still lists it, with no #EXT-X-GAP tag',
      ),
    );
  }
  return out;
}

function f3Findings(output: GhostStreamOutput): StructuralFinding[] {
  const out: StructuralFinding[] = [];
  const deltas = analyzeAvDelta(output);
  out.push(
    finding(
      'av-delta',
      'AV_Delta per segment',
      deltas.length === 0 ? 'no A/V track timing' : deltas.map((d) => signedSecondsText(d)).join(' · '),
      deltas.length === 0 ? null : `exact: ${deltas.map(ratText).join(' · ')} s (audio minus video)`,
    ),
  );
  const f3 = output.recipe.f3;
  if (f3 !== undefined) {
    out.push(
      finding(
        'offset-drift',
        'Offset and drift',
        `offset ${signedSecondsText(f3.offset)} · drift ${signedSecondsText(f3.drift)} per segment`,
        `exact: ${ratText(f3.offset)} s and ${ratText(f3.drift)} s`,
      ),
    );
  }
  const ticks = Object.entries(output.baseShift.perTrackTicks)
    .map(([trackId, t]) => `track ${trackId}: ${t.toString()} ticks`)
    .join(' · ');
  out.push(
    finding(
      'base-shift',
      'baseShift',
      signedSecondsText(output.baseShift.seconds),
      `added to every track jointly. ${ticks}. Exact: ${ratText(output.baseShift.seconds)} s`,
    ),
  );
  return out;
}

/** Index of the first segment whose end bound is greater than `t`, or `null` past the last segment. */
export function selectSegmentAt(bounds: readonly Rational[], t: Rational): number | null {
  const index = bounds.findIndex((b) => compare(t, b) < 0);
  return index < 0 ? null : index;
}

/** What the playlist bounds and the media bounds each say about one seek target. A prediction, not a result. */
export interface F4Prediction {
  readonly targetS: number;
  /** 0-based segment the cumulative EXTINF bounds select (what a cold seek knows). */
  readonly playlistSegment: number | null;
  /** 0-based segment the cumulative media bounds select (what a warm seek knows). */
  readonly mediaSegment: number | null;
}

/**
 * Picks the midpoint of the first pair of unequal bounds as the seek target and reports the segment
 * each bound list selects there. `null` when the two lists agree everywhere.
 */
export function predictF4Selection(
  playlistBounds: readonly Rational[],
  mediaBounds: readonly Rational[],
): F4Prediction | null {
  const count = Math.min(playlistBounds.length, mediaBounds.length);
  for (let i = 0; i < count; i++) {
    const p = playlistBounds[i]!;
    const m = mediaBounds[i]!;
    if (equals(p, m)) continue;
    const mid = reduceNonZero(add(p, m).num, add(p, m).den * 2n);
    return {
      targetS: ratToSeconds(mid),
      playlistSegment: selectSegmentAt(playlistBounds, mid),
      mediaSegment: selectSegmentAt(mediaBounds, mid),
    };
  }
  return null;
}

function f4Findings(output: GhostStreamOutput): StructuralFinding[] {
  const bounds = analyzeBounds(output);
  const list = (values: readonly Rational[]): string => `${values.map((v) => ratToSeconds(v).toFixed(2)).join(' · ')} s`;
  const out: StructuralFinding[] = [
    finding('playlist-bounds', 'Playlist bounds (cumulative EXTINF)', list(bounds.playlistBounds), 'known before any media is parsed'),
    finding('media-bounds', 'Media bounds (cumulative trun)', list(bounds.mediaBounds), 'known after the segments are parsed'),
  ];
  const diverging = bounds.playlistBounds.flatMap((p, i) => {
    const m = bounds.mediaBounds[i];
    return m !== undefined && !equals(p, m) ? [i] : [];
  });
  const lastDiff =
    diverging.length === 0
      ? null
      : subtract(bounds.mediaBounds[diverging[diverging.length - 1]!]!, bounds.playlistBounds[diverging[diverging.length - 1]!]!);
  out.push(
    finding(
      'bounds-divergence',
      'Bounds divergence',
      diverging.length === 0
        ? 'playlist and media bounds agree'
        : `the bounds differ at ${diverging.map((i) => segmentLabel(i)).join(', ')}`,
      lastDiff === null ? null : `media minus playlist at the last segment: ${signedSecondsText(lastDiff, 2)}`,
    ),
  );
  const prediction = predictF4Selection(bounds.playlistBounds, bounds.mediaBounds);
  if (prediction !== null) {
    const seg = (i: number | null): string => (i === null ? 'no segment' : segmentLabel(i));
    out.push(
      finding(
        'seek-prediction',
        'Cold versus warm seek (predicted)',
        `a seek to ${prediction.targetS.toFixed(2)} s falls in ${seg(prediction.playlistSegment)} by playlist bounds and ${seg(prediction.mediaSegment)} by media bounds`,
        'structural prediction from the bounds only. No player has selected a segment yet.',
      ),
    );
  }
  return out;
}

function findingsFor(faultId: FaultId, output: GhostStreamOutput): StructuralFinding[] {
  switch (faultId) {
    case 'F1':
      return holeFindings(output, false);
    case 'F2':
      return f2Findings(output);
    case 'F3':
      return f3Findings(output);
    case 'F4':
      return f4Findings(output);
    case 'F5':
      return holeFindings(output, true);
  }
}

// ---------------------------------------------------------------------------------------------

function modelError(
  faultId: FaultId,
  caseId: string,
  stage: ExperimentModelStage,
  message: string,
  cause: TypedError | null = null,
): ExperimentModelError {
  return { kind: 'ExperimentModelError', faultId, caseId, stage, message, cause };
}

const describeCause = (error: TypedError): string => {
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' ? `${error.kind}: ${message}` : error.kind;
};

function buildCase(
  faultId: FaultId,
  descriptorCase: ExperimentCaseDescriptor,
  donors: DonorTemplates,
  donorId: keyof DonorTemplates['byId'],
  patchKind: PatchKind,
  params: ExperimentParams | undefined,
): CaseModel | ExperimentModelError {
  const caseId = descriptorCase.id;
  const donor = donors.byId[donorId];
  if (donor === undefined) return modelError(faultId, caseId, 'donor', `donor ${donorId} is not loaded`);

  let recipe: TimelineRecipe;
  try {
    recipe = descriptorCase.buildRecipe(params);
  } catch (cause) {
    return modelError(faultId, caseId, 'recipe', cause instanceof Error ? cause.message : String(cause));
  }

  const output = graftGhostStream(recipe, donor);
  if (isTypedError(output)) {
    const error = output as TypedError;
    return modelError(faultId, caseId, 'graft', describeCause(error), error);
  }

  let patch: PatchView | null = null;
  if (descriptorCase.patchable) {
    const patched = applyCandidatePatch(output, faultId);
    if (isTypedError(patched)) {
      const error = patched as TypedError;
      return modelError(faultId, caseId, 'patch', describeCause(error), error);
    }
    patch = toPatchView(patchKind, patched.diff);
  }

  return {
    caseId,
    title: descriptorCase.title,
    summary: descriptorCase.summary,
    recipe,
    output,
    findings: findingsFor(faultId, output),
    disclosure: publicTimingDisclosure(recipe).items,
    patch,
    patchNote: descriptorCase.patchNote,
  };
}

/**
 * Grafts every preset case of `faultId` onto its public donor, applies the Candidate_Patch, and
 * gathers the structural findings and the Public_Timing_Disclosure. Pure: the same inputs give an
 * equal model. Returns a typed error for the first case that fails.
 */
export function buildExperimentModel(
  faultId: FaultId,
  donors: DonorTemplates,
  params?: ExperimentParams,
): ExperimentModel | ExperimentModelError {
  const experiment = getExperiment(faultId);
  const cases: CaseModel[] = [];
  for (const descriptorCase of experiment.cases) {
    const built = buildCase(faultId, descriptorCase, donors, experiment.donorId, experiment.patchKind, params);
    if ('kind' in built) return built;
    cases.push(built);
  }
  return { faultId, cases };
}

const memo = new WeakMap<DonorTemplates, Map<FaultId, ExperimentModel | ExperimentModelError>>();

/** `buildExperimentModel` with default parameters, cached per loaded donor set. */
export function getExperimentModel(faultId: FaultId, donors: DonorTemplates): ExperimentModel | ExperimentModelError {
  let perDonors = memo.get(donors);
  if (perDonors === undefined) {
    perDonors = new Map();
    memo.set(donors, perDonors);
  }
  let model = perDonors.get(faultId);
  if (model === undefined) {
    model = buildExperimentModel(faultId, donors);
    perDonors.set(faultId, model);
  }
  return model;
}

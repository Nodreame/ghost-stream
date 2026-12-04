/**
 * Grafter: `graftGhostStream(recipe, donor)` (Requirements 6.1, 6.4, 6.6, 6.7, 7.1 - 7.7, 10.6, 10.9).
 *
 * The function accepts exactly two inputs, a validated public `TimelineRecipe` and a public
 * `DonorTemplate`. It reads no customer media, no player observation and no telemetry
 * (Architecture Invariants 1 and 2). It is a pure function of its arguments: the same recipe and
 * donor bytes always produce byte-identical output (Requirement 7.7).
 *
 * What it builds:
 * - `mdat` payloads are copied byte-for-byte from the donor (Requirement 7.1).
 * - `moof`/`traf`/`tfhd`/`tfdt`/`trun` are re-serialized from the donor structure with recipe
 *   values (Requirement 7.2). `trun.data_offset` is recomputed by the serializer.
 * - The playlist is regenerated from the Requirement 7.3 allowlist with donor-relative URIs.
 * - The init segment is the donor init with every `udta`/`meta` box removed (the donor `ffmpeg`
 *   build writes an encoder tag there; Requirement 6.7). Its SHA-256 therefore differs from the
 *   manifest `initSha256`, which is checked against the donor bytes, not the output.
 * - `tfdt` is quantized once, at the output boundary, to the donor track timescale after ONE
 *   Common_Origin is subtracted from every track, and the recipe `baseShift` is then added as whole
 *   ticks to every track (Requirements 4.5, 4.10, 7.4, 7.5).
 *
 * F3 (Requirements 10.1, 10.2, 10.7, 10.8): when `recipe.f3` is present, the recipe audio `tickBoundaries`
 * (track {@link F3_AUDIO_TRACK_ID}) are the UN-SKEWED baseline, as `extractRecipe` stores them. The Grafter
 * adds `f3.offset + f3.drift * k` (exact seconds, segment index `k` from 0) to the audio track before the
 * one Common_Origin, the single quantization and the joint recipe `baseShift` (see `timeline/f3-skew.ts`).
 * The Common_Origin of an F3 recipe is taken from the baseline, so a negative skew is handled by
 * `baseShift` and never by normalizing audio and video independently. `baseShift` smaller than the
 * minimum for the skewed timeline, or not a multiple of `1/gcd(timescales)`, is a `BaseShiftTooSmallError`.
 *
 * Recipe conventions this module defines for fields the schema leaves open:
 * - `recipe.tracks[0]` is the primary track. `segments[i].sampleDurationTotal` is a total in that
 *   track's recipe timescale. It is converted to the donor timescale and spread over the donor
 *   samples of that track (Requirement 11 needs `trun` sums independent of `EXTINF`). When the
 *   converted total equals the donor total the donor sample durations are kept untouched.
 * - `sampleDurationTotal === 0n` marks a segment whose file is absent from the output
 *   ({@link OMITTED_SEGMENT_DURATION_TOTAL}), used by the F2 counter-example (Requirement 9.4).
 *   The playlist still lists its URI. Its timing is still computed and recorded.
 *
 * Imports: the recipe TYPE only. No telemetry, comparator, extractor, disclosure or customer-parsing
 * module may be imported here (Requirement 6.5; enforced by the import-graph test).
 */
import type { TypedError } from './errors.js';
import type { DonorIntegrityError, DonorTemplate, UnknownDonorError } from './donor/index.js';
import { sha256Hex } from './hash/sha256.js';
import { generatePlaylist } from './hls/generate.js';
import type { ParsedPlaylist } from './hls/parse.js';
import {
  extractMdatPayloads,
  isParseError,
  parseInitSegment,
  parseMediaSegment,
  serializeMediaSegment,
  stripPrivateBoxes,
} from './isobmff/index.js';
import type { ParsedInit, ParsedSegment, SampleTiming } from './isobmff/index.js';
import type { TimelineRecipe } from './recipe/index.js';
import {
  MAX_TICKS_U64,
  computeCommonOriginAndBaseShift,
  fromTicks,
  gcd,
  quantizeHalfUp,
  reduceNonZero,
} from './timeline/index.js';
import { computeF3Timing } from './timeline/f3-skew.js';
import type {
  BaseShiftInputError,
  Rational,
  TimelineRangeError,
} from './timeline/index.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The only donor an F3 recipe may use (Requirement 10.6). */
export const F3_DONOR_ID = 'donor-av-beat';
/** `donor-av-beat` track IDs: video (timescale 90000) and audio (timescale 48000). */
export const F3_VIDEO_TRACK_ID = 1;
export const F3_AUDIO_TRACK_ID = 2;
/** Donor-relative init segment URI (Requirement 7.3). */
export const GHOST_INIT_FILE = 'init.mp4';
/** Donor-relative playlist file name. */
export const GHOST_PLAYLIST_FILE = 'index.m3u8';
/** `sampleDurationTotal` value that marks a segment file as omitted from the output. */
export const OMITTED_SEGMENT_DURATION_TOTAL = 0n;

const PLAYLIST_VERSION = 7;
const PLAYLIST_MEDIA_SEQUENCE = 1;
const INDEPENDENT_SEGMENTS_TAG = '#EXT-X-INDEPENDENT-SEGMENTS';
const UINT32_MAX = 0xffff_ffffn;

/** Donor-relative media segment file name for segment index `index` (`s1.m4s`, `s2.m4s`, ...). */
export function ghostSegmentFileName(index: number): string {
  return `s${index + 1}.m4s`;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SegmentCountMismatchError = TypedError<'SegmentCountMismatchError'> & {
  readonly recipeCount: number;
  readonly donorCount: number;
};

export type WrongDonorForFaultError = TypedError<'WrongDonorForFaultError'> & {
  readonly donorId: string;
  readonly faultExperiment: string;
};

/**
 * The recipe `baseShift` cannot be used. `requiredMinimum` is the smallest valid baseShift for this
 * recipe and donor (Requirements 4.8, 10.9). `reason` says which rule failed; `granularity` is
 * `1 / gcd(donor track timescales)` seconds, the step every baseShift must be a multiple of.
 */
export type BaseShiftTooSmallError = TypedError<'BaseShiftTooSmallError'> & {
  readonly requiredMinimum: Rational;
  readonly reason: 'below-minimum' | 'not-a-multiple';
  readonly granularity: Rational;
};

/** The recipe's tracks or per-track tick lists do not fit the donor. */
export type RecipeDonorMismatchError = TypedError<'RecipeDonorMismatchError'> & {
  readonly message: string;
  readonly trackId?: number;
};

export type GraftError =
  | UnknownDonorError
  | DonorIntegrityError
  | SegmentCountMismatchError
  | WrongDonorForFaultError
  | BaseShiftTooSmallError
  | RecipeDonorMismatchError
  | TimelineRangeError
  | BaseShiftInputError;

/** Output timing of one track, after Common_Origin subtraction, quantization and baseShift. */
export interface GhostTrackTiming {
  trackId: number;
  /** Timescale of every tick value below (the donor track `mdhd` timescale). */
  donorTimescale: number;
  /** Timescale the recipe expressed this track in. */
  recipeTimescale: number;
  /** Output `tfdt` per segment, including baseShift. Present for omitted segments too. */
  tfdtTicks: bigint[];
  /**
   * `exact - quantized` per segment in ticks of `donorTimescale` (Requirement 7.4). baseShift adds
   * none (Requirement 4.10).
   */
  quantizationErrors: Rational[];
  /** Sum of the output `trun` sample durations per segment, in `donorTimescale` ticks. 0 for an omitted segment. */
  sampleDurationTicks: bigint[];
}

export interface GhostStreamBaseShift {
  /** The one Common_Origin subtracted from every track, in exact seconds. */
  commonOrigin: Rational;
  /** The recipe baseShift that was added to every track, in exact seconds. */
  seconds: Rational;
  /** Smallest baseShift that would have been valid for this recipe and donor. */
  requiredMinimum: Rational;
  /** `seconds` expressed in whole ticks of each track's donor timescale. */
  perTrackTicks: Record<number, bigint>;
}

export interface GhostStreamOutput {
  /** Independent copy of the recipe this output was built from. Treat as read-only. */
  recipe: TimelineRecipe;
  donorId: string;
  /** Allowlisted playlist model (Requirement 7.3); URIs are donor-relative. */
  playlist: ParsedPlaylist;
  /** `generatePlaylist(playlist)`, served as {@link GHOST_PLAYLIST_FILE}. */
  playlistText: string;
  /** Init segment bytes (donor init without `udta`/`meta`), served as {@link GHOST_INIT_FILE}. */
  initSegment: Uint8Array;
  /**
   * Full `.m4s` bytes (`moof` + `mdat`) per playlist segment. `null` marks a segment file that is
   * absent from the output while the playlist still references it (F2 counter-example).
   */
  mediaSegments: Array<Uint8Array | null>;
  /** Donor-relative file name per segment, parallel to `mediaSegments` (`s1.m4s`, ...). */
  segmentFileNames: string[];
  /**
   * Per-segment `tfdt` quantization error of the primary track (`recipe.tracks[0]`), in ticks of its
   * donor timescale. The other tracks are in `trackTimings`.
   */
  quantizationErrors: Rational[];
  trackTimings: GhostTrackTiming[];
  baseShift: GhostStreamBaseShift;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cloneRational(r: Rational): Rational {
  return { num: r.num, den: r.den };
}

function cloneRecipe(recipe: TimelineRecipe): TimelineRecipe {
  const out: TimelineRecipe = {
    schemaVersion: recipe.schemaVersion,
    recipeVersion: recipe.recipeVersion,
    faultExperiment: recipe.faultExperiment,
    donorId: recipe.donorId,
    baseShift: cloneRational(recipe.baseShift),
    tracks: recipe.tracks.map((t) => ({
      trackId: t.trackId,
      timescale: t.timescale,
      tickBoundaries: [...t.tickBoundaries],
    })),
    segments: recipe.segments.map((s) => ({
      extinf: cloneRational(s.extinf),
      sampleDurationTotal: s.sampleDurationTotal,
      discontinuity: s.discontinuity,
      gap: s.gap,
    })),
  };
  if (recipe.f3 !== undefined) {
    out.f3 = { offset: cloneRational(recipe.f3.offset), drift: cloneRational(recipe.f3.drift) };
  }
  return out;
}

const integrityError = (file: string): DonorIntegrityError => ({ kind: 'DonorIntegrityError', file });

const mismatch = (message: string, trackId?: number): RecipeDonorMismatchError =>
  trackId === undefined
    ? { kind: 'RecipeDonorMismatchError', message }
    : { kind: 'RecipeDonorMismatchError', message, trackId };

interface VerifiedDonor {
  init: ParsedInit;
  segments: ParsedSegment[];
  payloads: Uint8Array[];
}

/** Requirement 6.4: recompute the init and every segment `mdat` SHA-256 against the template's manifest hashes. */
function verifyDonor(donor: DonorTemplate): VerifiedDonor | DonorIntegrityError {
  const expected = donor.integrity;
  if (typeof expected !== 'object' || expected === null || !Array.isArray(expected.segments)) {
    return integrityError('integrity');
  }
  if (sha256Hex(donor.initBytes) !== expected.initSha256) return integrityError(GHOST_INIT_FILE);
  const init = parseInitSegment(donor.initBytes);
  if (isParseError(init)) return integrityError(GHOST_INIT_FILE);

  if (donor.segments.length < expected.segments.length) {
    return integrityError(expected.segments[donor.segments.length]!.file);
  }
  if (donor.segments.length > expected.segments.length) {
    return integrityError(`segment[${expected.segments.length}]`);
  }

  const segments: ParsedSegment[] = [];
  const payloads: Uint8Array[] = [];
  for (let i = 0; i < expected.segments.length; i++) {
    const meta = expected.segments[i]!;
    const bytes = donor.segments[i]!;
    const parsed = parseMediaSegment(bytes, init);
    if (isParseError(parsed)) return integrityError(meta.file);
    const mdats = extractMdatPayloads(parsed, bytes);
    if (mdats.length !== 1) return integrityError(meta.file);
    const payload = mdats[0]!;
    if (sha256Hex(payload) !== meta.mdatSha256) return integrityError(meta.file);
    segments.push(parsed);
    payloads.push(payload);
  }
  return { init, segments, payloads };
}

function sumDurations(samples: readonly SampleTiming[]): bigint {
  let total = 0n;
  for (const s of samples) total += s.duration;
  return total;
}

/**
 * Spread `target` ticks over `samples` using exact cumulative integer division, so the sum is exactly
 * `target` and no per-sample rounding accumulates. Returns a range error when a sample would not fit
 * the 32-bit `trun` duration field.
 */
function redistributeDurations(
  samples: SampleTiming[],
  target: bigint,
  trackId: number,
): TimelineRangeError | null {
  const n = BigInt(samples.length);
  let prev = 0n;
  const next: bigint[] = [];
  for (let i = 0; i < samples.length; i++) {
    const cumulative = (target * BigInt(i + 1)) / n;
    const d = cumulative - prev;
    if (d > UINT32_MAX) {
      return {
        kind: 'RangeError',
        trackId,
        ticks: d,
        message: `track ${trackId}: sample duration ${d} does not fit a 32-bit trun duration`,
      };
    }
    next.push(d);
    prev = cumulative;
  }
  samples.forEach((s, i) => {
    s.duration = next[i]!;
  });
  return null;
}

// ---------------------------------------------------------------------------
// graftGhostStream
// ---------------------------------------------------------------------------

/**
 * Build a {@link GhostStreamOutput} from a public recipe and a public donor. Never throws for
 * expected failures; every failure is a typed {@link GraftError}.
 *
 * Check order: F3 donor rule, donor identity, donor hashes, segment count, track fit, baseShift,
 * then byte construction. The F3 donor rule runs before any timing math (Requirement 10.6).
 */
export function graftGhostStream(
  recipe: TimelineRecipe,
  donor: DonorTemplate,
): GhostStreamOutput | GraftError {
  // Requirement 10.6: an F3 recipe needs donor-av-beat, decided before any timing math.
  if (recipe.faultExperiment === 'F3') {
    if (recipe.donorId !== F3_DONOR_ID) {
      return { kind: 'WrongDonorForFaultError', donorId: recipe.donorId, faultExperiment: 'F3' };
    }
    if (donor.id !== F3_DONOR_ID) {
      return { kind: 'WrongDonorForFaultError', donorId: donor.id, faultExperiment: 'F3' };
    }
  }
  // The supplied template must be the donor the recipe names (Requirement 6.3).
  if (donor.id !== recipe.donorId) return { kind: 'UnknownDonorError', donorId: recipe.donorId };

  // Requirement 6.4: hashes are re-checked here, not trusted from load time.
  const verified = verifyDonor(donor);
  if ('kind' in verified) return verified;

  // Requirement 7.6.
  const count = recipe.segments.length;
  if (count > donor.segments.length) {
    return { kind: 'SegmentCountMismatchError', recipeCount: count, donorCount: donor.segments.length };
  }
  if (count === 0) return mismatch('recipe has no segments');

  // Tracks: the recipe must describe exactly the donor's tracks.
  const donorTimescale = new Map<number, bigint>();
  for (const t of verified.init.tracks) donorTimescale.set(t.trackId, BigInt(t.mdhdTimescale));
  const recipeTrackIds = new Set<number>();
  for (const t of recipe.tracks) {
    if (recipeTrackIds.has(t.trackId)) return mismatch(`duplicate recipe track ${t.trackId}`, t.trackId);
    recipeTrackIds.add(t.trackId);
    if (!donorTimescale.has(t.trackId)) {
      return mismatch(`recipe track ${t.trackId} is not a track of donor ${donor.id}`, t.trackId);
    }
    if (t.tickBoundaries.length < count) {
      return mismatch(
        `recipe track ${t.trackId} has ${t.tickBoundaries.length} tick boundaries for ${count} segments`,
        t.trackId,
      );
    }
  }
  for (const id of donorTimescale.keys()) {
    if (!recipeTrackIds.has(id)) return mismatch(`donor track ${id} is missing from the recipe`, id);
  }
  const primary = recipe.tracks[0];
  if (primary === undefined) return mismatch('recipe has no tracks');

  // One Common_Origin for every track; quantize once to the donor timescale (Requirements 4.5, 7.4, 7.5).
  // F3: the recipe audio ticks are the un-skewed baseline; `f3.offset + f3.drift * k` is added to the
  // audio track in exact form before the origin, the single quantization and the joint baseShift
  // (Requirements 10.1, 10.2, 10.7, 10.8, 10.11).
  const computed =
    recipe.f3 !== undefined
      ? computeF3Timing({
          tracks: recipe.tracks.map((t) => ({
            trackId: t.trackId,
            timescale: BigInt(t.timescale),
            outputTimescale: donorTimescale.get(t.trackId)!,
            baselineTicks: t.tickBoundaries.slice(0, count),
          })),
          audioTrackId: F3_AUDIO_TRACK_ID,
          offset: recipe.f3.offset,
          drift: recipe.f3.drift,
        })
      : computeCommonOriginAndBaseShift({
          tracks: recipe.tracks.map((t) => ({
            trackId: t.trackId,
            timescale: BigInt(t.timescale),
            outputTimescale: donorTimescale.get(t.trackId)!,
            unshiftedTicks: t.tickBoundaries.slice(0, count),
          })),
        });
  if ('kind' in computed) return computed;

  // The recipe baseShift: an integer multiple of 1/g seconds, at least the computed minimum (Requirements 4.8, 10.9).
  let g = 0n;
  for (const t of recipe.tracks) g = gcd(g, donorTimescale.get(t.trackId)!);
  const granularity = reduceNonZero(1n, g);
  const requiredMinimum = computed.baseShiftSeconds;
  const bs = reduceNonZero(recipe.baseShift.num, recipe.baseShift.den);
  const scaled = bs.num * g;
  if (scaled % bs.den !== 0n) {
    return { kind: 'BaseShiftTooSmallError', requiredMinimum, reason: 'not-a-multiple', granularity };
  }
  const shiftUnits = scaled / bs.den;
  if (shiftUnits < (requiredMinimum.num * g) / requiredMinimum.den) {
    return { kind: 'BaseShiftTooSmallError', requiredMinimum, reason: 'below-minimum', granularity };
  }

  // Final tfdt per track: quantized (tick - origin) + recipe baseShift, as whole ticks.
  const perTrackShift: Record<number, bigint> = {};
  const tfdtByTrack = new Map<number, bigint[]>();
  for (const t of recipe.tracks) {
    const outTs = donorTimescale.get(t.trackId)!;
    const shift = shiftUnits * (outTs / g);
    perTrackShift[t.trackId] = shift;
    const computedShift = computed.perTrackTicks.get(t.trackId)!;
    const finals: bigint[] = [];
    for (const v of computed.outputTicks.get(t.trackId)!) {
      const out = v - computedShift + shift;
      if (out < 0n || out > MAX_TICKS_U64) {
        return {
          kind: 'RangeError',
          trackId: t.trackId,
          ticks: out,
          message: `track ${t.trackId}: tick count ${out} is outside [0, ${MAX_TICKS_U64}] at timescale ${outTs}`,
        };
      }
      finals.push(out);
    }
    tfdtByTrack.set(t.trackId, finals);
  }

  // Media segments.
  const sampleDurations = new Map<number, bigint[]>();
  for (const t of recipe.tracks) sampleDurations.set(t.trackId, new Array<bigint>(count).fill(0n));
  const mediaSegments: Array<Uint8Array | null> = [];
  const segmentFileNames: string[] = [];
  const primaryDonorTs = donorTimescale.get(primary.trackId)!;

  for (let i = 0; i < count; i++) {
    segmentFileNames.push(ghostSegmentFileName(i));
    const spec = recipe.segments[i]!;
    if (spec.sampleDurationTotal === OMITTED_SEGMENT_DURATION_TOTAL) {
      mediaSegments.push(null);
      continue;
    }

    const parsed = verified.segments[i]!;
    for (const moof of parsed.moofs) {
      for (const traf of moof.trafs) {
        const tfdt = tfdtByTrack.get(traf.trackId);
        if (tfdt === undefined) {
          return mismatch(`donor segment ${i + 1} has a traf for unknown track ${traf.trackId}`, traf.trackId);
        }
        traf.tfdt.baseMediaDecodeTime = tfdt[i]!;

        const samples = traf.truns.flatMap((r) => r.samples);
        if (traf.trackId === primary.trackId && samples.length > 0) {
          const q = quantizeHalfUp(
            fromTicks(spec.sampleDurationTotal, BigInt(primary.timescale)),
            primaryDonorTs,
          );
          if (q.ticks < 0n || q.ticks > MAX_TICKS_U64) {
            return {
              kind: 'RangeError',
              trackId: primary.trackId,
              ticks: q.ticks,
              message: `segment ${i + 1}: sample duration total ${q.ticks} is outside [0, ${MAX_TICKS_U64}]`,
            };
          }
          if (q.ticks !== sumDurations(samples)) {
            const err = redistributeDurations(samples, q.ticks, traf.trackId);
            if (err !== null) return err;
          }
        }
        const totals = sampleDurations.get(traf.trackId)!;
        totals[i] = totals[i]! + sumDurations(samples);
      }
    }
    mediaSegments.push(serializeMediaSegment(parsed, [verified.payloads[i]!], { init: verified.init }));
  }

  // Init segment without private boxes (Requirement 6.7).
  const initSegment = stripPrivateBoxes(donor.initBytes);
  if (isParseError(initSegment)) return integrityError(GHOST_INIT_FILE);

  // Playlist from the allowlisted tag set (Requirement 7.3).
  let maxExtinf = 0n;
  for (const s of recipe.segments) {
    const ceil = (s.extinf.num + s.extinf.den - 1n) / s.extinf.den;
    if (ceil > maxExtinf) maxExtinf = ceil;
  }
  const playlist: ParsedPlaylist = {
    version: PLAYLIST_VERSION,
    targetDuration: Math.max(1, Number(maxExtinf)),
    mediaSequence: PLAYLIST_MEDIA_SEQUENCE,
    playlistType: 'VOD',
    mapUri: GHOST_INIT_FILE,
    endList: true,
    segments: recipe.segments.map((s, i) => ({
      extinf: cloneRational(s.extinf),
      uri: ghostSegmentFileName(i),
      discontinuity: s.discontinuity,
      gap: s.gap,
    })),
    unmodeledTags: [{ afterSegmentIndex: -1, raw: INDEPENDENT_SEGMENTS_TAG }],
  };

  const trackTimings: GhostTrackTiming[] = recipe.tracks.map((t) => ({
    trackId: t.trackId,
    donorTimescale: Number(donorTimescale.get(t.trackId)!),
    recipeTimescale: t.timescale,
    tfdtTicks: tfdtByTrack.get(t.trackId)!,
    quantizationErrors: computed.quantizationErrors.get(t.trackId)!,
    sampleDurationTicks: sampleDurations.get(t.trackId)!,
  }));

  return {
    recipe: cloneRecipe(recipe),
    donorId: donor.id,
    playlist,
    playlistText: generatePlaylist(playlist),
    initSegment,
    mediaSegments,
    segmentFileNames,
    quantizationErrors: computed.quantizationErrors.get(primary.trackId)!,
    trackTimings,
    baseShift: {
      commonOrigin: computed.commonOrigin,
      seconds: bs,
      requiredMinimum,
      perTrackTicks: perTrackShift,
    },
  };
}

/**
 * TimelineRecipe schema, normalization, and canonical serialization (Requirement 5).
 *
 * `normalizeRecipe` is the single gate every delivery path calls before trusting a
 * recipe. It accepts either an in-memory recipe (BigInt / Rational objects) or its
 * JSON-parsed form (BigInt as decimal strings), rejects unknown fields and unknown
 * major `schemaVersion` values, and returns a fresh recipe with every rational in
 * lowest terms. `canonicalRecipeJson` writes the recipe with a fixed key order and
 * BigInt as decimal strings, so logically equal recipes serialize byte-identically.
 *
 * Pure TypeScript: no `node:*`, no DOM. Expected failures are returned, never thrown.
 */
import type { TypedError } from '../errors.js';
import { reduceNonZero, type Rational } from '../timeline/rational.js';

export type FaultExperimentId = 'F1' | 'F2' | 'F3' | 'F4' | 'F5';

export interface TimelineRecipeTrack {
  trackId: number;
  timescale: number;
  /** Per-segment `tfdt` ticks, before baseShift. */
  tickBoundaries: bigint[];
}

export interface TimelineRecipeSegment {
  extinf: Rational;
  sampleDurationTotal: bigint;
  discontinuity: boolean;
  gap: boolean;
}

export interface TimelineRecipe {
  schemaVersion: 1;
  recipeVersion: string;
  faultExperiment: FaultExperimentId;
  donorId: string;
  /** Seconds; 0 when not required. */
  baseShift: Rational;
  tracks: TimelineRecipeTrack[];
  segments: TimelineRecipeSegment[];
  /** Present only for `faultExperiment === 'F3'`. */
  f3?: { offset: Rational; drift: Rational };
}

export type RecipeError = TypedError<'RecipeError'> & {
  readonly field: string;
  readonly message: string;
};

export const SUPPORTED_SCHEMA_VERSION = 1;

const FAULT_EXPERIMENTS: readonly FaultExperimentId[] = ['F1', 'F2', 'F3', 'F4', 'F5'];
const MAX_UINT32 = 0xffff_ffff;
const MAX_UINT64 = (1n << 64n) - 1n;
const INTEGER_STRING_RE = /^-?(?:0|[1-9]\d*)$/;

const fail = (field: string, message: string): RecipeError => ({
  kind: 'RecipeError',
  field,
  message,
});

const isFail = (v: unknown): v is RecipeError =>
  typeof v === 'object' && v !== null && (v as { kind?: unknown }).kind === 'RecipeError';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Read an object whose keys must all be in `allowed`; unknown keys are rejected by name. */
function readObject(
  v: unknown,
  path: string,
  allowed: readonly string[],
): Record<string, unknown> | RecipeError {
  if (!isPlainObject(v)) return fail(path === '' ? '(root)' : path, 'expected an object');
  for (const key of Object.keys(v)) {
    if (!allowed.includes(key)) {
      const field = path === '' ? key : `${path}.${key}`;
      return fail(field, `unknown field "${field}"`);
    }
  }
  return v;
}

const join = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

function readBigInt(v: unknown, field: string): bigint | RecipeError {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && INTEGER_STRING_RE.test(v)) return BigInt(v);
  return fail(field, 'expected an integer (BigInt, safe integer, or decimal string)');
}

function readUint32(v: unknown, field: string, min: number): number | RecipeError {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > MAX_UINT32) {
    return fail(field, `expected an integer in [${min}, ${MAX_UINT32}]`);
  }
  return v;
}

function readString(v: unknown, field: string): string | RecipeError {
  if (typeof v !== 'string' || v.length === 0) return fail(field, 'expected a non-empty string');
  return v;
}

function readBoolean(v: unknown, field: string): boolean | RecipeError {
  if (typeof v !== 'boolean') return fail(field, 'expected a boolean');
  return v;
}

function readRational(v: unknown, field: string): Rational | RecipeError {
  const obj = readObject(v, field, ['num', 'den']);
  if (isFail(obj)) return obj;
  const num = readBigInt(obj['num'], `${field}.num`);
  if (isFail(num)) return num;
  const den = readBigInt(obj['den'], `${field}.den`);
  if (isFail(den)) return den;
  if (den === 0n) return fail(`${field}.den`, 'zero denominator');
  return reduceNonZero(num, den);
}

function readNonNegativeRational(v: unknown, field: string): Rational | RecipeError {
  const r = readRational(v, field);
  if (isFail(r)) return r;
  if (r.num < 0n) return fail(field, 'must be >= 0');
  return r;
}

function readArray(v: unknown, field: string): unknown[] | RecipeError {
  return Array.isArray(v) ? v : fail(field, 'expected an array');
}

function readTrack(v: unknown, path: string): TimelineRecipeTrack | RecipeError {
  const obj = readObject(v, path, ['trackId', 'timescale', 'tickBoundaries']);
  if (isFail(obj)) return obj;
  const trackId = readUint32(obj['trackId'], `${path}.trackId`, 1);
  if (isFail(trackId)) return trackId;
  const timescale = readUint32(obj['timescale'], `${path}.timescale`, 1);
  if (isFail(timescale)) return timescale;
  const rawTicks = readArray(obj['tickBoundaries'], `${path}.tickBoundaries`);
  if (isFail(rawTicks)) return rawTicks;
  const tickBoundaries: bigint[] = [];
  for (let i = 0; i < rawTicks.length; i++) {
    const field = `${path}.tickBoundaries[${i}]`;
    const t = readBigInt(rawTicks[i], field);
    if (isFail(t)) return t;
    if (t < 0n || t > MAX_UINT64) return fail(field, 'tick value must be within [0, 2^64-1]');
    tickBoundaries.push(t);
  }
  return { trackId, timescale, tickBoundaries };
}

function readSegment(v: unknown, path: string): TimelineRecipeSegment | RecipeError {
  const obj = readObject(v, path, ['extinf', 'sampleDurationTotal', 'discontinuity', 'gap']);
  if (isFail(obj)) return obj;
  const extinf = readNonNegativeRational(obj['extinf'], `${path}.extinf`);
  if (isFail(extinf)) return extinf;
  const sampleDurationTotal = readBigInt(obj['sampleDurationTotal'], `${path}.sampleDurationTotal`);
  if (isFail(sampleDurationTotal)) return sampleDurationTotal;
  if (sampleDurationTotal < 0n) return fail(`${path}.sampleDurationTotal`, 'must be >= 0');
  const discontinuity = readBoolean(obj['discontinuity'], `${path}.discontinuity`);
  if (isFail(discontinuity)) return discontinuity;
  const gap = readBoolean(obj['gap'], `${path}.gap`);
  if (isFail(gap)) return gap;
  return { extinf, sampleDurationTotal, discontinuity, gap };
}

/**
 * Validate and normalize an untrusted recipe (parsed JSON or in-memory value).
 * Rejects unknown fields and unknown major `schemaVersion` with a {@link RecipeError}
 * naming the field or version. All rationals are returned in lowest terms. The result
 * is a fresh object; normalizing it again returns an equal recipe.
 */
export function normalizeRecipe(recipe: unknown): TimelineRecipe | RecipeError {
  const root = readObject(recipe, '', [
    'schemaVersion',
    'recipeVersion',
    'faultExperiment',
    'donorId',
    'baseShift',
    'tracks',
    'segments',
    'f3',
  ]);
  if (isFail(root)) return root;

  const version = root['schemaVersion'];
  if (version !== SUPPORTED_SCHEMA_VERSION) {
    const shown = typeof version === 'bigint' ? version.toString() : JSON.stringify(version);
    return fail(
      'schemaVersion',
      `unsupported schemaVersion ${shown ?? 'undefined'}; supported major version is ${SUPPORTED_SCHEMA_VERSION}`,
    );
  }

  const recipeVersion = readString(root['recipeVersion'], 'recipeVersion');
  if (isFail(recipeVersion)) return recipeVersion;

  const fault = root['faultExperiment'];
  if (typeof fault !== 'string' || !FAULT_EXPERIMENTS.includes(fault as FaultExperimentId)) {
    return fail('faultExperiment', 'expected one of F1, F2, F3, F4, F5');
  }
  const faultExperiment = fault as FaultExperimentId;

  const donorId = readString(root['donorId'], 'donorId');
  if (isFail(donorId)) return donorId;

  const baseShift = readNonNegativeRational(root['baseShift'], 'baseShift');
  if (isFail(baseShift)) return baseShift;

  const rawTracks = readArray(root['tracks'], 'tracks');
  if (isFail(rawTracks)) return rawTracks;
  const tracks: TimelineRecipeTrack[] = [];
  for (let i = 0; i < rawTracks.length; i++) {
    const t = readTrack(rawTracks[i], `tracks[${i}]`);
    if (isFail(t)) return t;
    tracks.push(t);
  }

  const rawSegments = readArray(root['segments'], 'segments');
  if (isFail(rawSegments)) return rawSegments;
  const segments: TimelineRecipeSegment[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const s = readSegment(rawSegments[i], `segments[${i}]`);
    if (isFail(s)) return s;
    segments.push(s);
  }

  const out: TimelineRecipe = {
    schemaVersion: 1,
    recipeVersion,
    faultExperiment,
    donorId,
    baseShift,
    tracks,
    segments,
  };

  if (root['f3'] !== undefined) {
    if (faultExperiment !== 'F3') {
      return fail('f3', 'f3 is only allowed when faultExperiment is "F3"');
    }
    const f3 = readObject(root['f3'], 'f3', ['offset', 'drift']);
    if (isFail(f3)) return f3;
    const offset = readRational(f3['offset'], 'f3.offset');
    if (isFail(offset)) return offset;
    const drift = readRational(f3['drift'], 'f3.drift');
    if (isFail(drift)) return drift;
    out.f3 = { offset, drift };
  }

  return out;
}

// ---------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------

function canonicalRational(r: Rational): { num: string; den: string } {
  if (r.den === 0n) throw new RangeError('Rational with zero denominator');
  const reduced = reduceNonZero(r.num, r.den);
  return { num: reduced.num.toString(), den: reduced.den.toString() };
}

/**
 * Canonical JSON for a recipe: fixed key order (the order of the schema), every
 * rational in lowest terms as `{"num","den"}`, and every BigInt as a decimal string.
 * Logically equal recipes yield byte-identical output. `f3` is omitted when absent.
 * A Rational with a zero denominator is a programmer error and throws `RangeError`;
 * use {@link normalizeRecipe} for untrusted input.
 */
export function canonicalRecipeJson(recipe: TimelineRecipe): string {
  const ordered: Record<string, unknown> = {
    schemaVersion: recipe.schemaVersion,
    recipeVersion: recipe.recipeVersion,
    faultExperiment: recipe.faultExperiment,
    donorId: recipe.donorId,
    baseShift: canonicalRational(recipe.baseShift),
    tracks: recipe.tracks.map((t) => ({
      trackId: t.trackId,
      timescale: t.timescale,
      tickBoundaries: t.tickBoundaries.map((b) => b.toString()),
    })),
    segments: recipe.segments.map((s) => ({
      extinf: canonicalRational(s.extinf),
      sampleDurationTotal: s.sampleDurationTotal.toString(),
      discontinuity: s.discontinuity,
      gap: s.gap,
    })),
  };
  if (recipe.f3 !== undefined) {
    ordered['f3'] = {
      offset: canonicalRational(recipe.f3.offset),
      drift: canonicalRational(recipe.f3.drift),
    };
  }
  return JSON.stringify(ordered);
}

// ---------------------------------------------------------------------------
// Recipe_Extractor and Public_Timing_Disclosure (task 6.2)
// ---------------------------------------------------------------------------

export {
  DEFAULT_RECIPE_VERSION,
  buildParsedCustomerStream,
  extractRecipe,
} from './extract.js';
export type {
  CustomerSegmentTiming,
  CustomerSegmentTrackTiming,
  CustomerTrackTiming,
  ExtractRecipeOptions,
  ParsedCustomerStream,
} from './extract.js';
export { publicTimingDisclosure } from './disclosure.js';
export type { PublicTimingDisclosure, PublicTimingDisclosureItem } from './disclosure.js';

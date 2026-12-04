/**
 * Tool logic of the recipient MCP server (Requirements 23.1 - 23.6).
 *
 * Three read-only tools, each a pure function `(args, context) => ToolResult`:
 *   - `inspect_public_recipe`: a recipe from a `.zip` pack, a `.json` recipe file, inline recipe JSON or a
 *     URL hash. Returns the normalized recipe, the Fault_Experiment ID and the Public_Timing_Disclosure.
 *   - `graft_from_recipe`: a recipe plus an optional donor ID. Calls the Grafter and returns the output
 *     file list with sizes and SHA-256 values, never the bytes.
 *   - `verify_sanitization`: a `.zip` pack. Returns the Media Provenance Report.
 *
 * Privacy rules enforced here:
 *   - Every input goes through `decodeHash` / `normalizeRecipe` / `extractPack`, and every donor through
 *     `loadDonorTemplate` (via `donors.ts`), before anything else touches it.
 *   - Responses are built field by field from an allowlist (recipe fields, report fields, hashes, counts).
 *     No byte array, ZIP entry text, sender free text or file name from outside the allowlist is copied in.
 *   - Free-text recipe fields (`recipeVersion`, `donorId`) are echoed only when they look like an
 *     identifier. Pack paths are echoed only when they match the fixed pack layout.
 *   - Error values name a category. They never echo a path, a file name, a ZIP entry outside the
 *     allowlist, file content, a stack trace or an absolute file system path.
 *
 * The tools never throw. They import only `@ghost-stream/core`, Node built-ins and sibling modules.
 */
import {
  GHOST_INIT_FILE,
  GHOST_PLAYLIST_FILE,
  MEDIA_PROVENANCE_REPORT_TITLE,
  PACK_BROKEN_INIT,
  PACK_BROKEN_PLAYLIST,
  PACK_LAUNCHER_FILE,
  PACK_MANIFEST_FILE,
  PACK_PATCHED_INIT,
  PACK_PATCHED_PLAYLIST,
  PACK_RECIPE_FILE,
  PACK_REPORT_FILE,
  PACK_SEGMENT_FILE_PATTERN,
  PACK_SENDER_EXPECTATION_FILE,
  applyCandidatePatch,
  decodeHash,
  extractPack,
  graftGhostStream,
  isParseError,
  normalizeRecipe,
  publicTimingDisclosure,
  readChildBoxes,
  sha256Hex,
  verifyProvenance,
} from '@ghost-stream/core';
import type {
  ExtractedPack,
  GhostStreamOutput,
  GraftError,
  MediaProvenanceReport,
  PackAllowlistError,
  Rational,
  TimelineRecipe,
} from '@ghost-stream/core';
import { loadDonor } from './donors.js';
import type { DonorLoadError } from './donors.js';
import { MAX_HASH_CHARS, MAX_INLINE_RECIPE_BYTES, utf8Length } from './limits.js';
import { readInputFile } from './paths.js';
import type { PathError } from './paths.js';
import { checkZipBounds } from './zip-guard.js';
import type { ZipGuardReason } from './zip-guard.js';

// ---------------------------------------------------------------------------
// Result and error types
// ---------------------------------------------------------------------------

/** Typed tool error. `kind` is stable; `message` is fixed text; the other fields are safe categories. */
export interface ToolError {
  readonly kind: string;
  readonly message: string;
  /** Category within `kind`, for example `entry-outside-allowlist`. */
  readonly reason?: string;
  /** Recipe or argument field name, from a fixed vocabulary. */
  readonly field?: string;
  /** A fixed Repro Pack path (never a path outside the allowlist). */
  readonly entry?: string;
  /** A donor ID that looks like an identifier. */
  readonly donorId?: string;
}

export type ToolResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly error: ToolError };

/** Host settings. Tests point these at temporary directories. */
export interface ToolContext {
  /** Base directory for relative path arguments. Default: `process.cwd()`. */
  readonly cwd?: string;
  /** Donor assets directory. Default: the `@ghost-stream/donors` package. */
  readonly donorsDir?: string;
}

type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ToolError };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (error: ToolError): Result<never> => ({ ok: false, error });

// ---------------------------------------------------------------------------
// Safe text helpers
// ---------------------------------------------------------------------------

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const NON_CONFORMING = '(non-conforming value)';
const SAFE_RUNTIME_PATH_RE = /^runtime\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const FAULT_ID_RE = /^F[1-5]$/;
const MAX_DETAIL_CHARS = 200;

/** `value` when it looks like an identifier, else a fixed placeholder. Used for free-text recipe fields. */
function safeToken(value: unknown): string {
  return typeof value === 'string' && IDENTIFIER_RE.test(value) ? value : NON_CONFORMING;
}

/** A pack path when it matches the fixed pack layout or a plain runtime path, else a placeholder. */
function safePackPath(path: string): string {
  if (isFixedPackPath(path) || (path.length <= 160 && SAFE_RUNTIME_PATH_RE.test(path))) return path;
  return NON_CONFORMING;
}

const FIXED_PACK_PATHS: ReadonlySet<string> = new Set([
  PACK_RECIPE_FILE,
  PACK_REPORT_FILE,
  PACK_SENDER_EXPECTATION_FILE,
  PACK_MANIFEST_FILE,
  PACK_LAUNCHER_FILE,
  PACK_BROKEN_PLAYLIST,
  PACK_PATCHED_PLAYLIST,
  PACK_BROKEN_INIT,
  PACK_PATCHED_INIT,
]);

/** True for the fixed pack paths and `s<N>.m4s` of `broken/` or `patched/`. */
function isFixedPackPath(path: string): boolean {
  if (FIXED_PACK_PATHS.has(path)) return true;
  for (const dir of ['broken/', 'patched/']) {
    if (path.startsWith(dir) && PACK_SEGMENT_FILE_PATTERN.test(path.slice(dir.length))) return true;
  }
  return false;
}

function rationalText(r: Rational): string {
  return `${r.num.toString()}/${r.den.toString()}`;
}

function shortDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  return detail.length <= MAX_DETAIL_CHARS ? detail : `${detail.slice(0, MAX_DETAIL_CHARS)}...`;
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

/** Field names a recipe error may name. Anything else (an unknown field in a foreign JSON file) is not echoed. */
const RECIPE_FIELD_NAMES: ReadonlySet<string> = new Set([
  'schemaVersion',
  'recipeVersion',
  'faultExperiment',
  'donorId',
  'baseShift',
  'tracks',
  'segments',
  'f3',
  'trackId',
  'timescale',
  'tickBoundaries',
  'extinf',
  'sampleDurationTotal',
  'discontinuity',
  'gap',
  'offset',
  'drift',
  'num',
  'den',
]);

function safeRecipeField(field: string): string {
  if (field === '(root)') return field;
  const parts = field.split('.');
  for (const part of parts) {
    const name = part.replace(/\[\d{1,9}\]$/, '');
    if (!RECIPE_FIELD_NAMES.has(name)) return '(unrecognized field)';
  }
  return field;
}

function invalidRecipe(field: string): ToolError {
  const safe = safeRecipeField(field);
  return {
    kind: 'InvalidRecipeError',
    field: safe,
    message: `The recipe failed validation at ${safe}. Expected a versioned public TimelineRecipe.`,
  };
}

function invalidArgument(message: string, field?: string): ToolError {
  return field === undefined ? { kind: 'InvalidArgumentError', message } : { kind: 'InvalidArgumentError', field, message };
}

function pathError(error: PathError): ToolError {
  if (error.kind === 'InputFileError') return { kind: error.kind, reason: error.reason, message: error.message };
  return { kind: error.kind, message: error.message };
}

const PACK_REJECT_MESSAGES: Record<ZipGuardReason, string> = {
  'archive-unreadable': 'The ZIP archive cannot be read as a Repro Pack.',
  'too-many-entries': 'The ZIP archive declares more entries than a Repro Pack may have.',
  'too-large-when-unpacked': 'The ZIP archive declares more unpacked data than a Repro Pack may have.',
  'zip64-unsupported': 'ZIP64 archives are not accepted as Repro Packs.',
};

function guardError(reason: ZipGuardReason): ToolError {
  return { kind: 'PackRejectedError', reason, message: PACK_REJECT_MESSAGES[reason] };
}

/**
 * Map a Core `PackAllowlistError` to a typed error. The Core message and entry name can contain text from
 * the archive, so only a category is returned. The entry is echoed only when it is one of the fixed
 * allowlisted pack paths.
 */
function rejectPack(error: PackAllowlistError): ToolError {
  if (error.entry === '(archive)') return guardError('archive-unreadable');
  if (isFixedPackPath(error.entry)) {
    return {
      kind: 'PackRejectedError',
      reason: 'integrity-check-failed',
      entry: error.entry,
      message: 'A Repro Pack entry failed its allowlist or integrity check.',
    };
  }
  return {
    kind: 'PackRejectedError',
    reason: 'entry-outside-allowlist',
    message: 'The pack contains an entry that is outside the Repro Pack allowlist or has an invalid name. The entry is not named here.',
  };
}

function donorError(error: DonorLoadError): ToolError {
  switch (error.kind) {
    case 'UnknownDonorError':
      return { kind: 'UnknownDonorError', donorId: safeToken(error.donorId), message: 'No public donor with this ID exists.' };
    case 'DonorIntegrityError':
      return {
        kind: 'DonorIntegrityError',
        message: `A donor file does not match the donor manifest (${safeToken(error.file)}).`,
      };
    case 'DonorFileReadError':
      return { kind: 'DonorUnavailableError', message: 'A donor file named by the donor manifest could not be read.' };
    case 'DonorAssetsNotFoundError':
    case 'DonorManifestError':
      return { kind: 'DonorUnavailableError', message: error.message };
  }
}

function graftError(error: GraftError): ToolError {
  const base = { kind: 'GraftFailedError', reason: error.kind };
  switch (error.kind) {
    case 'UnknownDonorError':
      return { ...base, message: 'The donor does not match the recipe donorId.' };
    case 'DonorIntegrityError':
      return { ...base, message: 'A donor file does not match the donor manifest.' };
    case 'SegmentCountMismatchError':
      return {
        ...base,
        message: `The recipe has ${error.recipeCount} segments but the donor has ${error.donorCount}.`,
      };
    case 'WrongDonorForFaultError':
      return { ...base, message: 'This fault experiment cannot use this donor. F3 recipes require donor-av-beat.' };
    case 'BaseShiftTooSmallError':
      return {
        ...base,
        message: `The recipe baseShift is unusable (${error.reason}); the smallest valid baseShift is ${rationalText(error.requiredMinimum)} seconds.`,
      };
    case 'RecipeDonorMismatchError':
      return { ...base, message: 'The recipe tracks or tick lists do not fit the donor.' };
    default:
      return { ...base, message: 'The recipe timing cannot be grafted onto the donor.' };
  }
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

type ArgType = 'string' | 'boolean';
type Args = Record<string, unknown>;

/** Accept a plain object with only the named keys, each of the named type. Values are never echoed. */
function parseArgs(args: unknown, spec: Readonly<Record<string, ArgType>>): Result<Args> {
  const raw = args === undefined || args === null ? {} : args;
  if (typeof raw !== 'object' || Array.isArray(raw)) return fail(invalidArgument('Arguments must be an object.'));
  const out: Args = {};
  for (const key of Object.keys(raw)) {
    const type = Object.prototype.hasOwnProperty.call(spec, key) ? spec[key] : undefined;
    if (type === undefined) return fail(invalidArgument('Unexpected argument. See the tool input schema.'));
    const value = (raw as Args)[key];
    if (value === undefined) continue;
    if (typeof value !== type) return fail(invalidArgument(`Argument "${key}" must be a ${type}.`, key));
    out[key] = value;
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Recipe sources
// ---------------------------------------------------------------------------

type RecipeSource = 'pack' | 'recipe-file' | 'recipe-json' | 'hash';

interface ResolvedRecipe {
  readonly source: RecipeSource;
  readonly recipe: TimelineRecipe;
  readonly pack?: ExtractedPack;
}

function parseRecipeText(text: string): Result<TimelineRecipe> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail({ kind: 'InvalidRecipeError', message: 'The recipe is not valid JSON.' });
  }
  const recipe = normalizeRecipe(value);
  if ('kind' in recipe) return fail(invalidRecipe(recipe.field));
  return ok(recipe);
}

function decodeRecipeBytes(bytes: Uint8Array): Result<TimelineRecipe> {
  if (bytes.length > MAX_INLINE_RECIPE_BYTES) {
    return fail({
      kind: 'InputFileError',
      reason: 'too-large',
      message: `A recipe file may be at most ${MAX_INLINE_RECIPE_BYTES / 1024} KiB.`,
    });
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return fail({ kind: 'InvalidRecipeError', message: 'The recipe is not valid UTF-8 JSON.' });
  }
  return parseRecipeText(text);
}

function loadPack(bytes: Uint8Array): Result<ExtractedPack> {
  const bounds = checkZipBounds(bytes);
  if (bounds !== null) return fail(guardError(bounds));
  let extracted: ExtractedPack | PackAllowlistError;
  try {
    extracted = extractPack(bytes);
  } catch {
    return fail(guardError('archive-unreadable'));
  }
  if ('kind' in extracted) return fail(rejectPack(extracted));
  return ok(extracted);
}

function resolveRecipe(args: Args, ctx: ToolContext): Result<ResolvedRecipe> {
  const given = ['path', 'recipe_json', 'hash'].filter((k) => args[k] !== undefined);
  if (given.length !== 1) return fail(invalidArgument('Provide exactly one of "path", "recipe_json" or "hash".'));

  if (typeof args['hash'] === 'string') {
    const hash = args['hash'];
    if (hash.length === 0 || hash.length > MAX_HASH_CHARS) {
      return fail(invalidArgument(`The hash must be 1 to ${MAX_HASH_CHARS} characters.`, 'hash'));
    }
    const decoded = decodeHash(hash);
    if ('kind' in decoded) {
      return fail({
        kind: 'InvalidHashError',
        reason: decoded.reason,
        message: `The hash could not be decoded (${decoded.reason}).`,
      });
    }
    return ok({ source: 'hash', recipe: decoded });
  }

  if (typeof args['recipe_json'] === 'string') {
    const text = args['recipe_json'];
    if (utf8Length(text) > MAX_INLINE_RECIPE_BYTES) {
      return fail(invalidArgument(`The recipe JSON may be at most ${MAX_INLINE_RECIPE_BYTES / 1024} KiB.`, 'recipe_json'));
    }
    const recipe = parseRecipeText(text);
    if (!recipe.ok) return recipe;
    return ok({ source: 'recipe-json', recipe: recipe.value });
  }

  const file = readInputFile(args['path'], { allowed: ['.zip', '.json'], ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}) });
  if (!file.ok) return fail(pathError(file.error));
  if (file.value.extension === '.json') {
    const recipe = decodeRecipeBytes(file.value.bytes);
    if (!recipe.ok) return recipe;
    return ok({ source: 'recipe-file', recipe: recipe.value });
  }
  const pack = loadPack(file.value.bytes);
  if (!pack.ok) return pack;
  return ok({ source: 'pack', recipe: pack.value.recipe, pack: pack.value });
}

function donorFor(donorId: string, ctx: ToolContext) {
  const loaded = loadDonor(donorId, ctx.donorsDir);
  return loaded.ok ? ok(loaded.value) : fail(donorError(loaded.error));
}

// ---------------------------------------------------------------------------
// Response views (fixed field allowlists)
// ---------------------------------------------------------------------------

function recipeView(recipe: TimelineRecipe): Record<string, unknown> {
  return {
    schemaVersion: recipe.schemaVersion,
    recipeVersion: safeToken(recipe.recipeVersion),
    faultExperiment: recipe.faultExperiment,
    donorId: safeToken(recipe.donorId),
    baseShift: rationalText(recipe.baseShift),
    tracks: recipe.tracks.map((t) => ({
      trackId: t.trackId,
      timescale: t.timescale,
      tickBoundaries: t.tickBoundaries.map((b) => b.toString()),
    })),
    segments: recipe.segments.map((s) => ({
      extinf: rationalText(s.extinf),
      sampleDurationTotal: s.sampleDurationTotal.toString(),
      discontinuity: s.discontinuity,
      gap: s.gap,
    })),
    ...(recipe.f3 !== undefined ? { f3: { offset: rationalText(recipe.f3.offset), drift: rationalText(recipe.f3.drift) } } : {}),
  };
}

function disclosureView(recipe: TimelineRecipe): Record<string, unknown> {
  const d = publicTimingDisclosure(recipe);
  return { schemaVersion: d.schemaVersion, items: d.items.map((i) => ({ field: i.field, value: i.value })) };
}

function packView(pack: ExtractedPack): Record<string, unknown> {
  const m = pack.manifest;
  const e = pack.senderExpectation;
  return {
    fileCount: m.files.length,
    files: m.files.map((f) => ({
      path: safePackPath(f.path),
      bytes: f.bytes,
      sha256: f.sha256,
      ...(f.mdatSha256 !== undefined ? { mdatSha256: f.mdatSha256 } : {}),
    })),
    segmentCounts: { broken: m.segments.broken.length, patched: m.segments.patched.length },
    runtime: {
      bundled: m.runtime.bundled,
      fileCount: m.runtime.files.length,
      files: m.runtime.files.map((f) => ({ path: safePackPath(f.path), bytes: f.bytes, sha256: f.sha256 })),
    },
    // Only the experiment IDs and counts of the sender expectation. Its prediction text and observation
    // records stay out of the response.
    senderExpectation: {
      structuralPredictionCount: e.structuralPredictions.length,
      faultExperiments: e.structuralPredictions.map((p) => (FAULT_ID_RE.test(p.faultExperiment) ? p.faultExperiment : '(other)')),
      observationCount: e.senderObservations.length,
    },
  };
}

function reportView(report: MediaProvenanceReport): Record<string, unknown> {
  return {
    schemaVersion: report.schemaVersion,
    title: report.title,
    overall: report.overall,
    checkCount: report.checks.length,
    failedCount: report.failures.length,
    checks: report.checks.map((c) => {
      const detail = shortDetail(c.detail);
      return { file: c.file, check: c.check, pass: c.pass, ...(detail !== undefined ? { detail } : {}) };
    }),
    failures: report.failures.map((f) => ({ file: f.file, check: f.check })),
    baseShift: { seconds: rationalText(report.baseShift.seconds), perTrackTicks: { ...report.baseShift.perTrackTicks } },
    publicTimingDisclosure: {
      schemaVersion: report.publicTimingDisclosure.schemaVersion,
      items: report.publicTimingDisclosure.items.map((i) => ({ field: i.field, value: i.value })),
    },
    statement: report.statement,
  };
}

function mdatSha256(bytes: Uint8Array): string | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = readChildBoxes(view, 0, bytes.length, 1);
  if (isParseError(top)) return null;
  const mdats = top.filter((b) => b.type === 'mdat');
  if (mdats.length !== 1) return null;
  const mdat = mdats[0]!;
  return sha256Hex(bytes.subarray(mdat.payloadStart, mdat.end));
}

// ---------------------------------------------------------------------------
// Tool 1: inspect_public_recipe
// ---------------------------------------------------------------------------

export function inspectPublicRecipe(args: unknown, ctx: ToolContext = {}): ToolResult {
  const parsed = parseArgs(args, { path: 'string', recipe_json: 'string', hash: 'string' });
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const resolved = resolveRecipe(parsed.value, ctx);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { recipe, pack, source } = resolved.value;
  const disclosure = disclosureView(recipe);
  return {
    ok: true,
    data: {
      tool: 'inspect_public_recipe',
      source,
      faultExperiment: recipe.faultExperiment,
      recipe: recipeView(recipe),
      publicTimingDisclosure: disclosure,
      counts: {
        tracks: recipe.tracks.length,
        segments: recipe.segments.length,
        disclosureItems: (disclosure['items'] as unknown[]).length,
      },
      ...(pack !== undefined ? { pack: packView(pack) } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Tool 2: graft_from_recipe
// ---------------------------------------------------------------------------

interface GraftedFile {
  readonly path: string;
  readonly role: 'playlist' | 'init' | 'segment';
  readonly omitted?: true;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly mdatSha256?: string;
  readonly expectedMdatSha256?: string;
  readonly mdatMatchesDonorManifest?: boolean;
}

export function graftFromRecipe(args: unknown, ctx: ToolContext = {}): ToolResult {
  const parsed = parseArgs(args, {
    path: 'string',
    recipe_json: 'string',
    hash: 'string',
    donor_id: 'string',
    include_playlist: 'boolean',
  });
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const resolved = resolveRecipe(parsed.value, ctx);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { recipe, source } = resolved.value;

  // The donor is the one the recipe names. A different `donor_id` is rejected, never substituted.
  const requested = parsed.value['donor_id'];
  if (typeof requested === 'string') {
    if (!IDENTIFIER_RE.test(requested)) {
      return { ok: false, error: { kind: 'UnknownDonorError', donorId: NON_CONFORMING, message: 'No public donor with this ID exists.' } };
    }
    if (requested !== recipe.donorId) {
      return {
        ok: false,
        error: {
          kind: 'DonorMismatchError',
          donorId: requested,
          message: 'donor_id differs from the donorId named by the recipe. Omit donor_id or pass the recipe donorId.',
        },
      };
    }
  }
  const donor = donorFor(recipe.donorId, ctx);
  if (!donor.ok) return { ok: false, error: donor.error };

  const out = graftGhostStream(recipe, donor.value);
  if ('kind' in out) return { ok: false, error: graftError(out) };

  const files: GraftedFile[] = [
    {
      path: GHOST_PLAYLIST_FILE,
      role: 'playlist',
      bytes: utf8Length(out.playlistText),
      sha256: sha256Hex(new TextEncoder().encode(out.playlistText)),
    },
    { path: GHOST_INIT_FILE, role: 'init', bytes: out.initSegment.length, sha256: sha256Hex(out.initSegment) },
  ];
  let omittedSegmentCount = 0;
  let allMdatMatch = true;
  out.mediaSegments.forEach((bytes, i) => {
    const path = out.segmentFileNames[i] as string;
    if (bytes === null) {
      omittedSegmentCount += 1;
      files.push({ path, role: 'segment', omitted: true });
      return;
    }
    const mdat = mdatSha256(bytes);
    const expected = donor.value.integrity.segments[i]?.mdatSha256;
    const matches = mdat !== null && expected !== undefined && mdat === expected;
    if (!matches) allMdatMatch = false;
    files.push({
      path,
      role: 'segment',
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
      ...(mdat !== null ? { mdatSha256: mdat } : {}),
      ...(expected !== undefined ? { expectedMdatSha256: expected } : {}),
      mdatMatchesDonorManifest: matches,
    });
  });
  const present = files.filter((f) => f.omitted !== true);
  const perTrackTicks: Record<string, string> = {};
  for (const [trackId, ticks] of Object.entries(out.baseShift.perTrackTicks)) perTrackTicks[trackId] = ticks.toString();

  return {
    ok: true,
    data: {
      tool: 'graft_from_recipe',
      source,
      faultExperiment: recipe.faultExperiment,
      donorId: safeToken(out.donorId),
      files,
      counts: {
        fileCount: present.length,
        totalBytes: present.reduce((sum, f) => sum + (f.bytes ?? 0), 0),
        segmentCount: out.mediaSegments.length,
        omittedSegmentCount,
      },
      allMdatMatchDonorManifest: allMdatMatch,
      baseShift: { seconds: rationalText(out.baseShift.seconds), perTrackTicks },
      ...(parsed.value['include_playlist'] === true ? { playlistText: out.playlistText } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Tool 3: verify_sanitization
// ---------------------------------------------------------------------------

export function verifySanitization(args: unknown, ctx: ToolContext = {}): ToolResult {
  const parsed = parseArgs(args, { pack_path: 'string' });
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.value['pack_path'] === undefined) {
    return { ok: false, error: invalidArgument('Argument "pack_path" is required.', 'pack_path') };
  }
  const file = readInputFile(parsed.value['pack_path'], { allowed: ['.zip'], ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}) });
  if (!file.ok) return { ok: false, error: pathError(file.error) };
  const pack = loadPack(file.value.bytes);
  if (!pack.ok) return { ok: false, error: pack.error };
  const { recipe, launcherHtml } = pack.value;

  const donor = donorFor(recipe.donorId, ctx);
  if (!donor.ok) return { ok: false, error: donor.error };

  // Broken side: regenerated from the recipe and the donor, then compared with the received files.
  const brokenReport = verifyProvenance(pack.value.brokenFiles, recipe, donor.value, { launcherHtml, launcherSide: 'broken' });

  // Patched side: the received files must equal the regenerated, single-variable patched output. The
  // patched output keeps its recipe truthful, so it is verified like the broken one.
  let patchedReport: MediaProvenanceReport | null = null;
  let patchedStatus: 'verified' | 'not-applicable' = 'not-applicable';
  const regrafted: GhostStreamOutput | GraftError = graftGhostStream(recipe, donor.value);
  if (!('kind' in regrafted)) {
    const patch = applyCandidatePatch(regrafted, recipe.faultExperiment);
    if (!('kind' in patch)) {
      patchedReport = verifyProvenance(pack.value.patchedFiles, patch.output.recipe, donor.value, {
        launcherHtml,
        launcherSide: 'patched',
      });
      patchedStatus = 'verified';
    }
  }

  const overall = brokenReport.overall === 'pass' && (patchedReport === null || patchedReport.overall === 'pass') ? 'pass' : 'fail';
  return {
    ok: true,
    data: {
      tool: 'verify_sanitization',
      title: MEDIA_PROVENANCE_REPORT_TITLE,
      overall,
      faultExperiment: recipe.faultExperiment,
      donorId: safeToken(recipe.donorId),
      reports: {
        broken: reportView(brokenReport),
        patched: patchedReport === null ? null : reportView(patchedReport),
      },
      patchedSide: patchedStatus,
      // What the sender's own report claimed. The reports above are recomputed here and are the evidence.
      embeddedReportOverall: pack.value.report.overall === 'pass' ? 'pass' : 'fail',
      statement: brokenReport.statement,
    },
  };
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

export interface ToolDefinition {
  readonly name: 'inspect_public_recipe' | 'graft_from_recipe' | 'verify_sanitization';
  readonly title: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: 'object';
    readonly properties: Readonly<Record<string, Record<string, unknown>>>;
    readonly additionalProperties: false;
    readonly required?: readonly string[];
  };
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: true;
    readonly destructiveHint: false;
    readonly idempotentHint: true;
    readonly openWorldHint: false;
  };
  readonly run: (args: unknown, ctx?: ToolContext) => ToolResult;
}

const SOURCE_PROPERTIES = {
  path: {
    type: 'string',
    description: 'Path to a Repro Pack ".zip" or a recipe ".json" file. Other extensions are rejected.',
  },
  recipe_json: {
    type: 'string',
    description: 'A TimelineRecipe as inline JSON text (at most 1 MiB).',
  },
  hash: {
    type: 'string',
    description: 'A Ghost Stream URL hash code such as "p1.f1-tfdt-jump.1.0.0" or "r1.<payload>", with or without a leading "#".',
  },
} as const;

const readOnly = (title: string): ToolDefinition['annotations'] => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'inspect_public_recipe',
    title: 'Inspect public recipe',
    description:
      'Read a Ghost Stream recipe and return the normalized recipe, the fault experiment ID (F1 to F5) and the Public Timing Disclosure. ' +
      'Provide exactly one of "path" (.zip Repro Pack or .json recipe), "recipe_json" or "hash". For a pack, also returns the pack manifest summary ' +
      '(file paths, sizes, SHA-256) and counts. Returns recipe fields, hashes and counts only. Never returns media bytes, and is capped at 64 KiB.',
    inputSchema: { type: 'object', properties: SOURCE_PROPERTIES, additionalProperties: false },
    annotations: readOnly('Inspect public recipe'),
    run: inspectPublicRecipe,
  },
  {
    name: 'graft_from_recipe',
    title: 'Graft from recipe',
    description:
      'Regenerate the ghost stream from a public recipe and its public donor, and return the output file list with sizes and SHA-256 values ' +
      '(playlist, init segment, each media segment with its mdat SHA-256 compared with the donor manifest). Provide exactly one of "path", ' +
      '"recipe_json" or "hash". The optional "donor_id" must equal the recipe donorId. Returns hashes and counts, never media bytes. Capped at 64 KiB.',
    inputSchema: {
      type: 'object',
      properties: {
        ...SOURCE_PROPERTIES,
        donor_id: {
          type: 'string',
          description: 'Public donor ID, for example "donor-video-2s" or "donor-av-beat". Defaults to the recipe donorId and must match it.',
        },
        include_playlist: {
          type: 'boolean',
          description: 'Also return the regenerated playlist text (allowlisted HLS tags only). Default false.',
        },
      },
      additionalProperties: false,
    },
    annotations: readOnly('Graft from recipe'),
    run: graftFromRecipe,
  },
  {
    name: 'verify_sanitization',
    title: 'Verify sanitization',
    description:
      'Verify a received Repro Pack (.zip) and return the Media Provenance Report: the pack must pass the allowlist, its playlists and init ' +
      'segments must equal a fresh regeneration from the public recipe and donor, and every mdat SHA-256 must equal the public donor manifest. ' +
      'The report is not a cryptographic proof against timing side channels. A pack with an entry outside the allowlist is rejected with a typed ' +
      'error that does not name that entry. Capped at 64 KiB.',
    inputSchema: {
      type: 'object',
      properties: {
        pack_path: { type: 'string', description: 'Path to a Repro Pack ".zip" file. Other extensions are rejected.' },
      },
      required: ['pack_path'],
      additionalProperties: false,
    },
    annotations: readOnly('Verify sanitization'),
    run: verifySanitization,
  },
];

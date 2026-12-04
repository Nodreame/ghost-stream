/**
 * Pack_Builder: `buildPack` writes the offline Repro_Pack ZIP (Requirements 16.1, 16.2, 16.3, 16.7,
 * 16.8, 16.9, 16.10).
 *
 * Inputs: the BROKEN recipe, the broken and patched `GhostStreamOutput` pair, the Media Provenance
 * Report, the Sender_Expectation, and the optional `runtimeBundle` (key -> opaque bytes).
 *
 * Fixed pack paths (exported as constants; `extractPack` uses the same list as its allowlist):
 *   broken/index.m3u8   broken/init.mp4   broken/s<N>.m4s   (omitted segments have no entry)
 *   patched/index.m3u8  patched/init.mp4  patched/s<N>.m4s
 *   recipe.json                 canonical recipe JSON (the BROKEN recipe)
 *   media-provenance-report.json   `renderReportJson(report)`
 *   sender-expectation.json     Sender_Expectation, a separate entry the Grafter never reads (16.7)
 *   pack-manifest.json          file list (size, SHA-256, `mdat` SHA-256 of segments) and `runtime`
 *   launcher.html               `generateLauncher(...)`
 *   runtime/<key>               one entry per `runtimeBundle` key
 *
 * Determinism (16.2, 16.3): entries are written in one global sorted path order (code-unit order),
 * `runtime/` entries are therefore ordered by key whatever the `Record` insertion order, every entry
 * uses the same fixed compression level, and every entry carries the same fixed modification time.
 * `fflate` converts `mtime` to DOS time with the host's LOCAL date getters, so the mtime is a `Date`
 * built from local fields ({@link PACK_MTIME_FIELDS}): the getters return those fields on every host
 * time zone, which makes the DOS time identical everywhere. No timestamp is stored anywhere else.
 *
 * `runtimeBundle` bytes are opaque: they are hashed and stored, never parsed. An omitted or EMPTY
 * bundle is recorded as `"runtime": {"bundled": false, "files": []}`, so `extractPack` returning `{}`
 * and rebuilding with it reproduces the original ZIP (16.4).
 *
 * This module imports nothing from `@ghost-stream/web` and no `node:*` module (16.10).
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Zippable } from 'fflate';
import { isTypedError } from './errors.js';
import type { TypedError } from './errors.js';
import { GHOST_INIT_FILE, GHOST_PLAYLIST_FILE } from './graft.js';
import type { GhostStreamOutput } from './graft.js';
import { sha256Hex } from './hash/sha256.js';
import { isParseError, readChildBoxes } from './isobmff/index.js';
import { decodeLauncherSegments, generateLauncher } from './launcher.js';
import type { MediaProvenanceReport } from './provenance.js';
import { MEDIA_PROVENANCE_REPORT_TITLE, renderReportJson } from './provenance.js';
import { canonicalRecipeJson, normalizeRecipe } from './recipe/index.js';
import type { TimelineRecipe } from './recipe/index.js';

// ---------------------------------------------------------------------------
// Fixed pack paths
// ---------------------------------------------------------------------------

export const PACK_BROKEN_DIR = 'broken/';
export const PACK_PATCHED_DIR = 'patched/';
export const PACK_BROKEN_PLAYLIST = `${PACK_BROKEN_DIR}${GHOST_PLAYLIST_FILE}`;
export const PACK_PATCHED_PLAYLIST = `${PACK_PATCHED_DIR}${GHOST_PLAYLIST_FILE}`;
export const PACK_BROKEN_INIT = `${PACK_BROKEN_DIR}${GHOST_INIT_FILE}`;
export const PACK_PATCHED_INIT = `${PACK_PATCHED_DIR}${GHOST_INIT_FILE}`;
export const PACK_RECIPE_FILE = 'recipe.json';
export const PACK_REPORT_FILE = 'media-provenance-report.json';
export const PACK_SENDER_EXPECTATION_FILE = 'sender-expectation.json';
export const PACK_MANIFEST_FILE = 'pack-manifest.json';
export const PACK_LAUNCHER_FILE = 'launcher.html';
export const PACK_RUNTIME_PREFIX = 'runtime/';

/** Media segment file name inside `broken/` and `patched/`: `s1.m4s`, `s2.m4s`, ... */
export const PACK_SEGMENT_FILE_PATTERN = /^s[1-9][0-9]*\.m4s$/;

export type PackSide = 'broken' | 'patched';

/** Pack path of the media segment `fileName` (`s<N>.m4s`) of one side. */
export function packSegmentPath(side: PackSide, fileName: string): string {
  return `${side === 'broken' ? PACK_BROKEN_DIR : PACK_PATCHED_DIR}${fileName}`;
}

/** Pack path of the runtime file `key` (a `runtimeBundle` key). */
export function packRuntimePath(key: string): string {
  return `${PACK_RUNTIME_PREFIX}${key}`;
}

/** Fixed `deflate` level of every entry. */
export const PACK_COMPRESSION_LEVEL = 6;

/** Local calendar fields of the fixed modification time (the DOS epoch, 1980-01-01 00:00:00). */
export const PACK_MTIME_FIELDS = { year: 1980, month: 0, day: 1, hour: 0, minute: 0, second: 0 } as const;

export const PACK_MANIFEST_SCHEMA_VERSION = 1;
export const SENDER_EXPECTATION_SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PackEvidenceLayer = 'structural' | 'player' | 'observable';

/**
 * What the sender saw on the original stream. Stored in its own ZIP entry. It is never passed to the
 * Grafter and never embedded in the recipe or launcher (Requirement 16.7). Values are serialized as
 * canonical JSON: sorted keys, BigInt as decimal strings.
 */
export interface SenderExpectation {
  readonly schemaVersion: 1;
  readonly structuralPredictions: ReadonlyArray<{
    readonly faultExperiment: string;
    readonly prediction: string;
  }>;
  readonly senderObservations: ReadonlyArray<{
    readonly evidenceLayer: PackEvidenceLayer;
    readonly record: unknown;
  }>;
}

export interface PackManifestFile {
  /** Pack path. */
  path: string;
  bytes: number;
  sha256: string;
  /** Media segments only: SHA-256 of the `mdat` payload (matches the donor manifest `mdatSha256`). */
  mdatSha256?: string;
}

export interface PackManifest {
  schemaVersion: 1;
  recipeFile: typeof PACK_RECIPE_FILE;
  playlists: { broken: typeof PACK_BROKEN_PLAYLIST; patched: typeof PACK_PATCHED_PLAYLIST };
  /** Pack paths of the media segment entries that exist, in playlist order. Omitted segments are absent. */
  segments: { broken: string[]; patched: string[] };
  reportFile: typeof PACK_REPORT_FILE;
  senderExpectationFile: typeof PACK_SENDER_EXPECTATION_FILE;
  launcherFile: typeof PACK_LAUNCHER_FILE;
  /** Every pack entry except `pack-manifest.json` and `runtime/*`, sorted by path. */
  files: PackManifestFile[];
  /** `runtime/*` entries by sorted path. `files` is empty exactly when `bundled` is false. */
  runtime: { bundled: boolean; files: Array<{ path: string; bytes: number; sha256: string }> };
}

/** An input to `buildPack` is invalid. `field` names the argument, `key` the offending entry. */
export type PackInputError = TypedError<'PackInputError'> & {
  readonly field:
    | 'recipe'
    | 'broken'
    | 'patched'
    | 'report'
    | 'senderExpectation'
    | 'runtimeBundle'
    | 'launcher';
  readonly key?: string;
  readonly message: string;
};

/** A ZIP entry is outside the pack allowlist or fails an integrity check (`extractPack`, task 12.3). */
export type PackAllowlistError = TypedError<'PackAllowlistError'> & {
  readonly entry: string;
  readonly message: string;
};

/** The pack has no player runtime where one is required (Workbench export, Requirement 16.12). */
export type RuntimeNotBundledError = TypedError<'RuntimeNotBundledError'>;

export type PackError = PackInputError | PackAllowlistError | RuntimeNotBundledError;

export interface BuildPackInput {
  /** The BROKEN recipe; written as `recipe.json`. The patched output is derivable by the candidate patch. */
  readonly recipe: TimelineRecipe;
  readonly broken: GhostStreamOutput;
  readonly patched: GhostStreamOutput;
  readonly report: MediaProvenanceReport;
  readonly senderExpectation: SenderExpectation;
  /** Runtime file key (relative path without `runtime/`) -> opaque bytes. Omit for an unbundled pack. */
  readonly runtimeBundle?: Readonly<Record<string, Uint8Array>> | undefined;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function inputError(field: PackInputError['field'], message: string, key?: string): PackInputError {
  return key === undefined
    ? { kind: 'PackInputError', field, message }
    : { kind: 'PackInputError', field, key, message };
}

/** A relative, forward-slash path with no `.`/`..`/empty segment, scheme, or control character. */
function checkRelativeKey(key: string): string | null {
  if (key.length === 0) return 'empty key';
  if (key.startsWith('/')) return 'leading "/" is not allowed';
  if (key.includes('\\')) return 'backslash is not allowed';
  if (key.includes(':')) return 'scheme or ":" is not allowed';
  if (/[\u0000-\u001f\u007f?#]/.test(key)) return 'control character, "?" or "#" is not allowed';
  if (key.endsWith('/')) return 'trailing "/" is not allowed';
  for (const part of key.split('/')) {
    if (part === '') return 'empty path segment';
    if (part === '.' || part === '..') return '"." and ".." segments are not allowed';
    if (part === '__proto__') return 'reserved path segment';
  }
  return null;
}

const MAX_JSON_DEPTH = 64;

/**
 * Plain-JSON copy with sorted object keys and BigInt as decimal strings. Returns an error string for
 * anything that is not plain JSON data (functions, symbols, non-finite numbers, class instances, cycles).
 */
function toCanonicalJson(value: unknown, depth = 0): { ok: true; value: unknown } | { ok: false; message: string } {
  if (depth > MAX_JSON_DEPTH) return { ok: false, message: 'nested deeper than 64 levels' };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return { ok: true, value };
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false, message: 'non-finite number' };
  }
  if (typeof value === 'bigint') return { ok: true, value: value.toString() };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const r = toCanonicalJson(item === undefined ? null : item, depth + 1);
      if (!r.ok) return r;
      out.push(r.value);
    }
    return { ok: true, value: out };
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false, message: 'only plain objects are allowed' };
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compare)) {
      if (key === '__proto__') return { ok: false, message: 'reserved key "__proto__"' };
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) continue;
      const r = toCanonicalJson(item, depth + 1);
      if (!r.ok) return r;
      out[key] = r.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false, message: `unsupported value of type ${typeof value}` };
}

/** Two-space indented canonical JSON with a trailing newline. */
function canonicalJsonText(value: unknown): { ok: true; text: string } | { ok: false; message: string } {
  const r = toCanonicalJson(value);
  return r.ok ? { ok: true, text: `${JSON.stringify(r.value, null, 2)}\n` } : r;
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

/** The fixed mtime. Built from LOCAL fields so fflate's local-time getters read the same fields on every host. */
function fixedMtime(): Date {
  const f = PACK_MTIME_FIELDS;
  return new Date(f.year, f.month, f.day, f.hour, f.minute, f.second);
}

interface SideEntries {
  /** Pack path -> bytes, for the playlist, the init segment and every present media segment. */
  readonly entries: Array<[string, Uint8Array]>;
  /** Pack paths of present media segments in playlist order, with their `mdat` hashes. */
  readonly segmentPaths: string[];
  readonly mdatHashes: Map<string, string>;
}

function collectSide(side: PackSide, output: GhostStreamOutput): SideEntries | PackInputError {
  const field = side;
  const dir = side === 'broken' ? PACK_BROKEN_DIR : PACK_PATCHED_DIR;
  const { segmentFileNames, mediaSegments } = output;
  if (segmentFileNames.length !== mediaSegments.length) {
    return inputError(field, 'segmentFileNames and mediaSegments differ in length');
  }
  const entries: Array<[string, Uint8Array]> = [
    [`${dir}${GHOST_PLAYLIST_FILE}`, strToU8(output.playlistText)],
    [`${dir}${GHOST_INIT_FILE}`, output.initSegment],
  ];
  const segmentPaths: string[] = [];
  const mdatHashes = new Map<string, string>();
  const seen = new Set<string>();
  for (let i = 0; i < mediaSegments.length; i++) {
    const name = segmentFileNames[i] as string;
    if (!PACK_SEGMENT_FILE_PATTERN.test(name)) {
      return inputError(field, 'segment file name must match s<N>.m4s', name);
    }
    if (seen.has(name)) return inputError(field, 'duplicate segment file name', name);
    seen.add(name);
    const bytes = mediaSegments[i];
    if (bytes === null || bytes === undefined) continue; // omitted segment: no entry
    const path = `${dir}${name}`;
    const hash = mdatSha256(bytes);
    if (hash === null) return inputError(field, 'segment has no single well-formed mdat box', name);
    entries.push([path, bytes]);
    segmentPaths.push(path);
    mdatHashes.set(path, hash);
  }
  return { entries, segmentPaths, mdatHashes };
}

// ---------------------------------------------------------------------------
// buildPack
// ---------------------------------------------------------------------------

/**
 * Builds the Repro_Pack ZIP. Returns a typed `PackInputError` for an invalid recipe, output pair,
 * Sender_Expectation, or `runtimeBundle` key or value; never throws for those.
 *
 * Signature note: design.md lists positional parameters and a bare `Uint8Array` return. This function
 * takes one input object and returns `Uint8Array | PackInputError`, because an invalid runtime key
 * needs a typed error.
 */
export function buildPack(input: BuildPackInput): Uint8Array | PackInputError {
  const { recipe, broken, patched, report, senderExpectation } = input;

  // runtimeBundle: validated first, keys sorted independent of insertion order.
  const runtimeKeys: string[] = [];
  const runtimeBundle = input.runtimeBundle;
  if (runtimeBundle !== undefined) {
    for (const key of Object.keys(runtimeBundle).sort(compare)) {
      const problem = checkRelativeKey(key);
      if (problem !== null) return inputError('runtimeBundle', problem, key);
      if (!(runtimeBundle[key] instanceof Uint8Array)) {
        return inputError('runtimeBundle', 'value must be a Uint8Array', key);
      }
      runtimeKeys.push(key);
    }
  }
  const bundled = runtimeKeys.length > 0;

  // Recipe: recipe.json is the BROKEN recipe, so the broken output must have been built from it.
  let recipeJson: string;
  try {
    recipeJson = canonicalRecipeJson(recipe);
    if (canonicalRecipeJson(broken.recipe) !== recipeJson) {
      return inputError('broken', 'broken output was not built from the supplied recipe');
    }
  } catch (e) {
    return inputError('recipe', e instanceof Error ? e.message : 'recipe cannot be serialized');
  }

  const brokenSide = collectSide('broken', broken);
  if ('kind' in brokenSide) return brokenSide;
  const patchedSide = collectSide('patched', patched);
  if ('kind' in patchedSide) return patchedSide;

  const reportText = renderReportJson(report);
  const expectation = canonicalJsonText(senderExpectation);
  if (!expectation.ok) return inputError('senderExpectation', expectation.message);

  // Launcher: embeds the recipe, both playlists and every segment (init segments included).
  const playlistTexts: Record<string, string> = {
    [PACK_BROKEN_PLAYLIST]: broken.playlistText,
    [PACK_PATCHED_PLAYLIST]: patched.playlistText,
  };
  const launcherSegments: Record<string, Uint8Array> = {};
  for (const [path, bytes] of [...brokenSide.entries, ...patchedSide.entries]) {
    if (!(path in playlistTexts)) launcherSegments[path] = bytes;
  }
  const launcher = generateLauncher({
    recipe: recipeJson,
    playlists: playlistTexts,
    segments: launcherSegments,
    runtimeKeys: bundled ? runtimeKeys : undefined,
  });
  if (typeof launcher !== 'string') {
    return inputError('launcher', launcher.message, launcher.key);
  }

  // Fixed entries (everything except the manifest and runtime/*).
  const fixed = new Map<string, Uint8Array>();
  for (const [path, bytes] of [...brokenSide.entries, ...patchedSide.entries]) fixed.set(path, bytes);
  fixed.set(PACK_RECIPE_FILE, strToU8(recipeJson));
  fixed.set(PACK_REPORT_FILE, strToU8(reportText));
  fixed.set(PACK_SENDER_EXPECTATION_FILE, strToU8(expectation.text));
  fixed.set(PACK_LAUNCHER_FILE, strToU8(launcher));

  const mdatHashes = new Map([...brokenSide.mdatHashes, ...patchedSide.mdatHashes]);
  const files: PackManifestFile[] = [...fixed.keys()].sort(compare).map((path) => {
    const bytes = fixed.get(path) as Uint8Array;
    const entry: PackManifestFile = { path, bytes: bytes.length, sha256: sha256Hex(bytes) };
    const mdat = mdatHashes.get(path);
    if (mdat !== undefined) entry.mdatSha256 = mdat;
    return entry;
  });

  const runtimeFiles = runtimeKeys.map((key) => {
    const bytes = (runtimeBundle as Readonly<Record<string, Uint8Array>>)[key] as Uint8Array;
    return { path: packRuntimePath(key), bytes: bytes.length, sha256: sha256Hex(bytes) };
  });

  const manifest: PackManifest = {
    schemaVersion: PACK_MANIFEST_SCHEMA_VERSION,
    recipeFile: PACK_RECIPE_FILE,
    playlists: { broken: PACK_BROKEN_PLAYLIST, patched: PACK_PATCHED_PLAYLIST },
    segments: { broken: brokenSide.segmentPaths, patched: patchedSide.segmentPaths },
    reportFile: PACK_REPORT_FILE,
    senderExpectationFile: PACK_SENDER_EXPECTATION_FILE,
    launcherFile: PACK_LAUNCHER_FILE,
    files,
    runtime: { bundled, files: runtimeFiles },
  };
  const manifestJson = canonicalJsonText(manifest);
  if (!manifestJson.ok) return inputError('launcher', manifestJson.message); // unreachable: manifest is plain data

  // All entries, then one global sorted order.
  const all = new Map<string, Uint8Array>(fixed);
  all.set(PACK_MANIFEST_FILE, strToU8(manifestJson.text));
  for (const key of runtimeKeys) {
    all.set(packRuntimePath(key), (runtimeBundle as Readonly<Record<string, Uint8Array>>)[key] as Uint8Array);
  }

  const mtime = fixedMtime();
  const zippable: Zippable = {};
  for (const path of [...all.keys()].sort(compare)) {
    zippable[path] = [all.get(path) as Uint8Array, { level: PACK_COMPRESSION_LEVEL, mtime }];
  }
  return zipSync(zippable, { level: PACK_COMPRESSION_LEVEL, mtime });
}

// ---------------------------------------------------------------------------
// extractPack (Requirements 16.4, 16.6)
// ---------------------------------------------------------------------------

/** One side (`broken/` or `patched/`) of an extracted pack. Satisfies `ProvenanceFiles`. */
export interface ExtractedPackSide {
  readonly playlistText: string;
  readonly initSegment: Uint8Array;
  /** `s1.m4s`, `s2.m4s`, ... one per recipe segment (or more when the pack holds a higher index). */
  readonly segmentFileNames: string[];
  /** Parallel to `segmentFileNames`; `null` where the pack has no entry (omitted segment). */
  readonly mediaSegments: Array<Uint8Array | null>;
}

export interface ExtractedPack {
  /** The BROKEN recipe, normalized. `canonicalRecipeJson(recipe)` equals the `recipe.json` entry. */
  readonly recipe: TimelineRecipe;
  /** `runtime/*` entries keyed WITHOUT the prefix (a `buildPack` `runtimeBundle`). `{}` when not bundled. */
  readonly runtime: Record<string, Uint8Array>;
  readonly manifest: PackManifest;
  readonly senderExpectation: SenderExpectation;
  /** Parsed Media Provenance Report; `renderReportJson(report)` equals {@link reportJson}. */
  readonly report: MediaProvenanceReport;
  readonly reportJson: string;
  readonly brokenFiles: ExtractedPackSide;
  readonly patchedFiles: ExtractedPackSide;
  readonly launcherHtml: string;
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

const REQUIRED_PACK_PATHS: readonly string[] = [...FIXED_PACK_PATHS];

function allowlistError(entry: string, message: string): PackAllowlistError {
  return { kind: 'PackAllowlistError', entry, message };
}

/** `null` when `path` is a fixed pack path, a segment of either side, or a valid `runtime/*` path. */
function allowlistProblem(path: string): string | null {
  if (FIXED_PACK_PATHS.has(path)) return null;
  for (const dir of [PACK_BROKEN_DIR, PACK_PATCHED_DIR]) {
    if (path.startsWith(dir) && PACK_SEGMENT_FILE_PATTERN.test(path.slice(dir.length))) return null;
  }
  if (path.startsWith(PACK_RUNTIME_PREFIX)) {
    const problem = checkRelativeKey(path.slice(PACK_RUNTIME_PREFIX.length));
    return problem === null ? null : `invalid runtime path (${problem})`;
  }
  return 'entry is outside the pack allowlist';
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Strict UTF-8 text of an entry (invalid UTF-8 would not survive a rebuild). */
function entryText(entry: string, bytes: Uint8Array): string {
  const text = strFromU8(bytes);
  if (!bytesEqual(strToU8(text), bytes)) throw allowlistError(entry, 'entry is not valid UTF-8 text');
  return text;
}

function entryJson(entry: string, bytes: Uint8Array): { text: string; value: unknown } {
  const text = entryText(entry, bytes);
  try {
    return { text, value: JSON.parse(text) as unknown };
  } catch {
    throw allowlistError(entry, 'entry is not valid JSON');
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/;

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw allowlistError(PACK_MANIFEST_FILE, `${what} has unknown field "${key}"`);
  }
}

/** Shape-checks the parsed manifest. Anything unexpected is a PackAllowlistError naming `pack-manifest.json`. */
function readManifest(value: unknown): PackManifest {
  const bad = (message: string): PackAllowlistError =>
    allowlistError(PACK_MANIFEST_FILE, `pack manifest is invalid: ${message}`);
  if (!isPlainRecord(value)) throw bad('not an object');
  exactKeys(
    value,
    ['schemaVersion', 'recipeFile', 'playlists', 'segments', 'reportFile', 'senderExpectationFile', 'launcherFile', 'files', 'runtime'],
    'manifest',
  );
  if (value['schemaVersion'] !== PACK_MANIFEST_SCHEMA_VERSION) throw bad('unsupported schemaVersion');
  if (value['recipeFile'] !== PACK_RECIPE_FILE) throw bad('recipeFile');
  if (value['reportFile'] !== PACK_REPORT_FILE) throw bad('reportFile');
  if (value['senderExpectationFile'] !== PACK_SENDER_EXPECTATION_FILE) throw bad('senderExpectationFile');
  if (value['launcherFile'] !== PACK_LAUNCHER_FILE) throw bad('launcherFile');

  const playlists = value['playlists'];
  if (!isPlainRecord(playlists)) throw bad('playlists');
  exactKeys(playlists, ['broken', 'patched'], 'playlists');
  if (playlists['broken'] !== PACK_BROKEN_PLAYLIST || playlists['patched'] !== PACK_PATCHED_PLAYLIST) {
    throw bad('playlists');
  }

  const segments = value['segments'];
  if (!isPlainRecord(segments)) throw bad('segments');
  exactKeys(segments, ['broken', 'patched'], 'segments');
  const readPaths = (v: unknown, what: string): string[] => {
    if (!Array.isArray(v) || v.some((p) => typeof p !== 'string')) throw bad(what);
    return v as string[];
  };

  if (!Array.isArray(value['files'])) throw bad('files');
  const files: PackManifestFile[] = (value['files'] as unknown[]).map((f, i) => {
    if (!isPlainRecord(f)) throw bad(`files[${i}]`);
    exactKeys(f, ['path', 'bytes', 'sha256', 'mdatSha256'], `files[${i}]`);
    const { path, bytes, sha256, mdatSha256: mdat } = f;
    if (typeof path !== 'string') throw bad(`files[${i}].path`);
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) throw bad(`files[${i}].bytes`);
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) throw bad(`files[${i}].sha256`);
    const out: PackManifestFile = { path, bytes, sha256 };
    if (mdat !== undefined) {
      if (typeof mdat !== 'string' || !SHA256_RE.test(mdat)) throw bad(`files[${i}].mdatSha256`);
      out.mdatSha256 = mdat;
    }
    return out;
  });

  const runtime = value['runtime'];
  if (!isPlainRecord(runtime)) throw bad('runtime');
  exactKeys(runtime, ['bundled', 'files'], 'runtime');
  if (typeof runtime['bundled'] !== 'boolean' || !Array.isArray(runtime['files'])) throw bad('runtime');
  const runtimeFiles = (runtime['files'] as unknown[]).map((f, i) => {
    if (!isPlainRecord(f)) throw bad(`runtime.files[${i}]`);
    exactKeys(f, ['path', 'bytes', 'sha256'], `runtime.files[${i}]`);
    const { path, bytes, sha256 } = f;
    if (typeof path !== 'string') throw bad(`runtime.files[${i}].path`);
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) throw bad(`runtime.files[${i}].bytes`);
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) throw bad(`runtime.files[${i}].sha256`);
    return { path, bytes, sha256 };
  });
  if (runtime['bundled'] !== runtimeFiles.length > 0) throw bad('runtime.bundled does not match runtime.files');

  return {
    schemaVersion: PACK_MANIFEST_SCHEMA_VERSION,
    recipeFile: PACK_RECIPE_FILE,
    playlists: { broken: PACK_BROKEN_PLAYLIST, patched: PACK_PATCHED_PLAYLIST },
    segments: { broken: readPaths(segments['broken'], 'segments.broken'), patched: readPaths(segments['patched'], 'segments.patched') },
    reportFile: PACK_REPORT_FILE,
    senderExpectationFile: PACK_SENDER_EXPECTATION_FILE,
    launcherFile: PACK_LAUNCHER_FILE,
    files,
    runtime: { bundled: runtime['bundled'], files: runtimeFiles },
  };
}

const segmentIndex = (fileName: string): number => Number(fileName.slice(1, -'.m4s'.length));

/** Present segment entries of one side in ascending index order. */
function sideSegmentPaths(names: readonly string[], dir: string): string[] {
  return names
    .filter((n) => n.startsWith(dir) && PACK_SEGMENT_FILE_PATTERN.test(n.slice(dir.length)))
    .sort((a, b) => segmentIndex(a.slice(dir.length)) - segmentIndex(b.slice(dir.length)));
}

function readSide(
  side: PackSide,
  entries: Readonly<Record<string, Uint8Array>>,
  names: readonly string[],
  recipeSegmentCount: number,
): ExtractedPackSide {
  const dir = side === 'broken' ? PACK_BROKEN_DIR : PACK_PATCHED_DIR;
  const present = sideSegmentPaths(names, dir);
  const highest = present.length === 0 ? 0 : segmentIndex(present[present.length - 1]!.slice(dir.length));
  const count = Math.max(recipeSegmentCount, highest);
  const segmentFileNames: string[] = [];
  const mediaSegments: Array<Uint8Array | null> = [];
  for (let i = 1; i <= count; i++) {
    const name = `s${i}.m4s`;
    segmentFileNames.push(name);
    mediaSegments.push(entries[`${dir}${name}`] ?? null);
  }
  return {
    playlistText: entryText(`${dir}${GHOST_PLAYLIST_FILE}`, entries[`${dir}${GHOST_PLAYLIST_FILE}`] as Uint8Array),
    initSegment: entries[`${dir}${GHOST_INIT_FILE}`] as Uint8Array,
    segmentFileNames,
    mediaSegments,
  };
}

/**
 * Reads a Repro_Pack ZIP and returns everything the recipient needs, or a typed
 * `PackAllowlistError` naming the offending entry (`(archive)` when the ZIP itself cannot be read).
 * Never throws.
 *
 * Checks, in order:
 *  1. Every entry is a fixed pack path, `s<N>.m4s` of `broken/` or `patched/`, or a valid
 *     `runtime/<key>`; no duplicate names; all required entries exist.
 *  2. `pack-manifest.json` parses and has the expected shape.
 *  3. Entries match the manifest: the same path set, each `.m4s` `mdat` SHA-256, and each entry's
 *     size and SHA-256 (also for `runtime/*`, whose listing must match too).
 *  4. `launcher.html`: the embedded segments equal the matching entries byte-for-byte
 *     (`decodeLauncherSegments`), and the whole file equals a fresh `generateLauncher` rendering of the
 *     pack, so a modified boot script is rejected.
 *  5. `recipe.json`, `sender-expectation.json`, the report, and the manifest are valid and in
 *     canonical form.
 *
 * Together these make `buildPack` with the extracted recipe, the regrafted outputs, the report, the
 * Sender_Expectation and the `runtime` entries reproduce the original ZIP byte-for-byte (16.4).
 * The `mdat` hash is compared with the pack manifest only; the comparison with the donor manifest is
 * made by `verifyProvenance`.
 */
export function extractPack(zip: Uint8Array): ExtractedPack | PackAllowlistError {
  try {
    return extractPackUnchecked(zip);
  } catch (e) {
    if (isTypedError(e) && e.kind === 'PackAllowlistError') return e as PackAllowlistError;
    return allowlistError('(archive)', `pack cannot be read: ${e instanceof Error ? e.message : 'unknown error'}`);
  }
}

function extractPackUnchecked(zip: Uint8Array): ExtractedPack {
  if (!(zip instanceof Uint8Array)) throw allowlistError('(archive)', 'pack must be a Uint8Array');

  // 1. Allowlist. The filter sees every central-directory entry, so duplicates and bad names are
  // found before any entry is inflated.
  const names: string[] = [];
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip, {
      filter: (file) => {
        names.push(file.name);
        return allowlistProblem(file.name) === null;
      },
    });
  } catch (e) {
    // fflate may have collected only some names before failing; report an unreadable archive.
    const bad = names.find((n) => allowlistProblem(n) !== null);
    if (bad !== undefined) throw allowlistError(bad, allowlistProblem(bad) as string);
    throw allowlistError('(archive)', `ZIP cannot be read: ${e instanceof Error ? e.message : 'corrupt data'}`);
  }
  const seen = new Set<string>();
  for (const name of names) {
    const problem = allowlistProblem(name);
    if (problem !== null) throw allowlistError(name, problem);
    if (seen.has(name)) throw allowlistError(name, 'duplicate entry');
    seen.add(name);
  }
  for (const path of REQUIRED_PACK_PATHS) {
    if (!seen.has(path)) throw allowlistError(path, 'required pack entry is missing');
  }
  const sortedNames = [...names].sort(compare);

  // 2. Manifest.
  const manifestEntry = entryJson(PACK_MANIFEST_FILE, entries[PACK_MANIFEST_FILE] as Uint8Array);
  const manifest = readManifest(manifestEntry.value);
  const manifestCanonical = canonicalJsonText(manifest);
  if (!manifestCanonical.ok || manifestCanonical.text !== manifestEntry.text) {
    throw allowlistError(PACK_MANIFEST_FILE, 'pack manifest is not in canonical form');
  }

  // 3. Entries versus manifest.
  const isRuntime = (n: string): boolean => n.startsWith(PACK_RUNTIME_PREFIX);
  const fixedNames = sortedNames.filter((n) => n !== PACK_MANIFEST_FILE && !isRuntime(n));
  const listed = new Map<string, PackManifestFile>();
  for (const f of manifest.files) {
    if (listed.has(f.path)) throw allowlistError(f.path, 'listed twice in the pack manifest');
    listed.set(f.path, f);
  }
  for (const name of fixedNames) {
    if (!listed.has(name)) throw allowlistError(name, 'entry is not listed in the pack manifest');
  }
  for (const f of manifest.files) {
    if (!seen.has(f.path) || f.path === PACK_MANIFEST_FILE || isRuntime(f.path)) {
      throw allowlistError(f.path, 'pack manifest lists an entry that is not in the pack');
    }
  }
  if (manifest.files.some((f, i) => f.path !== fixedNames[i])) {
    throw allowlistError(PACK_MANIFEST_FILE, 'pack manifest files are not sorted by path');
  }
  for (const name of fixedNames) {
    const bytes = entries[name] as Uint8Array;
    const f = listed.get(name) as PackManifestFile;
    if (name.endsWith('.m4s')) {
      const actual = mdatSha256(bytes);
      if (actual === null) throw allowlistError(name, 'segment has no single well-formed mdat box');
      if (f.mdatSha256 !== actual) throw allowlistError(name, 'mdat SHA-256 does not match the pack manifest');
    } else if (f.mdatSha256 !== undefined) {
      throw allowlistError(name, 'pack manifest records an mdat hash for a non-segment entry');
    }
    if (f.bytes !== bytes.length) throw allowlistError(name, 'size does not match the pack manifest');
    if (f.sha256 !== sha256Hex(bytes)) throw allowlistError(name, 'SHA-256 does not match the pack manifest');
  }
  for (const side of ['broken', 'patched'] as const) {
    const dir = side === 'broken' ? PACK_BROKEN_DIR : PACK_PATCHED_DIR;
    const expected = sideSegmentPaths(fixedNames, dir);
    const recorded = manifest.segments[side];
    if (recorded.length !== expected.length || recorded.some((p, i) => p !== expected[i])) {
      throw allowlistError(PACK_MANIFEST_FILE, `segments.${side} does not match the ${dir} segment entries`);
    }
  }

  const runtimeNames = sortedNames.filter(isRuntime);
  const runtimeListed = new Map(manifest.runtime.files.map((f) => [f.path, f] as const));
  if (runtimeListed.size !== manifest.runtime.files.length) {
    throw allowlistError(PACK_MANIFEST_FILE, 'runtime files are listed twice');
  }
  for (const name of runtimeNames) {
    const f = runtimeListed.get(name);
    if (f === undefined) throw allowlistError(name, 'runtime entry is not listed in the pack manifest');
    const bytes = entries[name] as Uint8Array;
    if (f.bytes !== bytes.length) throw allowlistError(name, 'size does not match the pack manifest');
    if (f.sha256 !== sha256Hex(bytes)) throw allowlistError(name, 'SHA-256 does not match the pack manifest');
  }
  for (const f of manifest.runtime.files) {
    if (!seen.has(f.path)) throw allowlistError(f.path, 'pack manifest lists a runtime entry that is not in the pack');
  }
  if (manifest.runtime.files.some((f, i) => f.path !== runtimeNames[i])) {
    throw allowlistError(PACK_MANIFEST_FILE, 'runtime files are not sorted by path');
  }
  const runtime: Record<string, Uint8Array> = {};
  for (const name of runtimeNames) runtime[name.slice(PACK_RUNTIME_PREFIX.length)] = entries[name] as Uint8Array;

  // Recipe (needed for the launcher check below).
  const recipeEntry = entryJson(PACK_RECIPE_FILE, entries[PACK_RECIPE_FILE] as Uint8Array);
  const recipe = normalizeRecipe(recipeEntry.value);
  if ('kind' in recipe) throw allowlistError(PACK_RECIPE_FILE, `recipe is invalid (${recipe.field}): ${recipe.message}`);
  if (canonicalRecipeJson(recipe) !== recipeEntry.text) {
    throw allowlistError(PACK_RECIPE_FILE, 'recipe is not in canonical form');
  }

  // 4. Launcher.
  const launcherHtml = entryText(PACK_LAUNCHER_FILE, entries[PACK_LAUNCHER_FILE] as Uint8Array);
  const embedded = decodeLauncherSegments(launcherHtml);
  if ('kind' in embedded) {
    throw allowlistError(PACK_LAUNCHER_FILE, `embedded data cannot be read: ${embedded.message}`);
  }
  const binaryPaths = fixedNames.filter((n) => n.endsWith('.m4s') || n.endsWith('.mp4'));
  for (const path of binaryPaths) {
    const copy = embedded[path];
    if (copy === undefined) throw allowlistError(PACK_LAUNCHER_FILE, `embedded data has no copy of ${path}`);
    if (!bytesEqual(copy, entries[path] as Uint8Array)) {
      throw allowlistError(PACK_LAUNCHER_FILE, `embedded copy of ${path} differs from the ${path} entry`);
    }
  }
  for (const key of Object.keys(embedded)) {
    if (!binaryPaths.includes(key)) throw allowlistError(PACK_LAUNCHER_FILE, `embedded data holds an unexpected segment ${key}`);
  }
  const launcherSegments: Record<string, Uint8Array> = {};
  for (const path of binaryPaths) launcherSegments[path] = entries[path] as Uint8Array;
  const regenerated = generateLauncher({
    recipe: recipeEntry.text,
    playlists: {
      [PACK_BROKEN_PLAYLIST]: entryText(PACK_BROKEN_PLAYLIST, entries[PACK_BROKEN_PLAYLIST] as Uint8Array),
      [PACK_PATCHED_PLAYLIST]: entryText(PACK_PATCHED_PLAYLIST, entries[PACK_PATCHED_PLAYLIST] as Uint8Array),
    },
    segments: launcherSegments,
    runtimeKeys: manifest.runtime.bundled ? Object.keys(runtime) : undefined,
  });
  if (typeof regenerated !== 'string' || regenerated !== launcherHtml) {
    throw allowlistError(PACK_LAUNCHER_FILE, 'launcher does not match a fresh rendering of the pack contents');
  }

  // 5. Sender_Expectation and report.
  const senderEntry = entryJson(PACK_SENDER_EXPECTATION_FILE, entries[PACK_SENDER_EXPECTATION_FILE] as Uint8Array);
  const senderOk = (v: unknown): v is SenderExpectation => {
    if (!isPlainRecord(v) || v['schemaVersion'] !== SENDER_EXPECTATION_SCHEMA_VERSION) return false;
    const { structuralPredictions: sp, senderObservations: so } = v;
    if (Object.keys(v).length !== 3 || !Array.isArray(sp) || !Array.isArray(so)) return false;
    const layers = ['structural', 'player', 'observable'];
    return (
      sp.every((p) => isPlainRecord(p) && typeof p['faultExperiment'] === 'string' && typeof p['prediction'] === 'string') &&
      so.every((o) => isPlainRecord(o) && layers.includes(o['evidenceLayer'] as string) && 'record' in o)
    );
  };
  if (!senderOk(senderEntry.value)) {
    throw allowlistError(PACK_SENDER_EXPECTATION_FILE, 'Sender_Expectation has an unexpected shape');
  }
  const senderCanonical = canonicalJsonText(senderEntry.value);
  if (!senderCanonical.ok || senderCanonical.text !== senderEntry.text) {
    throw allowlistError(PACK_SENDER_EXPECTATION_FILE, 'Sender_Expectation is not in canonical form');
  }

  const reportEntry = entryJson(PACK_REPORT_FILE, entries[PACK_REPORT_FILE] as Uint8Array);
  const reportValue = reportEntry.value;
  if (!isPlainRecord(reportValue) || reportValue['schemaVersion'] !== 1 || reportValue['title'] !== MEDIA_PROVENANCE_REPORT_TITLE) {
    throw allowlistError(PACK_REPORT_FILE, 'entry is not a Media Provenance Report');
  }
  const report = reportValue as unknown as MediaProvenanceReport;
  if (renderReportJson(report) !== reportEntry.text) {
    throw allowlistError(PACK_REPORT_FILE, 'report is not in canonical form');
  }

  return {
    recipe,
    runtime,
    manifest,
    senderExpectation: senderEntry.value,
    report,
    reportJson: reportEntry.text,
    brokenFiles: readSide('broken', entries, fixedNames, recipe.segments.length),
    patchedFiles: readSide('patched', entries, fixedNames, recipe.segments.length),
    launcherHtml,
  };
}

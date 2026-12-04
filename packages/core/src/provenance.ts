/**
 * Provenance_Verifier: `verifyProvenance` and the Media Provenance Report (Requirements 14.1 - 14.8,
 * 10.10, 13.6; task 10.1).
 *
 * The report is a statement about what the supplied files contain. It is NOT a cryptographic proof
 * against timing side channels: the recipe timing values are disclosed publicly (see
 * {@link MEDIA_PROVENANCE_STATEMENT} and the Public_Timing_Disclosure carried in the report).
 *
 * ## Inputs
 *
 * `verifyProvenance(files, recipe, donor, options?)`:
 * - `files` is a {@link ProvenanceFiles}. A freshly grafted `GhostStreamOutput` is accepted as is (it has
 *   the same field names), and so are files extracted from a ZIP once they are put in the same shape.
 * - `recipe` and `donor` are the public inputs the output is supposed to come from.
 * - `options.manifestEntry` overrides the expected hashes (`donor.integrity` is used by default).
 *   `options.logs` are generated log texts to scan. `options.launcherHtml` (with optional
 *   `options.launcherSide`) adds the launcher embedded-segment check (Requirement 14.9).
 *
 * Deviation from design.md section 9: the design lists `manifestEntry` and `launcherHtml` as positional
 * parameters and takes a `GhostStreamOutput`. Here they live in an options object so that `logs` and
 * `launcherHtml` can be added without breaking callers, and `files` is the structural subset of
 * `GhostStreamOutput` that is also available from a ZIP. `donor.integrity` already carries the manifest
 * hashes, so `manifestEntry` is optional.
 *
 * ## Checks (every check is a `{ file, check, pass }` row; names are the `CHECK_*` constants)
 *
 * - `regeneration` (file `recipe`): `graftGhostStream(recipe, donor)` succeeded. Everything compared with
 *   a regeneration below fails with "regeneration unavailable" when it did not.
 * - `playlist-regeneration`, `init-regeneration`, `segment-regeneration`: the supplied playlist text, init
 *   bytes and each media segment equal the regeneration byte-for-byte (Requirement 14.2). The init is
 *   compared with the regenerated init (donor init without `udta`/`meta`), not with the manifest init hash.
 * - `segment-count`: supplied segment count equals the recipe segment count.
 * - `mdat-sha256`: SHA-256 of each segment `mdat` payload equals the manifest `mdatSha256` (Requirement
 *   14.1). A `null` segment is an omitted file (F2 counter-example). It passes when the recipe marks the
 *   segment omitted (`sampleDurationTotal === 0n`) and fails when the recipe expects the file.
 * - `box-allowlist`: init and segments contain only allowlisted boxes; `udta`, `meta`, `uuid`, `free` and
 *   any other box fail (Requirement 14.3). The `mdat` payload is opaque and never scanned.
 * - `playlist-allowlist`: the playlist has only the Requirement 7.3 tags and donor-relative URIs.
 * - `url-filename-scan`: init, segment bytes outside `mdat`, and the playlist contain no URL, no absolute
 *   path and no filename other than `init.mp4`, `index.m3u8`, `sN.m4s` (donor `mdat` payloads carry an
 *   x264 SEI URL, which is why `mdat` is skipped).
 * - `log-url-filename-scan`: the same scan for each supplied log (Requirement 14.3).
 *
 * ## Launcher check (only when `options.launcherHtml` is supplied; Requirements 14.9, 16.6)
 *
 * Rows are appended after the log rows, so a report without `launcherHtml` is unchanged.
 *
 * Key convention: `launcher.html` embeds segments under pack paths, `broken/init.mp4`, `broken/s1.m4s`,
 * `patched/init.mp4`, ... (see `pack.ts`). The supplied files are ONE side of the pack. The side is
 * `options.launcherSide`, else the `broken/` or `patched/` prefix of `files.initFile` or the first
 * `files.segmentFileNames` entry, else `broken`. A supplied file is matched to the embedded key
 * `<side>/<base name>`, where the base name is the part of the supplied name after its last `/`, so plain
 * names (`s1.m4s`) and pack-prefixed names (`broken/s1.m4s`) both work. Embedded keys of the OTHER side
 * are ignored and are not a failure.
 *
 * - `launcher-decode` (file `launcher.html`): `decodeLauncherSegments` succeeded. On failure no other
 *   launcher row is added.
 * - `launcher-segment-equals` (file `launcher.html#<embedded key>`): the embedded init and each embedded
 *   media segment equal the supplied bytes. A supplied init or segment with no embedded counterpart fails,
 *   and so does an embedded key of this side with no supplied counterpart (including a segment the recipe
 *   omits, and a key outside `broken/` and `patched/`). An omitted supplied segment with nothing embedded
 *   passes. The embedded init is compared with the supplied init, which `init-regeneration` already ties
 *   to the regeneration.
 * - `launcher-mdat-sha256` (file `launcher.html#<embedded key>`): the `mdat` SHA-256 of each embedded media
 *   segment that has a supplied counterpart equals the donor manifest `mdatSha256` of that index.
 *
 * `detail` names only categories, byte offsets and counts, never embedded content.
 *
 * `detail` never repeats the offending text (a customer URL or filename must not be copied into the
 * report); it gives a category and a line number or box path.
 *
 * ## Determinism (Requirement 14.7)
 *
 * The report is a pure function of its inputs: fixed check order, no timestamps, no randomness.
 * {@link renderReportJson} writes it with sorted keys and BigInt as decimal strings, so the same inputs
 * give byte-identical JSON.
 *
 * Imports: graft, donor type, recipe disclosure, hash, isobmff box reader. Pure TypeScript (no `node:*`,
 * no DOM). Expected failures are report values, never exceptions.
 */
import type { DonorManifestEntry, DonorTemplate } from './donor/index.js';
import { isTypedError } from './errors.js';
import {
  GHOST_INIT_FILE,
  GHOST_PLAYLIST_FILE,
  OMITTED_SEGMENT_DURATION_TOTAL,
  ghostSegmentFileName,
  graftGhostStream,
} from './graft.js';
import type { GhostStreamOutput } from './graft.js';
import { sha256Hex } from './hash/sha256.js';
import { isParseError, readChildBoxes } from './isobmff/index.js';
import type { BoxHeader } from './isobmff/index.js';
import { decodeLauncherSegments } from './launcher.js';
import { publicTimingDisclosure } from './recipe/disclosure.js';
import type { PublicTimingDisclosure } from './recipe/disclosure.js';
import type { TimelineRecipe } from './recipe/index.js';
import type { Rational } from './timeline/rational.js';

// ---------------------------------------------------------------------------
// Public constants and types
// ---------------------------------------------------------------------------

export const MEDIA_PROVENANCE_REPORT_TITLE = 'Media Provenance Report';

/** Fixed wording of Requirement 14.6. Never varies with the inputs. */
export const MEDIA_PROVENANCE_STATEMENT =
  'Media Provenance Report: every output mdat payload was compared with the SHA-256 of the public donor ' +
  'manifest, and the playlists and init segments were compared byte-for-byte with a fresh regeneration ' +
  'from the public recipe and donor. All timing values listed in the Public Timing Disclosure are ' +
  'disclosed publicly. This Media Provenance Report is not a cryptographic proof against timing side channels.';

export const CHECK_REGENERATION = 'regeneration';
export const CHECK_PLAYLIST_REGENERATION = 'playlist-regeneration';
export const CHECK_INIT_REGENERATION = 'init-regeneration';
export const CHECK_SEGMENT_REGENERATION = 'segment-regeneration';
export const CHECK_SEGMENT_COUNT = 'segment-count';
export const CHECK_MDAT_SHA256 = 'mdat-sha256';
export const CHECK_BOX_ALLOWLIST = 'box-allowlist';
export const CHECK_PLAYLIST_ALLOWLIST = 'playlist-allowlist';
export const CHECK_URL_FILENAME_SCAN = 'url-filename-scan';
export const CHECK_LOG_SCAN = 'log-url-filename-scan';
/** `launcher.html` decodes with `decodeLauncherSegments` (only with `launcherHtml`). */
export const CHECK_LAUNCHER_DECODE = 'launcher-decode';
/** An embedded launcher segment (init included) equals the supplied file byte-for-byte. */
export const CHECK_LAUNCHER_SEGMENT_EQUALS = 'launcher-segment-equals';
/** The `mdat` SHA-256 of an embedded launcher segment equals the donor manifest `mdatSha256`. */
export const CHECK_LAUNCHER_MDAT_SHA256 = 'launcher-mdat-sha256';

/** `file` value of the regeneration row. */
export const RECIPE_CHECK_FILE = 'recipe';
/** `file` value of the launcher decode row, and prefix of every per-segment launcher row. */
export const LAUNCHER_CHECK_FILE = 'launcher.html';

export interface CheckResult {
  file: string;
  check: string;
  pass: boolean;
  /** Category and location only; never the offending text. Absent when there is nothing to add. */
  detail?: string;
}

export interface FailedCheck {
  file: string;
  check: string;
}

export interface MediaProvenanceReport {
  schemaVersion: 1;
  title: typeof MEDIA_PROVENANCE_REPORT_TITLE;
  overall: 'pass' | 'fail';
  /** Every check, in a fixed order. */
  checks: CheckResult[];
  /** Every check with `pass === false` (file and check name), in `checks` order. Empty when `overall` is `pass`. */
  failures: FailedCheck[];
  /** `publicTimingDisclosure(recipe)`, which lists `baseShift` (Requirement 14.8). */
  publicTimingDisclosure: PublicTimingDisclosure;
  /**
   * The `baseShift` of the regeneration: exact seconds and whole ticks per track (decimal string of the
   * BigInt, keyed by track ID). When the regeneration failed, the recipe value and no tick counts.
   */
  baseShift: { seconds: Rational; perTrackTicks: Record<number, string> };
  /** {@link MEDIA_PROVENANCE_STATEMENT}. */
  statement: string;
}

/**
 * The files to verify. A `GhostStreamOutput` satisfies this shape. `mediaSegments[i] === null` marks an
 * omitted segment file (F2 counter-example).
 */
export interface ProvenanceFiles {
  playlistText: string;
  initSegment: Uint8Array;
  mediaSegments: ReadonlyArray<Uint8Array | null>;
  /** Names used in the report rows. Default `s1.m4s`, `s2.m4s`, ... */
  segmentFileNames?: readonly string[];
  /** Default {@link GHOST_PLAYLIST_FILE}. */
  playlistFile?: string;
  /** Default {@link GHOST_INIT_FILE}. */
  initFile?: string;
}

/** Which side of a Repro_Pack the supplied files are (`broken/` or `patched/` in `launcher.html`). */
export type LauncherSide = 'broken' | 'patched';

export interface VerifyProvenanceOptions {
  /** Expected donor hashes. Default: `donor.integrity`. */
  manifestEntry?: Pick<DonorManifestEntry, 'segments'>;
  /** Generated log texts by file name, scanned for URLs and filenames. */
  logs?: Readonly<Record<string, string>>;
  /**
   * `launcher.html` text of a Repro_Pack (Requirement 14.9). When present, the embedded base64 segments of
   * the matching side are decoded and compared with the supplied files; see "Launcher check" above.
   * When absent, no launcher row is added and the report is unchanged.
   */
  launcherHtml?: string;
  /**
   * The side of the pack the supplied `files` belong to. Default: the `broken/` or `patched/` prefix of
   * `files.initFile` or the first `files.segmentFileNames` entry when one is present, else `'broken'`.
   * Only used together with `launcherHtml`.
   */
  launcherSide?: LauncherSide;
}

// ---------------------------------------------------------------------------
// Allowlists
// ---------------------------------------------------------------------------

/** Allowed child box types per container type. A key is also a container that the scan descends into. */
type BoxAllowlist = Readonly<Record<string, readonly string[]>>;
const ROOT = '(root)';

const INIT_BOX_ALLOWLIST: BoxAllowlist = {
  [ROOT]: ['ftyp', 'moov'],
  moov: ['mvhd', 'trak', 'mvex'],
  trak: ['tkhd', 'edts', 'mdia'],
  edts: ['elst'],
  mdia: ['mdhd', 'hdlr', 'minf'],
  minf: ['vmhd', 'smhd', 'dinf', 'stbl'],
  dinf: ['dref'],
  stbl: ['stsd', 'stts', 'stsc', 'stsz', 'stco', 'co64', 'ctts', 'stss', 'sgpd', 'sbgp'],
  mvex: ['mehd', 'trex'],
};

const SEGMENT_BOX_ALLOWLIST: BoxAllowlist = {
  [ROOT]: ['styp', 'moof', 'mdat'],
  moof: ['mfhd', 'traf'],
  traf: ['tfhd', 'tfdt', 'trun'],
};

/** Requirement 7.3 playlist tags. */
const PLAYLIST_TAGS: ReadonlySet<string> = new Set([
  'EXTM3U',
  'EXT-X-VERSION',
  'EXT-X-TARGETDURATION',
  'EXT-X-MEDIA-SEQUENCE',
  'EXT-X-PLAYLIST-TYPE',
  'EXT-X-INDEPENDENT-SEGMENTS',
  'EXT-X-MAP',
  'EXTINF',
  'EXT-X-DISCONTINUITY',
  'EXT-X-GAP',
  'EXT-X-ENDLIST',
]);

const SEGMENT_URI_RE = /^s[1-9]\d*\.m4s$/;
const MAP_LINE = `#EXT-X-MAP:URI="${GHOST_INIT_FILE}"`;

// ---------------------------------------------------------------------------
// Byte and text helpers
// ---------------------------------------------------------------------------

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function firstDifference(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return n;
}

function firstTextDifference(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a.charCodeAt(i) !== b.charCodeAt(i)) return i;
  return n;
}

/** Printable ASCII is kept; everything else becomes a space, so a token never spans binary noise. */
function bytesToScanText(parts: readonly Uint8Array[]): string {
  const chunks: string[] = [];
  for (const bytes of parts) {
    for (let start = 0; start < bytes.length; start += 4096) {
      const end = Math.min(start + 4096, bytes.length);
      const codes = new Array<number>(end - start);
      for (let i = start; i < end; i++) {
        const b = bytes[i]!;
        codes[i - start] = b >= 0x21 && b <= 0x7e ? b : 0x20;
      }
      chunks.push(String.fromCharCode(...codes));
    }
    chunks.push(' ');
  }
  return chunks.join('');
}

const printable = (s: string): string => s.replace(/[^\x20-\x7e]/g, '?');

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// ---------------------------------------------------------------------------
// URL / filename scan
// ---------------------------------------------------------------------------

const MEDIA_EXTENSIONS =
  'mp4|m4s|m4v|m4a|mov|mkv|avi|webm|ts|m3u8|m3u|mpd|aac|mp3|flac|wav|ogg|mpg|mpeg|flv|wmv|3gp|cmfv|cmfa|mts|m2ts|mxf|vtt|srt';
const URL_SCHEME_RE = /[a-z][a-z0-9+.-]{1,15}:\/\//i;
const URL_WWW_RE = /\bwww\./i;
const URL_PROTOCOL_RELATIVE_RE = /(?:^|[\s"'=(])\/\/[\w-]+(?:\.[\w-]+)+/;
const DOMAIN_RE =
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|cn|tv|cc|me|app|dev|cloud|info|biz|edu|gov|eu|uk|de|jp|kr|ru|fr|us|co)\b/i;
const FILENAME_RE = new RegExp(`[^\\s"'<>|?*=,;()\\[\\]{}]+\\.(?:${MEDIA_EXTENSIONS})(?![A-Za-z0-9])`, 'gi');
const ABSOLUTE_PATH_RE = /(?:^|[\s"'=(,;])(?:[A-Za-z]:[\\/]|~[\\/]|\/(?!\/))[\w.-]+(?:[\\/][\w.-]+)+/;
/** The only file names a Ghost_Stream_Output may mention (optionally under the pack folders). */
const ALLOWED_NAME_RE = /^(?:\.\/)?(?:(?:broken|patched)\/)?(?:init\.mp4|index\.m3u8|s[1-9]\d*\.m4s)$/;

/**
 * Find URL-like strings, absolute paths and foreign filenames. `binary` text comes from a byte buffer:
 * it has no line structure and no domain or path heuristics (those would match random bytes).
 * Returns one entry per finding: a category, plus the 1-based line for text.
 */
function scanText(text: string, binary: boolean): string[] {
  const findings: string[] = [];
  const lines = binary ? [text] : text.split(/\r\n|\n|\r/);
  lines.forEach((line, i) => {
    const where = binary ? '' : ` at line ${i + 1}`;
    if (URL_SCHEME_RE.test(line) || URL_WWW_RE.test(line)) findings.push(`URL${where}`);
    else if (!binary && (URL_PROTOCOL_RELATIVE_RE.test(line) || DOMAIN_RE.test(line))) {
      findings.push(`URL or domain${where}`);
    }
    if (!binary && ABSOLUTE_PATH_RE.test(line)) findings.push(`absolute path${where}`);
    for (const m of line.matchAll(FILENAME_RE)) {
      if (!ALLOWED_NAME_RE.test(m[0])) findings.push(`filename${where}`);
    }
  });
  return findings;
}

// ---------------------------------------------------------------------------
// Box scan
// ---------------------------------------------------------------------------

function walkBoxes(
  data: DataView,
  start: number,
  end: number,
  depth: number,
  path: string,
  key: string,
  allow: BoxAllowlist,
  problems: string[],
): void {
  const children = readChildBoxes(data, start, end, depth);
  if (isParseError(children)) {
    problems.push(`malformed box structure at offset ${children.offset}`);
    return;
  }
  const allowed = allow[key] ?? [];
  for (const child of children) {
    const type = printable(child.type);
    const childPath = path === '' ? type : `${path}/${type}`;
    if (!allowed.includes(child.type)) {
      problems.push(`box outside allowlist: ${childPath}`);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(allow, child.type)) {
      walkBoxes(data, child.payloadStart, child.end, depth + 1, childPath, child.type, allow, problems);
    }
  }
}

function scanBoxes(bytes: Uint8Array, allow: BoxAllowlist): string[] {
  const problems: string[] = [];
  walkBoxes(view(bytes), 0, bytes.length, 1, '', ROOT, allow, problems);
  return problems;
}

/** Bytes of a segment outside every `mdat` box. The whole input when the box structure is unreadable. */
function nonMdatBytes(bytes: Uint8Array): Uint8Array[] {
  const top = readChildBoxes(view(bytes), 0, bytes.length, 1);
  if (isParseError(top)) return [bytes];
  return top.filter((b) => b.type !== 'mdat').map((b) => bytes.subarray(b.start, b.end));
}

// ---------------------------------------------------------------------------
// Playlist allowlist
// ---------------------------------------------------------------------------

function scanPlaylist(text: string): string[] {
  const problems: string[] = [];
  const lines = text.split(/\r\n|\n|\r/);
  lines.forEach((line, i) => {
    if (line === '') return;
    const n = i + 1;
    if (line.startsWith('#')) {
      const name = line.slice(1).split(':', 1)[0]!;
      if (!PLAYLIST_TAGS.has(name)) problems.push(`tag outside allowlist at line ${n}`);
      else if (name === 'EXT-X-MAP' && line !== MAP_LINE) problems.push(`EXT-X-MAP not donor-relative at line ${n}`);
    } else if (!SEGMENT_URI_RE.test(line)) {
      problems.push(`URI outside donor-relative names at line ${n}`);
    }
  });
  return problems;
}

// ---------------------------------------------------------------------------
// verifyProvenance
// ---------------------------------------------------------------------------

function cloneRational(r: Rational): Rational {
  return { num: r.num, den: r.den };
}

/** Regenerate from the public inputs; a typed error or an unexpected throw becomes a failure message. */
function regenerate(recipe: TimelineRecipe, donor: DonorTemplate): GhostStreamOutput | string {
  try {
    const out = graftGhostStream(recipe, donor);
    return isTypedError(out) ? `graft failed: ${out.kind}` : out;
  } catch {
    return 'graft failed: unexpected error';
  }
}

const LAUNCHER_SIDES: readonly LauncherSide[] = ['broken', 'patched'];

function baseName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

function launcherSideOf(files: ProvenanceFiles, options: VerifyProvenanceOptions): LauncherSide {
  if (options.launcherSide !== undefined) return options.launcherSide;
  for (const name of [files.initFile, files.segmentFileNames?.[0]]) {
    for (const side of LAUNCHER_SIDES) if (name?.startsWith(`${side}/`)) return side;
  }
  return 'broken';
}

/** Hash of the single `mdat` payload of `bytes`, or a failure detail. */
function embeddedMdatHash(bytes: Uint8Array): { hash: string } | { problem: string } {
  const top = readChildBoxes(view(bytes), 0, bytes.length, 1);
  if (isParseError(top)) return { problem: `malformed box structure at offset ${top.offset}` };
  const mdats = top.filter((b: BoxHeader) => b.type === 'mdat');
  if (mdats.length !== 1) return { problem: `${mdats.length} mdat boxes found, expected 1` };
  const mdat = mdats[0]!;
  return { hash: sha256Hex(bytes.subarray(mdat.payloadStart, mdat.end)) };
}

/** Launcher embedded-segment check; see "Launcher check" in the module comment. Adds rows through `add`. */
function verifyLauncher(
  launcherHtml: string,
  files: ProvenanceFiles,
  options: VerifyProvenanceOptions,
  expectedSegments: ReadonlyArray<{ readonly mdatSha256: string }>,
  segmentCount: number,
  segmentFile: (i: number) => string,
  initFile: string,
  add: (file: string, check: string, pass: boolean, detail?: string) => void,
): void {
  const embedded = decodeLauncherSegments(launcherHtml);
  if (isTypedError(embedded)) {
    add(LAUNCHER_CHECK_FILE, CHECK_LAUNCHER_DECODE, false, `launcher.html does not decode: ${embedded.message}`);
    return;
  }
  add(LAUNCHER_CHECK_FILE, CHECK_LAUNCHER_DECODE, true);

  const side = launcherSideOf(files, options);
  const keyOf = (name: string): string => `${side}/${baseName(name)}`;
  const rowFile = (key: string): string => `${LAUNCHER_CHECK_FILE}#${printable(key)}`;
  const claimed = new Set<string>();

  const compareBytes = (key: string, supplied: Uint8Array): void => {
    claimed.add(key);
    const got = Object.prototype.hasOwnProperty.call(embedded, key) ? embedded[key] : undefined;
    if (got === undefined) {
      add(rowFile(key), CHECK_LAUNCHER_SEGMENT_EQUALS, false, 'no embedded segment for the supplied file');
    } else if (sameBytes(got, supplied)) {
      add(rowFile(key), CHECK_LAUNCHER_SEGMENT_EQUALS, true);
    } else {
      add(
        rowFile(key),
        CHECK_LAUNCHER_SEGMENT_EQUALS,
        false,
        `embedded segment differs from the supplied file at byte ${firstDifference(got, supplied)}`,
      );
    }
  };

  compareBytes(keyOf(initFile), files.initSegment);

  for (let i = 0; i < segmentCount; i++) {
    const key = keyOf(segmentFile(i));
    const supplied = files.mediaSegments[i];
    if (supplied === undefined) continue; // already reported by the segment checks
    if (supplied === null) {
      claimed.add(key);
      if (Object.prototype.hasOwnProperty.call(embedded, key)) {
        add(rowFile(key), CHECK_LAUNCHER_SEGMENT_EQUALS, false, 'segment file is omitted but a segment is embedded');
      } else {
        add(rowFile(key), CHECK_LAUNCHER_SEGMENT_EQUALS, true, 'segment file omitted and not embedded');
      }
      continue;
    }
    compareBytes(key, supplied);

    // The embedded copy must also carry the manifest mdat, whatever the supplied file holds.
    const got = Object.prototype.hasOwnProperty.call(embedded, key) ? embedded[key] : undefined;
    if (got === undefined) {
      add(rowFile(key), CHECK_LAUNCHER_MDAT_SHA256, false, 'no embedded segment for the supplied file');
      continue;
    }
    const expected = expectedSegments[i];
    const found = embeddedMdatHash(got);
    if ('problem' in found) add(rowFile(key), CHECK_LAUNCHER_MDAT_SHA256, false, found.problem);
    else if (expected === undefined) add(rowFile(key), CHECK_LAUNCHER_MDAT_SHA256, false, 'no manifest hash for this segment');
    else if (found.hash === expected.mdatSha256) add(rowFile(key), CHECK_LAUNCHER_MDAT_SHA256, true);
    else add(rowFile(key), CHECK_LAUNCHER_MDAT_SHA256, false, 'embedded mdat SHA-256 differs from the donor manifest');
  }

  // Embedded segments of this side (or outside both sides) that no supplied file accounts for.
  for (const key of Object.keys(embedded).sort()) {
    if (claimed.has(key)) continue;
    const otherSide = LAUNCHER_SIDES.some((s) => s !== side && key.startsWith(`${s}/`));
    if (otherSide) continue;
    const inSide = key.startsWith(`${side}/`);
    add(
      rowFile(key),
      CHECK_LAUNCHER_SEGMENT_EQUALS,
      false,
      inSide ? 'embedded segment has no supplied file' : 'embedded segment is outside broken/ and patched/',
    );
  }
}

/**
 * Verify `files` against `recipe` and `donor` and return the Media Provenance Report. Never throws for bad
 * input; every failure is a `pass: false` row and `overall: 'fail'`. See the module comment for the checks.
 */
export function verifyProvenance(
  files: ProvenanceFiles,
  recipe: TimelineRecipe,
  donor: DonorTemplate,
  options: VerifyProvenanceOptions = {},
): MediaProvenanceReport {
  const checks: CheckResult[] = [];
  const add = (file: string, check: string, pass: boolean, detail?: string): void => {
    checks.push(detail === undefined ? { file, check, pass } : { file, check, pass, detail });
  };

  const playlistFile = files.playlistFile ?? GHOST_PLAYLIST_FILE;
  const initFile = files.initFile ?? GHOST_INIT_FILE;
  const segmentCount = Math.max(files.mediaSegments.length, recipe.segments.length);
  const segmentFile = (i: number): string => files.segmentFileNames?.[i] ?? ghostSegmentFileName(i);

  // Fresh regeneration from the public recipe and donor (Requirement 14.2).
  const regen = regenerate(recipe, donor);
  const regenFailure = typeof regen === 'string' ? regen : null;
  if (regenFailure === null) add(RECIPE_CHECK_FILE, CHECK_REGENERATION, true);
  else add(RECIPE_CHECK_FILE, CHECK_REGENERATION, false, regenFailure);
  const fresh = typeof regen === 'string' ? null : regen;
  const unavailable = 'regeneration unavailable';

  // (b) Playlist and init against the regeneration.
  if (fresh === null) {
    add(playlistFile, CHECK_PLAYLIST_REGENERATION, false, unavailable);
    add(initFile, CHECK_INIT_REGENERATION, false, unavailable);
  } else {
    if (files.playlistText === fresh.playlistText) add(playlistFile, CHECK_PLAYLIST_REGENERATION, true);
    else {
      add(
        playlistFile,
        CHECK_PLAYLIST_REGENERATION,
        false,
        `differs from regeneration at character ${firstTextDifference(files.playlistText, fresh.playlistText)}`,
      );
    }
    if (sameBytes(files.initSegment, fresh.initSegment)) add(initFile, CHECK_INIT_REGENERATION, true);
    else {
      add(
        initFile,
        CHECK_INIT_REGENERATION,
        false,
        `differs from regeneration at byte ${firstDifference(files.initSegment, fresh.initSegment)}`,
      );
    }
  }

  // Segment count.
  if (files.mediaSegments.length === recipe.segments.length) add(playlistFile, CHECK_SEGMENT_COUNT, true);
  else {
    add(
      playlistFile,
      CHECK_SEGMENT_COUNT,
      false,
      `${files.mediaSegments.length} segment files supplied, recipe has ${recipe.segments.length}`,
    );
  }

  // (a) Output mdat SHA-256 against the manifest (Requirement 14.1).
  const expectedSegments = options.manifestEntry?.segments ?? donor.integrity.segments;
  for (let i = 0; i < segmentCount; i++) {
    const file = segmentFile(i);
    const bytes = files.mediaSegments[i];
    const omittedByRecipe = recipe.segments[i]?.sampleDurationTotal === OMITTED_SEGMENT_DURATION_TOTAL;
    if (bytes === null) {
      if (omittedByRecipe) add(file, CHECK_MDAT_SHA256, true, 'segment file omitted by the recipe');
      else add(file, CHECK_MDAT_SHA256, false, 'segment file is absent but the recipe expects it');
      continue;
    }
    if (bytes === undefined) {
      add(file, CHECK_MDAT_SHA256, false, 'segment file not supplied');
      continue;
    }
    const expected = expectedSegments[i];
    const top = readChildBoxes(view(bytes), 0, bytes.length, 1);
    if (isParseError(top)) {
      add(file, CHECK_MDAT_SHA256, false, `malformed box structure at offset ${top.offset}`);
      continue;
    }
    const mdats = top.filter((b: BoxHeader) => b.type === 'mdat');
    if (mdats.length !== 1) {
      add(file, CHECK_MDAT_SHA256, false, `${mdats.length} mdat boxes found, expected 1`);
      continue;
    }
    if (expected === undefined) {
      add(file, CHECK_MDAT_SHA256, false, 'no manifest hash for this segment');
      continue;
    }
    const mdat = mdats[0]!;
    const hash = sha256Hex(bytes.subarray(mdat.payloadStart, mdat.end));
    if (hash === expected.mdatSha256) add(file, CHECK_MDAT_SHA256, true);
    else add(file, CHECK_MDAT_SHA256, false, 'mdat SHA-256 differs from the donor manifest');
  }

  // (b) Media segments against the regeneration.
  for (let i = 0; i < segmentCount; i++) {
    const file = segmentFile(i);
    const bytes = files.mediaSegments[i];
    const want = fresh?.mediaSegments[i];
    if (fresh === null) {
      add(file, CHECK_SEGMENT_REGENERATION, false, unavailable);
    } else if (bytes === undefined || want === undefined) {
      add(file, CHECK_SEGMENT_REGENERATION, false, bytes === undefined ? 'segment file not supplied' : 'no such segment in the regeneration');
    } else if (bytes === null || want === null) {
      if (bytes === want) add(file, CHECK_SEGMENT_REGENERATION, true, 'segment file omitted in both');
      else add(file, CHECK_SEGMENT_REGENERATION, false, bytes === null ? 'segment file is absent' : 'segment file should be omitted');
    } else if (sameBytes(bytes, want)) {
      add(file, CHECK_SEGMENT_REGENERATION, true);
    } else {
      add(file, CHECK_SEGMENT_REGENERATION, false, `differs from regeneration at byte ${firstDifference(bytes, want)}`);
    }
  }

  // (c) Box allowlist.
  const initBoxProblems = scanBoxes(files.initSegment, INIT_BOX_ALLOWLIST);
  add(initFile, CHECK_BOX_ALLOWLIST, initBoxProblems.length === 0, initBoxProblems[0]);
  for (let i = 0; i < segmentCount; i++) {
    const bytes = files.mediaSegments[i];
    if (bytes === null || bytes === undefined) continue;
    const problems = scanBoxes(bytes, SEGMENT_BOX_ALLOWLIST);
    add(segmentFile(i), CHECK_BOX_ALLOWLIST, problems.length === 0, problems[0]);
  }

  // (c) Playlist tags and URIs.
  const playlistProblems = scanPlaylist(files.playlistText);
  add(playlistFile, CHECK_PLAYLIST_ALLOWLIST, playlistProblems.length === 0, playlistProblems[0]);

  // (c) URL, path and filename scan of every file except `mdat` payloads.
  const report = (file: string, check: string, findings: string[]): void => {
    add(file, check, findings.length === 0, findings.length === 0 ? undefined : findings.join('; '));
  };
  report(playlistFile, CHECK_URL_FILENAME_SCAN, scanText(files.playlistText, false));
  report(initFile, CHECK_URL_FILENAME_SCAN, scanText(bytesToScanText([files.initSegment]), true));
  for (let i = 0; i < segmentCount; i++) {
    const bytes = files.mediaSegments[i];
    if (bytes === null || bytes === undefined) continue;
    report(segmentFile(i), CHECK_URL_FILENAME_SCAN, scanText(bytesToScanText(nonMdatBytes(bytes)), true));
  }

  // (c) Generated logs.
  const logs = options.logs ?? {};
  for (const name of Object.keys(logs).sort()) {
    report(name, CHECK_LOG_SCAN, scanText(logs[name]!, false));
  }

  // (d) Launcher embedded segments (Requirement 14.9).
  if (options.launcherHtml !== undefined) {
    verifyLauncher(options.launcherHtml, files, options, expectedSegments, segmentCount, segmentFile, initFile, add);
  }

  const failures: FailedCheck[] = checks.filter((c) => !c.pass).map((c) => ({ file: c.file, check: c.check }));

  const perTrackTicks: Record<number, string> = {};
  let baseShiftSeconds: Rational = cloneRational(recipe.baseShift);
  if (fresh !== null) {
    baseShiftSeconds = cloneRational(fresh.baseShift.seconds);
    for (const trackId of Object.keys(fresh.baseShift.perTrackTicks).map(Number).sort((a, b) => a - b)) {
      perTrackTicks[trackId] = fresh.baseShift.perTrackTicks[trackId]!.toString();
    }
  }

  return {
    schemaVersion: 1,
    title: MEDIA_PROVENANCE_REPORT_TITLE,
    overall: failures.length === 0 ? 'pass' : 'fail',
    checks,
    failures,
    publicTimingDisclosure: publicTimingDisclosure(recipe),
    baseShift: { seconds: baseShiftSeconds, perTrackTicks },
    statement: MEDIA_PROVENANCE_STATEMENT,
  };
}

// ---------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------

/** Plain-JSON copy with sorted object keys, BigInt as decimal strings and `undefined` fields dropped. */
function canonicalValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Canonical report JSON: sorted keys, BigInt as decimal strings, two-space indent, trailing newline.
 * The same report always renders to the same bytes (Requirement 14.7).
 */
export function renderReportJson(report: MediaProvenanceReport): string {
  return `${JSON.stringify(canonicalValue(report), null, 2)}\n`;
}

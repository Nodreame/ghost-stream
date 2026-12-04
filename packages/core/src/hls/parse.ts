import type { TypedError } from '../errors.js';
import { reduceNonZero, type Rational } from '../timeline/rational.js';

/** One media segment of a playlist. */
export interface PlaylistSegment {
  /** Exact `EXTINF` duration in seconds (lowest-terms rational; never parsed through floating point). */
  extinf: Rational;
  /** URI exactly as written in the playlist. */
  uri: string;
  /** `#EXT-X-DISCONTINUITY` appeared before this segment (after the previous segment's URI). */
  discontinuity: boolean;
  /** `#EXT-X-GAP` appeared before this segment (after the previous segment's URI). */
  gap: boolean;
}

export interface ParsedPlaylist {
  version: number;
  targetDuration: number;
  mediaSequence: number;
  playlistType: 'VOD' | 'EVENT' | null;
  mapUri: string | null;
  endList: boolean;
  segments: PlaylistSegment[];
  /**
   * Tags Ghost Stream does not model, verbatim and in source order (Requirement 3.6).
   * `afterSegmentIndex` is the index of the last segment whose URI line precedes the tag,
   * or `-1` when the tag precedes every segment URI. A tag between `EXTINF` and its URI
   * therefore belongs to the previous segment's index.
   */
  unmodeledTags: Array<{ afterSegmentIndex: number; raw: string }>;
}

export type HlsParseError = TypedError<'HlsParseError'> & {
  /** 1-based line number of the offending line. */
  readonly line: number;
  readonly message: string;
};

function fail(line: number, message: string): HlsParseError {
  return { kind: 'HlsParseError', line, message };
}

const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
const INT_RE = /^\d+$/;

/**
 * Parse a non-negative decimal string (e.g. `"2.000"`, `"6"`) into an exact lowest-terms
 * rational using BigInt only. Returns `null` when the text is not a plain decimal.
 */
function parseDecimalSeconds(text: string): Rational | null {
  const m = DECIMAL_RE.exec(text);
  if (m === null) return null;
  const intPart = m[1] ?? '';
  const fracPart = m[2] ?? '';
  return reduceNonZero(BigInt(intPart + fracPart), 10n ** BigInt(fracPart.length));
}

/** Parse a decimal-integer tag value into a safe JS number, or `null`. */
function parseUint(text: string): number | null {
  if (!INT_RE.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Parse an HLS media playlist (Requirements 3.1, 3.2, 3.5, 3.6).
 *
 * - The first line must be `#EXTM3U`; otherwise `HlsParseError { line: 1 }`.
 * - An `EXTINF` not followed by a URI line (before the next `EXTINF` or end of input)
 *   yields `HlsParseError` carrying the `EXTINF` line number.
 * - `EXT-X-DISCONTINUITY` / `EXT-X-GAP` set flags on the next segment.
 * - Unmodeled `#EXT…` tags are preserved verbatim in `unmodeledTags`. Plain `#` comments,
 *   blank lines, and the `EXTINF` title are not preserved.
 * - Absent `EXT-X-VERSION` yields 1 (the HLS default); absent `EXT-X-TARGETDURATION` and
 *   `EXT-X-MEDIA-SEQUENCE` yield 0. A second `EXT-X-MAP` is kept as an unmodeled tag.
 *   Attributes of `EXT-X-MAP` other than `URI` are not modeled.
 */
export function parsePlaylist(text: string): ParsedPlaylist | HlsParseError {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = src.split(/\r\n|\n|\r/);

  if ((lines[0] ?? '').trimEnd() !== '#EXTM3U') {
    return fail(1, 'playlist must start with #EXTM3U');
  }

  const playlist: ParsedPlaylist = {
    version: 1,
    targetDuration: 0,
    mediaSequence: 0,
    playlistType: null,
    mapUri: null,
    endList: false,
    segments: [],
    unmodeledTags: [],
  };

  let pendingExtinf: { extinf: Rational; line: number } | null = null;
  let pendingDiscontinuity = false;
  let pendingGap = false;

  for (let i = 1; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = (lines[i] ?? '').trim();
    if (line === '') continue;

    if (!line.startsWith('#')) {
      // URI line.
      if (pendingExtinf === null) {
        return fail(lineNo, 'URI line without a preceding #EXTINF');
      }
      playlist.segments.push({
        extinf: pendingExtinf.extinf,
        uri: line,
        discontinuity: pendingDiscontinuity,
        gap: pendingGap,
      });
      pendingExtinf = null;
      pendingDiscontinuity = false;
      pendingGap = false;
      continue;
    }

    if (!line.startsWith('#EXT')) continue; // plain comment

    const colon = line.indexOf(':');
    const name = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1);

    switch (name) {
      case '#EXTM3U':
        // A repeated header is not meaningful; preserve it rather than drop it.
        playlist.unmodeledTags.push({ afterSegmentIndex: playlist.segments.length - 1, raw: line });
        break;
      case '#EXT-X-VERSION': {
        const n = parseUint(value);
        if (n === null) return fail(lineNo, `invalid EXT-X-VERSION: ${value}`);
        playlist.version = n;
        break;
      }
      case '#EXT-X-TARGETDURATION': {
        const n = parseUint(value);
        if (n === null) return fail(lineNo, `invalid EXT-X-TARGETDURATION: ${value}`);
        playlist.targetDuration = n;
        break;
      }
      case '#EXT-X-MEDIA-SEQUENCE': {
        const n = parseUint(value);
        if (n === null) return fail(lineNo, `invalid EXT-X-MEDIA-SEQUENCE: ${value}`);
        playlist.mediaSequence = n;
        break;
      }
      case '#EXT-X-PLAYLIST-TYPE':
        if (value !== 'VOD' && value !== 'EVENT') {
          return fail(lineNo, `invalid EXT-X-PLAYLIST-TYPE: ${value}`);
        }
        playlist.playlistType = value;
        break;
      case '#EXT-X-MAP': {
        if (playlist.mapUri !== null) {
          playlist.unmodeledTags.push({
            afterSegmentIndex: playlist.segments.length - 1,
            raw: line,
          });
          break;
        }
        const m = /(?:^|,)URI="([^"]*)"/.exec(value);
        if (m === null) return fail(lineNo, 'EXT-X-MAP without a URI attribute');
        playlist.mapUri = m[1] ?? '';
        break;
      }
      case '#EXT-X-ENDLIST':
        playlist.endList = true;
        break;
      case '#EXT-X-DISCONTINUITY':
        pendingDiscontinuity = true;
        break;
      case '#EXT-X-GAP':
        pendingGap = true;
        break;
      case '#EXTINF': {
        if (pendingExtinf !== null) {
          return fail(pendingExtinf.line, 'EXTINF has no following URI');
        }
        const comma = value.indexOf(',');
        const durationText = (comma < 0 ? value : value.slice(0, comma)).trim();
        const extinf = parseDecimalSeconds(durationText);
        if (extinf === null) return fail(lineNo, `invalid EXTINF duration: ${durationText}`);
        pendingExtinf = { extinf, line: lineNo };
        break;
      }
      default:
        playlist.unmodeledTags.push({ afterSegmentIndex: playlist.segments.length - 1, raw: line });
        break;
    }
  }

  if (pendingExtinf !== null) {
    return fail(pendingExtinf.line, 'EXTINF has no following URI');
  }
  return playlist;
}

import type { Rational } from '../timeline/rational.js';
import type { ParsedPlaylist } from './parse.js';

/** Fewest fractional digits written for `EXTINF` (matches the donor playlists, e.g. `2.000`). */
const MIN_EXTINF_DIGITS = 3;
/** Fractional digits used when a rational has no finite decimal expansion (e.g. `1/3`). */
const INEXACT_EXTINF_DIGITS = 9;

/** Number of fractional decimal digits needed to write `1/den` exactly, or `null` if it is not finite. */
function exactDecimalDigits(den: bigint): number | null {
  let d = den;
  let twos = 0;
  let fives = 0;
  while (d % 2n === 0n) {
    d /= 2n;
    twos++;
  }
  while (d % 5n === 0n) {
    d /= 5n;
    fives++;
  }
  return d === 1n ? Math.max(twos, fives) : null;
}

/**
 * Render a rational as a stable decimal string using BigInt only.
 *
 * - Finite expansions are written exactly with at least {@link MIN_EXTINF_DIGITS} fractional
 *   digits, so every value produced by `parsePlaylist` (always a finite decimal) re-parses to
 *   the identical rational.
 * - Non-finite expansions are rounded half away from zero to {@link INEXACT_EXTINF_DIGITS} digits.
 */
export function formatExtinfDecimal(value: Rational): string {
  const negative = value.num < 0n;
  const num = negative ? -value.num : value.num;
  const exact = exactDecimalDigits(value.den);
  const digits = Math.max(exact ?? INEXACT_EXTINF_DIGITS, MIN_EXTINF_DIGITS);
  const scale = 10n ** BigInt(digits);
  const scaled = exact === null ? (num * scale * 2n + value.den) / (value.den * 2n) : (num * scale) / value.den;
  const text = scaled.toString().padStart(digits + 1, '0');
  const intPart = text.slice(0, text.length - digits);
  const fracPart = text.slice(text.length - digits);
  const sign = negative && scaled !== 0n ? '-' : '';
  return `${sign}${intPart}.${fracPart}`;
}

/**
 * Generate the canonical text of a media playlist (Requirements 3.3, 3.4, 3.6).
 *
 * Canonical form: `\n` line endings, a trailing newline, and this fixed order:
 * `#EXTM3U`, `EXT-X-VERSION`, `EXT-X-TARGETDURATION`, `EXT-X-MEDIA-SEQUENCE`,
 * `EXT-X-PLAYLIST-TYPE` (when set), `EXT-X-MAP` (when set), unmodeled tags with
 * `afterSegmentIndex === -1`, then per segment `EXT-X-DISCONTINUITY`, `EXT-X-GAP`,
 * `EXTINF:<decimal>,`, the URI, and the unmodeled tags whose `afterSegmentIndex` is that
 * segment's index, and finally `EXT-X-ENDLIST` (when set).
 *
 * `EXT-X-VERSION`, `EXT-X-TARGETDURATION`, and `EXT-X-MEDIA-SEQUENCE` are always written, so
 * the parser's defaults (1, 0, 0) round-trip. `EXT-X-MAP` precedes the header-level unmodeled
 * tags so that a preserved second `EXT-X-MAP` can never be re-read as the first.
 *
 * Unmodeled tags are written verbatim and in their original relative order. An
 * `afterSegmentIndex` outside `[-1, segments.length - 1]` is clamped into that range.
 * For a playlist produced by `parsePlaylist`, `parsePlaylist(generatePlaylist(p))` equals `p`.
 */
export function generatePlaylist(playlist: ParsedPlaylist): string {
  const lastIndex = playlist.segments.length - 1;
  // Group unmodeled tags by clamped anchor index, preserving relative order within a group.
  const tagsAfter = new Map<number, string[]>();
  for (const tag of playlist.unmodeledTags) {
    const index = Math.min(Math.max(tag.afterSegmentIndex, -1), lastIndex);
    const group = tagsAfter.get(index);
    if (group === undefined) tagsAfter.set(index, [tag.raw]);
    else group.push(tag.raw);
  }

  const lines: string[] = [
    '#EXTM3U',
    `#EXT-X-VERSION:${playlist.version}`,
    `#EXT-X-TARGETDURATION:${playlist.targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${playlist.mediaSequence}`,
  ];
  if (playlist.playlistType !== null) lines.push(`#EXT-X-PLAYLIST-TYPE:${playlist.playlistType}`);
  if (playlist.mapUri !== null) lines.push(`#EXT-X-MAP:URI="${playlist.mapUri}"`);
  lines.push(...(tagsAfter.get(-1) ?? []));

  playlist.segments.forEach((segment, i) => {
    if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
    if (segment.gap) lines.push('#EXT-X-GAP');
    lines.push(`#EXTINF:${formatExtinfDecimal(segment.extinf)},`);
    lines.push(segment.uri);
    lines.push(...(tagsAfter.get(i) ?? []));
  });

  if (playlist.endList) lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

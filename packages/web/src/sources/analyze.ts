/**
 * Path normalization, playlist selection and validation for a source Virtual_FS (task 16.2).
 *
 * Pure functions over a `Map<string, Uint8Array>`. They read bytes only through the Core playlist
 * parser and never touch the network. Errors are typed and carry no file names or contents.
 */
import { add, isTypedError, parsePlaylist, ZERO } from '@ghost-stream/core';
import type { Rational } from '@ghost-stream/core';
import { normalizeToVfsPath, resolveAgainst } from '../virtual-fs';
import type { VirtualFS } from '../virtual-fs';
import type { CustomerPlaylistInfo, DroppedFile, SourceError } from './types';

const decoder = new TextDecoder('utf-8', { fatal: true });

/** Splits a browser-reported relative path on `/` and `\`, dropping empty segments. */
function splitPath(path: string): string[] {
  return path.split(/[\\/]+/).filter((s) => s !== '');
}

/**
 * Builds the Virtual_FS from dropped files.
 *
 * - If every file sits under one shared top-level folder, that folder name is stripped, so the
 *   playlist's relative URIs resolve against keys such as `index.m3u8` and `video/s1.m4s`.
 * - Each segment is percent-encoded before `normalizeToVfsPath`, which decodes it again. A file
 *   named `a b.m4s` or `100%.m4s` is therefore stored under its real name, and `..`/`.` segments
 *   cannot escape the root.
 * - A later file with the same key replaces an earlier one.
 */
export function buildDroppedVfs(files: ReadonlyArray<DroppedFile>): VirtualFS | SourceError {
  const split = files.map((f) => ({ segments: splitPath(f.path), bytes: f.bytes })).filter((f) => f.segments.length > 0);
  if (split.length === 0) return { kind: 'no-files' };
  const first = split[0]!.segments[0]!;
  const sharedRoot = split.every((f) => f.segments.length >= 2 && f.segments[0] === first);
  const vfs: VirtualFS = new Map();
  for (const f of split) {
    const segments = sharedRoot ? f.segments.slice(1) : f.segments;
    const key = normalizeToVfsPath(segments.map(encodeURIComponent).join('/'));
    if (key !== null) vfs.set(key, f.bytes);
  }
  return vfs.size === 0 ? { kind: 'no-files' } : vfs;
}

/**
 * Picks the playlist to open: shallowest first, then `index.m3u8`, then a name containing
 * `master`, then the first in path order.
 */
export function pickPlaylistPath(paths: Iterable<string>): string | null {
  const candidates = [...paths].filter((p) => /\.m3u8$/i.test(p));
  const rank = (p: string): [number, number] => {
    const parts = p.split('/');
    const base = parts[parts.length - 1]!.toLowerCase();
    const tier = base === 'index.m3u8' ? 0 : base.includes('master') ? 1 : 2;
    return [parts.length - 1, tier];
  };
  candidates.sort((a, b) => {
    const [da, ta] = rank(a);
    const [db, tb] = rank(b);
    return da - db || ta - tb || (a < b ? -1 : a > b ? 1 : 0);
  });
  return candidates[0] ?? null;
}

/** Variant playlist URIs of a master playlist, in file order. Empty for a media playlist. */
function masterVariantUris(text: string): string[] {
  const uris: string[] = [];
  const lines = text.split(/\r\n|\n|\r/);
  for (let i = 0; i < lines.length; i++) {
    if (!(lines[i] ?? '').trim().startsWith('#EXT-X-STREAM-INF')) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const line = (lines[j] ?? '').trim();
      if (line === '' || line.startsWith('#')) continue;
      uris.push(line);
      break;
    }
  }
  return uris;
}

/** Decodes a playlist file as UTF-8, or returns a typed error. */
function decodePlaylist(bytes: Uint8Array): string | SourceError {
  try {
    return decoder.decode(bytes);
  } catch {
    return { kind: 'playlist-unreadable' };
  }
}

/** Parses the media playlist at `playlistUrl` and summarizes it. */
export function validatePlaylistAt(
  vfs: VirtualFS,
  playlistUrl: string,
): { readonly playlistUrl: string; readonly customerPlaylistInfo: CustomerPlaylistInfo } | SourceError {
  const bytes = vfs.get(playlistUrl);
  if (bytes === undefined) return { kind: 'no-playlist' };
  const text = decodePlaylist(bytes);
  if (typeof text !== 'string') return text;
  const parsed = parsePlaylist(text);
  // Only the line number is kept: `HlsParseError.message` can quote playlist text.
  if (isTypedError(parsed)) return { kind: 'playlist-parse-error', line: (parsed as { line: number }).line };
  if (parsed.segments.length === 0) return { kind: 'playlist-empty' };
  let sum: Rational = ZERO;
  let discontinuityCount = 0;
  let gapCount = 0;
  for (const s of parsed.segments) {
    sum = add(sum, s.extinf);
    if (s.discontinuity) discontinuityCount += 1;
    if (s.gap) gapCount += 1;
  }
  return {
    playlistUrl,
    customerPlaylistInfo: {
      segmentCount: parsed.segments.length,
      extinfSum: sum,
      extinfSumSeconds: Number(sum.num) / Number(sum.den),
      targetDuration: parsed.targetDuration,
      discontinuityCount,
      gapCount,
      hasInitMap: parsed.mapUri !== null,
    },
  };
}

/**
 * Chooses the playlist of a dropped folder and validates it with the Core parser. When the chosen
 * file is a master playlist, the first variant playlist present in the folder is used. All files
 * stay in the Virtual_FS either way.
 */
export function analyzeDroppedVfs(
  vfs: VirtualFS,
): { readonly playlistUrl: string; readonly customerPlaylistInfo: CustomerPlaylistInfo } | SourceError {
  if (vfs.size === 0) return { kind: 'no-files' };
  const picked = pickPlaylistPath(vfs.keys());
  if (picked === null) return { kind: 'no-playlist' };
  const text = decodePlaylist(vfs.get(picked)!);
  if (typeof text !== 'string') return text;
  const variants = masterVariantUris(text);
  if (variants.length === 0) return validatePlaylistAt(vfs, picked);
  for (const uri of variants) {
    const key = resolveAgainst(picked, uri);
    if (key !== null && vfs.has(key)) return validatePlaylistAt(vfs, key);
  }
  return { kind: 'variant-missing' };
}

/** Total byte length of every file in `vfs`. */
export function totalBytes(vfs: VirtualFS): number {
  let n = 0;
  for (const b of vfs.values()) n += b.byteLength;
  return n;
}

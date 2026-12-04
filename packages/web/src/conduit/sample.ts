/**
 * Structural timing of the quarantined sample (task 16.4).
 *
 * Parses the sample's own playlist and media segments out of its Virtual_FS with Core's
 * `parsePlaylist`, `parseInitSegment` and `parseMediaSegment`, then reduces them with
 * `buildParsedCustomerStream` to timing facts only (timescales, `tfdt`, summed sample durations,
 * `EXTINF`, tags). The result has no URI, filename, or payload field, so the conduit can show the
 * sample's timeline without carrying private paths into the DOM.
 *
 * Everything is read from the in-memory map. No network is involved (Architecture Invariant 4).
 */
import {
  buildParsedCustomerStream,
  isParseError,
  isTypedError,
  parseInitSegment,
  parseMediaSegment,
  parsePlaylist,
} from '@ghost-stream/core';
import type { ParsedCustomerStream, ParsedSegment } from '@ghost-stream/core';
import { resolveAgainst } from '../virtual-fs/paths';

export type SampleStructureError = {
  readonly kind: 'sample-structure-error';
  /** What could not be read. Names a role (`playlist`, `init`, `segment 3`), never a URI. */
  readonly what: string;
  readonly message: string;
};

const err = (what: string, message: string): SampleStructureError => ({
  kind: 'sample-structure-error',
  what,
  message,
});

/** Reads a stream's structural timing from a VFS. A missing media segment gets `null` timing, not an error. */
export function customerStreamFromVfs(
  vfs: ReadonlyMap<string, Uint8Array>,
  playlistUrl: string,
): ParsedCustomerStream | SampleStructureError {
  const playlistBytes = vfs.get(playlistUrl);
  if (playlistBytes === undefined) return err('playlist', 'playlist is not in the virtual file system');
  const playlist = parsePlaylist(new TextDecoder().decode(playlistBytes));
  if (isTypedError(playlist)) return err('playlist', playlist.message);
  if (playlist.mapUri === null) return err('init', 'playlist has no EXT-X-MAP');
  const initPath = resolveAgainst(playlistUrl, playlist.mapUri);
  const initBytes = initPath === null ? undefined : vfs.get(initPath);
  if (initBytes === undefined) return err('init', 'init segment is not in the virtual file system');
  const init = parseInitSegment(initBytes);
  if (isParseError(init)) return err('init', init.message);
  const segments: Array<ParsedSegment | null> = [];
  for (let i = 0; i < playlist.segments.length; i++) {
    const path = resolveAgainst(playlistUrl, playlist.segments[i]!.uri);
    const bytes = path === null ? undefined : vfs.get(path);
    if (bytes === undefined) {
      segments.push(null);
      continue;
    }
    const parsed = parseMediaSegment(bytes, init);
    if (isParseError(parsed)) return err(`segment ${i + 1}`, parsed.message);
    segments.push(parsed);
  }
  const stream = buildParsedCustomerStream(init, playlist, segments);
  if (isTypedError(stream)) return err('timing', (stream as { message?: string }).message ?? 'timing facts unavailable');
  return stream as ParsedCustomerStream;
}

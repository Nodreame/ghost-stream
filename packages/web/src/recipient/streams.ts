/**
 * Virtual file maps for the two recipient streams (task 17.1; Architecture Invariants 1 and 4).
 *
 * Each stream gets its own map, so the two players share no bytes and no loader. Every playlist
 * entry resolves through the map. A segment that is `null` (omitted on purpose) gets no entry, so the
 * Virtual_Loader reports it as missing instead of fetching anything.
 */
import type { VirtualFS } from '../virtual-fs';
import type { ReplaySide, ReplayStream } from './types';
import { RECIPIENT_BROKEN_DIR, RECIPIENT_BROKEN_PLAYER_ID, RECIPIENT_PATCHED_DIR, RECIPIENT_PATCHED_PLAYER_ID } from './ids';

/** The part of a Ghost_Stream_Output, or of one side of a pack, that a player needs. */
export interface StreamFiles {
  readonly playlistText: string;
  readonly initSegment: Uint8Array;
  readonly segmentFileNames: readonly string[];
  readonly mediaSegments: ReadonlyArray<Uint8Array | null>;
}

const encoder = new TextEncoder();

export function filesToVfs(files: StreamFiles, dir: string): VirtualFS {
  const vfs: VirtualFS = new Map();
  vfs.set(`${dir}/index.m3u8`, encoder.encode(files.playlistText));
  vfs.set(`${dir}/init.mp4`, files.initSegment);
  files.mediaSegments.forEach((bytes, i) => {
    const name = files.segmentFileNames[i];
    if (bytes !== null && name !== undefined) vfs.set(`${dir}/${name}`, bytes);
  });
  return vfs;
}

const DIRS: Readonly<Record<ReplaySide, string>> = { broken: RECIPIENT_BROKEN_DIR, patched: RECIPIENT_PATCHED_DIR };
const PLAYER_IDS: Readonly<Record<ReplaySide, string>> = {
  broken: RECIPIENT_BROKEN_PLAYER_ID,
  patched: RECIPIENT_PATCHED_PLAYER_ID,
};

export function buildReplayStream(side: ReplaySide, files: StreamFiles): ReplayStream {
  const dir = DIRS[side];
  return { side, playerId: PLAYER_IDS[side], vfs: filesToVfs(files, dir), playlistUrl: `${dir}/index.m3u8` };
}

/** Byte equality of two optional segment lists, used by the patched-side check. */
export function sameFiles(a: StreamFiles, b: StreamFiles): boolean {
  if (a.playlistText !== b.playlistText) return false;
  if (!sameBytes(a.initSegment, b.initSegment)) return false;
  if (a.mediaSegments.length !== b.mediaSegments.length) return false;
  return a.mediaSegments.every((seg, i) => {
    const other = b.mediaSegments[i] ?? null;
    return seg === null || other === null ? seg === other : sameBytes(seg, other);
  });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

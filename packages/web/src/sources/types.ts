/**
 * Source model for the LEFT (quarantine) chamber (task 16.2; Requirements 18.2, 18.3, 18.8, 19.1).
 *
 * Two kinds of source exist:
 *  - `builtin-sample`: the bundled `sample-confidential-board`, a synthetic stand-in for customer
 *    footage. It is public and is placed in the Virtual_FS at startup.
 *  - `dropped-folder`: a folder the sender dropped. It is CUSTOMER data. It lives only in a
 *    `Map<string, Uint8Array>` in this tab and is marked `senderLocalOnly: true`.
 *
 * Privacy boundary (Architecture Invariants 1 and 4): a `dropped-folder` source may only be used for
 * local playback in the left player and for the sender-side `extractRecipe` path (tasks 16.5/16.7).
 * It must never be passed to `graftGhostStream` or `loadDonorTemplate`, and no filename, URI or byte
 * from it may reach a shared artifact. Nothing in `src/sources/` calls `fetch`, `XMLHttpRequest`,
 * `navigator.sendBeacon` or any upload API.
 */
import type { Rational, TypedError } from '@ghost-stream/core';
import type { VirtualFS } from '../virtual-fs';

/** One local file: a relative path (as the browser reports it) and its bytes. */
export interface DroppedFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/**
 * Counts and totals of the chosen media playlist, computed by the Core parser. It holds no URI,
 * filename, or tag text, so it is safe to show in the sender UI.
 */
export interface CustomerPlaylistInfo {
  readonly segmentCount: number;
  /** Exact sum of every `EXTINF`. */
  readonly extinfSum: Rational;
  /** `extinfSum` as a JS number, for display only. */
  readonly extinfSumSeconds: number;
  readonly targetDuration: number;
  readonly discontinuityCount: number;
  readonly gapCount: number;
  readonly hasInitMap: boolean;
}

/**
 * Typed failures of source loading. No variant carries a filename, URI or file content, so a
 * banner built from them cannot echo customer data.
 */
export type SourceError =
  | TypedError<'no-files'>
  | TypedError<'no-playlist'>
  | TypedError<'variant-missing'>
  | (TypedError<'playlist-parse-error'> & { readonly line: number })
  | TypedError<'playlist-empty'>
  | TypedError<'playlist-unreadable'>
  | TypedError<'read-failed'>
  /** A newer load or a reset replaced this one before it finished. Not shown to the user. */
  | TypedError<'superseded'>;

/** `loading`: bundled sample still staging. `error`: the sample could not be loaded. */
export type SourceStatus = 'loading' | 'ready' | 'error';

interface SourceBase {
  readonly label: string;
  /** Path -> bytes. The left player's Virtual_Loader resolves everything from this map. */
  readonly vfs: VirtualFS;
  /** Key of the media playlist inside `vfs`. */
  readonly playlistUrl: string;
  readonly fileCount: number;
  readonly bytes: number;
  readonly status: SourceStatus;
  /** `null` while loading or when the playlist could not be summarized. */
  readonly customerPlaylistInfo: CustomerPlaylistInfo | null;
}

export interface BuiltinSampleSource extends SourceBase {
  readonly kind: 'builtin-sample';
  readonly senderLocalOnly: false;
}

export interface DroppedFolderSource extends SourceBase {
  readonly kind: 'dropped-folder';
  /** Customer data. Never feeds the grafter, the donor loader, or any exported artifact. */
  readonly senderLocalOnly: true;
}

export type SourceState = BuiltinSampleSource | DroppedFolderSource;

/** Label of a dropped folder. Deliberately generic: the real folder name is never displayed. */
export const DROPPED_FOLDER_LABEL = 'LOCAL FOLDER';

/** True for sources that hold customer data and must stay out of shared artifacts. */
export function isSenderLocalOnly(source: SourceState): source is DroppedFolderSource {
  return source.senderLocalOnly;
}

/** User-facing text for a source error. Never includes file names or contents. */
export function describeSourceError(error: SourceError): string {
  switch (error.kind) {
    case 'no-files':
      return 'No files were found in what you dropped.';
    case 'no-playlist':
      return 'No .m3u8 playlist was found in that folder.';
    case 'variant-missing':
      return 'The master playlist points to variant playlists that are not in the folder.';
    case 'playlist-parse-error':
      return `The playlist could not be parsed (line ${error.line}).`;
    case 'playlist-empty':
      return 'The playlist lists no media segments.';
    case 'playlist-unreadable':
      return 'The playlist is not valid UTF-8 text.';
    case 'read-failed':
      return 'The browser could not read those files.';
    case 'superseded':
      return '';
  }
}

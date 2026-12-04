/**
 * Sources store (task 16.2): the dropped-folder side of the LEFT source.
 *
 * The built-in sample is not held here. `useSources()` derives it from the initial state, so the
 * initial view is ready with no interaction and this store starts with `dropped: null`.
 *
 * A dropped folder replaces the active source only when it loads and validates. A failed drop keeps
 * the previous source and records a typed error. Only the newest load can change the state.
 */
import { isTypedError } from '@ghost-stream/core';
import { analyzeDroppedVfs, buildDroppedVfs, totalBytes } from './analyze';
import { readDroppedInput } from './read-files';
import type { DroppedInput } from './read-files';
import { DROPPED_FOLDER_LABEL } from './types';
import type { DroppedFolderSource, SourceError } from './types';

export interface SourcesStoreState {
  /** The loaded customer folder, or `null` while the built-in sample is active. */
  readonly dropped: DroppedFolderSource | null;
  /** The last failed load, cleared by the next load or by a reset. */
  readonly error: SourceError | null;
  /** True while files are being read. */
  readonly busy: boolean;
}

export type LoadDroppedResult =
  | { readonly ok: true; readonly source: DroppedFolderSource }
  | { readonly ok: false; readonly error: SourceError };

export interface SourcesStore {
  getState(): SourcesStoreState;
  subscribe(listener: () => void): () => void;
  /**
   * Reads local files into a fresh Virtual_FS and makes them the left source. Reads only through
   * `File.arrayBuffer()`; nothing is uploaded or requested. Call it synchronously from the drop or
   * change event so a `DataTransfer` is still valid.
   */
  loadDroppedFiles(input: DroppedInput): Promise<LoadDroppedResult>;
  /** Back to the built-in CONFIDENTIAL Q4 BOARD sample. Drops the customer folder from memory. */
  resetToBuiltinSample(): void;
}

export function createSourcesStore(): SourcesStore {
  let state: SourcesStoreState = { dropped: null, error: null, busy: false };
  const listeners = new Set<() => void>();
  let latest = 0;
  const set = (patch: Partial<SourcesStoreState>): void => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async loadDroppedFiles(input) {
      const id = ++latest;
      const reading = readDroppedInput(input); // snapshots `input` synchronously
      set({ busy: true, error: null });
      const fail = (error: SourceError): LoadDroppedResult => {
        if (id !== latest) return { ok: false, error: { kind: 'superseded' } };
        set({ busy: false, error });
        return { ok: false, error };
      };

      const files = await reading;
      if (id !== latest) return { ok: false, error: { kind: 'superseded' } };
      if (isTypedError(files)) return fail(files as SourceError);

      const vfs = buildDroppedVfs(files);
      if (isTypedError(vfs)) return fail(vfs as SourceError);
      const analysis = analyzeDroppedVfs(vfs);
      if (isTypedError(analysis)) return fail(analysis as SourceError);

      const source: DroppedFolderSource = {
        kind: 'dropped-folder',
        senderLocalOnly: true,
        label: DROPPED_FOLDER_LABEL,
        vfs,
        playlistUrl: analysis.playlistUrl,
        fileCount: vfs.size,
        bytes: totalBytes(vfs),
        status: 'ready',
        customerPlaylistInfo: analysis.customerPlaylistInfo,
      };
      set({ dropped: source, error: null, busy: false });
      return { ok: true, source };
    },
    resetToBuiltinSample() {
      latest += 1; // cancels any load still reading
      set({ dropped: null, error: null, busy: false });
    },
  };
}

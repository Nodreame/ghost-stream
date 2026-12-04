/**
 * `useSources()` (task 16.2): the active LEFT source for the player engine (task 16.3) and the
 * quarantine chamber. The RIGHT side (ghost and patched streams) still comes from
 * `useInitialState()`.
 *
 * The built-in sample is derived from the initial state, so the first view is ready without any
 * interaction. A dropped folder, when present, replaces it until `resetToBuiltinSample()`.
 */
import { createContext, useContext, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { SAMPLE_LABEL, SAMPLE_PLAYLIST_URL } from '../app-data';
import { isTypedError } from '@ghost-stream/core';
import { useInitialState } from '../ui/use-initial-state';
import type { InitialStateStatus } from '../ui/use-initial-state';
import { totalBytes, validatePlaylistAt } from './analyze';
import { createSourcesStore } from './store';
import type { LoadDroppedResult, SourcesStore } from './store';
import type { BuiltinSampleSource, SourceError, SourceState } from './types';
import type { DroppedInput } from './read-files';

/** The built-in sample source for a given initial-state status. */
export function builtinSampleSource(initial: InitialStateStatus): BuiltinSampleSource {
  const base = { kind: 'builtin-sample', senderLocalOnly: false, label: SAMPLE_LABEL } as const;
  if (initial.status !== 'ready') {
    return {
      ...base,
      vfs: new Map(),
      playlistUrl: SAMPLE_PLAYLIST_URL,
      fileCount: 0,
      bytes: 0,
      status: initial.status === 'loading' ? 'loading' : 'error',
      customerPlaylistInfo: null,
    };
  }
  const { sampleVfs, playlistUrls } = initial.state;
  const checked = validatePlaylistAt(sampleVfs, playlistUrls.sample);
  return {
    ...base,
    vfs: sampleVfs,
    playlistUrl: playlistUrls.sample,
    fileCount: sampleVfs.size,
    bytes: totalBytes(sampleVfs),
    status: 'ready',
    customerPlaylistInfo: isTypedError(checked) ? null : checked.customerPlaylistInfo,
  };
}

/** The active source plus loading controls. */
export type SourcesView = SourceState & {
  /** The last failed folder load, or `null`. */
  readonly lastError: SourceError | null;
  /** True while a dropped folder is being read. */
  readonly busy: boolean;
  loadDroppedFiles(input: DroppedInput): Promise<LoadDroppedResult>;
  resetToBuiltinSample(): void;
};

const SourcesContext = createContext<SourcesStore | null>(null);

export interface SourcesProviderProps {
  /** Share a store with tests or the engine. Defaults to a fresh store. */
  readonly store?: SourcesStore;
  readonly children: ReactNode;
}

/** Must be rendered inside the initial-state provider. */
export function SourcesProvider({ store, children }: SourcesProviderProps) {
  const [own] = useState(() => store ?? createSourcesStore());
  return <SourcesContext.Provider value={store ?? own}>{children}</SourcesContext.Provider>;
}

export function useSourcesStore(): SourcesStore {
  const store = useContext(SourcesContext);
  if (store === null) throw new Error('useSources must be used inside <SourcesProvider>');
  return store;
}

export function useSources(): SourcesView {
  const store = useSourcesStore();
  const initial = useInitialState();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const builtin = useMemo(() => builtinSampleSource(initial), [initial]);
  const active: SourceState = state.dropped ?? builtin;
  return useMemo(
    () => ({
      ...active,
      lastError: state.error,
      busy: state.busy,
      loadDroppedFiles: store.loadDroppedFiles,
      resetToBuiltinSample: store.resetToBuiltinSample,
    }),
    [active, state.error, state.busy, store],
  );
}

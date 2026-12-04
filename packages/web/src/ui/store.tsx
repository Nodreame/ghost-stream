/**
 * Workbench UI store (task 16.1).
 *
 * A tiny external store read through `useSyncExternalStore`, so no state library is needed. It owns
 * only UI state that several chambers share: the selected runtime, the hero-control state, and the
 * ZIP the user picked. It holds no telemetry and no media bytes.
 *
 * Playback honesty: `playbackState` only records what the UI knows. `requestPlay()` moves it from
 * `idle` to `requested`. The comparison engine (task 16.3) reads `requested`, starts the players,
 * and then calls `setPlaybackState('playing' | 'finished' | 'error')`. Nothing in 16.1 claims that
 * a fault was observed.
 */
import { createContext, useContext, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { RuntimeVersion } from '../telemetry/types';

export type { RuntimeVersion };

/** Runtimes in display order. 1.7.4 is the default (newest pinned build). */
export const RUNTIME_OPTIONS = ['1.7.4', '1.6.13'] as const satisfies readonly RuntimeVersion[];
export const DEFAULT_RUNTIME: RuntimeVersion = '1.7.4';

/**
 * `idle`      nothing requested yet.
 * `requested` the user pressed "Play Live Fault Comparison"; no engine has picked it up.
 * `playing`   set by the comparison engine (16.3) once both players run.
 * `finished`  set by the engine when playback ended.
 * `error`     set by the engine when it could not start.
 */
export type PlaybackState = 'idle' | 'requested' | 'playing' | 'finished' | 'error';

export interface WorkbenchState {
  readonly runtime: RuntimeVersion;
  readonly playbackState: PlaybackState;
  /** Increments on every Play press, so the engine can tell a repeat request from a stale one. */
  readonly playRequestId: number;
  /** Whether the single-variable candidate patch output is the one being replayed. */
  readonly patchApplied: boolean;
  /** The `.zip` the user opened. A non-null value selects recipient mode. Never read or uploaded here. */
  readonly packFile: File | null;
}

export interface WorkbenchStore {
  getState(): WorkbenchState;
  subscribe(listener: () => void): () => void;
  setRuntime(version: RuntimeVersion): void;
  /** `idle`/any -> `requested`, and bumps `playRequestId`. */
  requestPlay(): void;
  /** For the comparison engine (task 16.3) to report real progress. */
  setPlaybackState(state: PlaybackState): void;
  setPatchApplied(applied: boolean): void;
  openPack(file: File): void;
  closePack(): void;
}

export function createWorkbenchStore(initial: Partial<WorkbenchState> = {}): WorkbenchStore {
  let state: WorkbenchState = {
    runtime: DEFAULT_RUNTIME,
    playbackState: 'idle',
    playRequestId: 0,
    patchApplied: false,
    packFile: null,
    ...initial,
  };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<WorkbenchState>): void => {
    const next = { ...state, ...patch };
    if ((Object.keys(patch) as (keyof WorkbenchState)[]).every((k) => Object.is(state[k], next[k]))) return;
    state = next;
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
    setRuntime: (runtime) => set({ runtime }),
    requestPlay: () => set({ playbackState: 'requested', playRequestId: state.playRequestId + 1 }),
    setPlaybackState: (playbackState) => set({ playbackState }),
    setPatchApplied: (patchApplied) => set({ patchApplied }),
    openPack: (packFile) => set({ packFile }),
    closePack: () => set({ packFile: null }),
  };
}

const StoreContext = createContext<WorkbenchStore | null>(null);

export interface WorkbenchProviderProps {
  /** Supply a store to share it with tests or with the comparison engine. */
  readonly store?: WorkbenchStore;
  readonly children: ReactNode;
}

export function WorkbenchProvider({ store, children }: WorkbenchProviderProps) {
  const [own] = useState(() => store ?? createWorkbenchStore());
  return <StoreContext.Provider value={store ?? own}>{children}</StoreContext.Provider>;
}

export function useWorkbenchStore(): WorkbenchStore {
  const store = useContext(StoreContext);
  if (store === null) throw new Error('useWorkbenchStore must be used inside <WorkbenchProvider>');
  return store;
}

/** Selects a stable (primitive or reference-stable) slice of the store state. */
export function useWorkbench<T>(selector: (state: WorkbenchState) => T): T {
  const store = useWorkbenchStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

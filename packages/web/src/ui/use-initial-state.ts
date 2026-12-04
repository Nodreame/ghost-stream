/**
 * `useInitialState()` loads the bundled startup data (task 15.2 `buildInitialState`) once, with no
 * user interaction (Requirement 18.8). The loader is injectable so tests and later tasks can supply
 * their own without touching the network. Everything it reads is bundled and same-origin.
 */
import { createContext, createElement, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { applyCandidatePatch, isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState, InitialStateError } from '../app-data';

export type InitialStateLoader = () => Promise<InitialState | InitialStateError>;

export type InitialStateStatus =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly state: InitialState }
  | { readonly status: 'error'; readonly error: InitialStateError };

export interface PatchChip {
  /** Short chip text shown on the patch toggle. */
  readonly label: string;
  /** The single changed field reported by Core, or `null` until the initial state has loaded. */
  readonly field: string | null;
  readonly before: string | null;
  readonly after: string | null;
}

/** Shown before the initial state loads. Matches the F1 candidate patch. */
export const DEFAULT_PATCH_CHIP: PatchChip = {
  label: '+1 #EXT-X-DISCONTINUITY',
  field: null,
  before: null,
  after: null,
};

/** Builds the chip from the real F1 patch diff reported by Core. */
export function patchChipFromState(state: InitialState): PatchChip {
  const patch = applyCandidatePatch(state.ghostOutput, 'F1');
  if (isTypedError(patch)) return DEFAULT_PATCH_CHIP;
  return {
    label: DEFAULT_PATCH_CHIP.label,
    field: patch.diff.field,
    before: String(patch.diff.before),
    after: String(patch.diff.after),
  };
}

/** Loads the initial state once. A failed load is reported as `error`, never thrown. */
export function useLoadedInitialState(loader: InitialStateLoader = buildInitialState): InitialStateStatus {
  const [result, setResult] = useState<InitialStateStatus>({ status: 'loading' });
  useEffect(() => {
    let cancelled = false;
    void loader().then(
      (value) => {
        if (cancelled) return;
        setResult(
          isTypedError(value)
            ? { status: 'error', error: value as InitialStateError }
            : { status: 'ready', state: value as InitialState },
        );
      },
      (cause: unknown) => {
        if (cancelled) return;
        setResult({
          status: 'error',
          error: { kind: 'asset-not-found', path: String(cause) },
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [loader]);
  return result;
}

const InitialStateContext = createContext<InitialStateStatus>({ status: 'loading' });

export function InitialStateProvider(props: { readonly value: InitialStateStatus; readonly children: ReactNode }) {
  return createElement(InitialStateContext.Provider, { value: props.value }, props.children);
}

/** Startup data for chambers and the hero bar. */
export function useInitialState(): InitialStateStatus {
  return useContext(InitialStateContext);
}

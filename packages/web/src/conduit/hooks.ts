/**
 * Hooks that connect the conduit to the Workbench state (task 16.4).
 */
import { useMemo, useSyncExternalStore } from 'react';
import { applyCandidatePatch, isTypedError } from '@ghost-stream/core';
import { useInitialState } from '../ui/use-initial-state';
import { useWorkbench } from '../ui/store';
import { buildConduitModel } from './model';
import type { ConduitModel } from './model';
import { customerStreamFromVfs } from './sample';
import type { SampleStructureError } from './sample';

export interface ConduitModels {
  readonly status: 'loading' | 'ready' | 'error';
  /** Structural model of the quarantined sample (left player). `null` until loaded or when unreadable. */
  readonly sample: ConduitModel | null;
  readonly sampleError: SampleStructureError | null;
  /** Structural model of the Ghost Donor stream (right player): patched when `patchApplied`. */
  readonly ghost: ConduitModel | null;
}

const LOADING: ConduitModels = { status: 'loading', sample: null, sampleError: null, ghost: null };
const FAILED: ConduitModels = { status: 'error', sample: null, sampleError: null, ghost: null };

/**
 * Builds the sample and Ghost Donor models from the initial state, once. The patch marker comes
 * from the real `applyCandidatePatch(..., 'F1')` diff. `patchApplied` only selects which of the two
 * prebuilt ghost models is shown, so toggling never recomputes anything.
 */
export function useConduitModels(): ConduitModels {
  const initial = useInitialState();
  const patchApplied = useWorkbench((s) => s.patchApplied);
  const built = useMemo(() => {
    if (initial.status !== 'ready') return null;
    const { ghostOutput, patchedOutput, sampleVfs, playlistUrls } = initial.state;
    const patch = applyCandidatePatch(ghostOutput, 'F1');
    const patchDiff = isTypedError(patch) ? null : patch.diff;
    const sampleStream = customerStreamFromVfs(sampleVfs, playlistUrls.sample);
    const sampleFailed = 'kind' in sampleStream && sampleStream.kind === 'sample-structure-error';
    return {
      broken: buildConduitModel(ghostOutput, { patchDiff }),
      patched: buildConduitModel(patchedOutput, { patchDiff }),
      sample: sampleFailed ? null : buildConduitModel(sampleStream as Exclude<typeof sampleStream, SampleStructureError>),
      sampleError: sampleFailed ? (sampleStream as SampleStructureError) : null,
    };
  }, [initial]);
  return useMemo(() => {
    if (initial.status === 'loading') return LOADING;
    if (initial.status === 'error' || built === null) return FAILED;
    return {
      status: 'ready',
      sample: built.sample,
      sampleError: built.sampleError,
      ghost: patchApplied ? built.patched : built.broken,
    };
  }, [initial.status, built, patchApplied]);
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined;
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
}

function reducedMotionSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/** True when the user asked for reduced motion. Pulsing and drifting decoration is then switched off. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, reducedMotionSnapshot, () => false);
}

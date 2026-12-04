import Hls from 'hls-v16';
import { createPinnedRuntime } from './runtime-common';
import type { PinnedHlsClass, RuntimeResult } from './types';

/**
 * Pinned runtime wrapper for `hls.js` 1.6.13 (the `hls-v16` npm alias), loaded as an ES module so
 * it coexists with the 1.7.4 class in the same page (Requirement 20.1). The classic-script UMD
 * bytes used by the ZIP export live in `runtime/assets.ts` and are unrelated to this import.
 */
export const RUNTIME_VERSION = '1.6.13' as const;

/**
 * The 1.6.13 declarations are not nominally identical to the 1.7.4 ones, so the class is narrowed
 * to the shared {@link PinnedHlsClass} surface here, once. `createPinnedRuntime` then verifies the
 * real `Hls.version` at construction (Requirement 20.2).
 */
export const runtimeResult: RuntimeResult = createPinnedRuntime(RUNTIME_VERSION, Hls as unknown as PinnedHlsClass);

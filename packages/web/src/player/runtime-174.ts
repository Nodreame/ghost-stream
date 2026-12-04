import Hls from 'hls.js';
import { createPinnedRuntime } from './runtime-common';
import type { RuntimeResult } from './types';

/**
 * Pinned runtime wrapper for `hls.js` 1.7.4 (`hls.js`), loaded as an ES module so it coexists with
 * the 1.6.13 class in the same page (Requirement 20.1).
 */
export const RUNTIME_VERSION = '1.7.4' as const;

/** `Hls.version` is verified against {@link RUNTIME_VERSION} at construction (Requirement 20.2). */
export const runtimeResult: RuntimeResult = createPinnedRuntime(RUNTIME_VERSION, Hls);

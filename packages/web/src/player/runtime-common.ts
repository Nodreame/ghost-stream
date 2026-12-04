import type { HlsConfig } from 'hls.js';
import type { PinnedHlsClass, PinnedRuntime, RuntimeResult, RuntimeVersion, RuntimeVersionMismatch } from './types';

/**
 * Builds a {@link PinnedRuntime} from an `Hls` class after asserting `Hls.version === expected`
 * (Requirement 20.2). On a mismatch it returns a typed `runtime-version-mismatch` error and builds
 * nothing, so no `Hls` instance of an unexpected build can ever be created through the wrapper.
 *
 * This module imports no `hls.js` code at runtime (types only), so each pinned build stays in its
 * own lazy chunk.
 */
export function createPinnedRuntime(expected: RuntimeVersion, HlsClass: PinnedHlsClass): RuntimeResult {
  const actual = String(HlsClass.version);
  if (actual !== expected) {
    const error: RuntimeVersionMismatch = {
      kind: 'runtime-version-mismatch',
      expected,
      actual,
      message: `Runtime version mismatch: expected hls.js ${expected} but the loaded build reports ${actual}.`,
    };
    return { ok: false, error };
  }
  const runtime: PinnedRuntime = {
    version: expected,
    Hls: HlsClass,
    Events: HlsClass.Events,
    ErrorDetails: HlsClass.ErrorDetails,
    createHls: (config: Partial<HlsConfig>) => new HlsClass(config),
  };
  return { ok: true, value: runtime };
}

import type HlsType from 'hls.js';
import type { HlsConfig } from 'hls.js';
import type { TypedError } from '@ghost-stream/core';
import type { RuntimeVersion } from '../telemetry/types';

/**
 * Shared types for the pinned runtimes and independent player sessions
 * (Requirements 20.1-20.5, 11.7).
 */

export type { RuntimeVersion };

/**
 * The shape of an `hls.js` class that both pinned builds satisfy. It is typed with the 1.7.4
 * declarations; the 1.6.13 class is structurally the same for the API surface the Workbench uses
 * (constructor, `on`/`off`, `loadSource`, `attachMedia`, `destroy`, `Events`, `ErrorDetails`,
 * `version`, `isSupported`), so `runtime-1613.ts` narrows it with a single, documented cast.
 */
export type PinnedHlsClass = typeof HlsType;
export type PinnedHls = HlsType;

/** One pinned runtime: the `Hls` class of exactly one `hls.js` build, already version-verified. */
export interface PinnedRuntime {
  readonly version: RuntimeVersion;
  readonly Hls: PinnedHlsClass;
  readonly Events: PinnedHlsClass['Events'];
  readonly ErrorDetails: PinnedHlsClass['ErrorDetails'];
  /** Builds a fresh `Hls` instance. Every call returns a new, unshared instance. */
  createHls(config: Partial<HlsConfig>): PinnedHls;
}

/** `Hls.version` differs from the pinned version the Workbench selected (Requirement 20.2). */
export type RuntimeVersionMismatch = TypedError<'runtime-version-mismatch'> & {
  readonly expected: RuntimeVersion;
  readonly actual: string;
  /** Ready to show in the UI. */
  readonly message: string;
};

/** The dynamic import of a pinned runtime chunk failed. */
export type RuntimeLoadFailed = TypedError<'runtime-load-failed'> & {
  readonly version: string;
  readonly message: string;
};

export type RuntimeError = RuntimeVersionMismatch | RuntimeLoadFailed;

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export type RuntimeResult = Result<PinnedRuntime, RuntimeError>;

import type { RuntimeResult, RuntimeVersion } from './types';

/** The two pinned runtimes (Requirement 20.1). */
export const PINNED_RUNTIME_VERSIONS = ['1.6.13', '1.7.4'] as const satisfies readonly RuntimeVersion[];

export interface PinnedRuntimeEntry {
  readonly version: RuntimeVersion;
  /**
   * Lazily imports the wrapper module. Each build is its own ~0.5 MB chunk, fetched from the
   * same-origin static bundle only when that version is first selected.
   */
  readonly load: () => Promise<RuntimeResult>;
}

// Literal specifiers so Vite splits each `hls.js` build into its own chunk.
export const PINNED_RUNTIMES: Readonly<Record<RuntimeVersion, PinnedRuntimeEntry>> = {
  '1.6.13': { version: '1.6.13', load: async () => (await import('./runtime-1613')).runtimeResult },
  '1.7.4': { version: '1.7.4', load: async () => (await import('./runtime-174')).runtimeResult },
};

/**
 * Loads one pinned runtime. Never throws: an unknown version or a failed chunk import becomes a
 * typed `runtime-load-failed`, and a wrong `Hls.version` becomes `runtime-version-mismatch`.
 */
export async function loadRuntime(version: RuntimeVersion): Promise<RuntimeResult> {
  const entry = (PINNED_RUNTIMES as Partial<Record<string, PinnedRuntimeEntry>>)[version];
  if (entry === undefined) {
    return { ok: false, error: { kind: 'runtime-load-failed', version, message: `Unknown runtime version: ${version}` } };
  }
  try {
    return await entry.load();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error: { kind: 'runtime-load-failed', version, message } };
  }
}

import { loadRuntime } from './runtimes';
import { createPlayerSession, type PlayerSession, type PlayerSessionError } from './session';
import type { Result, RuntimeError, RuntimeResult, RuntimeVersion } from './types';

export interface SwitchDeps {
  /** Injectable for tests. Defaults to the lazy {@link loadRuntime}. */
  readonly loadRuntime?: (version: RuntimeVersion) => Promise<RuntimeResult>;
}

export type SwitchError = RuntimeError | PlayerSessionError;

/**
 * Runtime switch (Requirement 20.5). The next runtime chunk is loaded first; if that fails the
 * previous session is left untouched. Then, in this order:
 *   1. the previous `Hls` instance is destroyed, its telemetry detached and its buffers cleared;
 *   2. a brand-new session (new `Hls`, new `<video>`, new Virtual_Loader) is created on the next
 *      runtime with the same `vfs`, `playlistUrl`, `playerId`, and collector.
 * The returned session is not started: the caller starts it when the next measurement begins.
 *
 * Only the one session being switched is read; no other player is consulted.
 */
export async function switchRuntime(
  previous: PlayerSession,
  nextVersion: RuntimeVersion,
  deps: SwitchDeps = {},
): Promise<Result<PlayerSession, SwitchError>> {
  const loaded = await (deps.loadRuntime ?? loadRuntime)(nextVersion);
  if (!loaded.ok) return loaded;

  const { config } = previous;
  previous.destroy();
  return createPlayerSession({ ...config, runtime: loaded.value });
}

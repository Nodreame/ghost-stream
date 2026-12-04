import type { HlsConfig } from 'hls.js';
import type { TypedError } from '@ghost-stream/core';
import type { TelemetryCollector } from '../telemetry/collector';
import type { PlayerContext } from '../telemetry/types';
import { createVirtualLoaderClass, type VirtualFS, type VirtualLoaderClass, type VirtualLoaderHooks } from '../virtual-fs';
import type { PinnedHls, PinnedRuntime, Result, RuntimeVersion } from './types';

/**
 * Independent player sessions (Requirements 20.3, 20.4, 20.5, 20.6, 11.7).
 *
 * One session owns exactly one `Hls` instance, one `<video>` element, and one Virtual_Loader class
 * (bound to its own `vfs` and hooks). Nothing is shared between sessions except the Telemetry
 * collector, which keys every record by this session's `playerId`.
 *
 * Isolation (Invariant 2 / Requirement 20.4):
 * - Every handler registered here closes over THIS session's `hls`, `video`, and `collector`
 *   context only. No handler can reach another session.
 * - This module never moves a playhead. Playback starts from the playlist's own start position.
 *   The only playhead write in the player directory is the explicit stimulus API in `seek.ts`.
 *
 * Network (Invariant 4): `config.loader` replaces the default XHR/fetch loader for every request
 * `hls.js` makes (manifests, levels, audio tracks, init and media segments, subtitles), and the
 * per-type `fLoader`/`pLoader` overrides are forced off so they cannot bypass it. The `hls.js`
 * transmux worker (`enableWorker`, left at its default) only receives bytes already loaded through
 * the Virtual_Loader and issues no requests, so it is not disabled.
 *
 * Loader errors: a missing URI is reported by the Virtual_Loader to `hls.js`, which raises an
 * ERROR event with a `...LoadError` detail. `TelemetryCollector.attachHls` turns that into the one
 * `loader-error` record for the failure. The session therefore does NOT wire the loader's
 * `onMissing` hook to `recordLoaderError`; doing both would record the same failure twice.
 * A caller that passes its own `loaderHooks.onMissing` owns that choice.
 */

export type SessionState = 'created' | 'started' | 'destroyed';

export interface PlayerSessionOptions {
  readonly runtime: PinnedRuntime;
  /** This session's own virtual file map. Pass a separate map (or copy) per session. */
  readonly vfs: VirtualFS;
  /** Entry playlist URI as the Virtual_Loader resolves it, for example `vfs://f1/index.m3u8`. */
  readonly playlistUrl: string;
  /** Telemetry key for this session, for example `'left'` or `'right'`. Unique per collector. */
  readonly playerId: string;
  readonly collector: TelemetryCollector;
  /** Extra `hls.js` config. `loader`, `fLoader`, and `pLoader` are always overridden. */
  readonly hlsConfig?: Partial<HlsConfig>;
  readonly loaderHooks?: VirtualLoaderHooks;
  /** Reuse a caller-created element. It must not belong to another live session. Default: fresh. */
  readonly videoElement?: HTMLVideoElement;
  /** Show native controls. Default false. */
  readonly controls?: boolean;
}

/** Everything needed to rebuild a session on another runtime (see `switch.ts`). */
export type PlayerSessionConfig = Omit<PlayerSessionOptions, 'runtime' | 'videoElement'>;

export type PlayerSessionError =
  | (TypedError<'runtime-version-mismatch'> & { readonly expected: RuntimeVersion; readonly actual: string; readonly message: string })
  | (TypedError<'player-id-in-use'> & { readonly playerId: string })
  | (TypedError<'video-element-in-use'> & { readonly playerId: string })
  | (TypedError<'player-attach-failed'> & { readonly playerId: string; readonly message: string });

export type PlayerStartError =
  | (TypedError<'player-not-startable'> & { readonly state: SessionState })
  | (TypedError<'media-source-unsupported'> & { readonly message: string });

export interface PlayerSession {
  readonly id: string;
  readonly runtimeVersion: RuntimeVersion;
  readonly video: HTMLVideoElement;
  readonly hls: PinnedHls;
  readonly vfs: VirtualFS;
  readonly playlistUrl: string;
  readonly loaderClass: VirtualLoaderClass;
  readonly collector: TelemetryCollector;
  /** Telemetry identity of this session (`runtimeVersion` + `playerId`). */
  readonly context: PlayerContext;
  readonly config: PlayerSessionConfig;
  readonly state: SessionState;
  /** Attaches the element and loads the playlist, then plays once parsed. Never seeks. */
  start(): Result<true, PlayerStartError>;
  /** Destroys `hls`, detaches telemetry, clears this player's records, removes the element. */
  destroy(): void;
}

/** Elements owned by a live session, so two sessions can never share one (Requirement 20.3). */
const ownedElements = new WeakSet<HTMLVideoElement>();
/** `playerId`s in use per collector, so two live sessions never share one telemetry key. */
const liveIds = new WeakMap<TelemetryCollector, Set<string>>();

/**
 * Builds a fresh `Hls`, a fresh `<video>`, and a fresh Virtual_Loader class, and hooks telemetry
 * under this session's own `playerId`. Re-verifies `Hls.version` (Requirement 20.2).
 */
export function createPlayerSession(options: PlayerSessionOptions): Result<PlayerSession, PlayerSessionError> {
  const { runtime, vfs, playlistUrl, playerId, collector } = options;

  const actual = String(runtime.Hls.version);
  if (actual !== runtime.version) {
    return {
      ok: false,
      error: {
        kind: 'runtime-version-mismatch',
        expected: runtime.version,
        actual,
        message: `Runtime version mismatch: expected hls.js ${runtime.version} but the loaded build reports ${actual}.`,
      },
    };
  }

  let ids = liveIds.get(collector);
  if (ids?.has(playerId)) return { ok: false, error: { kind: 'player-id-in-use', playerId } };
  if (options.videoElement !== undefined && ownedElements.has(options.videoElement)) {
    return { ok: false, error: { kind: 'video-element-in-use', playerId } };
  }

  const video = options.videoElement ?? document.createElement('video');
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.controls = options.controls ?? false;
  video.autoplay = false;
  video.dataset['playerId'] = playerId;

  const loaderClass = createVirtualLoaderClass(vfs, options.loaderHooks ?? {});
  const hls = runtime.createHls({
    ...options.hlsConfig,
    loader: loaderClass,
    fLoader: undefined,
    pLoader: undefined,
  });

  const context: PlayerContext = { runtimeVersion: runtime.version, playerId };
  try {
    collector.attachMedia(video, context);
    collector.attachHls(hls, runtime.Events as unknown as Record<string, unknown>, context);
  } catch (cause) {
    collector.detach(playerId);
    hls.destroy();
    return {
      ok: false,
      error: {
        kind: 'player-attach-failed',
        playerId,
        message: cause instanceof Error ? cause.message : String(cause),
      },
    };
  }

  if (ids === undefined) {
    ids = new Set();
    liveIds.set(collector, ids);
  }
  ids.add(playerId);
  ownedElements.add(video);

  let state: SessionState = 'created';
  const { runtime: _runtime, videoElement: _videoElement, ...config } = options;

  // Closes over this session's own `video`, `hls`, and `context` only.
  const onManifestParsed = (): void => {
    if (state !== 'started') return;
    collector.recordStimulus(context, 'play', playerId);
    const playing = video.play();
    if (playing !== undefined && typeof playing.catch === 'function') {
      playing.catch((cause: unknown) => {
        const name = cause instanceof Error ? cause.name : 'unknown';
        collector.recordStimulus(context, `play-rejected:${name}`, playerId);
      });
    }
  };

  const session: PlayerSession = {
    id: playerId,
    runtimeVersion: runtime.version,
    video,
    hls,
    vfs,
    playlistUrl,
    loaderClass,
    collector,
    context,
    config,
    get state(): SessionState {
      return state;
    },
    start(): Result<true, PlayerStartError> {
      if (state !== 'created') return { ok: false, error: { kind: 'player-not-startable', state } };
      if (!runtime.Hls.isSupported()) {
        return {
          ok: false,
          error: { kind: 'media-source-unsupported', message: 'This browser has no Media Source Extensions support.' },
        };
      }
      state = 'started';
      hls.on(runtime.Events.MANIFEST_PARSED, onManifestParsed);
      hls.attachMedia(video);
      hls.loadSource(playlistUrl);
      return { ok: true, value: true };
    },
    destroy(): void {
      if (state === 'destroyed') return;
      state = 'destroyed';
      try {
        hls.destroy();
      } catch {
        // Teardown must always finish: telemetry is detached and cleared below regardless.
      }
      collector.detach(playerId);
      collector.clear(playerId);
      try {
        video.pause();
      } catch {
        // Some environments (no media stack) cannot pause; the element is removed next anyway.
      }
      video.remove();
      ownedElements.delete(video);
      liveIds.get(collector)?.delete(playerId);
    },
  };
  return { ok: true, value: session };
}

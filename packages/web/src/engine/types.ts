/**
 * Types of the comparison engine (task 16.3).
 */
import type {
  PlayerSession,
  PlayerSessionError,
  PlayerSessionOptions,
  PinnedRuntime,
  Result,
  RuntimeResult,
  RuntimeVersion,
} from '../player';
import type { TelemetryCollector } from '../telemetry';
import type { PlaybackState, WorkbenchState } from '../ui/store';
import type { VirtualFS } from '../virtual-fs';
import type { RightVariant, RunSummary } from './evidence';

export type SideId = 'left' | 'right';

/**
 * `idle`           no session.
 * `loading-runtime` waiting for the pinned `hls.js` chunk.
 * `starting`       session started, no `playing` media event yet.
 * `playing`        the media element reported `playing`.
 * `needs-tap`      the browser rejected `play()`; the user must press the tap button.
 * `ended`          the media element reported `ended`.
 * `error`          fatal error or the side could not start.
 */
export type SidePhase = 'idle' | 'loading-runtime' | 'starting' | 'playing' | 'needs-tap' | 'ended' | 'error';

/** Which stream a side plays, for captions and labels. */
export type StreamKind = 'sample' | 'dropped-folder' | 'ghost-broken' | 'ghost-patched';

export interface SideView {
  readonly playerId: SideId;
  readonly phase: SidePhase;
  readonly message: string | null;
  /** Runtime of the live session, or `null` without one. */
  readonly runtimeVersion: RuntimeVersion | null;
  /** Sessions created for this side so far. A patch replay of the right side raises only its count. */
  readonly runCount: number;
  readonly stream: StreamKind | null;
}

/**
 * `idle`                 nothing running.
 * `waiting-for-streams`  Play was pressed before the bundled streams finished staging.
 * `loading-runtime`      loading the selected pinned runtime.
 * `running`              both sessions started.
 * `finished`             both sides ended or failed.
 * `error`                the comparison could not start.
 */
export type EnginePhase = 'idle' | 'waiting-for-streams' | 'loading-runtime' | 'running' | 'finished' | 'error';

export type EngineErrorKind =
  | 'inputs-unavailable'
  | 'runtime-load-failed'
  | 'runtime-version-mismatch'
  | 'media-source-unsupported'
  | 'video-slot-missing'
  | 'session-create-failed'
  | 'session-start-failed';

export interface EngineError {
  readonly kind: EngineErrorKind;
  /** Ready to show. Never contains file names or URIs. */
  readonly message: string;
}

export interface EngineView {
  readonly phase: EnginePhase;
  readonly message: string | null;
  readonly error: EngineError | null;
  /** Runtime being loaded (`loading-runtime`) or running. */
  readonly runtimeVersion: RuntimeVersion | null;
  readonly left: SideView;
  readonly right: SideView;
  /** Which right output is selected, from the patch toggle. */
  readonly rightVariant: RightVariant;
  /** The last finished or replaced right-player run of each variant (player layer only). */
  readonly savedRuns: { readonly broken: RunSummary | null; readonly patched: RunSummary | null };
}

/** One playable stream: its virtual file map and the entry playlist key inside it. */
export interface StreamInput {
  readonly vfs: VirtualFS;
  readonly playlistUrl: string;
}

export interface EngineInputs {
  /** `loading` until the bundled startup data is ready. `error` when it could not be built. */
  readonly status: 'loading' | 'ready' | 'error';
  /** Left stream: the built-in sample or a dropped folder (`senderLocalOnly`). */
  readonly left: (StreamInput & { readonly kind: 'builtin-sample' | 'dropped-folder'; readonly ready: boolean }) | null;
  /** Right streams from the initial state: the broken F1 ghost and the patched F1 ghost. */
  readonly ghost: StreamInput | null;
  readonly patched: StreamInput | null;
  /** The two `<video>` elements of the chambers. */
  readonly videos: { readonly left: HTMLVideoElement | null; readonly right: HTMLVideoElement | null };
}

/** The slice of the Workbench store the engine reads and writes. */
export interface EngineStore {
  getState(): Pick<WorkbenchState, 'runtime' | 'playbackState' | 'playRequestId' | 'patchApplied'>;
  subscribe(listener: () => void): () => void;
  setPlaybackState(state: PlaybackState): void;
}

export type CreateSession = (options: PlayerSessionOptions) => Result<PlayerSession, PlayerSessionError>;
export type LoadRuntime = (version: RuntimeVersion) => Promise<RuntimeResult>;

export interface EngineDeps {
  readonly store: EngineStore;
  readonly collector: TelemetryCollector;
  readonly getInputs: () => EngineInputs;
  /** Injectable for tests. Defaults to the lazy pinned `loadRuntime`. */
  readonly loadRuntime?: LoadRuntime;
  /** Injectable for tests. Defaults to `createPlayerSession`. */
  readonly createSession?: CreateSession;
}

export interface Engine {
  getView(): EngineView;
  subscribe(listener: () => void): () => void;
  /** Starts reacting to the store. Idempotent. */
  connect(): void;
  /** Stops reacting, destroys both sessions, detaches telemetry. Reversible with `connect()`. */
  disconnect(): void;
  /** Destroys both sessions and returns to idle. */
  reset(): void;
  /** Call when `getInputs()` would now return something different. Resumes a waiting Play. */
  inputsChanged(): void;
  /** User gesture after a rejected `play()`. Calls `video.play()` on that side only. Never seeks. */
  tapToStart(side: SideId): void;
}

export type { PinnedRuntime };

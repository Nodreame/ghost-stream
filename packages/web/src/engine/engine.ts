/**
 * Instant_Comparison engine (task 16.3; Requirements 18.9, 18.11, 18.12, 20.3, 20.4, 8.5, 8.6, 21.4).
 *
 * One Play press plays the left source (the built-in CONFIDENTIAL sample or a dropped folder) and
 * the right Ghost Donor F1 output as two independent player sessions: separate `Hls` instances,
 * separate `<video>` elements, separate Virtual_Loaders over separate virtual file maps.
 *
 * Blind replay and honest telemetry (Architecture Invariant 2):
 *  - No playhead is ever moved. This module never writes `currentTime`, never calls `requestSeek`,
 *    and starts each session with `session.start()` only.
 *  - Every handler registered per side closes over THAT side's session, element, and player id. No
 *    handler reads the other side. The only state shared by the two sides is the Telemetry_Collector,
 *    keyed by `playerId`, and the run-level status derived from both sides' phases.
 *  - Nothing here decides "reproduced". `evidence.ts` does that through the gating helper, from
 *    collector records.
 *
 * Network (Invariant 4): no `fetch`, no XHR. Streams are read from in-memory virtual file maps.
 *
 * Privacy (Invariant 1): the left source, which may be a dropped customer folder, is handed to the
 * player session only. It is never passed to a Core graft or donor loader.
 */
import { loadRuntime as loadPinnedRuntime } from '../player/runtimes';
import { createPlayerSession } from '../player/session';
import type { PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import { RIGHT_PLAYER_ID, LEFT_PLAYER_ID } from '../telemetry/react';
import type { PlaybackState } from '../ui/store';
import { summarizeRun } from './evidence';
import type { RightVariant, RunSummary } from './evidence';
import type {
  Engine,
  EngineDeps,
  EngineError,
  EngineErrorKind,
  EngineInputs,
  EnginePhase,
  EngineView,
  SideId,
  SidePhase,
  SideView,
  StreamInput,
  StreamKind,
} from './types';

export const MSE_UNSUPPORTED_MESSAGE =
  'This browser lacks Media Source Extensions: structural lanes remain valid, no playback evidence recorded';
export const STREAMS_STAGING_MESSAGE = 'Streams are still staging in memory. Playback starts as soon as they are ready.';
export const INPUTS_UNAVAILABLE_MESSAGE = 'The bundled streams could not be prepared, so nothing can be played.';

const PLAYER_ID: Readonly<Record<SideId, string>> = { left: LEFT_PLAYER_ID, right: RIGHT_PLAYER_ID };
const SIDES: readonly SideId[] = ['left', 'right'];

const idleSide = (playerId: SideId, runCount = 0): SideView => ({
  playerId,
  phase: 'idle',
  message: null,
  runtimeVersion: null,
  runCount,
  stream: null,
});

export const IDLE_ENGINE_VIEW: EngineView = {
  phase: 'idle',
  message: null,
  error: null,
  runtimeVersion: null,
  left: idleSide('left'),
  right: idleSide('right'),
  rightVariant: 'broken',
  savedRuns: { broken: null, patched: null },
};

/** One live side: its session plus what is needed to detach it cleanly. */
interface ActiveSide {
  readonly session: PlayerSession;
  readonly variant: RightVariant | null;
  /** Where the element sat before the session removed it, so it can be put back. */
  readonly home: { readonly parent: Node | null; readonly next: Node | null };
  /** Removes this side's own listeners. */
  readonly removeListeners: () => void;
}

export function createEngine(deps: EngineDeps): Engine {
  const { store, collector, getInputs } = deps;
  const loadRuntime = deps.loadRuntime ?? loadPinnedRuntime;
  const createSession = deps.createSession ?? createPlayerSession;

  let view: EngineView = IDLE_ENGINE_VIEW;
  const listeners = new Set<() => void>();
  const active: Record<SideId, ActiveSide | null> = { left: null, right: null };
  let runtime: PinnedRuntime | null = null;
  let connected = false;
  let unsubscribeStore: (() => void) | null = null;
  /** Bumped by every full Play, reset, and disconnect, so a stale async step can tell it was replaced. */
  let epoch = 0;
  let pendingPlay = false;
  let lastRequestId = 0;
  let lastRuntime: RuntimeVersion = store.getState().runtime;
  let lastPatch = store.getState().patchApplied;

  // ---------------------------------------------------------------------------------------------
  // View

  const set = (patch: Partial<EngineView>): void => {
    view = { ...view, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const setSide = (side: SideId, patch: Partial<SideView>): void => {
    set({ [side]: { ...view[side], ...patch } } as Partial<EngineView>);
  };
  const setStore = (state: PlaybackState): void => {
    if (store.getState().playbackState !== state) store.setPlaybackState(state);
  };
  const variantFromStore = (): RightVariant => (store.getState().patchApplied ? 'patched' : 'broken');

  // ---------------------------------------------------------------------------------------------
  // Session teardown

  /**
   * Destroys one side. The handlers are removed first, then the session is destroyed (`Hls`
   * destroyed, telemetry detached, this player's records cleared), then the collector is told again
   * so the result does not depend on the session implementation. Only THIS side's player id is
   * touched. The `<video>` element is put back where React rendered it, because a destroyed session
   * removes its element from the document.
   */
  const destroySide = (side: SideId, options: { readonly keepSummary: boolean }): void => {
    const current = active[side];
    if (current === null) return;
    active[side] = null;
    const playerId = PLAYER_ID[side];
    if (side === 'right' && options.keepSummary && current.variant !== null) {
      const summary = summarizeRun(collector.recordsFor(playerId), {
        playerId,
        variant: current.variant,
        runtimeVersion: current.session.runtimeVersion,
      });
      if (summary.samplesWithData > 0) {
        set({ savedRuns: { ...view.savedRuns, [current.variant]: summary } });
      }
    }
    current.removeListeners();
    const { video } = current.session;
    try {
      current.session.destroy();
    } catch {
      // Teardown must always finish.
    }
    collector.detach(playerId);
    collector.clear(playerId);
    const { parent, next } = current.home;
    if (!video.isConnected && parent !== null && parent.isConnected) {
      parent.insertBefore(video, next !== null && next.parentNode === parent ? next : null);
    }
  };

  const teardownAll = (keepSummary = false): void => {
    for (const side of SIDES) destroySide(side, { keepSummary });
  };

  // ---------------------------------------------------------------------------------------------
  // Run status

  /** Derives the run-level state from the two sides. Reads both phases, never a player. */
  const refreshOverall = (): void => {
    if (active.left === null && active.right === null) return;
    const phases: SidePhase[] = [view.left.phase, view.right.phase];
    const done = (p: SidePhase): boolean => p === 'ended' || p === 'error';
    let phase: EnginePhase = 'running';
    let state: PlaybackState = 'playing';
    if (phases.every(done)) {
      if (phases.every((p) => p === 'error')) {
        phase = 'error';
        state = 'error';
      } else {
        phase = 'finished';
        state = 'finished';
      }
    }
    set({ phase });
    setStore(state);
  };

  const fail = (kind: EngineErrorKind, message: string): void => {
    teardownAll();
    const error: EngineError = { kind, message };
    set({
      phase: 'error',
      error,
      message,
      left: { ...idleSide('left', view.left.runCount), phase: 'error', message },
      right: { ...idleSide('right', view.right.runCount), phase: 'error', message },
    });
    setStore('error');
  };

  // ---------------------------------------------------------------------------------------------
  // Per-side session

  const streamFor = (side: SideId, inputs: EngineInputs, variant: RightVariant): { stream: StreamInput; kind: StreamKind } | null => {
    if (side === 'left') {
      return inputs.left === null ? null : { stream: inputs.left, kind: inputs.left.kind === 'builtin-sample' ? 'sample' : 'dropped-folder' };
    }
    const stream = variant === 'patched' ? inputs.patched : inputs.ghost;
    return stream === null ? null : { stream, kind: variant === 'patched' ? 'ghost-patched' : 'ghost-broken' };
  };

  /**
   * Creates and wires one side. Every closure below captures only this side's `session`, `video`,
   * and `side`, and every callback first checks that this session is still the live one.
   */
  const openSide = (
    side: SideId,
    pinned: PinnedRuntime,
    inputs: EngineInputs,
    variant: RightVariant,
  ): { ok: true } | { ok: false; error: EngineError } => {
    const video = inputs.videos[side];
    const chosen = streamFor(side, inputs, variant);
    if (video === null || chosen === null) {
      return { ok: false, error: { kind: 'video-slot-missing', message: 'The video element for this side is not on screen.' } };
    }
    const created = createSession({
      runtime: pinned,
      vfs: chosen.stream.vfs,
      playlistUrl: chosen.stream.playlistUrl,
      playerId: PLAYER_ID[side],
      collector,
      videoElement: video,
      controls: true,
    });
    if (!created.ok) {
      return { ok: false, error: { kind: 'session-create-failed', message: `Could not create the ${side} player (${created.error.kind}).` } };
    }
    const session = created.value;
    const home = { parent: video.parentNode, next: video.nextSibling };
    const isLive = (): boolean => active[side]?.session === session;

    const onPlaying = (): void => {
      if (isLive() && view[side].phase !== 'ended') setSide(side, { phase: 'playing', message: null });
    };
    const onEnded = (): void => {
      if (!isLive()) return;
      setSide(side, { phase: 'ended', message: null });
      refreshOverall();
    };
    const onFatal = (_event: unknown, data: unknown): void => {
      if (!isLive()) return;
      const record = data as { fatal?: boolean; details?: unknown } | null;
      if (record?.fatal !== true) return;
      const details = typeof record.details === 'string' ? record.details : 'unknown';
      setSide(side, { phase: 'error', message: `Playback error: ${details}` });
      refreshOverall();
    };
    // The session records a rejected `play()` as a stimulus of THIS player. Only this side's own
    // records are looked at. Only an autoplay block (`NotAllowedError`) asks for a tap: an
    // `AbortError` is what a pending `play()` reports when its session is destroyed during a
    // replay, so it must not flag the fresh session.
    const unsubscribeCollector = collector.subscribe((event) => {
      if (event.type !== 'record' || event.record.playerId !== PLAYER_ID[side]) return;
      if (event.record.kind === 'stimulus' && event.record.action === 'play-rejected:NotAllowedError' && isLive()) {
        setSide(side, { phase: 'needs-tap', message: 'The browser blocked autoplay. Press "Tap to start".' });
      }
    });
    video.addEventListener('playing', onPlaying);
    video.addEventListener('ended', onEnded);
    const errorEvent = pinned.Events.ERROR;
    session.hls.on(errorEvent, onFatal);

    active[side] = {
      session,
      variant: side === 'right' ? variant : null,
      home,
      removeListeners: () => {
        unsubscribeCollector();
        video.removeEventListener('playing', onPlaying);
        video.removeEventListener('ended', onEnded);
        try {
          session.hls.off(errorEvent, onFatal);
        } catch {
          // The session may already have destroyed its `Hls`.
        }
      },
    };
    setSide(side, {
      phase: 'starting',
      message: null,
      runtimeVersion: pinned.version,
      runCount: view[side].runCount + 1,
      stream: chosen.kind,
    });
    return { ok: true };
  };

  /** Starts one opened side. Returns a failure the caller turns into an engine error. */
  const startSide = (side: SideId): EngineError | null => {
    const current = active[side];
    if (current === null) return { kind: 'session-start-failed', message: `The ${side} player is not available.` };
    const started = current.session.start();
    if (started.ok) return null;
    if (started.error.kind === 'media-source-unsupported') {
      return { kind: 'media-source-unsupported', message: MSE_UNSUPPORTED_MESSAGE };
    }
    return { kind: 'session-start-failed', message: `Could not start the ${side} player (${started.error.kind}).` };
  };

  const ensureRuntime = async (version: RuntimeVersion): Promise<PinnedRuntime | EngineError> => {
    if (runtime !== null && runtime.version === version) return runtime;
    const loaded = await loadRuntime(version);
    if (!loaded.ok) {
      return {
        kind: loaded.error.kind === 'runtime-version-mismatch' ? 'runtime-version-mismatch' : 'runtime-load-failed',
        message: loaded.error.message,
      };
    }
    runtime = loaded.value;
    return runtime;
  };

  // ---------------------------------------------------------------------------------------------
  // Full comparison

  const startPlay = async (): Promise<void> => {
    const mine = ++epoch;
    pendingPlay = false;
    // Destroy before create. Keep the previous right run for the before/after readout.
    teardownAll(true);
    set({ error: null, message: null, rightVariant: variantFromStore() });

    const inputs = getInputs();
    if (inputs.status === 'error') return fail('inputs-unavailable', INPUTS_UNAVAILABLE_MESSAGE);
    if (inputs.status === 'loading' || inputs.left === null || !inputs.left.ready || inputs.ghost === null || inputs.patched === null) {
      pendingPlay = true;
      set({ phase: 'waiting-for-streams', message: STREAMS_STAGING_MESSAGE });
      return;
    }

    const version = store.getState().runtime;
    set({
      phase: 'loading-runtime',
      message: `Loading hls.js ${version}`,
      runtimeVersion: version,
      left: { ...idleSide('left', view.left.runCount), phase: 'loading-runtime' },
      right: { ...idleSide('right', view.right.runCount), phase: 'loading-runtime' },
    });
    const pinned = await ensureRuntime(version);
    if (mine !== epoch || !connected) return;
    if ('kind' in pinned) return fail(pinned.kind, pinned.message);

    // Honest unsupported path: no session is created, so nothing is recorded.
    if (!pinned.Hls.isSupported()) return fail('media-source-unsupported', MSE_UNSUPPORTED_MESSAGE);

    // The patch toggle is read now, so a toggle during runtime loading is honored.
    const variant = variantFromStore();
    set({ rightVariant: variant });
    const freshInputs = getInputs();
    for (const side of SIDES) {
      const opened = openSide(side, pinned, freshInputs, variant);
      if (!opened.ok) return fail(opened.error.kind, opened.error.message);
    }
    for (const side of SIDES) {
      const failure = startSide(side);
      if (failure !== null) return fail(failure.kind, failure.message);
    }
    set({ phase: 'running', message: null, runtimeVersion: pinned.version });
    setStore('playing');
  };

  // ---------------------------------------------------------------------------------------------
  // Patch toggle: replay ONLY the right player

  const replayRight = (): void => {
    const pinned = runtime;
    const current = active.right;
    if (current === null || pinned === null) return;
    const variant = variantFromStore();
    set({ rightVariant: variant });
    // Fresh session for the right side only. The left session, element, and records stay as they are.
    destroySide('right', { keepSummary: true });
    const opened = openSide('right', pinned, getInputs(), variant);
    if (!opened.ok) {
      setSide('right', { phase: 'error', message: opened.error.message });
      refreshOverall();
      return;
    }
    const failure = startSide('right');
    if (failure !== null) {
      destroySide('right', { keepSummary: false });
      setSide('right', { phase: 'error', message: failure.message });
      refreshOverall();
      return;
    }
    // The right side runs again, so the comparison is playing again even if the left side ended.
    set({ phase: 'running', message: null });
    setStore('playing');
  };

  // ---------------------------------------------------------------------------------------------
  // Store reactions

  const reset = (): void => {
    epoch++;
    pendingPlay = false;
    teardownAll();
    runtime = null;
    view = {
      ...IDLE_ENGINE_VIEW,
      rightVariant: variantFromStore(),
      left: idleSide('left', view.left.runCount),
      right: idleSide('right', view.right.runCount),
    };
    for (const listener of [...listeners]) listener();
  };

  const onRuntimeChanged = (): void => {
    const state = store.getState().playbackState;
    const hasWork = active.left !== null || active.right !== null || pendingPlay || state !== 'idle';
    if (!hasWork) return;
    // Destroy both sessions (clearing their telemetry), forget the previous runtime, return to idle.
    // No new session is created and no playhead is synchronized.
    reset();
    setStore('idle');
  };

  const onStore = (): void => {
    const state = store.getState();
    if (state.playRequestId !== lastRequestId) {
      lastRequestId = state.playRequestId;
      if (state.playbackState === 'requested') void startPlay();
    }
    if (state.runtime !== lastRuntime) {
      lastRuntime = state.runtime;
      onRuntimeChanged();
    }
    if (state.patchApplied !== lastPatch) {
      lastPatch = state.patchApplied;
      if (active.right !== null) replayRight();
      else set({ rightVariant: variantFromStore() });
    }
  };

  return {
    getView: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connect() {
      if (connected) return;
      connected = true;
      const state = store.getState();
      lastRequestId = state.playRequestId;
      lastRuntime = state.runtime;
      lastPatch = state.patchApplied;
      set({ rightVariant: variantFromStore() });
      unsubscribeStore = store.subscribe(onStore);
      if (state.playbackState === 'requested') void startPlay();
    },
    disconnect() {
      if (!connected) return;
      connected = false;
      unsubscribeStore?.();
      unsubscribeStore = null;
      const hadSessions = active.left !== null || active.right !== null || pendingPlay;
      reset();
      if (hadSessions) setStore('idle');
    },
    reset() {
      const hadSessions = active.left !== null || active.right !== null || pendingPlay;
      reset();
      if (hadSessions) setStore('idle');
    },
    inputsChanged() {
      if (connected && pendingPlay && store.getState().playbackState === 'requested') void startPlay();
    },
    tapToStart(side) {
      const current = active[side];
      if (current === null) return;
      // A user gesture asks the browser to play. It does not move the playhead.
      const playing = current.session.video.play();
      if (playing !== undefined && typeof playing.catch === 'function') {
        playing.catch(() => {
          if (active[side] === current) setSide(side, { phase: 'needs-tap', message: 'The browser still blocked playback.' });
        });
      }
    },
  };
}

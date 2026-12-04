/**
 * Experiment runner (task 16.6; Requirements 9.2, 11.7, 20.3; Architecture Invariant 2).
 *
 * Opens independent player trials for the F2, F4 and F5 views. One trial is one `PlayerSession`:
 * its own `Hls`, its own `<video>`, its own Virtual_Loader over its own virtual file map, and its
 * own telemetry key (`playerId`).
 *
 * Independence rules:
 *  - Every handler registered here closes over ONE trial's session. No handler reads another trial.
 *  - The runner never writes `currentTime` and never calls `requestSeek`. A view that wants a
 *    stimulus (F4) calls `requestSeek` itself, once per trial, from its own trial's event.
 *  - The only state shared between trials is the Telemetry_Collector (keyed by `playerId`), the
 *    loaded runtime classes, and this runner's own bookkeeping (which never feeds back into a player).
 *
 * Loader counters: the Virtual_Loader hooks count requests per path for DISPLAY only. They are
 * `player`-layer context next to the evidence, never the evidence itself: a "reproduced" label comes
 * from telemetry records and the gating helper, not from these counters.
 *
 * Dependency injection (same seam as the comparison engine): `loadRuntime` and `createSession` are
 * injectable, so tests run without Media Source Extensions.
 *
 * Network (Invariant 4): no `fetch`, no XHR. Every stream is read from an in-memory virtual file map.
 */
import { loadRuntime as loadPinnedRuntime } from '../../player/runtimes';
import { createPlayerSession } from '../../player/session';
import type { PinnedRuntime, PlayerSession, PlayerSessionOptions, Result, RuntimeResult, RuntimeVersion } from '../../player';
import type { PlayerSessionError } from '../../player';
import type { TelemetryCollector } from '../../telemetry';
import type { VirtualFS } from '../../virtual-fs';
import type { VirtualLoaderHooks } from '../../virtual-fs';
import { MSE_UNSUPPORTED_MESSAGE } from '../../engine/engine';

export type CreateTrialSession = (options: PlayerSessionOptions) => Result<PlayerSession, PlayerSessionError>;
export type LoadTrialRuntime = (version: RuntimeVersion) => Promise<RuntimeResult>;

/** The injectable parts of the runner. Everything is optional, so production passes `{}`. */
export interface ExperimentRunnerOptions {
  /** Injectable for tests. Defaults to the lazy pinned `loadRuntime`. */
  readonly loadRuntime?: LoadTrialRuntime;
  /** Injectable for tests. Defaults to `createPlayerSession`. */
  readonly createSession?: CreateTrialSession;
  /**
   * Longest time a trial may run before it is marked `timed-out`, in milliseconds. A stream that
   * stalls at a hole never fires `ended`, so a run needs an honest end. Default 25 000.
   */
  readonly maxRunMs?: number;
}

export interface ExperimentRunnerDeps extends ExperimentRunnerOptions {
  readonly collector: TelemetryCollector;
}

export const DEFAULT_MAX_RUN_MS = 25_000;

/**
 * `running`    session started; `ended` has not fired yet.
 * `ended`      the media element reported `ended`: playback ran to the end of the stream.
 * `error`      a fatal `hls.js` error.
 * `timed-out`  `maxRunMs` elapsed before `ended`. Playback may be stalled or still running.
 */
export type TrialPhase = 'running' | 'ended' | 'error' | 'timed-out';

export const isTerminalPhase = (phase: TrialPhase): boolean => phase !== 'running';

/** What a view reads about one trial. A plain value, replaced on every change. */
export interface TrialView {
  readonly playerId: string;
  readonly runtimeVersion: RuntimeVersion;
  readonly phase: TrialPhase;
  readonly message: string | null;
  /** Loader requests per normalized path. View-local display value, not evidence. */
  readonly requests: Readonly<Record<string, number>>;
  /** Diagnostics the Virtual_Loader hook reported for local failures. Display only. */
  readonly localFailures: readonly string[];
}

export interface RunnerSnapshot {
  readonly trials: readonly TrialView[];
}

export type RunnerErrorKind =
  | 'runtime-load-failed'
  | 'runtime-version-mismatch'
  | 'media-source-unsupported'
  | 'session-create-failed'
  | 'session-start-failed'
  /** The run was replaced or destroyed while the trial was opening. Not a failure to show. */
  | 'cancelled';

export interface RunnerError {
  readonly kind: RunnerErrorKind;
  /** Ready to show. Never contains file names or URIs. */
  readonly message: string;
}

/** The two `hls.js` events a view may hook on its own trial. */
export type TrialHlsEvent = 'MANIFEST_PARSED' | 'FRAG_PARSED';

export interface TrialSpec {
  /** Telemetry key, taken from the experiment catalog. */
  readonly playerId: string;
  readonly runtime: RuntimeVersion;
  /** This trial's own virtual file map. Never share one between trials. */
  readonly vfs: VirtualFS;
  readonly playlistUrl: string;
  /** Where this trial's `<video>` is shown. The element must be in the document for frames to be presented. */
  readonly host: HTMLElement | null;
  /** Accessible name of the `<video>`. */
  readonly label: string;
  /**
   * Called once, with this trial only, after the trial exists and BEFORE `session.start()`. A view
   * registers its `trial.onHls(...)` handlers here, so an event that fires right after start (the
   * Virtual_Loader answers from a microtask) is never missed.
   */
  readonly prepare?: (trial: Trial) => void;
}

export interface Trial {
  readonly playerId: string;
  readonly session: PlayerSession;
  getView(): TrialView;
  /** Hooks one `hls.js` event of THIS trial's `Hls` instance. Removed when the trial is destroyed. */
  onHls(event: TrialHlsEvent, handler: (data: unknown) => void): void;
}

export interface Runner {
  subscribe(listener: () => void): () => void;
  getSnapshot(): RunnerSnapshot;
  trial(playerId: string): Trial | null;
  open(spec: TrialSpec): Promise<Result<Trial, RunnerError>>;
  /** Destroys one trial and clears only its telemetry. */
  destroy(playerId: string): void;
  /** Destroys every trial and cancels trials that are still opening. Reusable afterwards. */
  destroyAll(): void;
}

const EMPTY_SNAPSHOT: RunnerSnapshot = { trials: [] };

interface TrialImpl extends Trial {
  view: TrialView;
  readonly dispose: () => void;
}

export function createExperimentRunner(deps: ExperimentRunnerDeps): Runner {
  const { collector } = deps;
  const loadRuntime = deps.loadRuntime ?? loadPinnedRuntime;
  const createSession = deps.createSession ?? createPlayerSession;
  const maxRunMs = deps.maxRunMs ?? DEFAULT_MAX_RUN_MS;

  const runtimes = new Map<RuntimeVersion, Promise<RuntimeResult>>();
  const trials = new Map<string, TrialImpl>();
  /** Latest open request per player id. A newer request or a destroy supersedes an older one. */
  const pending = new Map<string, number>();
  const listeners = new Set<() => void>();
  let generation = 0;
  let openToken = 0;
  let snapshot: RunnerSnapshot = EMPTY_SNAPSHOT;

  const publish = (): void => {
    snapshot = { trials: [...trials.values()].map((t) => t.view) };
    for (const listener of [...listeners]) listener();
  };

  const runtimeFor = (version: RuntimeVersion): Promise<RuntimeResult> => {
    let loading = runtimes.get(version);
    if (loading === undefined) {
      loading = loadRuntime(version);
      runtimes.set(version, loading);
      // A failed load is not cached, so a later Run can retry it.
      void loading.then(
        (result) => {
          if (!result.ok && runtimes.get(version) === loading) runtimes.delete(version);
        },
        () => {
          if (runtimes.get(version) === loading) runtimes.delete(version);
        },
      );
    }
    return loading;
  };

  const cancelled = (): { ok: false; error: RunnerError } => ({
    ok: false,
    error: { kind: 'cancelled', message: 'The run was replaced before it started.' },
  });

  const destroyTrial = (playerId: string): void => {
    const trial = trials.get(playerId);
    if (trial === undefined) return;
    trials.delete(playerId);
    trial.dispose();
  };

  const open = async (spec: TrialSpec): Promise<Result<Trial, RunnerError>> => {
    const myGeneration = generation;
    const token = ++openToken;
    pending.set(spec.playerId, token);
    const stale = (): boolean => myGeneration !== generation || pending.get(spec.playerId) !== token;

    const loaded = await runtimeFor(spec.runtime);
    if (stale()) return cancelled();
    if (!loaded.ok) {
      return {
        ok: false,
        error: {
          kind: loaded.error.kind === 'runtime-version-mismatch' ? 'runtime-version-mismatch' : 'runtime-load-failed',
          message: loaded.error.message,
        },
      };
    }
    const pinned: PinnedRuntime = loaded.value;

    // Honest unsupported path: no session is created, so nothing is recorded.
    if (!pinned.Hls.isSupported()) {
      pending.delete(spec.playerId);
      return { ok: false, error: { kind: 'media-source-unsupported', message: MSE_UNSUPPORTED_MESSAGE } };
    }

    // A trial of the same player id is replaced, never shared.
    destroyTrial(spec.playerId);

    const requests: Record<string, number> = {};
    const localFailures: string[] = [];
    let trial: TrialImpl | null = null;
    const update = (patch: Partial<TrialView>): void => {
      if (trial === null || trials.get(spec.playerId) !== trial) return;
      trial.view = {
        ...trial.view,
        ...patch,
        requests: { ...requests },
        localFailures: [...localFailures],
      };
      publish();
    };
    // The hooks only count. They never write telemetry, because the session already records the
    // failure once, from the `hls.js` ERROR event.
    const loaderHooks: VirtualLoaderHooks = {
      onRequest(path) {
        requests[path] = (requests[path] ?? 0) + 1;
        update({});
      },
      onMissing(_path, diagnostic) {
        localFailures.push(diagnostic);
        update({});
      },
    };

    const created = createSession({
      runtime: pinned,
      vfs: spec.vfs,
      playlistUrl: spec.playlistUrl,
      playerId: spec.playerId,
      collector,
      loaderHooks,
      controls: false,
    });
    if (!created.ok) {
      pending.delete(spec.playerId);
      return {
        ok: false,
        error: { kind: 'session-create-failed', message: `Could not create the player (${created.error.kind}).` },
      };
    }
    const session = created.value;
    const { video } = session;
    video.setAttribute('aria-label', spec.label);
    video.setAttribute('data-testid', `video-${spec.playerId}`);
    if (spec.host !== null && video.parentNode !== spec.host) spec.host.appendChild(video);

    const registered: Array<{ event: PinnedRuntime['Events'][TrialHlsEvent]; handler: (event: string, data: unknown) => void }> = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let live = true;

    const finish = (phase: TrialPhase, message: string | null): void => {
      if (!live || trial === null || isTerminalPhase(trial.view.phase)) return;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      update({ phase, message });
    };
    // Closes over this trial's own element and `Hls` only.
    const onEnded = (): void => finish('ended', null);
    const onFatal = (_event: unknown, data: unknown): void => {
      const record = data as { fatal?: boolean; details?: unknown } | null;
      if (record?.fatal !== true) return;
      finish('error', `Playback error: ${typeof record.details === 'string' ? record.details : 'unknown'}`);
    };
    video.addEventListener('ended', onEnded);
    session.hls.on(pinned.Events.ERROR, onFatal);

    const impl: TrialImpl = {
      playerId: spec.playerId,
      session,
      view: {
        playerId: spec.playerId,
        runtimeVersion: pinned.version,
        phase: 'running',
        message: null,
        requests: {},
        localFailures: [],
      },
      getView: () => impl.view,
      onHls(event, handler) {
        if (!live) return;
        const name = pinned.Events[event];
        const wrapped = (_name: string, data: unknown): void => {
          if (live) handler(data);
        };
        registered.push({ event: name, handler: wrapped });
        session.hls.on(name, wrapped);
      },
      dispose() {
        if (!live) return;
        live = false;
        if (timer !== null) clearTimeout(timer);
        timer = null;
        video.removeEventListener('ended', onEnded);
        try {
          session.hls.off(pinned.Events.ERROR, onFatal);
          for (const { event, handler } of registered) session.hls.off(event, handler);
        } catch {
          // The session destroys its `Hls` next.
        }
        registered.length = 0;
        try {
          session.destroy();
        } catch {
          // Teardown must always finish.
        }
        collector.detach(spec.playerId);
        collector.clear(spec.playerId);
      },
    };
    trial = impl;
    trials.set(spec.playerId, impl);
    pending.delete(spec.playerId);

    try {
      spec.prepare?.(impl);
    } catch (cause) {
      destroyTrial(spec.playerId);
      publish();
      return {
        ok: false,
        error: {
          kind: 'session-start-failed',
          message: `Could not prepare the player (${cause instanceof Error ? cause.message : String(cause)}).`,
        },
      };
    }
    const started = session.start();
    if (!started.ok) {
      destroyTrial(spec.playerId);
      publish();
      return started.error.kind === 'media-source-unsupported'
        ? { ok: false, error: { kind: 'media-source-unsupported', message: MSE_UNSUPPORTED_MESSAGE } }
        : { ok: false, error: { kind: 'session-start-failed', message: `Could not start the player (${started.error.kind}).` } };
    }
    timer = setTimeout(() => {
      finish('timed-out', `Stopped after ${(maxRunMs / 1000).toFixed(0)} s: playback had not ended.`);
    }, maxRunMs);
    publish();
    return { ok: true, value: impl };
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    trial: (playerId) => trials.get(playerId) ?? null,
    open,
    destroy(playerId) {
      pending.delete(playerId);
      destroyTrial(playerId);
      publish();
    },
    destroyAll() {
      generation++;
      pending.clear();
      for (const playerId of [...trials.keys()]) destroyTrial(playerId);
      publish();
    },
  };
}

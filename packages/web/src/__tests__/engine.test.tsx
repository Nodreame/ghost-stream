/**
 * Instant_Comparison engine tests (task 16.3; Requirements 18.9, 18.11, 18.12, 20.3, 20.4, 8.5, 8.6,
 * 21.4; Architecture Invariants 2 and 4).
 *
 * happy-dom has no Media Source Extensions, so the pinned `hls.js` classes are replaced by a minimal
 * fake `Hls` through the engine's dependency-injection seam (`AppShell engine={{ loadRuntime }}`).
 * Everything else is real: the engine, `createPlayerSession`, the Virtual_Loader class, the shared
 * `TelemetryCollector`, the initial state (real F1 ghost and patched streams), and the React shell.
 * Fault evidence is injected only through the collector's public media-element hooks, the same path
 * a browser would use.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { isTypedError } from '@ghost-stream/core';
import { GHOST_PLAYLIST_URL, PATCHED_PLAYLIST_URL, SAMPLE_PLAYLIST_URL, buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import {
  MSE_UNSUPPORTED_MESSAGE,
  REPRODUCED_OBSERVABLE_LABEL,
  REPRODUCED_PLAYER_LABEL,
  createEngine,
  describeRun,
  f1StatusFor,
  summarizeRun,
} from '../engine';
import type { CreateSession } from '../engine';
import { createPinnedRuntime, createPlayerSession } from '../player';
import type { PinnedHlsClass, PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import { createSourcesStore } from '../sources';
import type { SourcesStore } from '../sources';
import { NOT_OBSERVED_LABEL, TelemetryCollector } from '../telemetry';
import type { PerformanceSource, RvfcMetadata, TelemetryRecord, TelemetryVideo } from '../telemetry';
import { AppShell, createWorkbenchStore } from '../ui';
import type { InitialStateLoader, WorkbenchStore } from '../ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------------------------
// Fakes: a minimal `Hls` class (no MSE in happy-dom) and a media element for evidence injection.

const EVENTS = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError', FRAG_LOADED: 'hlsFragLoaded' };

interface FakeHlsInstance {
  readonly version: string;
  readonly loaded: string[];
  destroyed: boolean;
  emit(event: string, data?: unknown): void;
}

function makeFakeRuntime(version: RuntimeVersion, log: string[], supported = true) {
  const instances: FakeHlsInstance[] = [];
  class FakeHls implements FakeHlsInstance {
    static version = version;
    static Events = EVENTS;
    static ErrorDetails = {};
    static isSupported = (): boolean => supported;
    readonly version = version;
    readonly handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
    readonly loaded: string[] = [];
    destroyed = false;
    constructor(readonly config: Record<string, unknown>) {
      log.push(`create:${version}`);
      instances.push(this);
    }
    on(event: string, handler: (event: string, data: unknown) => void): void {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(handler);
    }
    off(event: string, handler: (event: string, data: unknown) => void): void {
      this.handlers.get(event)?.delete(handler);
    }
    emit(event: string, data: unknown = {}): void {
      for (const handler of [...(this.handlers.get(event) ?? [])]) handler(event, data);
    }
    loadSource(url: string): void {
      this.loaded.push(url);
    }
    attachMedia(): void {}
    destroy(): void {
      log.push(`destroy:${version}`);
      this.destroyed = true;
      this.handlers.clear();
    }
  }
  const made = createPinnedRuntime(version, FakeHls as unknown as PinnedHlsClass);
  if (!made.ok) throw new Error('fake runtime must match its own version');
  return { runtime: made.value as PinnedRuntime, instances };
}

/** A media element the collector can read, driven the way a browser drives it. */
class FakeVideo implements TelemetryVideo {
  ranges: Array<[number, number]> = [];
  private readonly listeners = new Map<string, Set<() => void>>();
  private frame: ((now: number, metadata: RvfcMetadata) => void) | null = null;
  requestVideoFrameCallback = (cb: (now: number, metadata: RvfcMetadata) => void): number => {
    this.frame = cb;
    return 1;
  };
  cancelVideoFrameCallback = (): void => {
    this.frame = null;
  };
  get buffered() {
    const ranges = this.ranges;
    return { length: ranges.length, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1] };
  }
  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l();
  }
  present(mediaTime: number): void {
    this.frame?.(0, { mediaTime, presentationTime: 0 });
  }
}

// ---------------------------------------------------------------------------------------------
// Harness

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

const emptySource: PerformanceSource = { getEntries: () => [] };

interface Harness {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly store: WorkbenchStore;
  readonly collector: TelemetryCollector;
  readonly log: string[];
  readonly runtimes: Record<RuntimeVersion, ReturnType<typeof makeFakeRuntime>>;
  readonly loadRuntime: ReturnType<typeof vi.fn>;
  readonly createSession: ReturnType<typeof vi.fn>;
  /** Every session the engine created, in creation order. */
  readonly sessions: PlayerSession[];
  readonly unmount: () => Promise<void>;
}

const mounted: Harness[] = [];
let unmounted = new WeakSet<Harness>();

async function mount(
  options: {
    supported?: boolean;
    loadInitialState?: InitialStateLoader;
    sourcesStore?: SourcesStore;
    loadRuntime?: (version: RuntimeVersion) => Promise<unknown>;
  } = {},
): Promise<Harness> {
  const log: string[] = [];
  const runtimes = {
    '1.6.13': makeFakeRuntime('1.6.13', log, options.supported ?? true),
    '1.7.4': makeFakeRuntime('1.7.4', log, options.supported ?? true),
  };
  const loadRuntime = vi.fn(
    options.loadRuntime ?? (async (version: RuntimeVersion) => ({ ok: true, value: runtimes[version].runtime })),
  );
  const sessions: PlayerSession[] = [];
  const createSession = vi.fn<CreateSession>((sessionOptions) => {
    const result = createPlayerSession(sessionOptions);
    if (result.ok) sessions.push(result.value);
    return result;
  });
  let t = 0;
  const collector = new TelemetryCollector({ now: () => (t += 1) });
  const store = createWorkbenchStore();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AppShell
        store={store}
        telemetry={collector}
        sourcesStore={options.sourcesStore}
        loadInitialState={options.loadInitialState ?? (async () => state)}
        performanceSource={emptySource}
        origin="http://localhost:3000"
        engine={{ loadRuntime: loadRuntime as never, createSession }}
      />,
    );
  });
  const harness: Harness = {
    container,
    root,
    store,
    collector,
    log,
    runtimes,
    loadRuntime,
    createSession,
    sessions,
    unmount: async () => {
      if (unmounted.has(harness)) return;
      unmounted.add(harness);
      await act(async () => root.unmount());
      container.remove();
    },
  };
  mounted.push(harness);
  await settle();
  return harness;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(ms = 30): Promise<void> {
  await act(async () => {
    await sleep(ms);
  });
}
async function waitFor(check: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(20);
  }
}

const q = <T extends Element = HTMLElement>(c: HTMLElement, id: string): T | null =>
  c.querySelector<T>(`[data-testid="${id}"]`);
function must<T extends Element = HTMLElement>(c: HTMLElement, id: string): T {
  const el = q<T>(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const text = (h: Harness, id: string): string => must(h.container, id).textContent ?? '';
async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}

/** Presses Play and waits until both sessions exist. */
async function play(h: Harness, expectedSessions = 2): Promise<void> {
  await click(must(h.container, 'play-comparison'));
  await waitFor(() => h.sessions.length >= expectedSessions && h.store.getState().playbackState === 'playing', 'playing');
}
async function endBoth(h: Harness): Promise<void> {
  await act(async () => {
    must<HTMLVideoElement>(h.container, 'video-left').dispatchEvent(new Event('ended'));
    must<HTMLVideoElement>(h.container, 'video-right').dispatchEvent(new Event('ended'));
  });
}
const sessionOf = (h: Harness, playerId: string): PlayerSession => {
  const found = [...h.sessions].reverse().find((s) => s.id === playerId && s.state !== 'destroyed');
  if (found === undefined) throw new Error(`no live ${playerId} session`);
  return found;
};
const fakeHlsOf = (session: PlayerSession): FakeHlsInstance => session.hls as unknown as FakeHlsInstance;

/** Replaces the collector's media hook for one player with a fake element that evidence is read from. */
function attachEvidenceVideo(h: Harness, playerId: 'left' | 'right', version: RuntimeVersion = '1.7.4'): FakeVideo {
  const fake = new FakeVideo();
  h.collector.attachMedia(fake, { playerId, runtimeVersion: version });
  return fake;
}
/** A `buffered` sample with the F1 hole `[2.00, 3.25)` (player layer). */
function sampleF1Hole(fake: FakeVideo): void {
  fake.ranges = [
    [0, 2],
    [3.25, 5.25],
  ];
  fake.emit('progress');
}
/** A `buffered` sample with one contiguous range (player layer, no hole). */
function sampleContiguous(fake: FakeVideo): void {
  fake.ranges = [[0, 8.25]];
  fake.emit('progress');
}

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.location.hash = '';
  unmounted = new WeakSet();
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is forbidden in this test')));
  xhrSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', xhrSpy);
});
afterEach(async () => {
  for (const h of mounted.splice(0)) await h.unmount();
  window.location.hash = '';
  vi.unstubAllGlobals();
});

/** Makes `video.currentTime` writes observable. Reads stay `0`. */
function spyCurrentTimeWrites(video: HTMLVideoElement) {
  const setter = vi.fn();
  Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 0, set: setter });
  return setter;
}

// ---------------------------------------------------------------------------------------------

describe('initial view', () => {
  it('shows an enabled Play control with no prerequisite and claims nothing before playback', async () => {
    const h = await mount();
    const button = must<HTMLButtonElement>(h.container, 'play-comparison');
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe('⚡ Play Live Fault Comparison');
    expect(must(h.container, 'engine-status').getAttribute('data-engine-phase')).toBe('idle');
    for (const side of ['left', 'right']) {
      expect(text(h, `f1-status-${side}`)).toBe(`F1: ${NOT_OBSERVED_LABEL}`);
      expect(must(h.container, `f1-status-${side}`).getAttribute('data-reproduced')).toBe('false');
      expect(text(h, `presence-player-${side}`)).toContain('none recorded');
      expect(text(h, `presence-observable-${side}`)).toContain('none recorded');
    }
    expect(h.loadRuntime).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.container.textContent).not.toContain('REPRODUCED');
  });

  it('does not read any disclosure confirmation before playing', async () => {
    const h = await mount();
    // Nothing but the Play press is needed.
    await click(must(h.container, 'play-comparison'));
    await waitFor(() => h.store.getState().playbackState === 'playing', 'playing');
    expect(h.sessions).toHaveLength(2);
  });
});

describe('one activation plays two independent players', () => {
  it('creates exactly two sessions: separate elements, separate vfs maps, separate player ids', async () => {
    const h = await mount();
    const left = must<HTMLVideoElement>(h.container, 'video-left');
    const right = must<HTMLVideoElement>(h.container, 'video-right');
    const leftWrites = spyCurrentTimeWrites(left);
    const rightWrites = spyCurrentTimeWrites(right);
    expect(h.store.getState().playbackState).toBe('idle');
    await click(must(h.container, 'play-comparison'));
    expect(h.store.getState().playRequestId).toBe(1);
    await waitFor(() => h.store.getState().playbackState === 'playing', 'playing');

    expect(h.loadRuntime).toHaveBeenCalledTimes(1);
    expect(h.loadRuntime).toHaveBeenCalledWith('1.7.4');
    expect(h.createSession).toHaveBeenCalledTimes(2);
    const [leftCall, rightCall] = h.createSession.mock.calls.map((c) => c[0]) as Array<Parameters<CreateSession>[0]>;
    expect(leftCall!.playerId).toBe('left');
    expect(rightCall!.playerId).toBe('right');
    expect(leftCall!.videoElement).toBe(left);
    expect(rightCall!.videoElement).toBe(right);
    expect(left).not.toBe(right);
    // Left plays the sample, right plays the broken ghost; the maps are distinct objects.
    expect(leftCall!.vfs).toBe(state.sampleVfs);
    expect(rightCall!.vfs).toBe(state.ghostVfs);
    expect(leftCall!.vfs).not.toBe(rightCall!.vfs);
    expect(leftCall!.playlistUrl).toBe(SAMPLE_PLAYLIST_URL);
    expect(rightCall!.playlistUrl).toBe(GHOST_PLAYLIST_URL);
    expect(rightCall!.playlistUrl).toBe('ghost/index.m3u8');
    // Separate Hls instances and separate Virtual_Loader classes, both started with their own playlist.
    const [a, b] = h.sessions;
    expect(a!.hls).not.toBe(b!.hls);
    expect(a!.loaderClass).not.toBe(b!.loaderClass);
    expect(fakeHlsOf(a!).loaded).toEqual([SAMPLE_PLAYLIST_URL]);
    expect(fakeHlsOf(b!).loaded).toEqual([GHOST_PLAYLIST_URL]);
    expect(h.runtimes['1.7.4'].instances).toHaveLength(2);
    // No playhead write on either element, and no seek stimulus anywhere.
    expect(leftWrites).not.toHaveBeenCalled();
    expect(rightWrites).not.toHaveBeenCalled();
    expect(h.collector.records.some((r) => r.kind === 'stimulus' && r.action === 'seek')).toBe(false);
    // Status line shows runtime and phase; counter stays at zero.
    expect(text(h, 'engine-runtime')).toBe('hls.js 1.7.4');
    expect(must(h.container, 'engine-status').getAttribute('data-engine-phase')).toBe('running');
    expect(text(h, 'cross-origin-count')).toBe('0');
  });

  it('plays a dropped folder on the left without touching the right stream', async () => {
    const sourcesStore = createSourcesStore();
    const h = await mount({ sourcesStore });
    const playlist = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXTINF:2.000,', 's1.m4s', '#EXT-X-ENDLIST', ''].join('\n');
    const enc = new TextEncoder();
    await act(async () => {
      await sourcesStore.loadDroppedFiles([
        { path: 'acme/index.m3u8', bytes: enc.encode(playlist) },
        { path: 'acme/s1.m4s', bytes: new Uint8Array([1, 2, 3]) },
      ]);
    });
    await play(h);
    const dropped = sourcesStore.getState().dropped!;
    const [leftCall, rightCall] = h.createSession.mock.calls.map((c) => c[0]) as Array<Parameters<CreateSession>[0]>;
    expect(leftCall!.vfs).toBe(dropped.vfs);
    expect(leftCall!.playlistUrl).toBe(dropped.playlistUrl);
    expect(rightCall!.vfs).toBe(state.ghostVfs);
    expect(text(h, 'f1-status-left')).toBe('F1: F1 signature not observed');
  });

  it('moves to finished only when both sides ended', async () => {
    const h = await mount();
    await play(h);
    await act(async () => {
      must<HTMLVideoElement>(h.container, 'video-left').dispatchEvent(new Event('ended'));
    });
    expect(h.store.getState().playbackState).toBe('playing');
    expect(must(h.container, 'phase-left').getAttribute('data-phase')).toBe('ended');
    await act(async () => {
      must<HTMLVideoElement>(h.container, 'video-right').dispatchEvent(new Event('ended'));
    });
    expect(h.store.getState().playbackState).toBe('finished');
    expect(text(h, 'playback-status')).toBe('Playback finished.');
  });

  it('shows one side failing without stopping the other', async () => {
    const h = await mount();
    await play(h);
    await act(async () => {
      fakeHlsOf(sessionOf(h, 'right')).emit(EVENTS.ERROR, { fatal: true, details: 'manifestLoadError' });
    });
    expect(must(h.container, 'phase-right').getAttribute('data-phase')).toBe('error');
    expect(text(h, 'side-message-right')).toContain('manifestLoadError');
    expect(must(h.container, 'phase-left').getAttribute('data-phase')).not.toBe('error');
    expect(h.store.getState().playbackState).toBe('playing');
    await act(async () => {
      must<HTMLVideoElement>(h.container, 'video-left').dispatchEvent(new Event('ended'));
    });
    expect(h.store.getState().playbackState).toBe('finished');
  });

  it('ignores non-fatal errors', async () => {
    const h = await mount();
    await play(h);
    await act(async () => {
      fakeHlsOf(sessionOf(h, 'left')).emit(EVENTS.ERROR, { fatal: false, details: 'bufferStalledError' });
    });
    expect(must(h.container, 'phase-left').getAttribute('data-phase')).not.toBe('error');
  });

  it('shows a tap-to-start state when autoplay is rejected, and never fakes playing', async () => {
    const h = await mount();
    const right = must<HTMLVideoElement>(h.container, 'video-right');
    right.play = vi.fn(() => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' })));
    const rightWrites = spyCurrentTimeWrites(right);
    await play(h);
    await act(async () => {
      fakeHlsOf(sessionOf(h, 'right')).emit(EVENTS.MANIFEST_PARSED);
      await sleep(5);
    });
    expect(must(h.container, 'phase-right').getAttribute('data-phase')).toBe('needs-tap');
    const tap = must<HTMLButtonElement>(h.container, 'tap-to-start-right');
    right.play = vi.fn(() => Promise.resolve());
    await click(tap);
    expect(right.play).toHaveBeenCalledTimes(1);
    expect(rightWrites).not.toHaveBeenCalled();
    // Only a real `playing` media event moves the side to playing.
    expect(must(h.container, 'phase-right').getAttribute('data-phase')).toBe('needs-tap');
    await act(async () => {
      right.dispatchEvent(new Event('playing'));
    });
    expect(must(h.container, 'phase-right').getAttribute('data-phase')).toBe('playing');
  });

  it('does not ask for a tap when a destroyed session reports an AbortError play rejection', async () => {
    const h = await mount();
    await play(h);
    await click(must(h.container, 'patch-toggle'));
    // A pending play() of the replaced session rejects late; the record lands under the same player id.
    h.collector.recordStimulus({ playerId: 'right', runtimeVersion: '1.7.4' }, 'play-rejected:AbortError', 'right');
    await settle();
    expect(must(h.container, 'phase-right').getAttribute('data-phase')).toBe('starting');
    expect(q(h.container, 'tap-to-start-right')).toBeNull();
  });

  it('resumes a Play pressed before the bundled streams are ready', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await mount({
      loadInitialState: async () => {
        await gate;
        return state;
      },
    });
    await click(must(h.container, 'play-comparison'));
    await settle();
    expect(h.store.getState().playbackState).toBe('requested');
    expect(must(h.container, 'engine-status').getAttribute('data-engine-phase')).toBe('waiting-for-streams');
    expect(h.sessions).toHaveLength(0);
    await act(async () => {
      release();
      await sleep(10);
    });
    await waitFor(() => h.store.getState().playbackState === 'playing', 'playing after staging');
    expect(h.sessions).toHaveLength(2);
  });
});

describe('Apply Single-Variable Patch', () => {
  it('stores the choice while idle without creating a session, then plays the patched output on the right', async () => {
    const h = await mount();
    await click(must(h.container, 'patch-toggle'));
    expect(h.createSession).not.toHaveBeenCalled();
    expect(text(h, 'patch-indicator')).toContain('+ #EXT-X-DISCONTINUITY before segment 2');
    await play(h);
    const rightCall = h.createSession.mock.calls.map((c) => c[0]).find((o) => o.playerId === 'right')!;
    expect(rightCall.vfs).toBe(state.patchedVfs);
    expect(rightCall.playlistUrl).toBe(PATCHED_PLAYLIST_URL);
    expect(rightCall.playlistUrl).toBe('patched/index.m3u8');
  });

  it('after finishing, replays ONLY the right player from scratch and leaves the left untouched', async () => {
    const h = await mount();
    const left = must<HTMLVideoElement>(h.container, 'video-left');
    const right = must<HTMLVideoElement>(h.container, 'video-right');
    const leftWrites = spyCurrentTimeWrites(left);
    const rightWrites = spyCurrentTimeWrites(right);
    await play(h);
    const leftSession = sessionOf(h, 'left');
    const oldRight = sessionOf(h, 'right');
    const leftHls = fakeHlsOf(leftSession);

    // Real observations on each side during the first (broken) run.
    const leftVideo = attachEvidenceVideo(h, 'left');
    const rightVideo = attachEvidenceVideo(h, 'right');
    sampleContiguous(leftVideo);
    sampleF1Hole(rightVideo);
    await endBoth(h);
    expect(h.store.getState().playbackState).toBe('finished');
    const leftRecordsBefore = h.collector.recordsFor('left');
    expect(leftRecordsBefore.length).toBeGreaterThan(0);
    expect(h.collector.recordsFor('right').length).toBeGreaterThan(0);

    await click(must(h.container, 'patch-toggle'));

    // Exactly one new session, for the right player, on the patched output.
    expect(h.createSession).toHaveBeenCalledTimes(3);
    const lastCall = h.createSession.mock.calls[2]![0] as Parameters<CreateSession>[0];
    expect(lastCall.playerId).toBe('right');
    expect(lastCall.vfs).toBe(state.patchedVfs);
    expect(lastCall.playlistUrl).toBe('patched/index.m3u8');
    expect(lastCall.videoElement).toBe(right);
    // The old right session is gone, a fresh one runs, the left session instance is unchanged.
    expect(oldRight.state).toBe('destroyed');
    expect(fakeHlsOf(oldRight).destroyed).toBe(true);
    const newRight = sessionOf(h, 'right');
    expect(newRight).not.toBe(oldRight);
    expect(newRight.hls).not.toBe(oldRight.hls);
    expect(sessionOf(h, 'left')).toBe(leftSession);
    expect(leftSession.state).toBe('started');
    expect(leftHls.destroyed).toBe(false);
    // Left telemetry is untouched (same records), right telemetry was cleared for the new run.
    expect(h.collector.recordsFor('left')).toBe(leftRecordsBefore);
    expect(h.collector.recordsFor('right').some((r) => r.kind === 'buffered' && r.holes.length > 0)).toBe(false);
    // No seek or playhead write anywhere, and the left player is not re-synced.
    expect(leftWrites).not.toHaveBeenCalled();
    expect(rightWrites).not.toHaveBeenCalled();
    expect(h.collector.records.some((r) => r.kind === 'stimulus' && r.action === 'seek')).toBe(false);
    expect(must(h.container, 'phase-left').getAttribute('data-phase')).toBe('ended');
    // The right chamber is playing again; the element is on screen again after the session removed it.
    expect(h.store.getState().playbackState).toBe('playing');
    expect(right.isConnected).toBe(true);
    expect(must(h.container, 'video-right')).toBe(right);
    expect(text(h, 'patch-indicator')).toContain('+ #EXT-X-DISCONTINUITY before segment 2');
  });

  it('keeps the broken-run summary for a before/after readout, measured from player records only', async () => {
    const h = await mount();
    await play(h);
    const rightVideo = attachEvidenceVideo(h, 'right');
    sampleF1Hole(rightVideo);
    await endBoth(h);
    await waitFor(() => text(h, 'before-after-broken').includes('buffered hole'), 'broken summary');
    expect(text(h, 'before-after-broken')).toContain('1 buffered hole observed, first [2.00, 3.25)');
    expect(text(h, 'before-after-patched')).toContain('no player observation yet');

    await click(must(h.container, 'patch-toggle'));
    // The broken run is kept; the patched run has no data yet.
    expect(text(h, 'before-after-broken')).toContain('first [2.00, 3.25)');
    expect(text(h, 'before-after-patched')).toContain('no player observation yet');

    // The patched run is observed with contiguous buffered ranges.
    const patchedVideo = attachEvidenceVideo(h, 'right');
    sampleContiguous(patchedVideo);
    await waitFor(() => text(h, 'before-after-patched').includes('no buffered hole observed'), 'patched summary');
    expect(text(h, 'before-after-broken')).toContain('first [2.00, 3.25)');
    // Never claims a fix.
    expect(text(h, 'before-after').toLowerCase()).not.toContain('fixed');
    expect(text(h, 'before-after')).toContain('Not a proof of a fix.');
  });

  it('toggling back replays the broken output on the right only', async () => {
    const h = await mount();
    await play(h);
    await click(must(h.container, 'patch-toggle'));
    await click(must(h.container, 'patch-toggle'));
    expect(h.createSession).toHaveBeenCalledTimes(4);
    const last = h.createSession.mock.calls[3]![0] as Parameters<CreateSession>[0];
    expect(last.playerId).toBe('right');
    expect(last.playlistUrl).toBe('ghost/index.m3u8');
    expect(h.sessions.filter((s) => s.id === 'left')).toHaveLength(1);
  });
});

describe('runtime switching', () => {
  it('only stores the choice while idle', async () => {
    const h = await mount();
    await click(must(h.container, 'runtime-1.6.13'));
    expect(h.store.getState().runtime).toBe('1.6.13');
    expect(h.loadRuntime).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('destroys both sessions, clears their telemetry, returns to idle, and never auto-restarts', async () => {
    const h = await mount();
    await play(h);
    const [a, b] = h.sessions;
    attachEvidenceVideo(h, 'left');
    attachEvidenceVideo(h, 'right');
    h.collector.recordLoaderError({ playerId: 'left', runtimeVersion: '1.7.4' }, 'probe');
    await click(must(h.container, 'runtime-1.6.13'));

    expect(a!.state).toBe('destroyed');
    expect(b!.state).toBe('destroyed');
    expect(h.runtimes['1.7.4'].instances.every((i) => i.destroyed)).toBe(true);
    expect(h.collector.recordsFor('left')).toHaveLength(0);
    expect(h.collector.recordsFor('right')).toHaveLength(0);
    expect(h.store.getState().playbackState).toBe('idle');
    expect(h.createSession).toHaveBeenCalledTimes(2); // nothing new was created
    expect(h.runtimes['1.6.13'].instances).toHaveLength(0);
    expect(must(h.container, 'video-left').isConnected).toBe(true);
    expect(must(h.container, 'video-right').isConnected).toBe(true);
    expect(text(h, 'engine-runtime')).toBe('hls.js 1.6.13');
  });

  it('creates the new runtime only after both old Hls instances were destroyed', async () => {
    const h = await mount();
    await play(h);
    await click(must(h.container, 'runtime-1.6.13'));
    await play(h, 4);
    expect(h.loadRuntime).toHaveBeenLastCalledWith('1.6.13');
    expect(h.log).toEqual([
      'create:1.7.4',
      'create:1.7.4',
      'destroy:1.7.4',
      'destroy:1.7.4',
      'create:1.6.13',
      'create:1.6.13',
    ]);
    expect(text(h, 'side-runtime-left')).toBe('hls.js 1.6.13');
    expect(text(h, 'side-runtime-right')).toBe('hls.js 1.6.13');
  });

  it('a second Play destroys both old sessions before creating new ones', async () => {
    const h = await mount();
    await play(h);
    await click(must(h.container, 'play-comparison'));
    await waitFor(() => h.sessions.length === 4 && h.store.getState().playbackState === 'playing', 'second run');
    expect(h.log).toEqual(['create:1.7.4', 'create:1.7.4', 'destroy:1.7.4', 'destroy:1.7.4', 'create:1.7.4', 'create:1.7.4']);
  });
});

describe('F1 label gating (Requirements 8.5, 8.6, 21.4)', () => {
  it('stays "structurally present, not observed" until a player or observable record matches', async () => {
    const h = await mount();
    await play(h);
    const rightVideo = attachEvidenceVideo(h, 'right');
    // Structural, stimulus, and non-matching player records never flip the label.
    const ctx = { playerId: 'right', runtimeVersion: '1.7.4' } as const;
    h.collector.recordStructural(ctx, 'f1-hole', { startS: 2, endS: 3.25 });
    h.collector.recordStimulus(ctx, 'play', 'right');
    sampleContiguous(rightVideo);
    await waitFor(() => text(h, 'presence-player-right').includes('recorded') && !text(h, 'presence-player-right').includes('none'), 'player records');
    expect(text(h, 'f1-status-right')).toBe(`F1: ${NOT_OBSERVED_LABEL}`);
    expect(must(h.container, 'f1-status-right').getAttribute('data-reproduced')).toBe('false');
    expect(h.container.textContent).not.toContain('REPRODUCED');

    // A real buffered hole at [2.00, 3.25) is player evidence.
    sampleF1Hole(rightVideo);
    await waitFor(() => must(h.container, 'f1-status-right').getAttribute('data-reproduced') === 'true', 'reproduced');
    expect(text(h, 'f1-status-right')).toBe(`F1: ${REPRODUCED_PLAYER_LABEL}`);
    expect(text(h, 'f1-status-right')).toContain('REPRODUCED (player evidence)');
    expect(q(h.container, 'f1-evidence-right-player')).not.toBeNull();
    expect(q(h.container, 'f1-evidence-right-observable')).toBeNull();
    // The left side is judged independently and stays unlabeled.
    expect(text(h, 'f1-status-left')).toBe(`F1: ${NOT_OBSERVED_LABEL}`);
  });

  it('flips from presented frames (observable layer) that jump across the hole', async () => {
    const h = await mount();
    await play(h);
    const leftVideo = attachEvidenceVideo(h, 'left');
    await act(async () => {
      leftVideo.present(1.9);
      leftVideo.present(3.3);
    });
    await waitFor(() => must(h.container, 'f1-status-left').getAttribute('data-reproduced') === 'true', 'reproduced');
    expect(text(h, 'f1-status-left')).toBe(`F1: ${REPRODUCED_OBSERVABLE_LABEL}`);
    expect(text(h, 'f1-status-right')).toBe(`F1: ${NOT_OBSERVED_LABEL}`);
    expect(text(h, 'side-mediatime-left')).toBe('3.300 s');
  });

  it('f1StatusFor ignores structural-only records and other runtimes', () => {
    const base = { seq: 1, t: 1, playerId: 'right' } as const;
    const structural: TelemetryRecord = {
      ...base,
      runtimeVersion: '1.7.4',
      layer: 'structural',
      kind: 'structural',
      analysis: 'hole',
      summary: { startS: 2, endS: 3.25 },
    };
    const holeOn174: TelemetryRecord = {
      ...base,
      seq: 2,
      runtimeVersion: '1.7.4',
      layer: 'player',
      kind: 'buffered',
      ranges: [
        [0, 2],
        [3.25, 5],
      ],
      holes: [[2, 3.25]],
      currentTime: 2,
    };
    expect(f1StatusFor([structural], { playerId: 'right', structurallyPresent: true })).toEqual({
      reproduced: false,
      label: NOT_OBSERVED_LABEL,
    });
    expect(f1StatusFor([structural, holeOn174], { playerId: 'right', runtimeVersion: '1.6.13', structurallyPresent: true }).reproduced).toBe(false);
    expect(f1StatusFor([structural, holeOn174], { playerId: 'right', runtimeVersion: '1.7.4', structurallyPresent: true }).reproduced).toBe(true);
    expect(f1StatusFor([holeOn174], { playerId: 'left', structurallyPresent: true }).reproduced).toBe(false);
  });

  it('describeRun says "no buffered hole observed" only when data exists', () => {
    const none = summarizeRun([], { playerId: 'right', variant: 'patched' });
    expect(describeRun(none, false)).toBe('no player observation yet');
    expect(describeRun(null, false)).toBe('no player observation yet');
    const withData = { ...none, samplesWithData: 3 };
    expect(describeRun(withData, false)).toBe('no buffered hole observed');
    expect(describeRun(withData, true)).toBe('no buffered hole observed so far');
  });
});

describe('honest failure paths', () => {
  it('reports unsupported Media Source Extensions without creating a session or recording evidence', async () => {
    const h = await mount({ supported: false });
    await click(must(h.container, 'play-comparison'));
    await waitFor(() => h.store.getState().playbackState === 'error', 'error state');
    expect(text(h, 'engine-message')).toBe(MSE_UNSUPPORTED_MESSAGE);
    expect(text(h, 'engine-message')).toContain('structural lanes remain valid, no playback evidence recorded');
    expect(must(h.container, 'engine-message').getAttribute('role')).toBe('alert');
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.collector.records).toHaveLength(0);
    expect(must(h.container, 'phase-left').getAttribute('data-phase')).toBe('error');
    expect(must(h.container, 'phase-right').getAttribute('data-phase')).toBe('error');
    expect(must<HTMLButtonElement>(h.container, 'play-comparison').disabled).toBe(false);
    expect(h.container.textContent).not.toContain('REPRODUCED');
  });

  it('reports a runtime that fails to load', async () => {
    const h = await mount({
      loadRuntime: async (version) => ({
        ok: false,
        error: { kind: 'runtime-load-failed', version, message: 'chunk failed' },
      }),
    });
    await click(must(h.container, 'play-comparison'));
    await waitFor(() => h.store.getState().playbackState === 'error', 'error state');
    expect(text(h, 'engine-message')).toBe('chunk failed');
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('shows the loading-runtime state while the chunk loads', async () => {
    let release!: () => void;
    const h = await mount({
      loadRuntime: () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, value: undefined });
        }),
    });
    await click(must(h.container, 'play-comparison'));
    await settle();
    expect(must(h.container, 'engine-status').getAttribute('data-engine-phase')).toBe('loading-runtime');
    expect(text(h, 'phase-left')).toBe('loading runtime');
    expect(h.store.getState().playbackState).toBe('requested');
    expect(release).toBeTypeOf('function');
  });
});

describe('lifecycle and network', () => {
  it('destroys both sessions and detaches telemetry on unmount', async () => {
    const h = await mount();
    await play(h);
    attachEvidenceVideo(h, 'left');
    sampleContiguous(attachEvidenceVideo(h, 'right'));
    const [a, b] = h.sessions;
    await h.unmount();
    expect(a!.state).toBe('destroyed');
    expect(b!.state).toBe('destroyed');
    expect(h.runtimes['1.7.4'].instances.every((i) => i.destroyed)).toBe(true);
    expect(h.collector.records).toHaveLength(0);
    expect(h.collector.observableStatus).toBe('idle');
    expect(h.store.getState().playbackState).toBe('idle');
  });

  it('makes no fetch or XMLHttpRequest calls through play, patch replay, and runtime switch', async () => {
    const h = await mount();
    await play(h);
    await click(must(h.container, 'patch-toggle'));
    await click(must(h.container, 'runtime-1.6.13'));
    await play(h, 4);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
    expect(text(h, 'cross-origin-count')).toBe('0');
  });

  it('can be driven without React through createEngine', async () => {
    const log: string[] = [];
    const fake = makeFakeRuntime('1.7.4', log);
    const collector = new TelemetryCollector();
    const store = createWorkbenchStore();
    const left = document.createElement('video');
    const right = document.createElement('video');
    document.body.append(left, right);
    const engine = createEngine({
      store,
      collector,
      loadRuntime: async () => ({ ok: true, value: fake.runtime }),
      getInputs: () => ({
        status: 'ready',
        left: { vfs: state.sampleVfs, playlistUrl: SAMPLE_PLAYLIST_URL, kind: 'builtin-sample', ready: true },
        ghost: { vfs: state.ghostVfs, playlistUrl: GHOST_PLAYLIST_URL },
        patched: { vfs: state.patchedVfs, playlistUrl: PATCHED_PLAYLIST_URL },
        videos: { left, right },
      }),
    });
    engine.connect();
    store.requestPlay();
    await waitFor(() => store.getState().playbackState === 'playing', 'playing');
    expect(engine.getView().left.runCount).toBe(1);
    expect(engine.getView().right.runCount).toBe(1);
    store.setPatchApplied(true);
    expect(engine.getView().left.runCount).toBe(1);
    expect(engine.getView().right.runCount).toBe(2);
    expect(engine.getView().rightVariant).toBe('patched');
    engine.disconnect();
    expect(fake.instances.every((i) => i.destroyed)).toBe(true);
    left.remove();
    right.remove();
  });
});

describe('source hygiene (static)', () => {
  const dir = join(process.cwd(), 'src/engine');
  const files = readdirSync(dir).filter((f) => /\.tsx?$/.test(f));
  const strip = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('has engine source files to check', () => {
    expect(files).toEqual(expect.arrayContaining(['engine.ts', 'evidence.ts', 'react.tsx', 'types.ts']));
  });

  it.each(files)('%s imports no disclosure state and no Core graft or donor loader', (file) => {
    const code = strip(readFileSync(join(dir, file), 'utf8'));
    const imports = code.split('\n').filter((line) => /\bfrom\s+['"]/.test(line) || /^\s*import\s+['"]/.test(line));
    for (const line of imports) {
      expect(line).not.toMatch(/disclosure/i);
      expect(line).not.toMatch(/@ghost-stream\/core/);
    }
    expect(code).not.toMatch(/disclosure/i);
    expect(code).not.toMatch(/graftGhostStream|loadDonorTemplate/);
  });

  it.each(files)('%s never seeks, writes currentTime, or touches the network', (file) => {
    const code = strip(readFileSync(join(dir, file), 'utf8'));
    expect(code).not.toMatch(/requestSeek/);
    expect(code).not.toMatch(/\.currentTime\s*=[^=]/);
    expect(code).not.toMatch(/\.fastSeek\s*\(/);
    expect(code).not.toMatch(/\bfetch\s*\(/);
    expect(code).not.toMatch(/XMLHttpRequest|sendBeacon|WebSocket|EventSource/);
  });
});

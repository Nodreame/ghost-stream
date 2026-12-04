/**
 * Recipient replay, reveal, and comparison tests (task 17.2; Requirements 22.3, 22.4, 22.5, 22.6,
 * 22.7, 20.3, 20.4, 21.5; Architecture Invariants 2 and 4).
 *
 * happy-dom has no Media Source Extensions, so the pinned `hls.js` classes are replaced by a minimal
 * fake `Hls` through the replay driver's seams (`recipient.replay = { loadRuntime, createSession }`).
 * Everything else is real: the shell, the machine, the sealed holder, `createPlayerSession`, the
 * Virtual_Loader class, the shared TelemetryCollector, Core's graft/pack, the reveal handler, and the
 * Comparator. Fault evidence is injected only through the collector's public media-element hooks,
 * the path a browser uses.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { applyCandidatePatch, buildF1Recipe, buildPack, graftGhostStream, isTypedError, verifyProvenance } from '@ghost-stream/core';
import { loadDonorTemplates } from '../app-data';
import type { DonorTemplates } from '../app-data';
import { compare, encodeSenderExpectation, makeRat } from '../comparator';
import {
  RECIPIENT_BROKEN_PLAYER_ID,
  RECIPIENT_PATCHED_PLAYER_ID,
  createBlindReplayMachine,
  createReplayDriver,
  createReplayReport,
  createRevealHandler,
  loadRecipientEntry,
} from '../recipient';
import type { BlindReplayState } from '../recipient';
import { createPinnedRuntime, createPlayerSession } from '../player';
import type { PinnedHlsClass, PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import type { CreateSession } from '../engine';
import { NOT_OBSERVED_LABEL, TelemetryCollector } from '../telemetry';
import type { PerformanceSource, RvfcMetadata, TelemetryVideo } from '../telemetry';
import { AppShell, createWorkbenchStore } from '../ui';
import type { InitialStateLoader, WorkbenchStore } from '../ui';
vi.mock('../comparator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../comparator')>();
  return { ...actual, compare: vi.fn(actual.compare) };
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const SENTINEL = 'SENTINEL-NOTE-5d1c7e90';
const pendingLoader: InitialStateLoader = () => new Promise(() => undefined);
const emptySource: PerformanceSource = { getEntries: () => [] };
// ---------------------------------------------------------------------------------------------
// Fakes
const EVENTS = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError', FRAG_LOADED: 'hlsFragLoaded' };
interface FakeHlsInstance {
  readonly loaded: string[];
  destroyed: boolean;
  emit(event: string, data?: unknown): void;
}
function makeFakeRuntime(version: RuntimeVersion, supported: boolean) {
  const instances: FakeHlsInstance[] = [];
  class FakeHls implements FakeHlsInstance {
    static version = version;
    static Events = EVENTS;
    static ErrorDetails = {};
    static isSupported = (): boolean => supported;
    readonly handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
    readonly loaded: string[] = [];
    destroyed = false;
    constructor(readonly config: Record<string, unknown>) {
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
    stopLoad(): void {}
    destroy(): void {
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
}
// ---------------------------------------------------------------------------------------------
// Fixtures
let donors: DonorTemplates;
let sentinelPack: Uint8Array;
const hole = (): FakeVideo['ranges'] => [
  [0, 2],
  [3.25, 5.25],
];
const contiguous = (): FakeVideo['ranges'] => [[0, 8.25]];
/** A valid F1 expectation (structural hole, player hole, observable jump) carrying a sentinel note. */
function sentinelExpectation() {
  const two = makeRat(2n, 1n)!;
  const end = makeRat(13n, 4n)!;
  return encodeSenderExpectation({
    faultExperiment: 'F1',
    predictions: [
      { layer: 'structural', type: 'holes', holes: [{ start: two, end }] },
      { layer: 'player', type: 'bufferedHole', start: 2, end: 3.25 },
      { layer: 'observable', type: 'mediaTimeJump', from: 2, to: 3.25 },
    ],
    notes: [SENTINEL],
  });
}
beforeAll(async () => {
  const loaded = await loadDonorTemplates();
  if (isTypedError(loaded)) throw new Error(`donors failed: ${JSON.stringify(loaded)}`);
  donors = loaded as DonorTemplates;
  const recipe = buildF1Recipe();
  const donor = donors.byId['donor-video-2s'];
  const broken = graftGhostStream(recipe, donor);
  if (isTypedError(broken)) throw new Error('graft failed');
  const patched = applyCandidatePatch(broken, 'F1');
  if (isTypedError(patched)) throw new Error('patch failed');
  const report = verifyProvenance(broken, recipe, donor);
  const zip = buildPack({ recipe, broken, patched: patched.output, report, senderExpectation: sentinelExpectation() });
  if (isTypedError(zip)) throw new Error(`buildPack failed: ${JSON.stringify(zip)}`);
  sentinelPack = zip;
}, 60_000);
const loadDonors = (): Promise<DonorTemplates> => Promise.resolve(donors);
// ---------------------------------------------------------------------------------------------
// Harness
interface Harness {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly store: WorkbenchStore;
  readonly collector: TelemetryCollector;
  readonly runtimes: Record<RuntimeVersion, ReturnType<typeof makeFakeRuntime>>;
  readonly loadRuntime: ReturnType<typeof vi.fn>;
  readonly createSession: ReturnType<typeof vi.fn>;
  readonly sessions: PlayerSession[];
  readonly unmount: () => Promise<void>;
}
const mounted: Harness[] = [];
let unmounted = new WeakSet<Harness>();
async function mount(
  options: { hash?: string; pack?: Uint8Array; supported?: boolean; timeoutMs?: number; store?: WorkbenchStore } = {},
): Promise<Harness> {
  const runtimes = {
    '1.6.13': makeFakeRuntime('1.6.13', options.supported ?? true),
    '1.7.4': makeFakeRuntime('1.7.4', options.supported ?? true),
  };
  const loadRuntime = vi.fn(async (version: RuntimeVersion) => ({ ok: true as const, value: runtimes[version].runtime }));
  const sessions: PlayerSession[] = [];
  const createSession = vi.fn<CreateSession>((sessionOptions) => {
    const result = createPlayerSession(sessionOptions);
    if (result.ok) sessions.push(result.value);
    return result;
  });
  let t = 0;
  const collector = new TelemetryCollector({ now: () => (t += 1) });
  const packFile =
    options.pack === undefined ? null : new File([options.pack as BlobPart], 'pack.zip', { type: 'application/zip' });
  const store = options.store ?? createWorkbenchStore(packFile === null ? {} : { packFile });
  if (options.hash !== undefined) window.location.hash = options.hash;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AppShell
        store={store}
        telemetry={collector}
        loadInitialState={pendingLoader}
        performanceSource={emptySource}
        origin="http://localhost:3000"
        recipient={{
          loadDonors,
          replay: {
            loadRuntime: loadRuntime as never,
            createSession,
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          },
        }}
      />,
    );
  });
  const harness: Harness = {
    container,
    root,
    store,
    collector,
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
  return harness;
}
const q = <T extends Element = HTMLElement>(c: HTMLElement, id: string): T | null => c.querySelector<T>(`[data-testid="${id}"]`);
function must<T extends Element = HTMLElement>(c: HTMLElement, id: string): T {
  const el = q<T>(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const text = (h: Harness, id: string): string => must(h.container, id).textContent ?? '';
const stateOf = (h: Harness): string | null => q(h.container, 'recipient-shell')?.getAttribute('data-state') ?? null;
async function until(condition: () => boolean, label: string, rounds = 600): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}
const sessionOf = (h: Harness, playerId: string): PlayerSession => {
  const found = [...h.sessions].reverse().find((s) => s.id === playerId && s.state !== 'destroyed');
  if (found === undefined) throw new Error(`no live ${playerId} session`);
  return found;
};
const fakeHlsOf = (session: PlayerSession): FakeHlsInstance => session.hls as unknown as FakeHlsInstance;
/** Opens the entry and waits for the not-started `replaying` state. */
async function open(options: Parameters<typeof mount>[0]): Promise<Harness> {
  const h = await mount(options);
  await until(() => stateOf(h) === 'replaying', 'replaying');
  return h;
}
/** Presses Start and waits for the expected number of sessions. */
async function start(h: Harness, sessions = 2): Promise<void> {
  await click(must(h.container, 'start-replay'));
  await until(() => h.sessions.filter((s) => s.state !== 'destroyed').length >= sessions, 'sessions');
}
/** Replaces the collector's media hook for one recipient player with a fake element that evidence is read from. */
function attachEvidence(h: Harness, playerId: string, version: RuntimeVersion = '1.7.4'): FakeVideo {
  const fake = new FakeVideo();
  h.collector.attachMedia(fake, { playerId, runtimeVersion: version });
  return fake;
}
function sample(fake: FakeVideo, ranges: FakeVideo['ranges']): void {
  fake.ranges = ranges;
  fake.emit('progress');
}
async function end(h: Harness, side: 'broken' | 'patched'): Promise<void> {
  await act(async () => {
    must<HTMLVideoElement>(h.container, `recipient-video-${side}`).dispatchEvent(new Event('ended'));
  });
}
let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.location.hash = '';
  unmounted = new WeakSet();
  vi.mocked(compare).mockClear();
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
const F1_HASH = '#p1.f1-tfdt-jump.1.0.0';
const noNetwork = (): void => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(xhrSpy).not.toHaveBeenCalled();
};
/** True when any string inside `value` contains `needle`. Skips functions and DOM nodes. */
function deepContains(value: unknown, needle: string, seen = new WeakSet<object>(), depth = 0): boolean {
  if (typeof value === 'string') return value.includes(needle);
  if (value === null || typeof value !== 'object' || depth > 40) return false;
  if (typeof Node !== 'undefined' && value instanceof Node) return false;
  if (ArrayBuffer.isView(value) || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Map) return [...value].some(([k, v]) => deepContains(k, needle, seen, depth + 1) || deepContains(v, needle, seen, depth + 1));
  if (value instanceof Set) return [...value].some((v) => deepContains(v, needle, seen, depth + 1));
  return Reflect.ownKeys(value).some((key) => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d !== undefined && 'value' in d && deepContains(d.value, needle, seen, depth + 1);
  });
}
type FiberLike = { stateNode?: { current?: FiberLike } | null; child: FiberLike | null; sibling: FiberLike | null; memoizedProps: unknown; memoizedState: unknown };
function reactTreeContains(container: HTMLElement, needle: string): boolean {
  const key = Object.keys(container).find((k) => k.startsWith('__reactContainer$'));
  if (key === undefined) throw new Error('the React root fiber was not found');
  const hostRoot = (container as unknown as Record<string, FiberLike>)[key]!;
  const stack: FiberLike[] = [hostRoot.stateNode?.current ?? hostRoot];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    if (deepContains(fiber.memoizedProps, needle, new WeakSet())) return true;
    let hook = fiber.memoizedState as { memoizedState: unknown; next: unknown } | null;
    let guard = 0;
    while (hook !== null && typeof hook === 'object' && guard++ < 200) {
      if (deepContains(hook.memoizedState, needle, new WeakSet())) return true;
      hook = hook.next as typeof hook;
    }
    if (fiber.child !== null) stack.push(fiber.child);
    if (fiber.sibling !== null) stack.push(fiber.sibling);
  }
  return false;
}
// ---------------------------------------------------------------------------------------------
describe('Start blind replay', () => {
  it('shows the Start control only once the entry loaded, and plays nothing before it is pressed', async () => {
    const h = await open({ hash: F1_HASH });
    expect(must(h.container, 'start-replay').textContent).toBe('Start blind replay');
    expect(h.loadRuntime).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.collector.records).toHaveLength(0);
  }, 30_000);
  it('creates exactly two independent sessions and writes no playhead (no seek, no currentTime write)', async () => {
    const h = await open({ hash: F1_HASH });
    const writes = vi.fn();
    for (const side of ['broken', 'patched']) {
      Object.defineProperty(must(h.container, `recipient-video-${side}`), 'currentTime', { configurable: true, get: () => 0, set: writes });
    }
    await start(h);
    expect(h.createSession).toHaveBeenCalledTimes(2);
    const [broken, patched] = [sessionOf(h, RECIPIENT_BROKEN_PLAYER_ID), sessionOf(h, RECIPIENT_PATCHED_PLAYER_ID)];
    expect(h.loadRuntime).toHaveBeenCalledWith('1.7.4');
    // Distinct ids, Hls instances, elements, file maps, and Virtual_Loader classes.
    expect(broken.id).not.toBe(patched.id);
    expect(broken.hls).not.toBe(patched.hls);
    expect(broken.video).not.toBe(patched.video);
    expect(broken.vfs).not.toBe(patched.vfs);
    expect(broken.loaderClass).not.toBe(patched.loaderClass);
    expect(broken.video).toBe(must(h.container, 'recipient-video-broken'));
    expect(patched.video).toBe(must(h.container, 'recipient-video-patched'));
    expect(h.runtimes['1.7.4'].instances).toHaveLength(2);
    // Each Hls loads its own playlist, and each map holds only its own files.
    expect(fakeHlsOf(broken).loaded).toEqual(['recipient-broken/index.m3u8']);
    expect(fakeHlsOf(patched).loaded).toEqual(['recipient-patched/index.m3u8']);
    expect([...broken.vfs.keys()].every((k) => k.startsWith('recipient-broken/'))).toBe(true);
    expect([...patched.vfs.keys()].every((k) => k.startsWith('recipient-patched/'))).toBe(true);
    // No playhead was touched: no currentTime write and no seek stimulus in any record.
    expect(writes).not.toHaveBeenCalled();
    const stimuli = h.collector.records.filter((r) => r.kind === 'stimulus');
    expect(stimuli.every((r) => r.kind === 'stimulus' && !/seek/i.test(r.action))).toBe(true);
    expect(must(h.container, 'recipient-shell').getAttribute('data-state')).toBe('replaying');
    expect(q(h.container, 'start-replay')).toBeNull();
    noNetwork();
  }, 30_000);
  it('lets the recipient pick the runtime before Start: the replay loads exactly that runtime', async () => {
    const h = await open({ hash: F1_HASH });
    await click(must(h.container, 'runtime-1.6.13'));
    await start(h);
    expect(h.loadRuntime).toHaveBeenCalledTimes(1);
    expect(h.loadRuntime).toHaveBeenCalledWith('1.6.13');
    expect(sessionOf(h, RECIPIENT_BROKEN_PLAYER_ID).runtimeVersion).toBe('1.6.13');
    expect(h.runtimes['1.7.4'].instances).toHaveLength(0);
  }, 30_000);
  it('a runtime switch while the replay runs destroys both sessions, clears telemetry, and returns to the start', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    const [a, b] = [sessionOf(h, RECIPIENT_BROKEN_PLAYER_ID), sessionOf(h, RECIPIENT_PATCHED_PLAYER_ID)];
    sample(attachEvidence(h, RECIPIENT_BROKEN_PLAYER_ID), hole());
    expect(h.collector.recordsFor(RECIPIENT_BROKEN_PLAYER_ID).length).toBeGreaterThan(0);
    await click(must(h.container, 'runtime-1.6.13'));
    expect(a.state).toBe('destroyed');
    expect(b.state).toBe('destroyed');
    expect(fakeHlsOf(a).destroyed).toBe(true);
    expect(h.collector.recordsFor(RECIPIENT_BROKEN_PLAYER_ID)).toHaveLength(0);
    expect(h.collector.recordsFor(RECIPIENT_PATCHED_PLAYER_ID)).toHaveLength(0);
    expect(stateOf(h)).toBe('replaying');
    expect(must(h.container, 'start-replay')).toBeTruthy();
    // The two element nodes are still in the document for the next run.
    expect(must(h.container, 'recipient-video-broken').isConnected).toBe(true);
    await start(h);
    expect(h.loadRuntime).toHaveBeenLastCalledWith('1.6.13');
    expect(sessionOf(h, RECIPIENT_BROKEN_PLAYER_ID)).not.toBe(a);
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
  }, 30_000);
});
// ---------------------------------------------------------------------------------------------
describe('the sealed expectation and the order of states', () => {
  it('no sentinel is in the DOM or React state while loading and replaying, and it appears only after the reveal', async () => {
    const h = await open({ pack: sentinelPack });
    const hidden = (): void => {
      expect(h.container.innerHTML).not.toContain(SENTINEL);
      expect(reactTreeContains(h.container, SENTINEL)).toBe(false);
      expect(JSON.stringify(h.store.getState(), (_k, v: unknown) => (v instanceof File ? v.name : v))).not.toContain(SENTINEL);
    };
    hidden();
    await start(h);
    sample(attachEvidence(h, RECIPIENT_BROKEN_PLAYER_ID), hole());
    sample(attachEvidence(h, RECIPIENT_PATCHED_PLAYER_ID), contiguous());
    hidden();
    await end(h, 'broken');
    hidden();
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    expect(q(h.container, 'reveal-panel')).toBeNull();
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(text(h, 'reveal-notes')).toContain(SENTINEL);
    expect(h.container.innerHTML).toContain(SENTINEL);
    expect(vi.mocked(compare)).toHaveBeenCalledTimes(2);
    noNetwork();
  }, 30_000);
  it('runs loading -> replaying -> revealing -> compared, and calls the Comparator only after both replays finished', async () => {
    const collector = new TelemetryCollector();
    const report = createReplayReport();
    const videos = { broken: document.createElement('video'), patched: document.createElement('video') };
    document.body.append(videos.broken, videos.patched);
    const runtime = makeFakeRuntime('1.7.4', true);
    const driver = createReplayDriver({
      loadRuntime: async () => ({ ok: true, value: runtime.runtime }),
      report,
    });
    const handler = createRevealHandler(report);
    const states: BlindReplayState[] = [];
    const compareCallsAt: Record<string, number> = {};
    const machine = createBlindReplayMachine({
      load: () => loadRecipientEntry({ kind: 'hash', hash: F1_HASH }, { loadDonors }),
      startReplay: (core) => driver({ ...core, collector, runtime: () => '1.7.4', videos: () => videos }),
      onReplayFinished: (revealed) => handler({ ...revealed, collector }),
    });
    states.push(machine.getView().state);
    machine.subscribe(() => {
      const state = machine.getView().state;
      if (states[states.length - 1] !== state) {
        states.push(state);
        compareCallsAt[state] = vi.mocked(compare).mock.calls.length;
      }
    });
    machine.start();
    await until(() => machine.getView().state === 'replaying', 'replaying', 300);
    expect(machine.beginReplay().ok).toBe(true);
    await until(() => runtime.instances.length === 2, 'two Hls instances', 300);
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    videos.broken.dispatchEvent(new Event('ended'));
    expect(machine.getView().state).toBe('replaying');
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    videos.patched.dispatchEvent(new Event('ended'));
    expect(machine.getView().state).toBe('compared');
    expect(states).toEqual(['loading', 'replaying', 'revealing', 'compared']);
    // Not one Comparator call happened before the `revealing` state was entered.
    expect(compareCallsAt['replaying']).toBe(0);
    expect(compareCallsAt['revealing']).toBe(0);
    expect(vi.mocked(compare).mock.calls.length).toBeGreaterThan(0);
    machine.dispose();
    videos.broken.remove();
    videos.patched.remove();
  }, 30_000);
});
// ---------------------------------------------------------------------------------------------
describe('comparison of the broken run with the revealed expectation', () => {
  it('shows the first divergence with its layer, runtime version, and time when the broken run measured no hole', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    sample(attachEvidence(h, RECIPIENT_BROKEN_PLAYER_ID), contiguous());
    sample(attachEvidence(h, RECIPIENT_PATCHED_PLAYER_ID), contiguous());
    await end(h, 'broken');
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    const verdict = must(h.container, 'reveal-verdict');
    expect(verdict.getAttribute('data-outcome')).toBe('divergence');
    expect(verdict.getAttribute('data-layer')).toBe('player');
    expect(text(h, 'divergence-layer')).toBe('player');
    expect(text(h, 'divergence-runtime')).toBe('hls.js 1.7.4');
    expect(text(h, 'divergence-time')).toMatch(/^t=\d+(\.\d+)? ms/);
    expect(text(h, 'divergence-expected')).toContain('buffered hole near [2, 3.25)');
    expect(text(h, 'divergence-observed')).toContain('holes seen: none');
    expect(text(h, 'reveal-statement')).toContain('First divergence at the player layer');
    expect(text(h, 'reproduced-label')).toContain(NOT_OBSERVED_LABEL);
    expect(must(h.container, 'reproduced-label').getAttribute('data-reproduced')).toBe('false');
    noNetwork();
  }, 30_000);
  it('states that the observations match when the hole [2.00, 3.25) was measured on hls.js 1.7.4', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    sample(attachEvidence(h, RECIPIENT_BROKEN_PLAYER_ID), hole());
    sample(attachEvidence(h, RECIPIENT_PATCHED_PLAYER_ID), contiguous());
    await end(h, 'broken');
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(must(h.container, 'reveal-verdict').getAttribute('data-outcome')).toBe('match');
    expect(text(h, 'reveal-statement')).toContain('Observations match the expectation for the measured layers: structural, player.');
    expect(q(h.container, 'divergence-layer')).toBeNull();
    // REPRODUCED only from a real player record.
    const label = must(h.container, 'reproduced-label');
    expect(label.getAttribute('data-reproduced')).toBe('true');
    expect(label.textContent).toContain('REPRODUCED');
    expect(label.textContent).toContain('hls.js 1.7.4');
    // Every layer is tagged, and the unmeasured observable layer says so.
    expect(text(h, 'reveal-layer-status-structural')).toBe('matched');
    expect(text(h, 'reveal-layer-status-player')).toBe('matched');
    expect(text(h, 'reveal-layer-status-observable')).toContain('not measured');
    expect(text(h, 'reveal-statement')).toContain('Not measured: observable');
    expect(must(h.container, 'reveal-layer-observable').getAttribute('data-status')).toBe('not-measured');
    for (const layer of ['structural', 'player', 'observable']) {
      expect(must(h.container, `reveal-layer-${layer}`).querySelector('.ev-tag')?.getAttribute('data-layer')).toBe(layer);
    }
  }, 30_000);
  it('shows the Candidate_Patch diff next to the measured difference, only after both replays', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    expect(q(h.container, 'patch-diff')).toBeNull();
    sample(attachEvidence(h, RECIPIENT_BROKEN_PLAYER_ID), hole());
    sample(attachEvidence(h, RECIPIENT_PATCHED_PLAYER_ID), contiguous());
    await end(h, 'broken');
    expect(q(h.container, 'patch-diff')).toBeNull();
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    const row = must(h.container, 'reveal-patch-row');
    const diff = must(h.container, 'patch-diff');
    const measured = must(h.container, 'measured-difference');
    expect(row.contains(diff) && row.contains(measured)).toBe(true);
    expect(diff.compareDocumentPosition(measured) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text(h, 'patch-diff-field').length).toBeGreaterThan(0);
    expect(text(h, 'patch-diff-before')).toMatch(/^−/);
    expect(text(h, 'patch-diff-after')).toMatch(/^\+/);
    expect(measured.getAttribute('data-kind')).toBe('hole-absent-with-patch');
    expect(text(h, 'measured-broken-holes')).toContain('1 buffered hole: [2.000, 3.250)');
    expect(text(h, 'measured-patched-holes')).toContain('no buffered hole');
    expect(text(h, 'measured-difference-holes')).toContain('Measured difference between the broken and the patched run (hls.js 1.7.4)');
  }, 30_000);
  it('does not claim the patch removed a hole when both runs measured one', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    sample(attachEvidence(h, RECIPIENT_BROKEN_PLAYER_ID), hole());
    sample(attachEvidence(h, RECIPIENT_PATCHED_PLAYER_ID), hole());
    await end(h, 'broken');
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(must(h.container, 'measured-difference').getAttribute('data-kind')).toBe('hole-in-both');
    expect(text(h, 'measured-difference-holes')).toContain('did not remove the hole');
  }, 30_000);
  it('keeps the runtime switcher locked after the reveal', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    await end(h, 'broken');
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(must<HTMLButtonElement>(h.container, 'runtime-1.6.13').disabled).toBe(true);
    await click(must(h.container, 'runtime-1.6.13'));
    expect(h.store.getState().runtime).toBe('1.7.4');
    expect(text(h, 'runtime-locked-note')).toContain('locked');
  }, 30_000);
});
// ---------------------------------------------------------------------------------------------
describe('honest limits', () => {
  it('without Media Source Extensions, no session is made and the reveal is structural only', async () => {
    const h = await open({ hash: F1_HASH, supported: false });
    await click(must(h.container, 'start-replay'));
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(h.createSession).not.toHaveBeenCalled();
    expect(text(h, 'reveal-replay-notes')).toContain('Media Source Extensions');
    expect(text(h, 'reveal-replay-notes')).toContain('player and observable layers are not measured');
    expect(text(h, 'reveal-layer-status-structural')).toBe('matched');
    expect(text(h, 'reveal-layer-status-player')).toContain('not measured');
    expect(text(h, 'reveal-layer-status-observable')).toContain('not measured');
    expect(text(h, 'reveal-statement')).toContain('Not measured: player, observable');
    expect(must(h.container, 'reveal-verdict').getAttribute('data-outcome')).toBe('match');
    expect(must(h.container, 'reveal-verdict').textContent).toContain('measured layers: structural');
    // No player or observable evidence exists, so nothing may read REPRODUCED.
    expect(h.container.textContent).not.toContain('REPRODUCED');
    expect(must(h.container, 'measured-difference').getAttribute('data-kind')).toBe('not-comparable');
    expect(h.collector.records.every((r) => r.layer === 'structural')).toBe(true);
    noNetwork();
  }, 30_000);
  it('an F2 missing-segment recipe has no patched run: one finished side is enough and the diff says none applies', async () => {
    const h = await open({ hash: '#p1.f2-missing-segment.1.0.0' });
    expect(text(h, 'patch-note').length).toBeGreaterThan(0);
    await start(h, 1);
    expect(h.sessions).toHaveLength(1);
    expect(h.createSession).toHaveBeenCalledTimes(1);
    await end(h, 'broken');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(text(h, 'patch-diff-none')).toContain('No Candidate_Patch applies');
    expect(must(h.container, 'measured-difference').getAttribute('data-kind')).toBe('no-patched-run');
    expect(q(h.container, 'patched-vs-expectation')).toBeNull();
    expect(h.collector.recordsFor(RECIPIENT_PATCHED_PLAYER_ID)).toHaveLength(0);
  }, 30_000);
  it('a fatal hls.js error finishes that side and is reported', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    await act(async () => {
      fakeHlsOf(sessionOf(h, RECIPIENT_BROKEN_PLAYER_ID)).emit('hlsError', { fatal: true, details: 'manifestLoadError' });
    });
    expect(stateOf(h)).toBe('replaying');
    await end(h, 'patched');
    await until(() => stateOf(h) === 'compared', 'compared');
    expect(text(h, 'reveal-replay-notes')).toContain('fatal hls.js error (manifestLoadError)');
  }, 30_000);
  it('the timeout guard finishes a stalled replay as timed out, not as ended', async () => {
    const h = await open({ hash: F1_HASH, timeoutMs: 60 });
    await start(h);
    await until(() => stateOf(h) === 'compared', 'compared after the timeout', 300);
    expect(text(h, 'reveal-replay-notes')).toContain('Broken run timed out');
    expect(text(h, 'reveal-replay-notes')).toContain('Patched run timed out');
    expect(h.collector.records.some((r) => r.kind === 'media-event' && r.name === 'ended')).toBe(false);
  }, 30_000);
  it('cleans up on unmount: sessions destroyed, telemetry cleared, no stray listeners reporting', async () => {
    const h = await open({ hash: F1_HASH });
    await start(h);
    const [a, b] = [sessionOf(h, RECIPIENT_BROKEN_PLAYER_ID), sessionOf(h, RECIPIENT_PATCHED_PLAYER_ID)];
    sample(attachEvidence(h, RECIPIENT_BROKEN_PLAYER_ID), hole());
    await h.unmount();
    expect(a.state).toBe('destroyed');
    expect(b.state).toBe('destroyed');
    expect(fakeHlsOf(a).destroyed).toBe(true);
    expect(fakeHlsOf(b).destroyed).toBe(true);
    expect(h.collector.recordsFor(RECIPIENT_BROKEN_PLAYER_ID)).toHaveLength(0);
    expect(h.collector.recordsFor(RECIPIENT_PATCHED_PLAYER_ID)).toHaveLength(0);
    expect(vi.mocked(compare)).not.toHaveBeenCalled();
    noNetwork();
  }, 30_000);
});

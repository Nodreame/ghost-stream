/**
 * F2, F4 and F5 experiment view tests (task 16.6; Requirements 9.2, 9.5, 9.6, 11.3 - 11.7, 12.3 - 12.6, 20.3;
 * Architecture Invariant 2).
 *
 * Real pieces: the bundled donors, Core's grafter, the real runner, the real `createPlayerSession`, the real
 * Virtual_Loader, the shared `TelemetryCollector`, and the React views. Faked, because happy-dom has no Media
 * Source Extensions: the `Hls` class (through the same DI seam the engine has) and the media element's frame
 * callback, `buffered` ranges and `currentTime` setter. Evidence is injected only through the hooks the
 * collector reads in a browser.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { buildF4PresetRecipe, buildF4Recipe, graftGhostStream, isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { createPinnedRuntime, createPlayerSession } from '../player';
import type { PinnedHlsClass, PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import { TelemetryCollector } from '../telemetry';
import type { PerformanceSource, TelemetryRecord } from '../telemetry';
import { TelemetryProvider } from '../telemetry/react';
import { AppShell, WorkbenchProvider, createWorkbenchStore } from '../ui';
import type { WorkbenchStore } from '../ui';
import { InitialStateProvider } from '../ui/use-initial-state';
import {
  ExperimentRunnerProvider,
  F2View,
  F4View,
  F5View,
  getExperimentView,
  registerAllExperimentViews,
} from '../experiments';
import type { ExperimentViewProps, FaultId } from '../experiments';
import type { CreateTrialSession } from '../experiments/views/runner';
import { deriveF4Target } from '../experiments/views/f4-target';
import { f5PlayerId } from '../experiments/views/f5-view';
import {
  HYPOTHESIS_LABEL,
  compareReadings,
  evaluateThresholdHypothesis,
  jumpOutcome,
  measureSeek,
  readPlayer,
  sameMediaTime,
  sameNumber,
} from '../experiments/views/measure';
import type { JumpOutcome } from '../experiments/views/measure';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------------------------
// Fakes

const EVENTS = {
  MANIFEST_PARSED: 'hlsManifestParsed',
  ERROR: 'hlsError',
  FRAG_PARSED: 'hlsFragParsed',
  FRAG_LOADED: 'hlsFragLoaded',
  FRAG_CHANGED: 'hlsFragChanged',
  BUFFER_APPENDED: 'hlsBufferAppended',
};

interface FakeHlsInstance {
  readonly config: Record<string, unknown>;
  destroyed: boolean;
  emit(event: string, data?: unknown): void;
}

function makeFakeRuntime(version: RuntimeVersion, supported = true) {
  class FakeHls implements FakeHlsInstance {
    static version = version;
    static Events = EVENTS;
    static ErrorDetails = {};
    static isSupported = (): boolean => supported;
    readonly handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
    destroyed = false;
    constructor(readonly config: Record<string, unknown>) {}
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
    loadSource(): void {}
    attachMedia(): void {}
    destroy(): void {
      this.destroyed = true;
      this.handlers.clear();
    }
  }
  const made = createPinnedRuntime(version, FakeHls as unknown as PinnedHlsClass);
  if (!made.ok) throw new Error('fake runtime must match its own version');
  return made.value as PinnedRuntime;
}

/** The parts of one media element a browser would drive: frames, `buffered`, `currentTime`. */
interface VideoRig {
  readonly video: HTMLVideoElement;
  /** `currentTime` writes, in order. */
  readonly writes: number[];
  present(mediaTime: number): void;
  /** Sets `buffered` and lets the collector sample it, as a `progress` event does. */
  buffer(ranges: Array<[number, number]>): void;
  fire(type: string): void;
}

function instrument(video: HTMLVideoElement): VideoRig {
  let frame: ((now: number, metadata: { mediaTime: number; presentationTime: number }) => void) | null = null;
  let ranges: Array<[number, number]> = [];
  let time = 0;
  const writes: number[] = [];
  const v = video as unknown as Record<string, unknown>;
  v['requestVideoFrameCallback'] = (cb: typeof frame): number => {
    frame = cb;
    return 1;
  };
  v['cancelVideoFrameCallback'] = (): void => {
    frame = null;
  };
  Object.defineProperty(video, 'buffered', {
    configurable: true,
    get: () => ({ length: ranges.length, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1] }),
  });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => time,
    set: (value: number) => {
      writes.push(value);
      time = value;
    },
  });
  return {
    video,
    writes,
    present(mediaTime) {
      const cb = frame;
      cb?.(0, { mediaTime, presentationTime: 0 });
    },
    buffer(next) {
      ranges = next;
      video.dispatchEvent(new Event('progress'));
    },
    fire(type) {
      video.dispatchEvent(new Event(type));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Harness

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

interface Rig {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly collector: TelemetryCollector;
  readonly store: WorkbenchStore;
  readonly sessions: PlayerSession[];
  readonly rigs: Map<string, VideoRig>;
  readonly createSession: ReturnType<typeof vi.fn<CreateTrialSession>>;
  readonly loadRuntime: ReturnType<typeof vi.fn>;
  readonly unmount: () => Promise<void>;
}

const open: Rig[] = [];
const unmountedRigs = new WeakSet<Rig>();

interface MountOptions {
  readonly supported?: boolean;
  readonly maxRunMs?: number;
  readonly loadRuntime?: (version: RuntimeVersion) => Promise<unknown>;
  readonly runtime?: RuntimeVersion;
}

async function mountView(View: ComponentType<ExperimentViewProps>, faultId: FaultId, options: MountOptions = {}): Promise<Rig> {
  const runtimes = {
    '1.6.13': makeFakeRuntime('1.6.13', options.supported ?? true),
    '1.7.4': makeFakeRuntime('1.7.4', options.supported ?? true),
  };
  const loadRuntime = vi.fn(options.loadRuntime ?? (async (version: RuntimeVersion) => ({ ok: true, value: runtimes[version] })));
  const sessions: PlayerSession[] = [];
  const rigs = new Map<string, VideoRig>();
  const createSession = vi.fn<CreateTrialSession>((sessionOptions) => {
    const video = document.createElement('video');
    rigs.set(sessionOptions.playerId, instrument(video));
    const result = createPlayerSession({ ...sessionOptions, videoElement: video });
    if (result.ok) sessions.push(result.value);
    return result;
  });
  let t = 0;
  const collector = new TelemetryCollector({ now: () => (t += 1) });
  const store = createWorkbenchStore(options.runtime !== undefined ? { runtime: options.runtime } : {});
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <TelemetryProvider collector={collector}>
        <WorkbenchProvider store={store}>
          <InitialStateProvider value={{ status: 'ready', state }}>
            <ExperimentRunnerProvider
              value={{
                loadRuntime: loadRuntime as never,
                createSession,
                ...(options.maxRunMs !== undefined ? { maxRunMs: options.maxRunMs } : {}),
              }}
            >
              <View faultId={faultId} />
            </ExperimentRunnerProvider>
          </InitialStateProvider>
        </WorkbenchProvider>
      </TelemetryProvider>,
    );
  });
  const rig: Rig = {
    container,
    root,
    collector,
    store,
    sessions,
    rigs,
    createSession,
    loadRuntime,
    unmount: async () => {
      if (unmountedRigs.has(rig)) return;
      unmountedRigs.add(rig);
      await act(async () => root.unmount());
      container.remove();
    },
  };
  open.push(rig);
  await settle();
  return rig;
}

afterEach(async () => {
  for (const rig of open.splice(0)) await rig.unmount();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(ms = 30): Promise<void> {
  await act(async () => {
    await sleep(ms);
  });
}
/** Telemetry hooks coalesce updates for 100 ms, so a readout check waits a little longer. */
const settleTelemetry = (): Promise<void> => settle(160);
async function waitFor(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(20);
  }
}

const q = (rig: Rig, id: string): HTMLElement | null => rig.container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must(rig: Rig, id: string): HTMLElement {
  const el = q(rig, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const text = (rig: Rig, id: string): string => must(rig, id).textContent ?? '';
async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}

const sessionOf = (rig: Rig, playerId: string): PlayerSession => {
  const found = [...rig.sessions].reverse().find((s) => s.id === playerId && s.state !== 'destroyed');
  if (found === undefined) throw new Error(`no live ${playerId} session`);
  return found;
};
const hlsOf = (session: PlayerSession): FakeHlsInstance => session.hls as unknown as FakeHlsInstance;
const rigOf = (rig: Rig, playerId: string): VideoRig => {
  const found = rig.rigs.get(playerId);
  if (found === undefined) throw new Error(`no video rig for ${playerId}`);
  return found;
};

/** Presses Run and waits for `count` live sessions. */
async function run(rig: Rig, prefix: string, count: number): Promise<void> {
  await click(must(rig, `${prefix}-run`));
  await waitFor(() => rig.sessions.filter((s) => s.state !== 'destroyed').length >= count, `${count} sessions`);
  await settle();
}

/** Drives one request through the session's real Virtual_Loader, the way `hls.js` would. */
async function requestFile(session: PlayerSession, path: string): Promise<'ok' | 'error'> {
  const hls = hlsOf(session);
  const Loader = session.loaderClass;
  let outcome: 'ok' | 'error' = 'error';
  // Inside `act`, because the loader hook updates the view synchronously from `load()`.
  await act(async () => {
    outcome = await new Promise<'ok' | 'error'>((resolve) => {
      new Loader().load(
        { url: path, responseType: 'arraybuffer', rangeStart: 0, rangeEnd: 0 } as never,
        {} as never,
        {
          onSuccess: () => resolve('ok'),
          onError: (error: { code: number; text: string }) => {
            // What hls.js does with a loader failure: an ERROR event carrying the loader's response.
            hls.emit(EVENTS.ERROR, {
              type: 'networkError',
              details: 'fragLoadError',
              fatal: false,
              response: { code: error.code, text: error.text },
            });
            resolve('error');
          },
          onTimeout: () => resolve('error'),
        } as never,
      );
    });
  });
  return outcome;
}

// ---------------------------------------------------------------------------------------------
// Pure readouts

describe('seek and comparison readouts', () => {
  const base = { runtimeVersion: '1.7.4' as const, playerId: 'p', t: 0 };
  const stimulus = (seq: number, target = 4.5): TelemetryRecord => ({
    ...base,
    seq,
    layer: 'player',
    kind: 'stimulus',
    action: 'seek',
    requestedBy: 'F4-cold-trial',
    targetTime: target,
  });
  const changed = (seq: number, sn: number): TelemetryRecord => ({
    ...base,
    seq,
    layer: 'player',
    kind: 'hls-event',
    name: 'hlsFragChanged',
    summary: { fragSn: sn },
  });
  const frame = (seq: number, mediaTime: number): TelemetryRecord => ({
    ...base,
    seq,
    layer: 'observable',
    kind: 'rvfc',
    mediaTime,
    presentationTime: 0,
  });
  const seeked = (seq: number): TelemetryRecord => ({
    ...base,
    seq,
    layer: 'player',
    kind: 'media-event',
    name: 'seeked',
    currentTime: 4.5,
  });

  it('counts only records after the stimulus, and frames only after seeked', () => {
    const records = [changed(0, 0), frame(1, 0.4), stimulus(2), frame(3, 0.5), changed(4, 2), seeked(5), frame(6, 5.0), frame(7, 5.04)];
    const m = measureSeek(records, 'p');
    expect(m.stimulus).toEqual({ seq: 2, targetTime: 4.5, requestedBy: 'F4-cold-trial' });
    expect(m.stimulusCount).toBe(1);
    expect(m.selectedSn).toBe(2); // the sn recorded before the stimulus (0) never counts
    expect(m.firstFrameMediaTime).toBe(5.0); // the frame between stimulus and seeked (0.5) never counts
    expect(m.seekedRecorded).toBe(true);
  });

  it('reports nothing before a stimulus exists', () => {
    const m = measureSeek([changed(0, 0), frame(1, 0.1)], 'p');
    expect(m).toMatchObject({ stimulus: null, selectedSn: null, firstFrameMediaTime: null, stimulusCount: 0 });
  });

  it('is divergent only when both values exist and differ', () => {
    expect(compareReadings(null, 2, sameNumber)).toBe('not-measured');
    expect(compareReadings(2, null, sameNumber)).toBe('not-measured');
    expect(compareReadings(2, 2, sameNumber)).toBe('same');
    expect(compareReadings(1, 2, sameNumber)).toBe('divergent');
    expect(compareReadings(5.0, 5.0001, sameMediaTime)).toBe('same');
    expect(compareReadings(5.0, 4.5, sameMediaTime)).toBe('divergent');
  });

  it('derives the F4 seek target from the recipe: the midpoint of the first differing bound', () => {
    const f4 = state.donors.byId['donor-video-2s']!;
    const preset = graftGhostStream(buildF4PresetRecipe(), f4);
    if (isTypedError(preset)) throw new Error('graft failed');
    const target = deriveF4Target(preset);
    expect(target).toMatchObject({ targetS: 4.5, boundaryIndex: 1, playlistBoundS: 4, mediaBoundS: 5 });
    expect(target?.predictedPlaylistSegment).toBe(2);
    expect(target?.predictedMediaSegment).toBe(1);
    const aligned = graftGhostStream(buildF4Recipe(), f4);
    if (isTypedError(aligned)) throw new Error('graft failed');
    expect(deriveF4Target(aligned)).toBeNull();
  });
});

describe('F5 outcome and threshold hypothesis', () => {
  const readout = (holes: Array<[number, number]>, withData = true) => ({
    ...readPlayer([], 'x'),
    buffered: { latest: withData ? ([[0, 8]] as const) : null, samplesWithData: withData ? 1 : 0, holes },
  });

  it('is absorbed only when the run ended, data exists, and no hole was recorded', () => {
    expect(jumpOutcome(readout([]), 'ended')).toBe('absorbed');
    expect(jumpOutcome(readout([]), 'running')).toBe('not-measured');
    expect(jumpOutcome(readout([]), 'timed-out')).toBe('not-measured');
    expect(jumpOutcome(readout([]), 'error')).toBe('not-measured');
    expect(jumpOutcome(readout([]), null)).toBe('not-measured');
    expect(jumpOutcome(readout([], false), 'ended')).toBe('not-measured');
    expect(jumpOutcome(readout([[2, 32]]), 'running')).toBe('hole-observed');
    expect(jumpOutcome(readout([[2, 32]]), 'ended')).toBe('hole-observed');
  });

  it('stays a hypothesis until both runtimes are measured, and never assumes they differ', () => {
    const outcomes = (a: JumpOutcome, b: JumpOutcome) => ({ '1.6.13': a, '1.7.4': b });
    expect(evaluateThresholdHypothesis(outcomes('not-measured', 'not-measured')).label).toBe(HYPOTHESIS_LABEL);
    expect(evaluateThresholdHypothesis(outcomes('absorbed', 'not-measured')).kind).toBe('hypothesis');
    expect(evaluateThresholdHypothesis(outcomes('not-measured', 'hole-observed')).kind).toBe('hypothesis');
    const differing = evaluateThresholdHypothesis(outcomes('absorbed', 'hole-observed'));
    expect(differing.kind).toBe('supported');
    expect(differing.detail).toBe('1.6.13: absorbed; 1.7.4: hole observed');
    const same = evaluateThresholdHypothesis(outcomes('absorbed', 'absorbed'));
    expect(same.kind).toBe('not-supported');
    expect(same.label).toBe('not supported by this run');
  });
});

// ---------------------------------------------------------------------------------------------
// F2

describe('F2 view', () => {
  it('is idle and honest before Run: a real Run button, nothing measured, no session', async () => {
    const rig = await mountView(F2View, 'F2');
    const button = must(rig, 'f2-run') as HTMLButtonElement;
    expect(button.tagName).toBe('BUTTON');
    expect(button.disabled).toBe(false);
    expect(must(rig, 'f2-status').getAttribute('data-phase')).toBe('idle');
    expect(text(rig, 'f2-label-phantom')).toBe('not measured');
    expect(text(rig, 'f2-label-missing')).toBe('not measured');
    expect(rig.createSession).not.toHaveBeenCalled();
    expect(rig.loadRuntime).not.toHaveBeenCalled();
  });

  it('creates two independent sessions with distinct virtual file maps, the missing segment absent', async () => {
    const rig = await mountView(F2View, 'F2');
    await run(rig, 'f2', 2);
    expect(rig.loadRuntime).toHaveBeenCalledWith('1.7.4');
    const phantom = rig.createSession.mock.calls.map((c) => c[0]).find((o) => o.playerId === 'f2-phantom')!;
    const missing = rig.createSession.mock.calls.map((c) => c[0]).find((o) => o.playerId === 'f2-missing')!;
    expect(phantom.vfs).not.toBe(missing.vfs);
    expect(sessionOf(rig, 'f2-phantom').video).not.toBe(sessionOf(rig, 'f2-missing').video);
    expect(hlsOf(sessionOf(rig, 'f2-phantom'))).not.toBe(hlsOf(sessionOf(rig, 'f2-missing')));
    expect(phantom.loaderHooks).not.toBe(missing.loaderHooks);
    // Segment 2 exists for the phantom gap and is omitted for the counter-example.
    expect(phantom.vfs.has('f2-phantom/s2.m4s')).toBe(true);
    expect(missing.vfs.has('f2-missing/s2.m4s')).toBe(false);
    expect(missing.vfs.has('f2-missing/s1.m4s')).toBe(true);
    // The phantom playlist carries the tag, the missing one does not.
    const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);
    expect(decode(phantom.vfs.get('f2-phantom/index.m3u8'))).toContain('#EXT-X-GAP');
    expect(decode(missing.vfs.get('f2-missing/index.m3u8'))).not.toContain('#EXT-X-GAP');
    expect(must(rig, 'f2-video-phantom').contains(sessionOf(rig, 'f2-phantom').video)).toBe(true);
    expect(must(rig, 'f2-video-missing').contains(sessionOf(rig, 'f2-missing').video)).toBe(true);
    // Nothing is observed yet, and no label claims it.
    expect(text(rig, 'f2-label-phantom')).toBe('structurally present, not observed');
    expect(text(rig, 'f2-label-missing')).toBe('structurally present, not observed');
  });

  it('flips the phantom label only on a fragGap record, and shows the zero loader requests of the tagged segment', async () => {
    const rig = await mountView(F2View, 'F2');
    await run(rig, 'f2', 2);
    const phantom = sessionOf(rig, 'f2-phantom');
    // hls.js fetches the other segments and, for the tagged one, only reports fragGap.
    expect(await requestFile(phantom, 'f2-phantom/s1.m4s')).toBe('ok');
    expect(await requestFile(phantom, 'f2-phantom/s3.m4s')).toBe('ok');
    await settleTelemetry();
    expect(text(rig, 'f2-label-phantom')).toBe('structurally present, not observed');
    expect(text(rig, 'f2-requests-phantom')).toContain('segment s2 requested');
    expect(text(rig, 'f2-requests-phantom')).toContain('0 times');

    await act(async () => {
      hlsOf(phantom).emit(EVENTS.ERROR, { type: 'mediaError', details: 'fragGap', fatal: false, frag: { sn: 1 } });
    });
    await settleTelemetry();
    expect(text(rig, 'f2-label-phantom')).toBe('REPRODUCED (player evidence)');
    expect(must(rig, 'f2-label-phantom').getAttribute('data-reproduced')).toBe('true');
    expect(text(rig, 'f2-fraggap-phantom')).toContain('recorded ×1');
    expect(text(rig, 'f2-requests-phantom')).toContain('0 times');
    expect(text(rig, 'f2-requests-all-phantom')).toContain('s1.m4s ×1');
    // The counter-example is untouched by the phantom player's event.
    expect(text(rig, 'f2-label-missing')).toBe('structurally present, not observed');
  });

  it('flips the missing label only on the loader diagnostic, and shows the diagnostic text and the error event', async () => {
    const rig = await mountView(F2View, 'F2');
    await run(rig, 'f2', 2);
    const missing = sessionOf(rig, 'f2-missing');
    expect(await requestFile(missing, 'f2-missing/s1.m4s')).toBe('ok');
    expect(await requestFile(missing, 'f2-missing/s2.m4s')).toBe('error');
    await settleTelemetry();
    expect(text(rig, 'f2-label-missing')).toBe('REPRODUCED (player evidence)');
    expect(text(rig, 'f2-diagnostic-missing')).toContain('missing URI: f2-missing/s2.m4s');
    expect(text(rig, 'f2-error-event-missing')).toContain('fragLoadError');
    expect(text(rig, 'f2-requests-missing')).toContain('segment s2 requested');
    expect(text(rig, 'f2-requests-missing')).toContain('1 time');
    const records = rig.collector.recordsFor('f2-missing');
    expect(records.filter((r) => r.kind === 'loader-error')).toHaveLength(1);
    // The phantom player is untouched by the missing player's failure.
    expect(text(rig, 'f2-label-phantom')).toBe('structurally present, not observed');
    expect(rig.collector.recordsFor('f2-phantom').some((r) => r.kind === 'loader-error')).toBe(false);
  });

  it('replays only the phantom player on the patched output when the patch is toggled', async () => {
    const rig = await mountView(F2View, 'F2');
    await run(rig, 'f2', 2);
    const phantomBefore = sessionOf(rig, 'f2-phantom');
    const missingBefore = sessionOf(rig, 'f2-missing');
    await act(async () => {
      hlsOf(phantomBefore).emit(EVENTS.ERROR, { type: 'mediaError', details: 'fragGap', fatal: false, frag: { sn: 1 } });
    });
    await settleTelemetry();
    expect(text(rig, 'f2-label-phantom')).toBe('REPRODUCED (player evidence)');
    const callsBefore = rig.createSession.mock.calls.length;

    await click(must(rig, 'f2-patch-toggle'));
    await waitFor(() => rig.createSession.mock.calls.length === callsBefore + 1, 'one new session');
    await settle();

    const last = rig.createSession.mock.calls[callsBefore]![0];
    expect(last.playerId).toBe('f2-phantom');
    expect(new TextDecoder().decode(last.vfs.get('f2-phantom-patched/index.m3u8'))).not.toContain('#EXT-X-GAP');
    expect(phantomBefore.state).toBe('destroyed');
    expect(missingBefore.state).toBe('started'); // the other player keeps its session
    expect(sessionOf(rig, 'f2-missing')).toBe(missingBefore);
    expect(sessionOf(rig, 'f2-phantom')).not.toBe(phantomBefore);
    expect(must(rig, 'f2-patch-toggle').getAttribute('aria-pressed')).toBe('true');
    // The old fragGap record went with the old session, so the patched run starts unlabelled.
    await settleTelemetry();
    expect(text(rig, 'f2-label-phantom')).toBe('fragGap not observed (patched output)');
  });

  it('shows the honest unsupported message and creates no session without Media Source Extensions', async () => {
    const rig = await mountView(F2View, 'F2', { supported: false });
    await click(must(rig, 'f2-run'));
    await settle();
    expect(rig.createSession).not.toHaveBeenCalled();
    expect(text(rig, 'f2-error')).toContain('lacks Media Source Extensions');
    expect(must(rig, 'f2-error').getAttribute('role')).toBe('alert');
    expect(must(rig, 'f2-status').getAttribute('data-phase')).toBe('error');
    expect(rig.collector.records).toHaveLength(0);
  });

  it('reports loading while the runtime loads and disables Run meanwhile', async () => {
    let release: (value: unknown) => void = () => undefined;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const rig = await mountView(F2View, 'F2', {
      loadRuntime: async (version) => {
        await gate;
        return { ok: true, value: makeFakeRuntime(version) };
      },
    });
    await click(must(rig, 'f2-run'));
    expect(must(rig, 'f2-status').getAttribute('data-phase')).toBe('loading-runtime');
    expect((must(rig, 'f2-run') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      release(undefined);
    });
    await waitFor(() => rig.sessions.length === 2, 'two sessions');
    await settle();
    expect(must(rig, 'f2-status').getAttribute('data-phase')).toBe('running');
  });

  it('marks a trial timed-out when playback never ends, and cleans up on unmount', async () => {
    const rig = await mountView(F2View, 'F2', { maxRunMs: 60 });
    await run(rig, 'f2', 2);
    await settle(120);
    expect(text(rig, 'f2-phase-phantom')).toBe('timed out');
    expect(must(rig, 'f2-status').getAttribute('data-phase')).toBe('finished');

    const sessions = [...rig.sessions];
    expect(sessions.every((s) => s.state === 'started')).toBe(true);
    await rig.unmount();
    expect(sessions.every((s) => s.state === 'destroyed')).toBe(true);
    expect(sessions.every((s) => !s.video.isConnected)).toBe(true);
    expect(rig.collector.records).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// F4

/** Runs the F4 view to the point where both trials exist. */
async function runF4(rig: Rig): Promise<{ cold: PlayerSession; warm: PlayerSession }> {
  await run(rig, 'f4', 2);
  return { cold: sessionOf(rig, 'f4-cold'), warm: sessionOf(rig, 'f4-warm') };
}

const seekStimuli = (rig: Rig, playerId: string) =>
  rig.collector.recordsFor(playerId).filter((r) => r.kind === 'stimulus' && r.action === 'seek');

describe('F4 view', () => {
  it('derives the target from the recipe and shows it before any trial runs', async () => {
    const rig = await mountView(F4View, 'F4');
    expect(text(rig, 'f4-target-value')).toBe('seek target 4.500 s');
    expect(text(rig, 'f4-target-derivation')).toContain('4.00 s by cumulative EXTINF');
    expect(text(rig, 'f4-target-derivation')).toContain('5.00 s by cumulative media duration');
    expect(text(rig, 'f4-prediction')).toContain('prediction, not a result');
    expect(text(rig, 'f4-compare-segment-result')).toBe('not measured');
    expect(text(rig, 'f4-compare-frame-result')).toBe('not measured');
    expect(rig.createSession).not.toHaveBeenCalled();
  });

  it('opens a distinct fresh session per trial, each on its own virtual file map', async () => {
    const rig = await mountView(F4View, 'F4');
    const { cold, warm } = await runF4(rig);
    expect(cold).not.toBe(warm);
    expect(cold.id).toBe('f4-cold');
    expect(warm.id).toBe('f4-warm');
    expect(cold.vfs).not.toBe(warm.vfs);
    expect(cold.video).not.toBe(warm.video);
    expect(hlsOf(cold)).not.toBe(hlsOf(warm));
    // No seek before the trial's own trigger.
    expect(rigOf(rig, 'f4-cold').writes).toEqual([]);
    expect(rigOf(rig, 'f4-warm').writes).toEqual([]);
  });

  it('the cold trial requests exactly one seek, at MANIFEST_PARSED, to the recipe-derived target, as a recorded stimulus', async () => {
    const rig = await mountView(F4View, 'F4');
    const { cold } = await runF4(rig);
    await act(async () => {
      hlsOf(cold).emit(EVENTS.MANIFEST_PARSED, {});
      hlsOf(cold).emit(EVENTS.MANIFEST_PARSED, {}); // a repeated event never seeks again
    });
    expect(rigOf(rig, 'f4-cold').writes).toEqual([4.5]);
    const stimuli = seekStimuli(rig, 'f4-cold');
    expect(stimuli).toHaveLength(1);
    expect(stimuli[0]).toMatchObject({ kind: 'stimulus', requestedBy: 'F4-cold-trial', targetTime: 4.5, layer: 'player' });
    // The warm player is neither seeked nor given a stimulus by the cold trial's event.
    expect(rigOf(rig, 'f4-warm').writes).toEqual([]);
    expect(seekStimuli(rig, 'f4-warm')).toHaveLength(0);
  });

  it('the warm trial seeks once, only after every segment was parsed by its own player, to the same target', async () => {
    const rig = await mountView(F4View, 'F4');
    const { cold, warm } = await runF4(rig);
    // Events of the cold player never count toward the warm trial.
    await act(async () => {
      for (let sn = 0; sn < 4; sn++) hlsOf(cold).emit(EVENTS.FRAG_PARSED, { frag: { sn } });
      hlsOf(warm).emit(EVENTS.MANIFEST_PARSED, {});
    });
    expect(rigOf(rig, 'f4-warm').writes).toEqual([]);
    await act(async () => {
      for (let sn = 0; sn < 3; sn++) hlsOf(warm).emit(EVENTS.FRAG_PARSED, { frag: { sn } });
    });
    expect(rigOf(rig, 'f4-warm').writes).toEqual([]); // three of four parsed: not warm yet
    await act(async () => {
      hlsOf(warm).emit(EVENTS.FRAG_PARSED, { frag: { sn: 3 } });
      hlsOf(warm).emit(EVENTS.FRAG_PARSED, { frag: { sn: 3 } });
    });
    expect(rigOf(rig, 'f4-warm').writes).toEqual([4.5]);
    expect(seekStimuli(rig, 'f4-warm')).toHaveLength(1);
    expect(seekStimuli(rig, 'f4-warm')[0]).toMatchObject({ requestedBy: 'F4-warm-trial', targetTime: 4.5 });
    // Both trials used the same constant, and the cold trial never seeked.
    expect(rigOf(rig, 'f4-cold').writes).toEqual([]);
  });

  /** Plays both trials through a seek and returns after the readouts settled. */
  async function measure(rig: Rig, cold: { sn: number; frame: number }, warm: { sn: number; frame: number }): Promise<void> {
    const coldSession = sessionOf(rig, 'f4-cold');
    const warmSession = sessionOf(rig, 'f4-warm');
    await act(async () => {
      hlsOf(coldSession).emit(EVENTS.MANIFEST_PARSED, {});
      for (let sn = 0; sn < 4; sn++) hlsOf(warmSession).emit(EVENTS.FRAG_PARSED, { frag: { sn } });
    });
    await act(async () => {
      for (const [id, session, reading] of [
        ['f4-cold', coldSession, cold],
        ['f4-warm', warmSession, warm],
      ] as const) {
        hlsOf(session).emit(EVENTS.FRAG_CHANGED, { frag: { sn: reading.sn } });
        rigOf(rig, id).fire('seeked');
        rigOf(rig, id).present(reading.frame);
      }
    });
    await settleTelemetry();
  }

  it('marks the pair divergent only when the measured values differ', async () => {
    const rig = await mountView(F4View, 'F4');
    await runF4(rig);
    await measure(rig, { sn: 3, frame: 5.0 }, { sn: 2, frame: 4.5 });
    expect(text(rig, 'f4-selected-cold')).toContain('sn 3 (segment 3)');
    expect(text(rig, 'f4-selected-warm')).toContain('sn 2 (segment 2)');
    expect(text(rig, 'f4-compare-segment-result')).toBe('divergent');
    expect(must(rig, 'f4-compare-segment').getAttribute('data-comparison')).toBe('divergent');
    expect(text(rig, 'f4-compare-frame-result')).toBe('divergent');
    expect(text(rig, 'f4-compare-frame-cold')).toBe('5.000 s');
    expect(text(rig, 'f4-compare-frame-warm')).toBe('4.500 s');
  });

  it('marks the pair same, not divergent, when the values are equal', async () => {
    const rig = await mountView(F4View, 'F4');
    await runF4(rig);
    await measure(rig, { sn: 1, frame: 4.5 }, { sn: 1, frame: 4.5 });
    expect(text(rig, 'f4-compare-segment-result')).toBe('same');
    expect(text(rig, 'f4-compare-frame-result')).toBe('same');
  });

  it('says not measured while one of the two values is missing', async () => {
    const rig = await mountView(F4View, 'F4');
    const { cold } = await runF4(rig);
    await act(async () => {
      hlsOf(cold).emit(EVENTS.MANIFEST_PARSED, {});
      hlsOf(cold).emit(EVENTS.FRAG_CHANGED, { frag: { sn: 2 } });
    });
    await settleTelemetry();
    expect(text(rig, 'f4-selected-cold')).toContain('sn 2');
    expect(text(rig, 'f4-selected-warm-value')).toBe('not measured');
    expect(text(rig, 'f4-compare-segment-result')).toBe('not measured');
    expect(text(rig, 'f4-compare-frame-result')).toBe('not measured');
  });

  it('is deterministic: a rerun creates two fresh sessions and destroys the old ones', async () => {
    const rig = await mountView(F4View, 'F4');
    const first = await runF4(rig);
    await click(must(rig, 'f4-run'));
    await waitFor(() => rig.sessions.length === 4, 'four sessions');
    await settle();
    expect(first.cold.state).toBe('destroyed');
    expect(first.warm.state).toBe('destroyed');
    expect(sessionOf(rig, 'f4-cold')).not.toBe(first.cold);
    expect(rig.sessions.filter((s) => s.state !== 'destroyed')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
// F5

const F5_IDS = (version: RuntimeVersion): string[] => [
  f5PlayerId('control', version),
  f5PlayerId('absorbed', version),
  f5PlayerId('boundary', version),
];

describe('F5 view', () => {
  it('creates independent sessions for BOTH pinned runtimes on the same outputs, plus the F1 control', async () => {
    const rig = await mountView(F5View, 'F5');
    await run(rig, 'f5', 6);
    expect(rig.loadRuntime).toHaveBeenCalledWith('1.7.4');
    expect(rig.loadRuntime).toHaveBeenCalledWith('1.6.13');
    const calls = rig.createSession.mock.calls.map((c) => c[0]);
    expect(calls.map((c) => c.playerId).sort()).toEqual([...F5_IDS('1.7.4'), ...F5_IDS('1.6.13')].sort());
    expect(f5PlayerId('boundary', '1.7.4')).toBe('f5-boundary-1.7.4');
    expect(f5PlayerId('absorbed', '1.6.13')).toBe('f5-absorbed-1.6.13');
    for (const call of calls) expect(call.runtime.version).toBe(call.playerId.endsWith('1.6.13') ? '1.6.13' : '1.7.4');
    expect(new Set(calls.map((c) => c.vfs)).size).toBe(6); // six distinct virtual file maps
    expect(new Set(rig.sessions.map((s) => s.video)).size).toBe(6);
    // The same case on the two runtimes has the same bytes in separate maps.
    const a = calls.find((c) => c.playerId === 'f5-boundary-1.7.4')!;
    const b = calls.find((c) => c.playerId === 'f5-boundary-1.6.13')!;
    expect(a.vfs).not.toBe(b.vfs);
    const playlist = (c: typeof a, dir: string): string => new TextDecoder().decode(c.vfs.get(`${dir}/index.m3u8`));
    expect(playlist(a, 'f5-boundary-1.7.4')).toBe(playlist(b, 'f5-boundary-1.6.13'));
    // Negative control pairing: the F1 control is shown next to both F5 cases.
    for (const v of ['1.7.4', '1.6.13']) {
      expect(must(rig, `f5-card-control-${v}`)).toBeTruthy();
      expect(text(rig, `f5-pair-control-${v}`)).toBe('not measured');
    }
    expect(text(rig, 'f5-pairing')).toContain('Negative control pairing: F1 and F5');
  });

  it('labels absorbed only after the run ended with data and no hole, and hole observed when a hole was recorded', async () => {
    const rig = await mountView(F5View, 'F5');
    await run(rig, 'f5', 6);
    const absorbedId = 'f5-absorbed-1.7.4';
    const holeId = 'f5-absorbed-1.6.13';

    // Data and no hole, but the run has not ended: not measured.
    rigOf(rig, absorbedId).buffer([[0, 8]]);
    await settleTelemetry();
    expect(text(rig, 'f5-outcome-absorbed-1.7.4')).toBe('not measured');
    expect(text(rig, 'f5-buffered-absorbed-1.7.4-value')).toBe('[0.00, 8.00)');

    await act(async () => {
      rigOf(rig, absorbedId).fire('ended');
    });
    await settleTelemetry();
    expect(text(rig, 'f5-outcome-absorbed-1.7.4')).toBe('absorbed');
    expect(text(rig, 'f5-holes-absorbed-1.7.4-value')).toBe('none recorded');

    // A recorded hole is reported as such, even while the run is still going.
    rigOf(rig, holeId).buffer([[0, 2], [32, 34]]);
    await settleTelemetry();
    expect(text(rig, 'f5-outcome-absorbed-1.6.13')).toBe('hole observed');
    expect(text(rig, 'f5-holes-absorbed-1.6.13-value')).toContain('[2.00, 32.00)');
    // Players are independent: the first runtime's outcome did not change.
    expect(text(rig, 'f5-outcome-absorbed-1.7.4')).toBe('absorbed');
    // A run that ended with no data at all is not called absorbed.
    await act(async () => {
      rigOf(rig, f5PlayerId('control', '1.7.4')).fire('ended');
    });
    await settleTelemetry();
    expect(text(rig, 'f5-outcome-control-1.7.4')).toBe('not measured');
  });

  it('shows per runtime the buffered ranges, timestampOffset, events and mediaTime from its own player', async () => {
    const rig = await mountView(F5View, 'F5');
    await run(rig, 'f5', 6);
    const id = 'f5-boundary-1.6.13';
    const session = sessionOf(rig, id);
    rig.collector.recordTimestampOffset(session.context, 'video', { timestampOffset: 0 });
    rig.collector.recordTimestampOffset(session.context, 'video', { timestampOffset: 2 });
    await act(async () => {
      hlsOf(session).emit(EVENTS.FRAG_LOADED, { frag: { sn: 0 } });
      hlsOf(session).emit(EVENTS.FRAG_LOADED, { frag: { sn: 1 } });
      rigOf(rig, id).present(4.25);
    });
    rigOf(rig, id).buffer([[0, 2], [4, 6]]);
    await settleTelemetry();
    expect(text(rig, 'f5-offset-boundary-1.6.13-value')).toBe('video: 0.000 → 2.000');
    expect(text(rig, 'f5-events-boundary-1.6.13-value')).toContain('hlsFragLoaded ×2');
    expect(text(rig, 'f5-mediatime-boundary-1.6.13-value')).toContain('4.250 s');
    expect(text(rig, 'f5-buffered-boundary-1.6.13-value')).toBe('[0.00, 2.00) [4.00, 6.00)');
    // The other runtime's card shows none of it.
    expect(text(rig, 'f5-offset-boundary-1.7.4-value')).toBe('none recorded');
    expect(text(rig, 'f5-events-boundary-1.7.4-value')).toBe('none recorded');
    expect(text(rig, 'f5-mediatime-boundary-1.7.4-value')).toBe('not measured');
  });

  /** Ends the boundary run of both runtimes with the given buffered ranges. */
  async function finishBoundary(rig: Rig, ranges: Record<RuntimeVersion, Array<[number, number]>>): Promise<void> {
    for (const version of ['1.6.13', '1.7.4'] as const) {
      rigOf(rig, `f5-boundary-${version}`).buffer(ranges[version]);
    }
    await act(async () => {
      rigOf(rig, 'f5-boundary-1.6.13').fire('ended');
      rigOf(rig, 'f5-boundary-1.7.4').fire('ended');
    });
    await settleTelemetry();
  }

  it('keeps the threshold claim a hypothesis by default', async () => {
    const rig = await mountView(F5View, 'F5');
    expect(text(rig, 'f5-hypothesis-label')).toBe(HYPOTHESIS_LABEL);
    expect(must(rig, 'f5-hypothesis').getAttribute('data-verdict')).toBe('hypothesis');
    await run(rig, 'f5', 6);
    expect(text(rig, 'f5-hypothesis-label')).toBe(HYPOTHESIS_LABEL);
    // One runtime measured is not enough.
    rigOf(rig, 'f5-boundary-1.6.13').buffer([[0, 8]]);
    await act(async () => {
      rigOf(rig, 'f5-boundary-1.6.13').fire('ended');
    });
    await settleTelemetry();
    expect(text(rig, 'f5-hypothesis-label')).toBe(HYPOTHESIS_LABEL);
  });

  it('says supported only when the injected evidence of both runtimes differs at +2.00 s', async () => {
    const rig = await mountView(F5View, 'F5');
    await run(rig, 'f5', 6);
    await finishBoundary(rig, { '1.6.13': [[0, 8]], '1.7.4': [[0, 2], [4, 8]] });
    expect(must(rig, 'f5-hypothesis').getAttribute('data-verdict')).toBe('supported');
    expect(text(rig, 'f5-hypothesis-label')).toBe('supported by recorded evidence');
    expect(text(rig, 'f5-hypothesis-detail')).toContain('1.6.13: absorbed; 1.7.4: hole observed');
  });

  it('says not supported when both runtimes recorded the same outcome', async () => {
    const rig = await mountView(F5View, 'F5');
    await run(rig, 'f5', 6);
    await finishBoundary(rig, { '1.6.13': [[0, 8]], '1.7.4': [[0, 8]] });
    expect(must(rig, 'f5-hypothesis').getAttribute('data-verdict')).toBe('not-supported');
    expect(text(rig, 'f5-hypothesis-label')).toBe('not supported by this run');
  });

  it('never calls a run absorbed when it timed out, and stays a hypothesis', async () => {
    const rig = await mountView(F5View, 'F5', { maxRunMs: 60 });
    await run(rig, 'f5', 6);
    for (const version of ['1.6.13', '1.7.4'] as const) rigOf(rig, `f5-boundary-${version}`).buffer([[0, 8]]);
    await settle(120);
    await settleTelemetry();
    expect(text(rig, 'f5-phase-boundary-1.7.4')).toBe('timed out');
    expect(text(rig, 'f5-outcome-boundary-1.7.4')).toBe('not measured');
    expect(text(rig, 'f5-hypothesis-label')).toBe(HYPOTHESIS_LABEL);
  });

  it('makes no seek on any player and cleans up every session on unmount', async () => {
    const rig = await mountView(F5View, 'F5');
    await run(rig, 'f5', 6);
    for (const id of [...F5_IDS('1.7.4'), ...F5_IDS('1.6.13')]) expect(rigOf(rig, id).writes).toEqual([]);
    const sessions = [...rig.sessions];
    await rig.unmount();
    expect(sessions.every((s) => s.state === 'destroyed')).toBe(true);
    expect(rig.collector.records).toHaveLength(0);
  });

  it('reports the unsupported browser honestly and creates no session', async () => {
    const rig = await mountView(F5View, 'F5', { supported: false });
    await click(must(rig, 'f5-run'));
    await settle();
    expect(rig.createSession).not.toHaveBeenCalled();
    expect(text(rig, 'f5-error')).toContain('lacks Media Source Extensions');
  });
});

// ---------------------------------------------------------------------------------------------
// Runtime switch, registration, and static hygiene

describe('runtime switch', () => {
  it('destroys the views players and clears their telemetry, then waits for the next Run', async () => {
    const rig = await mountView(F2View, 'F2');
    await run(rig, 'f2', 2);
    const before = [...rig.sessions];
    await act(async () => {
      rig.store.setRuntime('1.6.13');
    });
    await settle();
    expect(before.every((s) => s.state === 'destroyed')).toBe(true);
    expect(rig.collector.records).toHaveLength(0);
    expect(must(rig, 'f2-status').getAttribute('data-phase')).toBe('idle');
    expect(rig.sessions).toHaveLength(2); // nothing new started on its own
    await run(rig, 'f2', 2);
    expect(rig.loadRuntime).toHaveBeenLastCalledWith('1.6.13');
  });
});

describe('registration', () => {
  const emptySource: PerformanceSource = { getEntries: () => [] };

  it('importing registers nothing, and registerAllExperimentViews registers and unregisters F2, F4 and F5', () => {
    expect(getExperimentView('F2')).toBeNull();
    const unregister = registerAllExperimentViews();
    expect(getExperimentView('F2')).toBe(F2View);
    expect(getExperimentView('F4')).toBe(F4View);
    expect(getExperimentView('F5')).toBe(F5View);
    expect(getExperimentView('F1')).toBeNull();
    expect(getExperimentView('F3')).toBeNull();
    unregister();
    expect(getExperimentView('F2')).toBeNull();
  });

  it('the app shell registers the views on mount, shows them in the panel, and unregisters on unmount', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const collector = new TelemetryCollector();
    await act(async () => {
      root.render(
        createElement(AppShell, {
          store: createWorkbenchStore(),
          telemetry: collector,
          loadInitialState: async () => state,
          performanceSource: emptySource,
          origin: 'http://localhost:3000',
        }),
      );
    });
    await settle();
    expect(getExperimentView('F4')).toBe(F4View);
    await click(container.querySelector<HTMLElement>('[data-testid="experiment-F4"]')!);
    expect(container.querySelector('[data-testid="f4-view"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="f4-run"]')).not.toBeNull();
    await click(container.querySelector<HTMLElement>('[data-testid="experiment-F1"]')!);
    expect(container.querySelector('[data-testid="experiment-view-slot"]')).toBeNull();
    await act(async () => root.unmount());
    container.remove();
    expect(getExperimentView('F4')).toBeNull();
  });
});

describe('source hygiene (static)', () => {
  const dir = join(process.cwd(), 'src/experiments');
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((name) => {
      const full = join(d, name);
      return statSync(full).isDirectory() ? walk(full) : /\.tsx?$/.test(name) ? [full] : [];
    });
  const strip = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const files = walk(dir).map((file) => ({ file: file.slice(dir.length + 1), code: strip(readFileSync(file, 'utf8')) }));

  it('has the expected view modules', () => {
    const names = files.map((f) => f.file);
    for (const expected of ['views/f2-view.tsx', 'views/f4-view.tsx', 'views/f5-view.tsx', 'views/runner.ts']) {
      expect(names).toContain(expected);
    }
  });

  it('never writes currentTime, never calls fastSeek, seek() or startLoad, and never touches the network', () => {
    for (const { file, code } of files) {
      expect(code, `${file} writes currentTime`).not.toMatch(/\.currentTime\s*=[^=]/);
      expect(code, `${file} uses fastSeek`).not.toMatch(/fastSeek/);
      expect(code, `${file} calls seek()`).not.toMatch(/\.seek\s*\(/);
      expect(code, `${file} calls startLoad`).not.toMatch(/\.startLoad\s*\(/);
      expect(code, `${file} uses fetch`).not.toMatch(/\bfetch\s*\(/);
      expect(code, `${file} uses a network API`).not.toMatch(/XMLHttpRequest|sendBeacon|WebSocket|EventSource/);
    }
  });

  it('calls requestSeek only from the F4 view', () => {
    const using = files.filter((f) => /requestSeek/.test(f.code)).map((f) => f.file);
    expect(using).toEqual(['views/f4-view.tsx']);
    const f4 = files.find((f) => f.file === 'views/f4-view.tsx')!.code;
    expect([...f4.matchAll(/requestSeek\s*\(/g)]).toHaveLength(1); // one call site, used by both trials
  });

  it('views reach a player only through its trial: no direct Hls access, no other trial inside a handler', () => {
    for (const name of ['views/f2-view.tsx', 'views/f4-view.tsx', 'views/f5-view.tsx']) {
      const code = files.find((f) => f.file === name)!.code;
      expect(code, `${name} touches .hls`).not.toMatch(/\.hls\b/);
      expect(code, `${name} reads another session`).not.toMatch(/runner\.trial\(\s*(cold|warm)/);
    }
    const f4 = files.find((f) => f.file === 'views/f4-view.tsx')!.code;
    // Each trial's handlers receive their own `trial` and the same constant, and nothing else.
    expect(f4).not.toMatch(/runner\.trial\(/);
  });

  it('never reads the disclosure gate', () => {
    for (const { file, code } of files) expect(code, `${file} reads the disclosure gate`).not.toMatch(/disclosure-gate|useDisclosure|confirmed/i);
  });
});

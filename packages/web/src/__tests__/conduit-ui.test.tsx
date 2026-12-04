/**
 * Conduit and live-lane component tests (task 16.4; Requirements 18.4, 21.2; Architecture
 * Invariant 2). The collector is the real `TelemetryCollector`, fed through a fake media element
 * the way the browser would drive it, so no observation is synthesized by the code under test.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { LANE_TITLES, NO_OBSERVATION_TEXT } from '../conduit';
import { InitialStateProvider } from '../ui/use-initial-state';
import { WorkbenchProvider, createWorkbenchStore } from '../ui/store';
import type { WorkbenchStore } from '../ui/store';
import { ConduitCenter } from '../ui/conduit-center';
import { LiveLanes } from '../ui/live-lanes';
import { TelemetryCollector } from '../telemetry';
import type { PlayerContext, RvfcMetadata, TelemetryVideo } from '../telemetry';
import { TelemetryProvider, useTelemetryRecords } from '../telemetry/react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LEFT = 'left';
const RIGHT = 'right';

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

class FakeVideo implements TelemetryVideo {
  ranges: Array<[number, number]> = [];
  currentTime = 0;
  private readonly listeners = new Map<string, Set<() => void>>();
  private frame: ((now: number, metadata: RvfcMetadata) => void) | null = null;
  requestVideoFrameCallback?: (cb: (now: number, metadata: RvfcMetadata) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
  constructor(withRvfc = true) {
    if (withRvfc) {
      this.requestVideoFrameCallback = (cb) => {
        this.frame = cb;
        return 1;
      };
      this.cancelVideoFrameCallback = () => {
        this.frame = null;
      };
    }
  }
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
  /** A presented frame, as the browser delivers it. */
  present(mediaTime: number, now = 0): void {
    this.frame?.(now, { mediaTime, presentationTime: now });
  }
}

interface Mounted {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly collector: TelemetryCollector;
}
const mounted: Mounted[] = [];
let clock = 0;

async function mountConduit(options: { collector?: TelemetryCollector; store?: WorkbenchStore } = {}): Promise<Mounted> {
  const collector = options.collector ?? new TelemetryCollector({ now: () => clock });
  const store = options.store ?? createWorkbenchStore();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <WorkbenchProvider store={store}>
        <TelemetryProvider collector={collector}>
          <InitialStateProvider value={{ status: 'ready', state }}>
            <ConduitCenter />
            <LiveLanes />
          </InitialStateProvider>
        </TelemetryProvider>
      </WorkbenchProvider>,
    );
  });
  const result = { container, root, collector };
  mounted.push(result);
  return result;
}

const q = (c: HTMLElement, id: string): HTMLElement | null => c.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must(c: HTMLElement, id: string): HTMLElement {
  const el = q(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const ctx = (playerId: string): PlayerContext => ({ playerId, runtimeVersion: '1.7.4' });

afterEach(async () => {
  for (const m of mounted.splice(0)) {
    await act(async () => m.root.unmount());
    m.container.remove();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clock = 0;
});

describe('GraftConduit structural lanes', () => {
  it('renders three lanes per segment with exact titles and evidence tags', async () => {
    const { container } = await mountConduit();
    for (const source of ['sample', 'ghost']) {
      for (let i = 0; i < 4; i++) {
        const seg = must(container, `conduit-${source}-${i}`);
        const titles = [...seg.querySelectorAll('.cx-lane-title')].map((el) => el.textContent);
        expect(titles).toEqual([LANE_TITLES.expected, LANE_TITLES.sampled, LANE_TITLES.presented]);
        expect(titles).toEqual(['Playlist expected', 'Container sampled', 'Player presented']);
        expect(must(container, `conduit-${source}-${i}-expected`).getAttribute('data-layer')).toBe('structural');
        expect(must(container, `conduit-${source}-${i}-sampled`).getAttribute('data-layer')).toBe('structural');
        expect(must(container, `conduit-${source}-${i}-presented`).getAttribute('data-layer')).toBe('observable');
      }
    }
    expect(must(container, 'conduit-ghost-1-expected-readout').textContent).toContain('4.00');
    expect(must(container, 'conduit-ghost-1-sampled-readout-1').textContent).toContain('3.25');
  });

  it('draws the F1 hole as a hatched structural gap with its 1.25 s label', async () => {
    const { container } = await mountConduit();
    const hole = must(container, 'conduit-ghost-1-hole');
    expect(hole.className).toContain('cx-hole');
    expect(hole.getAttribute('data-layer')).toBe('structural');
    const label = must(container, 'conduit-ghost-1-hole-label');
    expect(label.textContent).toContain('1.25 s hole [2.00, 3.25)');
    expect(label.getAttribute('data-layer')).toBe('structural');
    expect(q(container, 'conduit-ghost-0-hole')).toBeNull();
    expect(q(container, 'conduit-sample-1-hole')).not.toBeNull();
  });

  it('lists only allowlisted fields crossing, plus the blocked list', async () => {
    const { container } = await mountConduit();
    const crosses = must(container, 'conduit-crosses').textContent ?? '';
    for (const field of ['EXTINF', 'tfdt', 'sample durations', 'flags']) expect(crosses).toContain(field);
    const blocked = must(container, 'conduit-blocked').textContent ?? '';
    for (const field of ['mdat payload', 'filenames', 'CDN URLs']) expect(blocked).toContain(field);
  });

  it('patchApplied shows the patched model: marker applied, hole bridged by patch (structural only)', async () => {
    const store = createWorkbenchStore();
    const { container } = await mountConduit({ store });
    expect(must(container, 'conduit-patch-marker').getAttribute('data-status')).toBe('pending');
    expect(must(container, 'conduit-ghost-1-hole-label').textContent).not.toContain('bridged by patch');
    await act(async () => store.setPatchApplied(true));
    expect(must(container, 'conduit-patch-marker').getAttribute('data-status')).toBe('applied');
    const label = must(container, 'conduit-ghost-1-hole-label').textContent ?? '';
    expect(label).toContain('bridged by patch');
    expect(label).toContain('structural');
    expect(must(container, 'conduit-patch-marker-note').textContent).toContain('inserted before segment 2');
    // Container timing is unchanged, so the structural hole is still drawn.
    expect(q(container, 'conduit-ghost-1-hole')).not.toBeNull();
    expect(must(container, 'chamber-center').getAttribute('data-patched')).toBe('true');
    // No observed claim comes with the patch.
    expect(must(container, 'conduit-ghost-presented-state').getAttribute('data-state')).toBe('empty');
    await act(async () => store.setPatchApplied(false));
    expect(must(container, 'conduit-patch-marker').getAttribute('data-status')).toBe('pending');
  });
});

describe('Player presented lane and live lanes', () => {
  it('with no observation, lane C is empty and says so; nothing is synthesized', async () => {
    const { container } = await mountConduit();
    for (const source of ['sample', 'ghost']) {
      const status = must(container, `conduit-${source}-presented-state`);
      expect(status.textContent).toContain(NO_OBSERVATION_TEXT);
      expect(status.getAttribute('data-state')).toBe('empty');
    }
    for (let i = 0; i < 4; i++) {
      expect(must(container, `conduit-ghost-${i}-presented-readout`).textContent).toBe('—');
      const track = must(container, `conduit-ghost-${i}-presented`).querySelector('.cx-track');
      expect(track?.getAttribute('data-state')).toBe('empty');
      expect(track?.querySelector('[data-layer="observable"]')).toBeNull();
    }
    expect(must(container, 'live-lanes-state').textContent).toBe('awaiting playback');
    expect(must(container, 'mediatime-empty-left').textContent).toContain(NO_OBSERVATION_TEXT);
    expect(must(container, 'readout-mediatime-right').textContent).toBe('—');
  });

  it('structural telemetry records do not populate lane C', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountConduit({ collector });
    await act(async () => {
      collector.recordStructural(ctx(RIGHT), 'holes', { holes: '[2,3.25)', count: 1 });
      vi.advanceTimersByTime(200);
    });
    expect(must(container, 'conduit-ghost-presented-state').getAttribute('data-state')).toBe('empty');
    expect(must(container, 'live-lanes-state').textContent).toBe('awaiting playback');
  });

  it('recorded rVFC frames show as observable and buffered holes as player', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountConduit({ collector });
    const video = new FakeVideo();
    collector.attachMedia(video, ctx(RIGHT));
    await act(async () => {
      for (const [t, mediaTime] of [[100, 0.5], [200, 1.9], [300, 3.4], [400, 4.9]] as const) {
        clock = t;
        video.present(mediaTime, t);
      }
      video.ranges = [[0, 2], [3.25, 5.25]];
      clock = 450;
      video.emit('progress');
      clock = 460;
      video.emit('waiting');
      vi.advanceTimersByTime(200);
    });
    const state = must(container, 'conduit-ghost-presented-state');
    expect(state.getAttribute('data-state')).toBe('observed');
    expect(state.textContent).toContain('4 presented frames observed');
    const readout = must(container, 'conduit-ghost-1-presented-readout');
    expect(readout.textContent).toContain('2 frames');
    expect(readout.textContent).toContain('3.40');
    expect(must(container, 'conduit-ghost-1-presented').querySelector('[data-layer="observable"]')).not.toBeNull();
    const bufferedHole = must(container, 'conduit-ghost-buffered-hole');
    expect(bufferedHole.getAttribute('data-layer')).toBe('player');
    expect(bufferedHole.textContent).toContain('[2.00, 3.25)');
    expect(must(container, 'conduit-sample-presented-state').getAttribute('data-state')).toBe('empty');
    expect(must(container, 'live-lanes-state').textContent).toBe('observing playback');
    expect(must(container, 'readout-mediatime-right').textContent).toBe('4.90');
    expect(must(container, 'readout-holes-right').textContent).toBe('1');
    expect(must(container, 'readout-waiting-right').textContent).toBe('1');
    expect(must(container, 'readout-buffered-end-right').textContent).toBe('5.25');
    expect(must(container, 'readout-runtime-right').textContent).toBe('1.7.4');
    expect(must(container, 'buffered-hole-label-right').textContent).toContain('[2.00, 3.25)');
    expect(must(container, 'buffered-hole-right').getAttribute('data-layer')).toBe('player');
    expect(must(container, 'mediatime-spark-right').tagName.toLowerCase()).toBe('svg');
  });

  it('flags a mediaTime jump that has no stimulus', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountConduit({ collector });
    const video = new FakeVideo();
    collector.attachMedia(video, ctx(LEFT));
    await act(async () => {
      clock = 100;
      video.present(1.9, 100);
      clock = 140;
      video.present(3.3, 140);
      vi.advanceTimersByTime(200);
    });
    expect(must(container, 'mediatime-jumps-left').textContent).toContain('1.90 → 3.30');
    expect(must(container, 'mediatime-jump-mark-left')).not.toBeNull();
    expect(must(container, 'conduit-sample-jump').getAttribute('data-layer')).toBe('observable');
  });

  it('shows an observable: unavailable badge when requestVideoFrameCallback is missing', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountConduit({ collector });
    await act(async () => {
      collector.attachMedia(new FakeVideo(false), ctx(LEFT));
      vi.advanceTimersByTime(200);
    });
    expect(must(container, 'readout-unavailable-left').textContent).toBe('observable: unavailable');
    expect(must(container, 'conduit-sample-presented-state').getAttribute('data-state')).toBe('unavailable');
    expect(q(container, 'readout-unavailable-right')).toBeNull();
  });
});

describe('motion preference', () => {
  it('pulses holes by default and stops when prefers-reduced-motion is set', async () => {
    const normal = await mountConduit();
    expect(must(normal.container, 'graft-conduit').getAttribute('data-reduced-motion')).toBe('false');
    expect(must(normal.container, 'conduit-ghost-1-hole').getAttribute('data-pulse')).toBe('true');

    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const reduced = await mountConduit();
    expect(must(reduced.container, 'graft-conduit').getAttribute('data-reduced-motion')).toBe('true');
    expect(must(reduced.container, 'live-lanes').getAttribute('data-reduced-motion')).toBe('true');
    expect(must(reduced.container, 'conduit-ghost-1-hole').getAttribute('data-pulse')).toBe('false');
  });
});

describe('throttled telemetry subscription', () => {
  function Probe({ onRender }: { onRender: (count: number) => void }) {
    const records = useTelemetryRecords();
    useEffect(() => onRender(records.length));
    return <span data-testid="count">{records.length}</span>;
  }

  async function mountProbe(collector: TelemetryCollector) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <TelemetryProvider collector={collector}>
          <Probe onRender={() => undefined} />
        </TelemetryProvider>,
      );
    });
    return { container, root };
  }

  it('coalesces bursts into one update per interval', async () => {
    const collector = new TelemetryCollector({ now: () => clock });
    const { container, root } = await mountProbe(collector);
    vi.useFakeTimers();
    await act(async () => {
      for (let i = 0; i < 5; i++) collector.recordStructural(ctx(LEFT), 'holes', { i });
      vi.advanceTimersByTime(50);
    });
    expect(must(container, 'count').textContent).toBe('0');
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(must(container, 'count').textContent).toBe('5');
    await act(async () => root.unmount());
    container.remove();
  });

  it('removes the collector listener and cancels the pending timer on unmount', async () => {
    const collector = new TelemetryCollector({ now: () => clock });
    const original = collector.subscribe.bind(collector);
    let subscribed = 0;
    let unsubscribed = 0;
    vi.spyOn(collector, 'subscribe').mockImplementation((listener) => {
      subscribed++;
      const off = original(listener);
      return () => {
        unsubscribed++;
        off();
      };
    });
    vi.useFakeTimers();
    const { container, root } = await mountProbe(collector);
    expect(subscribed).toBeGreaterThan(0);
    await act(async () => {
      collector.recordStructural(ctx(LEFT), 'holes', { i: 1 });
    });
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => root.unmount());
    container.remove();
    expect(unsubscribed).toBe(subscribed);
    expect(vi.getTimerCount()).toBe(0);
  });
});

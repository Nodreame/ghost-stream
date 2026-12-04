/**
 * Surgical stage (task 22.3; Requirements 31.5, 31.6, 18.4, 21.2).
 *
 * The Frankenstein Surgical Suture Bridge SVG (center) and the 4-Vertebrae X-Ray Timeline Spine
 * (below the monitors). The bridge is structural: it reads the playlist model and the patch toggle
 * only. The spine's needles come from the Telemetry_Collector only, fed here through a fake media
 * element the way the browser drives it, so no observation is synthesized by the code under test.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { InitialStateProvider } from '../ui/use-initial-state';
import { WorkbenchProvider, createWorkbenchStore } from '../ui/store';
import type { WorkbenchStore } from '../ui/store';
import { ConduitCenter } from '../ui/conduit-center';
import { LiveLanes } from '../ui/live-lanes';
import { TelemetryCollector } from '../telemetry';
import type { PlayerContext, RvfcMetadata, TelemetryVideo } from '../telemetry';
import { TelemetryProvider } from '../telemetry/react';
import { tfdtLabel } from '../conduit/bridge-fields';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  present(mediaTime: number, now = 0): void {
    this.frame?.(now, { mediaTime, presentationTime: now });
  }
}

interface Mounted {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly collector: TelemetryCollector;
  readonly store: WorkbenchStore;
}
const mounted: Mounted[] = [];
let clock = 0;
const fetchSpy = vi.fn();
const xhrSpy = vi.fn();

beforeEach(() => {
  fetchSpy.mockClear();
  xhrSpy.mockClear();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', xhrSpy);
});

afterEach(async () => {
  for (const m of mounted.splice(0)) {
    await act(async () => m.root.unmount());
    m.container.remove();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clock = 0;
});

async function mountStage(options: { collector?: TelemetryCollector; store?: WorkbenchStore } = {}): Promise<Mounted> {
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
  const result = { container, root, collector, store };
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
const leftPercent = (el: HTMLElement): number => Number.parseFloat(el.style.left);

describe('Surgical Suture Bridge SVG', () => {
  it('is an inline structural SVG that names the blocked and the crossing fields', async () => {
    const { container } = await mountStage();
    const svg = must(container, 'surgical-suture-svg');
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toContain('Structural illustration');
    expect(svg.getAttribute('data-layer')).toBe('structural');
    const text = svg.textContent ?? '';
    for (const blocked of ['mdat', 'udta', 'meta', 'filenames', 'URLs']) expect(text).toContain(blocked);
    for (const crossing of ['EXTINF', 'tfdt', 'sample durations', 'flags']) expect(text).toContain(crossing);
    expect(must(container, 'suture-blocked').querySelectorAll('[data-testid="suture-blocked-x"]')).toHaveLength(4);
    // The accessible allowlist and blocklist remain.
    expect(must(container, 'conduit-crosses').textContent).toContain('EXTINF');
    expect(must(container, 'conduit-blocked').textContent).toContain('CDN URLs');
  });

  it('reads the real timescales of the sample and the donor for the tfdt label', async () => {
    const { container } = await mountStage();
    expect(must(container, 'surgical-suture-svg').textContent).toContain('90kHz→1kHz tfdt');
    expect(tfdtLabel(90000, 1000)).toBe('90kHz→1kHz tfdt');
    expect(tfdtLabel(44100, 48000)).toBe('44.1kHz→48kHz tfdt');
    expect(tfdtLabel(null, 1000)).toBe('tfdt');
  });

  it('shows the fracture arc unpatched and the cross-stitches only after the patch toggle', async () => {
    const { container, store } = await mountStage();
    const svg = must(container, 'surgical-suture-svg');
    expect(svg.getAttribute('data-patched')).toBe('false');
    expect(q(container, 'suture-fracture')).not.toBeNull();
    expect(q(container, 'suture-stitches')).toBeNull();
    expect(svg.textContent).not.toContain('╳─╳─╳');

    await act(async () => store.setPatchApplied(true));
    expect(must(container, 'surgical-suture-svg').getAttribute('data-patched')).toBe('true');
    expect(q(container, 'suture-fracture')).toBeNull();
    expect(q(container, 'suture-stitches')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="suture-stitch-row"]')).toHaveLength(4);
    expect(must(container, 'surgical-suture-svg').textContent).toContain('╳─╳─╳');

    await act(async () => store.setPatchApplied(false));
    expect(must(container, 'surgical-suture-svg').getAttribute('data-patched')).toBe('false');
    expect(q(container, 'suture-fracture')).not.toBeNull();
    expect(q(container, 'suture-stitches')).toBeNull();
  });

  it('is not driven by telemetry: a presented frame and a buffered hole do not change it', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountStage({ collector });
    const video = new FakeVideo();
    collector.attachMedia(video, ctx('right'));
    await act(async () => {
      clock = 100;
      video.present(4.5, 100);
      video.ranges = [[0, 2], [3.25, 5.25]];
      video.emit('progress');
      vi.advanceTimersByTime(200);
    });
    const svg = must(container, 'surgical-suture-svg');
    expect(svg.getAttribute('data-patched')).toBe('false');
    expect(q(container, 'suture-fracture')).not.toBeNull();
    expect(q(container, 'suture-stitches')).toBeNull();
  });
});

describe('4-Vertebrae X-Ray Timeline Spine', () => {
  it('renders Seg 1 to Seg 4 across 0.0 s to the model axis end, with the structural chasm unpatched', async () => {
    const { container } = await mountStage();
    const spine = must(container, 'xray-spine');
    expect(spine.getAttribute('data-patched')).toBe('false');
    expect(Number(spine.getAttribute('data-axis-end'))).toBeCloseTo(9.25, 5);
    for (let n = 1; n <= 4; n++) {
      const v = must(container, `spine-vertebra-${n}`);
      expect(v.textContent).toContain(`Seg ${n}`);
      expect(v.getAttribute('data-layer')).toBe('structural');
    }
    expect(must(container, 'spine-vertebra-2').textContent).toContain('tfdt 3.25 s');
    expect(spine.textContent).toContain('0.0 s');
    expect(spine.textContent).toContain('9.25 s');
    // Vertebrae are sized by the container sampled window: 2.00 s of 9.25 s.
    expect(Number.parseFloat(must(container, 'spine-vertebra-1').style.width)).toBeCloseTo((2 / 9.25) * 100, 2);
    const chasm = must(container, 'spine-chasm');
    expect(chasm.getAttribute('data-range')).toBe('[2.00, 3.25)');
    expect(chasm.getAttribute('data-layer')).toBe('structural');
    expect(chasm.textContent).toContain('[2.00, 3.25)');
    expect(q(container, 'spine-stitches')).toBeNull();
  });

  it('swaps the chasm for emerald cross-stitches when patched', async () => {
    const { container, store } = await mountStage();
    await act(async () => store.setPatchApplied(true));
    expect(must(container, 'xray-spine').getAttribute('data-patched')).toBe('true');
    expect(q(container, 'spine-chasm')).toBeNull();
    const stitches = must(container, 'spine-stitches');
    expect(stitches.textContent).toContain('╳─╳─╳');
    expect(stitches.getAttribute('data-range')).toBe('[2.00, 3.25)');
    expect(stitches.getAttribute('data-layer')).toBe('structural');
  });

  it('draws no needle without records and says "no observation yet"', async () => {
    const { container } = await mountStage();
    expect(q(container, 'spine-needle-left')).toBeNull();
    expect(q(container, 'spine-needle-right')).toBeNull();
    expect(must(container, 'spine-hint-left').textContent).toContain('no observation yet');
    expect(must(container, 'spine-hint-right').textContent).toContain('no observation yet');
    expect(q(container, 'spine-observed-hole-left')).toBeNull();
  });

  it('never draws a needle from structural records', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountStage({ collector });
    await act(async () => {
      collector.recordStructural(ctx('left'), 'holes', { holes: '[2,3.25)', count: 1 });
      collector.recordStructural(ctx('right'), 'holes', { holes: '[2,3.25)', count: 1 });
      vi.advanceTimersByTime(200);
    });
    expect(q(container, 'spine-needle-left')).toBeNull();
    expect(q(container, 'spine-needle-right')).toBeNull();
    expect(q(container, 'spine-observed-hole-left')).toBeNull();
    expect(q(container, 'spine-observed-hole-right')).toBeNull();
  });

  it('places the left and right needles proportionally to the latest rVFC mediaTime', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountStage({ collector });
    const left = new FakeVideo();
    const right = new FakeVideo();
    collector.attachMedia(left, ctx('left'));
    collector.attachMedia(right, ctx('right'));
    await act(async () => {
      clock = 100;
      left.present(1.85, 100);
      right.present(1.0, 100);
      clock = 200;
      left.present(4.625, 200);
      vi.advanceTimersByTime(200);
    });
    const l = must(container, 'spine-needle-left');
    const r = must(container, 'spine-needle-right');
    expect(l.getAttribute('data-layer')).toBe('observable');
    expect(Number(l.getAttribute('data-media-time'))).toBeCloseTo(4.625, 5);
    expect(leftPercent(l)).toBeCloseTo((4.625 / 9.25) * 100, 3);
    expect(leftPercent(r)).toBeCloseTo((1.0 / 9.25) * 100, 3);
    expect(l.textContent).toContain('4.63');
    expect(must(container, 'spine-hint-left').getAttribute('data-observed')).toBe('true');

    // The needle follows the next frame.
    await act(async () => {
      clock = 300;
      right.present(6.475, 300);
      vi.advanceTimersByTime(200);
    });
    expect(leftPercent(must(container, 'spine-needle-right'))).toBeCloseTo((6.475 / 9.25) * 100, 3);
  });

  it('marks an observed buffered hole as player evidence, only for the side that recorded it', async () => {
    vi.useFakeTimers();
    const collector = new TelemetryCollector({ now: () => clock });
    const { container } = await mountStage({ collector });
    const left = new FakeVideo();
    collector.attachMedia(left, ctx('left'));
    await act(async () => {
      left.ranges = [[0, 2], [3.25, 5.25]];
      clock = 100;
      left.emit('progress');
      vi.advanceTimersByTime(200);
    });
    const hole = must(container, 'spine-observed-hole-left');
    expect(hole.getAttribute('data-layer')).toBe('player');
    expect(hole.getAttribute('data-range')).toBe('[2.00, 3.25)');
    expect(q(container, 'spine-observed-hole-right')).toBeNull();
    // A buffered record is not a presented frame, so no needle appears.
    expect(q(container, 'spine-needle-left')).toBeNull();
  });
});

describe('collapsed drawers', () => {
  it('keeps the conduit lanes and the four lane rows mounted inside closed details', async () => {
    const { container } = await mountStage();
    const conduit = must(container, 'conduit-inspector-drawer') as HTMLDetailsElement;
    const lanes = must(container, 'live-lanes-drawer') as HTMLDetailsElement;
    for (const drawer of [conduit, lanes]) {
      expect(drawer.tagName.toLowerCase()).toBe('details');
      expect(drawer.open).toBe(false);
    }
    expect(conduit.querySelector('summary')?.textContent).toBe('Inspect per-segment 3-lane telemetry');
    expect(lanes.querySelector('summary')?.textContent).toBe('Inspect lane readouts');
    for (let i = 0; i < 4; i++) expect(conduit.contains(must(container, `conduit-ghost-${i}`))).toBe(true);
    for (const lane of ['expected', 'sampled', 'buffered', 'presented']) {
      expect(lanes.contains(must(container, `lane-${lane}`))).toBe(true);
    }
    // The bridge and the spine are NOT inside a drawer.
    expect(conduit.contains(must(container, 'surgical-suture-svg'))).toBe(false);
    expect(lanes.contains(must(container, 'xray-spine'))).toBe(false);
  });
});

describe('zero egress', () => {
  it('issues no fetch or XMLHttpRequest while rendering and toggling the patch', async () => {
    const { store } = await mountStage();
    await act(async () => store.setPatchApplied(true));
    await act(async () => store.setPatchApplied(false));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });
});

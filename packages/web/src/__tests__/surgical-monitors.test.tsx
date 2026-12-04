/**
 * Surgical monitors (task 22.2; Requirements 31.3, 31.4, 18.1, 18.2, 18.3).
 *
 * Bundled same-origin darkroom posters, the Corporate Confidential Broadcast HUD, and the Spectral
 * Ghost Calibration Reticle HUD. Playback uses the engine's DI seam with a minimal fake `Hls` (no MSE
 * in happy-dom). Fault evidence is injected only through the collector's public media-element hook.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { createPinnedRuntime, createPlayerSession } from '../player';
import type { PinnedHlsClass, PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import type { CreateSession } from '../engine';
import { TelemetryCollector } from '../telemetry';
import type { PerformanceSource, TelemetryVideo } from '../telemetry';
import { AppShell, createWorkbenchStore } from '../ui';
import type { WorkbenchStore } from '../ui';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EVENTS = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError', FRAG_LOADED: 'hlsFragLoaded' };
function makeFakeRuntime(version: RuntimeVersion): PinnedRuntime {
  class FakeHls {
    static version = version;
    static Events = EVENTS;
    static ErrorDetails = {};
    static isSupported = (): boolean => true;
    readonly handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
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
      this.handlers.clear();
    }
  }
  const made = createPinnedRuntime(version, FakeHls as unknown as PinnedHlsClass);
  if (!made.ok) throw new Error('fake runtime must match its own version');
  return made.value as PinnedRuntime;
}

/** A media element the collector reads buffered ranges from. */
class FakeVideo implements TelemetryVideo {
  ranges: Array<[number, number]> = [];
  private readonly listeners = new Map<string, Set<() => void>>();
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
  sample(ranges: Array<[number, number]>): void {
    this.ranges = ranges;
    for (const l of [...(this.listeners.get('progress') ?? [])]) l();
  }
}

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
  readonly sessions: PlayerSession[];
}
const mounted: Harness[] = [];
async function mount(): Promise<Harness> {
  const runtimes = { '1.6.13': makeFakeRuntime('1.6.13'), '1.7.4': makeFakeRuntime('1.7.4') };
  const sessions: PlayerSession[] = [];
  const createSession: CreateSession = (options) => {
    const result = createPlayerSession(options);
    if (result.ok) sessions.push(result.value);
    return result;
  };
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
        loadInitialState={async () => state}
        performanceSource={emptySource}
        origin="http://localhost:3000"
        engine={{
          loadRuntime: (async (version: RuntimeVersion) => ({ ok: true, value: runtimes[version] })) as never,
          createSession,
        }}
      />,
    );
  });
  const harness: Harness = { container, root, store, collector, sessions };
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
function must<T extends Element = HTMLElement>(h: Harness, id: string): T {
  const el = h.container.querySelector<T>(`[data-testid="${id}"]`);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const has = (h: Harness, id: string): boolean => h.container.querySelector(`[data-testid="${id}"]`) !== null;
const visible = (h: Harness, id: string): string | null => must(h, id).getAttribute('data-visible');
async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}
/** Presses Play, then lets each real `<video>` report `playing` the way a browser does. */
async function play(h: Harness, sides: ReadonlyArray<'left' | 'right'> = ['left', 'right']): Promise<void> {
  await click(must(h, 'play-comparison'));
  await waitFor(() => h.sessions.length >= 2 && h.store.getState().playbackState === 'playing', 'playing');
  await act(async () => {
    for (const side of sides) must<HTMLVideoElement>(h, `video-${side}`).dispatchEvent(new Event('playing'));
  });
}
/** Reads the left player's `buffered` ranges through the collector's public media hook. */
function attachEvidenceVideo(h: Harness, playerId: 'left' | 'right'): FakeVideo {
  const fake = new FakeVideo();
  h.collector.attachMedia(fake, { playerId, runtimeVersion: '1.7.4' });
  return fake;
}
const F1_HOLE: Array<[number, number]> = [
  [0, 2],
  [3.25, 5.25],
];

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.location.hash = '';
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is forbidden in this test')));
  xhrSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', xhrSpy);
});
afterEach(async () => {
  for (const h of mounted.splice(0)) {
    await act(async () => h.root.unmount());
    h.container.remove();
  }
  window.location.hash = '';
  vi.unstubAllGlobals();
});

describe('bundled darkroom posters', () => {
  it.each([
    ['art-confidential-poster', 'video-slot-left'],
    ['art-ghost-poster', 'video-slot-right'],
  ])('%s is a same-origin, decorative, non-interactive .webp inside %s', async (posterId, slotId) => {
    const h = await mount();
    const img = must<HTMLImageElement>(h, posterId);
    expect(img.tagName).toBe('IMG');
    expect(must(h, slotId).contains(img)).toBe(true);
    const src = img.getAttribute('src') ?? '';
    expect(src).toMatch(/\.webp(\?.*)?$/);
    expect(src).not.toMatch(/^(https?:)?\/\//);
    expect(src.startsWith('data:')).toBe(false);
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('aria-hidden')).toBe('true');
    expect(img.className).toContain('monitor-poster');
    expect(img.getAttribute('data-visible')).toBe('true');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });

  it('declares pointer-events: none and a 180ms opacity transition for the poster', async () => {
    const css = readFileSync(join(process.cwd(), 'src/ui/monitors.css'), 'utf8');
    const block = /\.monitor-poster\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(block).toContain('pointer-events: none');
    expect(block).toMatch(/transition:\s*opacity 180ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
    expect(css).toMatch(/\.monitor-poster\[data-visible="false"\]\s*\{\s*opacity: 0;/);
    expect(css).not.toMatch(/transition:\s*all/);
  });

  it('layers the poster above the idle <video> but never remounts it', async () => {
    const h = await mount();
    const left = must<HTMLVideoElement>(h, 'video-left');
    const slot = must(h, 'video-slot-left');
    const children = [...slot.children];
    expect(children.indexOf(must(h, 'art-confidential-poster'))).toBeGreaterThan(children.indexOf(left));
    const css = readFileSync(join(process.cwd(), 'src/ui/monitors.css'), 'utf8');
    expect(/\.monitor-poster\s*\{[^}]*z-index: 2/.test(css)).toBe(true);
    expect(/\.video-slot-hud > video\s*\{[^}]*z-index: 1/.test(css)).toBe(true);
    await play(h);
    expect(must(h, 'video-left')).toBe(left);
    expect(must(h, 'video-right').isConnected).toBe(true);
  });

  it('is visible at idle and fades out when each side plays, then returns after a reset', async () => {
    const h = await mount();
    expect(visible(h, 'art-confidential-poster')).toBe('true');
    expect(visible(h, 'art-ghost-poster')).toBe('true');
    await click(must(h, 'play-comparison'));
    await waitFor(() => h.sessions.length >= 2, 'sessions');
    // Starting (no frame yet) keeps the poster; only a real `playing` event fades it.
    expect(must(h, 'phase-left').getAttribute('data-phase')).toBe('starting');
    expect(visible(h, 'art-confidential-poster')).toBe('true');
    await act(async () => {
      must<HTMLVideoElement>(h, 'video-left').dispatchEvent(new Event('playing'));
    });
    await waitFor(() => visible(h, 'art-confidential-poster') === 'false', 'left playing');
    expect(visible(h, 'art-ghost-poster')).toBe('true'); // right has not started yet
    await act(async () => {
      must<HTMLVideoElement>(h, 'video-right').dispatchEvent(new Event('playing'));
    });
    await waitFor(
      () => visible(h, 'art-confidential-poster') === 'false' && visible(h, 'art-ghost-poster') === 'false',
      'posters hidden while playing',
    );
    expect(must(h, 'phase-left').getAttribute('data-phase')).toBe('playing');
    expect(must(h, 'phase-right').getAttribute('data-phase')).toBe('playing');
    // Switching the runtime resets the engine: both sides return to idle and the posters return.
    await click(must(h, 'runtime-1.6.13'));
    await waitFor(() => visible(h, 'art-confidential-poster') === 'true' && visible(h, 'art-ghost-poster') === 'true', 'reset');
  });

  it('fades each side independently and shows the poster again on an error', async () => {
    const h = await mount();
    await play(h);
    await waitFor(() => visible(h, 'art-ghost-poster') === 'false', 'right playing');
    await act(async () => {
      const right = h.sessions.find((s) => s.id === 'right')!;
      (right.hls as unknown as { emit(e: string, d: unknown): void }).emit(EVENTS.ERROR, {
        fatal: true,
        details: 'manifestLoadError',
      });
    });
    await waitFor(() => must(h, 'phase-right').getAttribute('data-phase') === 'error', 'right error');
    expect(visible(h, 'art-ghost-poster')).toBe('true');
    expect(visible(h, 'art-confidential-poster')).toBe('false'); // left keeps playing
  });
});

describe('Corporate Confidential Broadcast HUD (left)', () => {
  it('shows the broadcast badge and watermark, with no fracture alert at idle', async () => {
    const h = await mount();
    const slot = must(h, 'video-slot-left');
    expect(slot.textContent).toContain('INTERNAL LIVE · Q4 REVENUE BRIEFING');
    expect(slot.textContent).toContain('corp-live.internal');
    expect(must(h, 'hud-confidential').getAttribute('data-alert')).toBe('false');
    expect(has(h, 'hud-fracture')).toBe(false);
  });

  it('raises the crimson fracture alert only for a player-layer buffered hole of the left player', async () => {
    const h = await mount();
    await play(h);
    const alert = (): string | null => must(h, 'hud-confidential').getAttribute('data-alert');
    // Structural and stimulus records, a contiguous buffer, and a right-player hole never raise it.
    h.collector.recordStructural({ playerId: 'left', runtimeVersion: '1.7.4' }, 'f1-hole', { startS: 2, endS: 3.25 });
    h.collector.recordStimulus({ playerId: 'left', runtimeVersion: '1.7.4' }, 'play', 'left');
    attachEvidenceVideo(h, 'left').sample([[0, 8.25]]);
    attachEvidenceVideo(h, 'right').sample(F1_HOLE);
    await settle(200);
    expect(alert()).toBe('false');
    expect(has(h, 'hud-fracture')).toBe(false);
    // A real left-player buffered hole raises it.
    attachEvidenceVideo(h, 'left').sample(F1_HOLE);
    await waitFor(() => alert() === 'true', 'fracture alert');
    expect(must(h, 'hud-fracture').textContent).toBe('FRACTURE · buffered hole [2.00, 3.25)');
    // The alert is derived from records, so a reset (which clears them) clears it.
    await click(must(h, 'runtime-1.6.13'));
    await waitFor(() => alert() === 'false', 'alert cleared');
  });

  it('keeps the left chamber test hooks and zero-upload drop zone', async () => {
    const h = await mount();
    for (const id of [
      'sample-label',
      'seal-stamp',
      'no-egress-badge',
      'drop-zone',
      'choose-folder',
      'folder-input',
      'upload-status',
      'caption-left',
      'video-left',
    ]) {
      expect(has(h, id), id).toBe(true);
    }
    expect(must(h, 'upload-status').textContent).toContain('0 bytes uploaded');
    expect(must(h, 'video-slot-left').className).toContain('video-slot');
  });
});

describe('Spectral Ghost Calibration Reticle HUD (right)', () => {
  it('shows the reticle brackets, crosshair, and the synthetic ghost caption', async () => {
    const h = await mount();
    const hud = must(h, 'hud-ghost');
    expect(must(h, 'video-slot-right').contains(hud)).toBe(true);
    expect(hud.textContent).toContain('SYNTHETIC GHOST BODY · 0 PRIVATE PIXELS');
    expect(hud.querySelectorAll('.hud-bracket')).toHaveLength(4);
    expect(has(h, 'hud-crosshair')).toBe(true);
    expect(must(h, 'caption-right').textContent).toContain('no signal');
  });

  it('keeps the donor chips and labels', async () => {
    const h = await mount();
    for (const id of ['donor-label', 'donor-public-label', 'chip-donor-id', 'chip-init-sha', 'chip-mdat-sha', 'chip-segments']) {
      expect(has(h, id), id).toBe(true);
    }
    expect(must(h, 'chip-segments').textContent).toContain('× 2.00 s');
  });
});

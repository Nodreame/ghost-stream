/**
 * Sender-mode state traceability suite (task 16.8; Requirements 18.6, 18.8, 18.10, 18.12, 16.12).
 *
 * One `describe` per requirement id. Every test renders the real `AppShell` (real initial state, real
 * engine, real `createPlayerSession`, real shared `TelemetryCollector`, real disclosure gate and export
 * actions). Only browser effects are injected, through the existing seams:
 *
 *   - `AppShell engine={{ loadRuntime, createSession }}`  a minimal fake `Hls` class (no MSE in happy-dom)
 *   - `ExportDepsProvider`                                download, clipboard and runtime-bundle spies
 *
 * Fault evidence is injected only through the collector's public media-element hooks, the way a browser
 * drives them. Earlier tasks (shell, engine, experiments, export, experiment-views tests) already cover
 * the panel-level gate, the Play and patch controls, and the F1 gating helper. This file adds the
 * shell-level, both-states and end-to-end assertions that were missing, and does not repeat them.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { isTypedError } from '@ghost-stream/core';
import { GHOST_PLAYLIST_URL, SAMPLE_PLAYLIST_URL, buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { REPRODUCED_OBSERVABLE_LABEL, REPRODUCED_PLAYER_LABEL } from '../engine';
import type { CreateSession } from '../engine';
import { ExportDepsProvider, GATE_HINT_CONFIRMED, GATE_HINT_UNCONFIRMED } from '../export';
import type { ExportDeps } from '../export';
import { createPinnedRuntime, createPlayerSession } from '../player';
import type { PinnedHlsClass, PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import { RUNTIME_FILE_NAMES } from '../runtime/assets';
import { NOT_OBSERVED_LABEL, TelemetryCollector } from '../telemetry';
import type { PerformanceSource, RvfcMetadata, TelemetryVideo } from '../telemetry';
import { AppShell, createWorkbenchStore } from '../ui';
import type { InitialStateLoader, WorkbenchStore } from '../ui';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------------------------
// Fakes: a minimal `Hls` class and a media element for evidence injection.

const EVENTS = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError', FRAG_LOADED: 'hlsFragLoaded' };

function makeFakeRuntime(version: RuntimeVersion) {
  class FakeHls {
    static version = version;
    static Events = EVENTS;
    static ErrorDetails = {};
    static isSupported = (): boolean => true;
    readonly version = version;
    readonly loaded: string[] = [];
    destroyed = false;
    on(): void {}
    off(): void {}
    loadSource(url: string): void {
      this.loaded.push(url);
    }
    attachMedia(): void {}
    destroy(): void {
      this.destroyed = true;
    }
  }
  const made = createPinnedRuntime(version, FakeHls as unknown as PinnedHlsClass);
  if (!made.ok) throw new Error('fake runtime must match its own version');
  return made.value as PinnedRuntime;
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
  buffer(ranges: Array<[number, number]>): void {
    this.ranges = ranges;
    for (const l of [...(this.listeners.get('progress') ?? [])]) l();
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
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

interface Download {
  readonly fileName: string;
  readonly bytes: Uint8Array;
}

/** Export effects with spies. Pass `useDefaultDownload` to leave the real browser download path in place. */
function makeExportDeps(overrides: Partial<ExportDeps> = {}, options: { useDefaultDownload?: boolean } = {}) {
  const downloads: Download[] = [];
  const copies: string[] = [];
  const deps: Partial<ExportDeps> = {
    loadRuntimeBundle: async () => ({
      [RUNTIME_FILE_NAMES['1.7.4']]: encode('/* stub 1.7.4 */'),
      [RUNTIME_FILE_NAMES['1.6.13']]: encode('/* stub 1.6.13 */'),
    }),
    copyText: async (text) => {
      copies.push(text);
      return true;
    },
    location: { origin: 'https://ghost.example', pathname: '/app/' },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    ...(options.useDefaultDownload === true
      ? {}
      : {
          downloadBytes: (fileName: string, bytes: Uint8Array) => {
            downloads.push({ fileName, bytes });
          },
        }),
    ...overrides,
  };
  return { deps, downloads, copies };
}

interface Harness {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly store: WorkbenchStore;
  readonly collector: TelemetryCollector;
  readonly loadRuntime: ReturnType<typeof vi.fn>;
  readonly createSession: ReturnType<typeof vi.fn>;
  /** Every session the engine created, in creation order. */
  readonly sessions: PlayerSession[];
  readonly downloads: Download[];
  readonly copies: string[];
  readonly unmount: () => Promise<void>;
}

const mounted: Harness[] = [];

async function mount(
  options: {
    loadInitialState?: InitialStateLoader;
    exportDeps?: Partial<ExportDeps>;
    useDefaultDownload?: boolean;
  } = {},
): Promise<Harness> {
  const runtimes = { '1.6.13': makeFakeRuntime('1.6.13'), '1.7.4': makeFakeRuntime('1.7.4') };
  const loadRuntime = vi.fn(async (version: RuntimeVersion) => ({ ok: true, value: runtimes[version] }));
  const sessions: PlayerSession[] = [];
  const createSession = vi.fn<CreateSession>((sessionOptions) => {
    const result = createPlayerSession(sessionOptions);
    if (result.ok) sessions.push(result.value);
    return result;
  });
  let t = 0;
  const collector = new TelemetryCollector({ now: () => (t += 1) });
  const store = createWorkbenchStore();
  const { deps, downloads, copies } = makeExportDeps(options.exportDeps, { useDefaultDownload: options.useDefaultDownload });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ExportDepsProvider deps={deps}>
        <AppShell
          store={store}
          telemetry={collector}
          loadInitialState={options.loadInitialState ?? (async () => state)}
          performanceSource={emptySource}
          origin="http://localhost:3000"
          engine={{ loadRuntime: loadRuntime as never, createSession }}
        />
      </ExportDepsProvider>,
    );
  });
  let gone = false;
  const harness: Harness = {
    container,
    root,
    store,
    collector,
    loadRuntime,
    createSession,
    sessions,
    downloads,
    copies,
    unmount: async () => {
      if (gone) return;
      gone = true;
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
async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}

const EXPORT_IDS = ['export-url-hash', 'export-zip', 'export-issue'] as const;
const FAULTS = ['F1', 'F2', 'F3', 'F4', 'F5'] as const;
const exportButtons = (c: HTMLElement) => EXPORT_IDS.map((id) => must<HTMLButtonElement>(c, id));
const gateState = (c: HTMLElement): string | null => must(c, 'disclosure-gate').getAttribute('data-gate-state');

/** Presses Play and waits until both sessions exist and playback is reported as playing. */
async function play(h: Harness): Promise<void> {
  await click(must(h.container, 'play-comparison'));
  await waitFor(() => h.sessions.length >= 2 && h.store.getState().playbackState === 'playing', 'playing');
}

/** A fake media element that evidence is read from, attached to the shared collector for one player. */
function attachEvidenceVideo(h: Harness, playerId: 'left' | 'right', version: RuntimeVersion = '1.7.4'): FakeVideo {
  const fake = new FakeVideo();
  h.collector.attachMedia(fake, { playerId, runtimeVersion: version });
  return fake;
}
/** A `buffered` sample with the F1 hole `[2.00, 3.25)` (player layer). */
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
  for (const h of mounted.splice(0)) await h.unmount();
  window.location.hash = '';
  vi.unstubAllGlobals();
  // Shared by every test here: playback, gate and export paths never touched the network.
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(xhrSpy).not.toHaveBeenCalled();
});

// ---------------------------------------------------------------------------------------------

describe('Requirement 18.6 — confirming the Public_Timing_Disclosure enables the three export actions', () => {
  it('shows all three exports disabled at first view, enabled after confirmation, and disabled again on revoke', async () => {
    const h = await mount();
    const hint = must(h.container, 'export-hint');
    expect(gateState(h.container)).toBe('unconfirmed');
    expect(hint.textContent).toBe(GATE_HINT_UNCONFIRMED);
    for (const button of exportButtons(h.container)) expect(button.disabled).toBe(true);

    await click(must(h.container, 'gate-confirm'));
    expect(gateState(h.container)).toBe('confirmed');
    expect(hint.textContent).toBe(GATE_HINT_CONFIRMED);
    for (const button of exportButtons(h.container)) expect(button.disabled).toBe(false);

    await click(must(h.container, 'gate-confirm'));
    expect(gateState(h.container)).toBe('unconfirmed');
    for (const button of exportButtons(h.container)) expect(button.disabled).toBe(true);
  });

  it('runs no export while unconfirmed, even when a click reaches a disabled button', async () => {
    const h = await mount();
    for (const button of exportButtons(h.container)) await click(button);
    await settle();
    expect(h.copies).toEqual([]);
    expect(h.downloads).toEqual([]);
    expect(q(h.container, 'export-result')).toBeNull();
  });

  it('runs each export after confirmation: URL hash and Issue Markdown copy, the ZIP downloads', async () => {
    const h = await mount();
    await click(must(h.container, 'gate-confirm'));

    await click(must(h.container, 'export-url-hash'));
    await waitFor(() => h.copies.length === 1, 'URL hash copy');
    expect(h.copies[0]).toBe('https://ghost.example/app/#p1.f1-tfdt-jump.1.0.0');

    await click(must(h.container, 'export-issue'));
    await waitFor(() => h.copies.length === 2, 'issue copy');

    await click(must(h.container, 'export-zip'));
    await waitFor(() => h.downloads.length === 1, 'zip download');
    expect(h.downloads[0]!.fileName).toBe('ghost-stream-f1-f1-tfdt-jump.zip');
    expect(h.downloads[0]!.bytes.length).toBeGreaterThan(0);
  });

  it('disables the exports again after a different experiment is selected, for every other experiment', async () => {
    const h = await mount();
    for (const fault of FAULTS.slice(1)) {
      await click(must(h.container, 'experiment-F1'));
      await click(must(h.container, 'gate-confirm'));
      expect(gateState(h.container)).toBe('confirmed');
      for (const button of exportButtons(h.container)) expect(button.disabled).toBe(false);

      await click(must(h.container, `experiment-${fault}`));
      expect(must(h.container, 'disclosure-gate').getAttribute('data-fault')).toBe(fault);
      expect(gateState(h.container), `${fault} must start unconfirmed`).toBe('unconfirmed');
      expect(must(h.container, 'export-hint').textContent).toBe(GATE_HINT_UNCONFIRMED);
      for (const button of exportButtons(h.container)) expect(button.disabled, `${fault} ${button.textContent}`).toBe(true);

      // Returning to F1 does not bring the earlier confirmation back.
      await click(must(h.container, 'experiment-F1'));
      expect(gateState(h.container)).toBe('unconfirmed');
      for (const button of exportButtons(h.container)) expect(button.disabled).toBe(true);
    }
    expect(h.copies).toEqual([]);
    expect(h.downloads).toEqual([]);
  });

  it('does not run an export for the old experiment after the selection changed', async () => {
    const h = await mount();
    await click(must(h.container, 'gate-confirm'));
    await click(must(h.container, 'experiment-F4'));
    for (const button of exportButtons(h.container)) await click(button);
    await settle();
    expect(h.copies).toEqual([]);
    expect(h.downloads).toEqual([]);
    expect(q(h.container, 'export-result')).toBeNull();
  });
});

describe('Requirement 18.10 — while unconfirmed, playback, the conduit and the evidence view stay enabled', () => {
  it.each(['unconfirmed', 'confirmed'] as const)(
    'with the disclosure %s: Play, patch toggle, runtime switcher and experiment selector are enabled and operable',
    async (disclosure) => {
      const h = await mount();
      if (disclosure === 'confirmed') await click(must(h.container, 'gate-confirm'));
      expect(gateState(h.container)).toBe(disclosure);
      for (const button of exportButtons(h.container)) expect(button.disabled).toBe(disclosure === 'unconfirmed');

      const controls = (): HTMLButtonElement[] => [
        must<HTMLButtonElement>(h.container, 'play-comparison'),
        must<HTMLButtonElement>(h.container, 'patch-toggle'),
        must<HTMLButtonElement>(h.container, 'runtime-1.7.4'),
        must<HTMLButtonElement>(h.container, 'runtime-1.6.13'),
        ...FAULTS.map((id) => must<HTMLButtonElement>(h.container, `experiment-${id}`)),
      ];
      for (const control of controls()) expect(control.disabled, control.getAttribute('data-testid') ?? '').toBe(false);
      expect(must(h.container, 'play-comparison').textContent).toBe('⚡ Play Live Fault Comparison');
      expect(must(h.container, 'patch-toggle').textContent).toContain('Apply Single-Variable Patch');

      // Patch toggle works.
      await click(must(h.container, 'patch-toggle'));
      expect(h.store.getState().patchApplied).toBe(true);
      expect(must(h.container, 'patch-toggle').getAttribute('aria-pressed')).toBe('true');
      await click(must(h.container, 'patch-toggle'));
      expect(h.store.getState().patchApplied).toBe(false);

      // Runtime switcher works, and a runtime change is not a disclosure change.
      await click(must(h.container, 'runtime-1.6.13'));
      expect(h.store.getState().runtime).toBe('1.6.13');
      expect(must(h.container, 'runtime-1.6.13').getAttribute('aria-checked')).toBe('true');
      await click(must(h.container, 'runtime-1.7.4'));
      expect(h.store.getState().runtime).toBe('1.7.4');

      // Play works and creates the two sessions.
      await play(h);
      expect(h.sessions.map((s) => s.id)).toEqual(['left', 'right']);

      // None of the above moved the gate.
      expect(gateState(h.container)).toBe(disclosure);
      for (const button of exportButtons(h.container)) expect(button.disabled).toBe(disclosure === 'unconfirmed');
      for (const control of controls()) expect(control.disabled).toBe(false);

      // The conduit and the evidence view are rendered, and the experiment selector changes the panel.
      expect(q(h.container, 'graft-conduit')).not.toBeNull();
      expect(q(h.container, 'live-lanes')).not.toBeNull();
      for (const fault of FAULTS) {
        await click(must(h.container, `experiment-${fault}`));
        expect(must(h.container, 'experiment-panel').getAttribute('data-fault')).toBe(fault);
        expect(q(h.container, 'evidence-ledger')).not.toBeNull();
        expect(must(h.container, 'ledger-summary').textContent).toContain('recorded:');
        for (const control of controls()) expect(control.disabled).toBe(false);
      }
    },
  );

  it('shows the findings, the patch diff and the disclosure list for a selected experiment without confirming', async () => {
    const h = await mount();
    for (const fault of FAULTS) {
      await click(must(h.container, `experiment-${fault}`));
      expect(gateState(h.container)).toBe('unconfirmed');
      const body = must(h.container, 'experiment-body');
      expect(body.querySelector('[data-testid^="findings-"]'), `${fault} findings`).not.toBeNull();
      // The disclosure list lives in the provenance tab. Its panel is mounted (hidden) while another tab is active.
      const provenance = must(h.container, 'panel-provenance');
      expect(provenance.querySelector('[data-testid^="disclosure-list-"] li'), `${fault} disclosure`).not.toBeNull();
      // A patch diff, or the stated reason there is none (the F2 missing-segment case).
      expect(body.querySelector('[data-testid^="patch-diff-"], [data-testid^="patch-none-"]'), `${fault} patch`).not.toBeNull();
    }
    expect(h.copies).toEqual([]);
  });

  it('keeps the evidence view live while unconfirmed: a recorded player hole shows in the ledger and conduit', async () => {
    const h = await mount();
    await play(h);
    expect(gateState(h.container)).toBe('unconfirmed');
    const right = attachEvidenceVideo(h, 'right');
    await act(async () => right.buffer(F1_HOLE));
    await waitFor(() => must(h.container, 'ledger-player').getAttribute('data-state') === 'recorded', 'player ledger');
    expect(gateState(h.container)).toBe('unconfirmed');
    for (const button of exportButtons(h.container)) expect(button.disabled).toBe(true);
  });
});

describe('Requirement 18.8 — "Play comparison" is enabled at first render with no prerequisite interaction', () => {
  it('is enabled before the startup data has loaded and after it has loaded, with nothing else touched', async () => {
    let release: (value: InitialState) => void = () => undefined;
    const pending = new Promise<InitialState>((resolve) => {
      release = resolve;
    });
    const h = await mount({ loadInitialState: () => pending });

    const play = (): HTMLButtonElement => must<HTMLButtonElement>(h.container, 'play-comparison');
    // First render: still loading, no interaction.
    expect(play().disabled).toBe(false);
    expect(play().getAttribute('aria-disabled')).toBeNull();
    expect(play().textContent).toBe('⚡ Play Live Fault Comparison');
    expect(h.store.getState().playbackState).toBe('idle');
    expect(h.createSession).not.toHaveBeenCalled();

    // The bundled streams arrive: still enabled, gate untouched, still no session.
    await act(async () => release(state));
    await waitFor(() => q(h.container, 'disclosure-gate') !== null, 'startup data');
    expect(play().disabled).toBe(false);
    expect(play().getAttribute('aria-disabled')).toBeNull();
    expect(gateState(h.container)).toBe('unconfirmed');
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.loadRuntime).not.toHaveBeenCalled();
  });

  it('one press with zero prior interaction and an unconfirmed disclosure creates the two sessions', async () => {
    const h = await mount();
    expect(gateState(h.container)).toBe('unconfirmed');
    await click(must(h.container, 'play-comparison'));
    await waitFor(() => h.store.getState().playbackState === 'playing', 'playing');

    expect(h.createSession).toHaveBeenCalledTimes(2);
    const calls = h.createSession.mock.calls.map((c) => c[0]) as Array<Parameters<CreateSession>[0]>;
    expect(calls.map((c) => c.playerId)).toEqual(['left', 'right']);
    // The sample and the F1 Ghost_Stream_Output, both from the in-memory startup data.
    expect(calls[0]!.vfs).toBe(state.sampleVfs);
    expect(calls[1]!.vfs).toBe(state.ghostVfs);
    expect(calls[0]!.vfs.has(SAMPLE_PLAYLIST_URL)).toBe(true);
    expect(calls[1]!.vfs.has(GHOST_PLAYLIST_URL)).toBe(true);
    expect(calls[0]!.videoElement).not.toBe(calls[1]!.videoElement);

    // The press did not confirm anything and enabled no export.
    expect(gateState(h.container)).toBe('unconfirmed');
    for (const button of exportButtons(h.container)) expect(button.disabled).toBe(true);
    expect(h.copies).toEqual([]);
    expect(h.downloads).toEqual([]);
    expect(must(h.container, 'cross-origin-count').textContent).toBe('0');
  });

  it('plays identically whether the disclosure is unconfirmed or confirmed (playback never reads the gate)', async () => {
    const summarize = (h: Harness) => ({
      runtimesLoaded: h.loadRuntime.mock.calls.map((c) => c[0] as string),
      sessions: (h.createSession.mock.calls.map((c) => c[0]) as Array<Parameters<CreateSession>[0]>).map((c) => ({
        playerId: c.playerId,
        playlistUrl: c.playlistUrl,
        vfsIsInitialState: c.vfs === state.sampleVfs || c.vfs === state.ghostVfs,
      })),
      playback: h.store.getState().playbackState,
    });

    const unconfirmed = await mount();
    await play(unconfirmed);
    const withoutConfirmation = summarize(unconfirmed);
    await unconfirmed.unmount();

    const confirmed = await mount();
    await click(must(confirmed.container, 'gate-confirm'));
    await play(confirmed);
    const withConfirmation = summarize(confirmed);

    expect(withConfirmation).toEqual(withoutConfirmation);
    expect(withoutConfirmation.sessions.map((s) => s.playlistUrl)).toEqual([SAMPLE_PLAYLIST_URL, GHOST_PLAYLIST_URL]);
    expect(withoutConfirmation.runtimesLoaded).toEqual(['1.7.4']);
  });
});

describe('Requirement 16.12 — an unavailable Pinned_Runtimes bundle refuses the ZIP with runtime-not-bundled', () => {
  const notBundled = async () => ({
    kind: 'runtime-not-bundled' as const,
    version: '1.7.4' as const,
    reason: 'runtime file is not part of this build',
  });

  async function exportZipRefused(h: Harness): Promise<HTMLElement> {
    await click(must(h.container, 'gate-confirm'));
    await click(must(h.container, 'export-zip'));
    await waitFor(() => q(h.container, 'export-result') !== null, 'export result');
    return must<HTMLElement>(h.container, 'export-result');
  }

  it.each([
    ['the loader reports the typed error', notBundled],
    [
      'the loader throws',
      async (): Promise<never> => {
        throw new Error('boom');
      },
    ],
    ['one of the two runtime files is missing', async () => ({ [RUNTIME_FILE_NAMES['1.7.4']]: encode('x') })],
  ])('shows the refusal and exports nothing when %s', async (_name, loadRuntimeBundle) => {
    const h = await mount({ exportDeps: { loadRuntimeBundle } });
    const result = await exportZipRefused(h);
    expect(result.getAttribute('data-result')).toBe('runtime-not-bundled');
    expect(result.getAttribute('data-action')).toBe('zip');
    expect(result.getAttribute('data-tone')).toBe('error');
    expect(result.getAttribute('role')).toBe('alert');
    expect(result.textContent).toContain('is not bundled');
    expect(result.textContent).toContain('never exported');
    expect(h.downloads).toEqual([]);
    expect(h.copies).toEqual([]);
  });

  it('creates no Blob, no object URL and no download anchor when the real browser download path is in place', async () => {
    const createObjectURL = vi.fn(() => 'blob:must-not-exist');
    const revokeObjectURL = vi.fn();
    const urlApi = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
    const saved = { create: urlApi.createObjectURL, revoke: urlApi.revokeObjectURL };
    urlApi.createObjectURL = createObjectURL;
    urlApi.revokeObjectURL = revokeObjectURL;
    const blobs: unknown[][] = [];
    const RealBlob = globalThis.Blob;
    vi.stubGlobal(
      'Blob',
      class SpyBlob extends RealBlob {
        constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
          super(parts, options);
          blobs.push(parts ?? []);
        }
      },
    );
    try {
      // No `downloadBytes` override: a refusal that leaked bytes would reach the real helper.
      const h = await mount({ exportDeps: { loadRuntimeBundle: notBundled }, useDefaultDownload: true });
      const result = await exportZipRefused(h);
      await settle();
      expect(result.getAttribute('data-result')).toBe('runtime-not-bundled');
      expect(blobs).toEqual([]);
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect(document.querySelectorAll('a[download]')).toHaveLength(0);
    } finally {
      urlApi.createObjectURL = saved.create;
      urlApi.revokeObjectURL = saved.revoke;
    }
  });

  it('is limited to the ZIP: the URL hash and Issue Markdown still export, and the ZIP works once the runtimes exist', async () => {
    let available = false;
    const bundle = {
      [RUNTIME_FILE_NAMES['1.7.4']]: encode('/* stub 1.7.4 */'),
      [RUNTIME_FILE_NAMES['1.6.13']]: encode('/* stub 1.6.13 */'),
    };
    const h = await mount({ exportDeps: { loadRuntimeBundle: async () => (available ? bundle : await notBundled()) } });
    const refusal = await exportZipRefused(h);
    expect(refusal.getAttribute('data-result')).toBe('runtime-not-bundled');
    expect(h.downloads).toEqual([]);

    await click(must(h.container, 'export-url-hash'));
    await waitFor(() => h.copies.length === 1, 'URL hash copy');
    expect(must(h.container, 'export-result').getAttribute('data-result')).toBe('ok');
    await click(must(h.container, 'export-issue'));
    await waitFor(() => h.copies.length === 2, 'issue copy');
    expect(h.downloads).toEqual([]);

    // The refusal is not sticky: with the runtimes available, the same action downloads a pack.
    available = true;
    await click(must(h.container, 'export-zip'));
    await waitFor(() => h.downloads.length === 1, 'zip download');
    expect(must(h.container, 'export-result').getAttribute('data-result')).toBe('ok');
    expect(h.downloads[0]!.bytes.length).toBeGreaterThan(0);
  });

  it('leaves playback and the exports gate untouched by a refusal', async () => {
    const h = await mount({ exportDeps: { loadRuntimeBundle: notBundled } });
    await exportZipRefused(h);
    expect(gateState(h.container)).toBe('confirmed');
    expect(must<HTMLButtonElement>(h.container, 'play-comparison').disabled).toBe(false);
    await play(h);
    expect(h.sessions.map((s) => s.id)).toEqual(['left', 'right']);
    expect(h.downloads).toEqual([]);
  });
});

describe('Requirement 18.12 — F1 reads "reproduced" only when a player or observable record matches its signature', () => {
  const statusOf = (h: Harness, side: 'left' | 'right') => ({
    text: must(h.container, `f1-status-${side}`).textContent,
    reproduced: must(h.container, `f1-status-${side}`).getAttribute('data-reproduced'),
  });
  const expectNotObserved = (h: Harness, side: 'left' | 'right'): void => {
    expect(statusOf(h, side)).toEqual({ text: `F1: ${NOT_OBSERVED_LABEL}`, reproduced: 'false' });
  };

  it.each(['unconfirmed', 'confirmed'] as const)(
    'with the disclosure %s: structural and stimulus records never flip the label, a matching player record does',
    async (disclosure) => {
      const h = await mount();
      if (disclosure === 'confirmed') await click(must(h.container, 'gate-confirm'));
      expect(gateState(h.container)).toBe(disclosure);

      // First render, before any playback.
      expectNotObserved(h, 'left');
      expectNotObserved(h, 'right');

      await play(h);
      expectNotObserved(h, 'right');
      const ctx = { playerId: 'right', runtimeVersion: '1.7.4' } as const;

      // Structural evidence of the very same hole: present in the stream, not observed in playback.
      await act(async () => {
        h.collector.recordStructural(ctx, 'f1-hole', { startS: 2, endS: 3.25 });
      });
      await settle();
      expect(h.collector.records.some((r) => r.layer === 'structural' && r.playerId === 'right')).toBe(true);
      expectNotObserved(h, 'right');

      // A stimulus (the Play press, a seek the app asked for) is not an observation.
      await act(async () => {
        h.collector.recordStimulus(ctx, 'play', 'right');
      });
      await settle();
      expect(h.collector.records.some((r) => r.kind === 'stimulus' && r.playerId === 'right')).toBe(true);
      expectNotObserved(h, 'right');
      expect(h.container.textContent).not.toContain('REPRODUCED');

      // A player record that does NOT match the signature (continuous buffer) does not flip it either.
      const right = attachEvidenceVideo(h, 'right');
      await act(async () => right.buffer([[0, 8.25]]));
      await waitFor(() => must(h.container, 'presence-player-right').textContent!.includes('recorded'), 'player record');
      expectNotObserved(h, 'right');

      // The matching player record (a buffered hole at [2.00, 3.25)) flips only the right side.
      await act(async () => right.buffer(F1_HOLE));
      await waitFor(() => statusOf(h, 'right').reproduced === 'true', 'reproduced');
      expect(statusOf(h, 'right').text).toBe(`F1: ${REPRODUCED_PLAYER_LABEL}`);
      expectNotObserved(h, 'left');

      // The label does not depend on the gate: it is unchanged by the disclosure state.
      expect(gateState(h.container)).toBe(disclosure);
    },
  );

  it('does not flip when the disclosure is confirmed or revoked: only a record can change the label', async () => {
    const h = await mount();
    await play(h);
    const right = attachEvidenceVideo(h, 'right');
    await click(must(h.container, 'gate-confirm'));
    expectNotObserved(h, 'right');
    await click(must(h.container, 'gate-confirm'));
    expectNotObserved(h, 'right');

    await act(async () => right.buffer(F1_HOLE));
    await waitFor(() => statusOf(h, 'right').reproduced === 'true', 'reproduced');
    await click(must(h.container, 'gate-confirm'));
    expect(statusOf(h, 'right').text).toBe(`F1: ${REPRODUCED_PLAYER_LABEL}`);
    await click(must(h.container, 'gate-confirm'));
    expect(statusOf(h, 'right').text).toBe(`F1: ${REPRODUCED_PLAYER_LABEL}`);
  });

  it('flips from presented frames that jump across the hole, with the observable label', async () => {
    const h = await mount();
    await play(h);
    const left = attachEvidenceVideo(h, 'left');
    await act(async () => {
      left.present(1.9);
    });
    // One frame before the hole is an observation, but not the signature.
    expectNotObserved(h, 'left');
    await act(async () => {
      left.present(3.3);
    });
    await waitFor(() => statusOf(h, 'left').reproduced === 'true', 'reproduced');
    expect(statusOf(h, 'left').text).toBe(`F1: ${REPRODUCED_OBSERVABLE_LABEL}`);
    expectNotObserved(h, 'right');
  });

  it('carries the same discipline into the exported Issue Markdown: reproduced only after a matching record', async () => {
    const h = await mount();
    await click(must(h.container, 'gate-confirm'));
    await play(h);

    await click(must(h.container, 'export-issue'));
    await waitFor(() => h.copies.length === 1, 'issue copy');
    expect(h.copies[0]).toContain('structurally present and not observed');
    expect(h.copies[0]).not.toMatch(/reproduced/i);
    expect(must(h.container, 'export-result').textContent).toContain('structurally present, not observed');

    const right = attachEvidenceVideo(h, 'right');
    await act(async () => right.buffer(F1_HOLE));
    await waitFor(() => statusOf(h, 'right').reproduced === 'true', 'reproduced');
    await click(must(h.container, 'export-issue'));
    await waitFor(() => h.copies.length === 2, 'second issue copy');
    expect(h.copies[1]).toContain('was reproduced in real playback');
    expect(must(h.container, 'export-result').textContent).toContain('observed in playback');
  });
});

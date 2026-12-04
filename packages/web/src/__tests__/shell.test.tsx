/**
 * App shell tests (task 16.1). Uses react-dom/client + act directly (no testing-library installed).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { AppShell, VALUE_SENTENCE, createWorkbenchStore, deriveMode } from '../ui';
import type { AppShellProps, WorkbenchStore } from '../ui';
import type { InitialStateLoader } from '../ui';
import type { PerformanceSource } from '../telemetry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SENTENCE = 'Reproduce confidential video bugs on a safe Ghost body without exposing a single frame.';

/** A loader that never settles, so most tests render the shell in its first-render state. */
const pendingLoader: InitialStateLoader = () => new Promise(() => undefined);
const emptySource: PerformanceSource = { getEntries: () => [] };

interface Mounted {
  readonly container: HTMLElement;
  readonly store: WorkbenchStore;
  readonly root: Root;
}

const mounted: Mounted[] = [];

async function mount(props: Partial<AppShellProps> = {}): Promise<Mounted> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const store = props.store ?? createWorkbenchStore();
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AppShell
        store={store}
        loadInitialState={pendingLoader}
        performanceSource={emptySource}
        origin="http://localhost:3000"
        {...props}
      />,
    );
  });
  const result = { container, store, root };
  mounted.push(result);
  return result;
}

const q = <T extends Element = HTMLElement>(c: HTMLElement, testId: string): T | null =>
  c.querySelector<T>(`[data-testid="${testId}"]`);

function must<T extends Element = HTMLElement>(c: HTMLElement, testId: string): T {
  const el = q<T>(c, testId);
  if (el === null) throw new Error(`missing [data-testid="${testId}"]`);
  return el;
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function setHash(hash: string): Promise<void> {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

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
  for (const m of mounted.splice(0)) {
    await act(async () => m.root.unmount());
    m.container.remove();
  }
  window.location.hash = '';
  vi.unstubAllGlobals();
});

describe('hero', () => {
  it('shows the exact one-sentence value proposition below the compact header', async () => {
    const { container } = await mount();
    const h1 = must(container, 'value-sentence');
    expect(h1.tagName).toBe('H1');
    expect(h1.textContent).toBe(SENTENCE);
    expect(VALUE_SENTENCE).toBe(SENTENCE);
    expect(h1.textContent).not.toContain('\u2014');
    expect(h1.closest('header')).toBeNull();
    expect(must(container, 'hero-band').contains(h1)).toBe(true);
  });

  it('keeps the header to one row: wordmark, mode status, Open Repro Pack, and the egress readout', async () => {
    const { container } = await mount();
    const header = must(container, 'app-header');
    expect(header.tagName).toBe('HEADER');
    const wordmark = must(container, 'wordmark');
    expect(header.contains(wordmark)).toBe(true);
    expect(wordmark.textContent).toBe('Ghost Stream');
    for (const id of ['mode-badge', 'open-pack', 'cross-origin-counter']) {
      expect(header.contains(must(container, id))).toBe(true);
    }
    expect(header.querySelector('h1, h2, h3')).toBeNull();
    expect(header.querySelector('[data-testid="runtime-switcher"]')).toBeNull();
    expect(header.querySelector('[role="radiogroup"]')).toBeNull();
    expect(header.querySelector('[data-testid^="runtime-"]')).toBeNull();
  });

  it('has no uppercase eyebrow kickers anywhere in the workbench', async () => {
    const { container } = await mount();
    expect(container.querySelector('.eyebrow')).toBeNull();
    for (const h of Array.from(container.querySelectorAll('h2'))) {
      expect(h.textContent).not.toBe(h.textContent?.toUpperCase());
    }
  });

  it('renders an enabled Play button at first render with no prerequisite', async () => {
    const { container } = await mount();
    const play = must<HTMLButtonElement>(container, 'play-comparison');
    expect(play.tagName).toBe('BUTTON');
    expect(play.disabled).toBe(false);
    expect(play.textContent).toBe('⚡ Play Live Fault Comparison');
  });

  it('records an honest play request and claims nothing about the fault', async () => {
    const { container, store } = await mount();
    expect(store.getState().playbackState).toBe('idle');
    await click(must(container, 'play-comparison'));
    expect(store.getState().playbackState).toBe('requested');
    expect(store.getState().playRequestId).toBe(1);
    expect(must(container, 'hero-controls').getAttribute('data-playback-state')).toBe('requested');
    expect(container.textContent?.toLowerCase()).not.toContain('reproduced"');
    expect(must(container, 'playback-status').textContent).toContain('Waiting for the playback engine');
    // Still enabled, so a user can press again.
    expect(must<HTMLButtonElement>(container, 'play-comparison').disabled).toBe(false);
  });

  it('lets a later task override hero behavior through heroOverrides', async () => {
    const onPlayComparison = vi.fn();
    const { container, store } = await mount({ heroOverrides: { onPlayComparison } });
    await click(must(container, 'play-comparison'));
    expect(onPlayComparison).toHaveBeenCalledTimes(1);
    expect(store.getState().playbackState).toBe('idle');
  });

  it('has a patch toggle with aria-pressed=false that toggles and shows the diff chip', async () => {
    const { container, store } = await mount();
    const toggle = must<HTMLButtonElement>(container, 'patch-toggle');
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toContain('Apply Single-Variable Patch');
    expect(must(container, 'patch-diff-chip').textContent).toBe('+1 #EXT-X-DISCONTINUITY');

    await click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(store.getState().patchApplied).toBe(true);
    expect(must(container, 'conduit-patch-indicator').textContent).toContain('patch armed');

    await click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('layout', () => {
  it('renders the three chambers, live lanes, and page landmarks', async () => {
    const { container } = await mount();
    for (const id of ['chamber-left', 'chamber-center', 'chamber-right', 'live-lanes']) {
      const el = must(container, id);
      expect(el.tagName).toBe('SECTION');
      expect(el.getAttribute('aria-labelledby') ?? el.getAttribute('aria-label')).toBeTruthy();
    }
    expect(container.querySelector('header')).not.toBeNull();
    expect(container.querySelector('main')).not.toBeNull();
    expect(container.querySelector('footer')).not.toBeNull();

    const left = must(container, 'chamber-left');
    const center = must(container, 'chamber-center');
    const right = must(container, 'chamber-right');
    // Left, center, right in DOM order.
    expect(left.compareDocumentPosition(center) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(center.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(left.className).toContain('chamber-crimson');
    expect(right.className).toContain('chamber-cyan');
  });

  it('left chamber: sample label, seal, no-egress badge, drop zone, and an empty video slot', async () => {
    const { container } = await mount();
    expect(must(container, 'sample-label').textContent).toBe('CONFIDENTIAL Q4 BOARD');
    expect(must(container, 'seal-stamp').textContent).toContain('Confidential');
    expect(must(container, 'no-egress-badge').textContent).toContain('0 outbound');
    expect(must(container, 'drop-zone')).not.toBeNull();
    const video = must<HTMLVideoElement>(container, 'video-left');
    expect(video.tagName).toBe('VIDEO');
    expect(video.getAttribute('src')).toBeNull();
    expect(must(container, 'chamber-left').contains(must(container, 'video-slot-left'))).toBe(true);
  });

  it('right chamber: Ghost Donor, public donor label, and an empty video slot', async () => {
    const { container } = await mount();
    expect(must(container, 'donor-label').textContent).toBe('Ghost Donor');
    expect(must(container, 'donor-public-label').textContent).toContain('Public blue-slate donor');
    expect(must(container, 'chip-donor-id').textContent).toBe('donor-video-2s');
    expect(must<HTMLVideoElement>(container, 'video-right').tagName).toBe('VIDEO');
  });

  it('live lanes show an awaiting-playback skeleton and no measurements', async () => {
    const { container } = await mount();
    expect(must(container, 'live-lanes-state').textContent).toBe('awaiting playback');
    for (const lane of ['expected', 'sampled', 'buffered', 'presented']) must(container, `lane-${lane}`);
  });

  it('keeps the suture bridge and the X-ray spine above the fold and the detail drawers closed', async () => {
    const { container } = await mount();
    must(container, 'surgical-suture-svg');
    must(container, 'xray-spine');
    for (const id of ['conduit-inspector-drawer', 'live-lanes-drawer']) {
      const drawer = must(container, id) as HTMLDetailsElement;
      expect(drawer.tagName).toBe('DETAILS');
      expect(drawer.open).toBe(false);
    }
    expect(must(container, 'conduit-inspector-drawer').contains(must(container, 'conduit-lanes-state'))).toBe(true);
    expect(must(container, 'live-lanes-drawer').contains(must(container, 'lane-presented'))).toBe(true);
    // The spine sits directly below the three-column stage, before the readouts and the studio.
    const stage = must(container, 'chamber-right');
    const spine = must(container, 'live-lanes');
    expect(stage.compareDocumentPosition(spine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(spine.compareDocumentPosition(must(container, 'stage-readouts')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(must(container, 'chamber-left-readouts').contains(must(container, 'drop-zone'))).toBe(true);
  });

  it('footer carries the evidence legend and the provenance wording', async () => {
    const { container } = await mount();
    for (const layer of ['structural', 'player', 'observable']) must(container, `legend-tag-${layer}`);
    expect(must(container, 'provenance-statement').textContent).toBe(
      'Media Provenance Report — not a cryptographic proof against timing side channels.',
    );
  });

  it('fills donor fingerprint chips from the real initial state', async () => {
    const { container } = await mount({ loadInitialState: undefined });
    const deadline = Date.now() + 8000;
    while (q(container, 'chip-init-sha') === null && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    }
    const chip = must(container, 'chip-init-sha');
    expect(chip.textContent).toContain('2b5c77c0');
    expect(chip.getAttribute('title')).toContain('2b5c77c073c695d49401e123e8ceec4f02efa1cb98680ea35ea4998a1533fe8b');
    expect(must(container, 'chip-mdat-sha').textContent).toContain('1ac1e74f');
    expect(must(container, 'sample-status').textContent).toContain('staged in memory');
    expect(must(container, 'conduit-recipe').textContent).toContain('F1');
    expect(must(container, 'patch-diff-chip').getAttribute('title')).toContain('segments[1].discontinuity');
  });
});

describe('runtime switcher', () => {
  it('lives in the experiment panel toolbar, not the header', async () => {
    const { container } = await mount();
    const switcher = must(container, 'runtime-switcher');
    expect(switcher.closest('header')).toBeNull();
    expect(must(container, 'experiment-toolbar').contains(switcher)).toBe(true);
    expect(must(container, 'experiment-panel').contains(switcher)).toBe(true);
  });

  it('is a radiogroup with 1.7.4 selected by default and toggles state', async () => {
    const { container, store } = await mount();
    const group = container.querySelector('[role="radiogroup"]');
    expect(group).not.toBeNull();
    const r174 = must<HTMLButtonElement>(container, 'runtime-1.7.4');
    const r1613 = must<HTMLButtonElement>(container, 'runtime-1.6.13');
    expect(r174.getAttribute('aria-checked')).toBe('true');
    expect(r1613.getAttribute('aria-checked')).toBe('false');
    expect(store.getState().runtime).toBe('1.7.4');

    await click(r1613);
    expect(store.getState().runtime).toBe('1.6.13');
    expect(r1613.getAttribute('aria-checked')).toBe('true');
    expect(r174.getAttribute('aria-checked')).toBe('false');
  });

  it('supports arrow-key selection', async () => {
    const { container, store } = await mount();
    const r174 = must<HTMLButtonElement>(container, 'runtime-1.7.4');
    await act(async () => {
      r174.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(store.getState().runtime).toBe('1.6.13');
  });
});

describe('mode router', () => {
  it('deriveMode: empty -> sender, preset code -> recipient, other anchors -> sender', () => {
    expect(deriveMode('')).toBe('sender');
    expect(deriveMode('#')).toBe('sender');
    expect(deriveMode('#p1.f1-tfdt-jump.1.0.0')).toBe('recipient');
    expect(deriveMode('#r1.abc')).toBe('recipient');
    expect(deriveMode('#p1.not-a-preset.9.9.9')).toBe('recipient');
    expect(deriveMode('#section-two')).toBe('sender');
  });

  it('empty hash renders sender mode', async () => {
    const { container } = await mount();
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('sender');
    expect(must(container, 'mode-badge').textContent).toBe('Sender mode');
    expect(q(container, 'recipient-shell')).toBeNull();
    expect(q(container, 'chamber-left')).not.toBeNull();
  });

  it('a preset hash renders recipient mode and hashchange updates in both directions', async () => {
    window.location.hash = '#p1.f1-tfdt-jump.1.0.0';
    const { container } = await mount();
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('recipient');
    const shell = must(container, 'recipient-shell');
    expect(shell.getAttribute('data-source')).toBe('hash');
    expect(must(container, 'recipient-detail').textContent).toContain('F1');
    expect(q(container, 'chamber-left')).toBeNull();

    await setHash('');
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('sender');
    expect(q(container, 'chamber-left')).not.toBeNull();

    await setHash('#p1.f1-tfdt-jump.1.0.0');
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('recipient');
  });

  it('an undecodable recipe-looking hash stays in recipient mode and reports the error', async () => {
    window.location.hash = '#p1.nope.0.0.0';
    const { container } = await mount();
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('recipient');
    expect(must(container, 'recipient-detail').textContent).toContain('Playback will not start');
  });

  it('opening a ZIP selects recipient mode and Back returns to sender', async () => {
    const { container, store } = await mount();
    const input = must<HTMLInputElement>(container, 'open-pack-input');
    const file = new File([new Uint8Array([0x50, 0x4b, 3, 4])], 'pack.zip', { type: 'application/zip' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(store.getState().packFile).toBe(file);
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('recipient');
    expect(must(container, 'recipient-shell').getAttribute('data-source')).toBe('zip');
    expect(must(container, 'recipient-detail').textContent).toContain('pack.zip');

    await click(must(container, 'back-to-sender'));
    expect(store.getState().packFile).toBeNull();
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('sender');
  });
});

describe('cross-origin counter', () => {
  it('shows 0 cross-origin requests with an empty performance source', async () => {
    const { container } = await mount();
    const counter = must(container, 'cross-origin-counter');
    expect(counter.textContent).toBe('0 cross-origin requests');
    expect(counter.getAttribute('data-count')).toBe('0');
    expect(counter.className).toContain('xo-counter-ok');
    expect(counter.getAttribute('role')).toBe('status');
  });

  it('turns into a crimson alert when a cross-origin resource is recorded', async () => {
    const source: PerformanceSource = {
      getEntries: () => [
        { name: 'http://localhost:3000/assets/app.js', startTime: 1 },
        { name: 'https://cdn.example.test/seg.m4s', startTime: 2 },
      ],
    };
    const { container } = await mount({ performanceSource: source });
    const counter = must(container, 'cross-origin-counter');
    expect(counter.textContent).toBe('1 cross-origin request');
    expect(counter.className).toContain('xo-counter-alert');
    expect(counter.getAttribute('role')).toBe('alert');
  });
});

describe('zero outbound network', () => {
  it('makes no fetch or XMLHttpRequest calls while rendering and interacting', async () => {
    const { container } = await mount();
    await click(must(container, 'play-comparison'));
    await click(must(container, 'patch-toggle'));
    await click(must(container, 'runtime-1.6.13'));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });

  it('makes no fetch or XMLHttpRequest calls while loading the real initial state', async () => {
    const { container } = await mount({ loadInitialState: undefined });
    const deadline = Date.now() + 8000;
    while (q(container, 'chip-init-sha') === null && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    }
    expect(q(container, 'chip-init-sha')).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });
});

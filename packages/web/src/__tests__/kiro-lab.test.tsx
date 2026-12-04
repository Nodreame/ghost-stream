/**
 * Chimera and Kiro MCP Lab tests (task 22.4; Requirement 31.8).
 *
 * Real pieces: the bundled donors, Core's grafter, parser and provenance verifier, the shared collector
 * and the React lab. State changes go through the public store and collector hooks.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { buildF1Recipe, isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { TelemetryCollector } from '../telemetry';
import type { PlayerContext, TelemetryVideo } from '../telemetry';
import { TelemetryProvider } from '../telemetry/react';
import { WorkbenchProvider, createWorkbenchStore } from '../ui';
import type { WorkbenchStore } from '../ui';
import { ChimeraKiroLab, MCP_CONFIG_SNIPPET, PBT_PROPERTIES } from '../ui/chimera-kiro-lab';
import { KIRO_TOOLS, buildKiroToolPreview, collapseForPreview } from '../ui/kiro-preview';
import { InitialStateProvider } from '../ui/use-initial-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;

function Providers(props: { store: WorkbenchStore; collector: TelemetryCollector; children: ReactNode }) {
  return (
    <WorkbenchProvider store={props.store}>
      <TelemetryProvider collector={props.collector}>
        <InitialStateProvider value={{ status: 'ready', state }}>{props.children}</InitialStateProvider>
      </TelemetryProvider>
    </WorkbenchProvider>
  );
}

async function mountLab(faultId: 'F1' | 'F3' = 'F1') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const store = createWorkbenchStore();
  const collector = new TelemetryCollector({ now: () => 1 });
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <Providers store={store} collector={collector}>
        <ChimeraKiroLab faultId={faultId} />
      </Providers>,
    );
  });
  mounted.push({ root, container });
  return { container, store, collector };
}

const q = (c: HTMLElement, id: string): HTMLElement | null => c.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must(c: HTMLElement, id: string): HTMLElement {
  const el = q(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
}
const click = async (el: Element): Promise<void> => {
  await act(async () => {
    (el as HTMLElement).click();
  });
};
const output = (c: HTMLElement): string => must(c, 'kiro-mcp-output').textContent ?? '';

/** A media element whose `buffered` ranges a test sets, as in a playing browser. */
class FakeVideo implements TelemetryVideo {
  currentTime = 0;
  ranges: Array<[number, number]> = [];
  private readonly listeners = new Map<string, Set<() => void>>();
  get buffered() {
    const r = this.ranges;
    return { length: r.length, start: (i: number) => r[i]![0], end: (i: number) => r[i]![1] };
  }
  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    this.listeners.set(type, set);
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  buffer(ranges: Array<[number, number]>): void {
    this.ranges = ranges;
    for (const l of [...(this.listeners.get('progress') ?? [])]) l();
  }
}

beforeEach(() => {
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
  vi.unstubAllGlobals();
});

describe('chimera plate and diagram', () => {
  it('renders the bundled webp plate as a decorative, non-interactive image', async () => {
    const { container } = await mountLab();
    const img = must(container, 'art-chimera-spine') as HTMLImageElement;
    expect(img.tagName).toBe('IMG');
    expect(img.getAttribute('src')).toMatch(/chimera-spine.*\.webp$/);
    expect(img.getAttribute('src')).not.toMatch(/^https?:/);
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('aria-hidden')).toBe('true');
  });

  it('shows five organs with the documented names, and the activity follows live state', async () => {
    const { container, store, collector } = await mountLab();
    const diagram = must(container, 'chimera-diagram');
    const organs = [...diagram.querySelectorAll('[data-organ]')] as HTMLElement[];
    expect(organs.map((o) => o.getAttribute('data-organ'))).toEqual(['surgeon', 'clock', 'cdn', 'telemetry', 'mcp']);
    expect(organs.map((o) => o.querySelector('b')?.textContent)).toEqual([
      'ISO-BMFF Binary Surgeon',
      'Rational Clock Math',
      'In-Memory Virtual CDN & Dual MSE',
      'Frame/Audio Hardware Telemetry',
      'Kiro Recipient MCP Server',
    ]);
    const active = (id: string) => must(container, `organ-${id}`).getAttribute('data-active');

    // Donors are loaded: the surgeon and the MCP organ are live. Nothing else has happened.
    expect([active('surgeon'), active('clock'), active('cdn'), active('telemetry'), active('mcp')]).toEqual([
      'true',
      'false',
      'false',
      'false',
      'true',
    ]);

    await act(async () => store.setPatchApplied(true));
    expect(active('clock')).toBe('true');
    expect(must(container, 'organ-state-clock').textContent).toContain('patch armed');

    await act(async () => store.requestPlay());
    expect(active('cdn')).toBe('true');
    await act(async () => store.setRuntime('1.6.13'));
    expect(must(container, 'organ-state-cdn').textContent).toContain('hls.js 1.6.13');

    // Telemetry lights up only from a real player record of the shared collector.
    vi.useFakeTimers();
    const video = new FakeVideo();
    const context: PlayerContext = { playerId: 'right', runtimeVersion: '1.7.4' };
    collector.attachMedia(video, context);
    await act(async () => {
      video.buffer([
        [0, 2],
        [3.25, 5.25],
      ]);
      vi.advanceTimersByTime(300);
    });
    vi.useRealTimers();
    expect(active('telemetry')).toBe('true');
  });
});

describe('Kiro MCP tool preview', () => {
  it('labels itself as an in-memory preview and lists the three read-only tools', async () => {
    const { container } = await mountLab();
    const preview = must(container, 'kiro-mcp-preview');
    expect(preview.textContent).toContain('In-memory preview of what the Kiro MCP tool returns (same Core functions)');
    const radios = [...preview.querySelectorAll('[role="radio"]')] as HTMLElement[];
    expect(radios.map((r) => r.textContent)).toEqual([...KIRO_TOOLS]);
    expect(must(container, 'kiro-tool-inspect_public_recipe').getAttribute('aria-checked')).toBe('true');
  });

  it('renders deterministic output for every tool: the same text twice, from a fresh mount too', async () => {
    const first = await mountLab();
    const second = await mountLab();
    for (const tool of KIRO_TOOLS) {
      await click(must(first.container, `kiro-tool-${tool}`));
      await click(must(second.container, `kiro-tool-${tool}`));
      expect(must(first.container, 'kiro-mcp-preview').getAttribute('data-tool')).toBe(tool);
      const text = output(first.container);
      expect(text.length).toBeGreaterThan(40);
      expect(text).toContain(`"tool": "${tool}"`);
      expect(output(second.container)).toBe(text);
      // Switching away and back recomputes the identical text.
      await click(must(first.container, 'kiro-tool-graft_from_recipe'));
      await click(must(first.container, `kiro-tool-${tool}`));
      expect(output(first.container)).toBe(text);
    }
  });

  it('inspect shows the allowlisted recipe fields and the timing disclosure, with long arrays collapsed', async () => {
    const { container } = await mountLab();
    const text = output(container);
    expect(JSON.parse(text)).toMatchObject({ faultExperiment: 'F1', recipe: { donorId: 'donor-video-2s' } });
    expect(text).toContain('publicTimingDisclosure');
    expect(text).toContain('baseShift');
    expect(text).toMatch(/… \d+ more/);
    expect(must(container, 'kiro-mcp-request').textContent).toMatch(/^inspect_public_recipe\(\{ "hash": "p1\.f1-tfdt-jump\./);
  });

  it('verify carries the Media Provenance Report wording, a verdict and the not-a-proof statement', async () => {
    const { container } = await mountLab();
    await click(must(container, 'kiro-tool-verify_sanitization'));
    const text = output(container);
    const parsed = JSON.parse(text) as { title: string; overall: string; checkCount: number; statement: string };
    expect(parsed.title).toBe('Media Provenance Report');
    expect(parsed.overall).toBe('pass');
    expect(parsed.checkCount).toBeGreaterThan(4);
    expect(parsed.statement).toContain('is not a cryptographic proof against timing side channels');
    expect(must(container, 'kiro-mcp-verdict').getAttribute('data-overall')).toBe('pass');
    expect(must(container, 'kiro-mcp-verdict').textContent).toContain('not a cryptographic proof');
  });

  it('graft lists files with sizes and SHA-256 values, and carries no bytes', async () => {
    const { container } = await mountLab();
    await click(must(container, 'kiro-tool-graft_from_recipe'));
    const parsed = JSON.parse(output(container)) as {
      files: Array<{ path: string; bytes: number; sha256: string; mdatMatchesDonorManifest?: boolean }>;
      counts: { fileCount: number };
      allMdatMatchDonorManifest: boolean;
    };
    expect(parsed.files.map((f) => f.path).slice(0, 2)).toEqual(['index.m3u8', 'init.mp4']);
    for (const file of parsed.files.filter((f) => f.sha256 !== undefined)) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.bytes).toBeGreaterThan(0);
    }
    expect(parsed.counts.fileCount).toBeGreaterThan(2);
    expect(parsed.allMdatMatchDonorManifest).toBe(true);
    // Only text, numbers and booleans: no byte array and no base64 payload.
    expect(output(container)).not.toMatch(/\[\s*\d+\s*,\s*\d+\s*,\s*\d+/);
    expect(output(container)).not.toMatch(/[A-Za-z0-9+/]{200,}/);
  });

  it('moves between tools with Arrow keys, and follows the selected experiment', async () => {
    const { container } = await mountLab('F3');
    expect(JSON.parse(output(container))).toMatchObject({ faultExperiment: 'F3', recipe: { donorId: 'donor-av-beat' } });
    const first = must(container, 'kiro-tool-inspect_public_recipe');
    await act(async () => {
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(must(container, 'kiro-mcp-preview').getAttribute('data-tool')).toBe('verify_sanitization');
  });

  it('makes no network call to compute or switch previews', async () => {
    const { container } = await mountLab();
    for (const tool of KIRO_TOOLS) await click(must(container, `kiro-tool-${tool}`));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });

  it('computes the same text in the pure function as in the page', async () => {
    const { container } = await mountLab();
    const donor = state.donors.byId['donor-video-2s'];
    const preview = buildKiroToolPreview('inspect_public_recipe', buildF1Recipe(), donor);
    expect(output(container)).toBe(preview.json);
  });
});

describe('collapseForPreview', () => {
  it('cuts long arrays, keeps short ones and turns BigInt into text', () => {
    expect(collapseForPreview([1, 2, 3, 4, 5, 6])).toEqual([1, 2, 3, 4, '… 2 more']);
    expect(collapseForPreview({ a: [1], b: 10n })).toEqual({ a: [1], b: '10' });
  });
});

describe('registration and guardrails', () => {
  it('shows the mcp.json snippet as read-only text and names all six properties', async () => {
    const { container } = await mountLab();
    const config = must(container, 'kiro-mcp-config');
    expect(config.tagName).toBe('PRE');
    expect(config.textContent).toBe(MCP_CONFIG_SNIPPET);
    expect(JSON.parse(config.textContent ?? '')).toMatchObject({
      mcpServers: {
        'ghost-stream': {
          command: 'node',
          args: ['packages/mcp-server/dist/index.js'],
          autoApprove: ['inspect_public_recipe', 'verify_sanitization', 'graft_from_recipe'],
        },
      },
    });
    expect(must(container, 'kiro-registration').textContent).toContain('.kiro/settings/mcp.json');
    expect(container.querySelector('textarea, input')).toBeNull();

    const summary = must(container, 'pbt-summary');
    expect(PBT_PROPERTIES.map((p) => p.id)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5', 'P6']);
    for (const p of PBT_PROPERTIES) expect(must(container, `pbt-${p.id}`).textContent).toContain(p.title);
    expect(summary.textContent).toContain('at least 100 cases');
    expect(summary.textContent).toContain('not a live run');
  });
});

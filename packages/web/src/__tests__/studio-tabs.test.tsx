/**
 * Studio tabs and Blind Replay entry (task 22.4; Requirements 31.7, 31.8, 18.5, 18.6, 18.10).
 *
 * Real pieces: the bundled donors and initial state, the shared collector, the React panel with its
 * disclosure gate slot. The only injected effect is the page navigation of the Blind Replay entry.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { ExportDepsProvider } from '../export';
import { TelemetryCollector } from '../telemetry';
import { TelemetryProvider } from '../telemetry/react';
import { AppShell, ExperimentPanel, WorkbenchProvider, createWorkbenchStore } from '../ui';
import type { WorkbenchStore } from '../ui';
import { InitialStateProvider } from '../ui/use-initial-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
const navigations: string[] = [];

function Providers(props: { store: WorkbenchStore; children: ReactNode }) {
  return (
    <WorkbenchProvider store={props.store}>
      <TelemetryProvider collector={new TelemetryCollector()}>
        <InitialStateProvider value={{ status: 'ready', state }}>
          <ExportDepsProvider deps={{ navigateToHash: (hash) => navigations.push(hash) }}>{props.children}</ExportDepsProvider>
        </InitialStateProvider>
      </TelemetryProvider>
    </WorkbenchProvider>
  );
}

async function mountPanel() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const store = createWorkbenchStore();
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <Providers store={store}>
        <ExperimentPanel />
      </Providers>,
    );
  });
  mounted.push({ root, container });
  return { container, store };
}

const q = (c: HTMLElement, id: string): HTMLElement | null => c.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must<T extends HTMLElement = HTMLElement>(c: HTMLElement, id: string): T {
  const el = q(c, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el as T;
}
const click = async (el: Element): Promise<void> => {
  await act(async () => {
    (el as HTMLElement).click();
  });
};
const key = async (el: Element, k: string): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
};

const TABS = ['scenarios', 'chimera-kiro', 'provenance'] as const;
const tab = (c: HTMLElement, id: (typeof TABS)[number]) => must<HTMLButtonElement>(c, `tab-${id}`);
const panel = (c: HTMLElement, id: (typeof TABS)[number]) => must(c, `panel-${id}`);

beforeEach(() => {
  navigations.length = 0;
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('network is forbidden in this test'))));
  vi.stubGlobal('XMLHttpRequest', vi.fn());
});
afterEach(async () => {
  for (const m of mounted.splice(0)) {
    await act(async () => m.root.unmount());
    m.container.remove();
  }
  vi.unstubAllGlobals();
});

describe('studio tabs', () => {
  it('is a tablist of three tabs, each controlling a tabpanel it labels, with scenarios selected first', async () => {
    const { container } = await mountPanel();
    const list = must(container, 'studio-tabs');
    expect(list.getAttribute('role')).toBe('tablist');
    const tabs = [...list.querySelectorAll('[role="tab"]')] as HTMLElement[];
    expect(tabs.map((t) => t.getAttribute('data-testid'))).toEqual(['tab-scenarios', 'tab-chimera-kiro', 'tab-provenance']);
    expect(tabs.map((t) => t.textContent)).toEqual([
      'Fault Scenarios (F1 to F5)',
      'Frankenstein Chimera & Kiro MCP Lab',
      'Provenance & Evidence Ledger',
    ]);
    for (const id of TABS) {
      expect(tab(container, id).getAttribute('aria-controls')).toBe(`panel-${id}`);
      expect(panel(container, id).getAttribute('role')).toBe('tabpanel');
      expect(panel(container, id).getAttribute('aria-labelledby')).toBe(tab(container, id).id);
    }
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
  });

  it('switches with a click and keeps every inactive panel mounted with the hidden attribute', async () => {
    const { container } = await mountPanel();
    const hiddenOf = () => TABS.map((id) => panel(container, id).hasAttribute('hidden'));
    expect(hiddenOf()).toEqual([false, true, true]);

    await click(tab(container, 'chimera-kiro'));
    expect(tab(container, 'chimera-kiro').getAttribute('aria-selected')).toBe('true');
    expect(tab(container, 'scenarios').getAttribute('aria-selected')).toBe('false');
    expect(hiddenOf()).toEqual([true, false, true]);

    await click(tab(container, 'provenance'));
    expect(hiddenOf()).toEqual([true, true, false]);

    // Mounted, not removed: the content of every panel is still queryable.
    expect(q(container, 'experiment-body')).not.toBeNull();
    expect(q(container, 'chimera-diagram')).not.toBeNull();
    expect(q(container, 'evidence-ledger')).not.toBeNull();
  });

  it('moves and selects with Arrow, Home and End keys and keeps a roving tabindex', async () => {
    const { container } = await mountPanel();
    await key(tab(container, 'scenarios'), 'ArrowRight');
    expect(tab(container, 'chimera-kiro').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab(container, 'chimera-kiro'));
    expect(tab(container, 'chimera-kiro').tabIndex).toBe(0);
    expect(tab(container, 'scenarios').tabIndex).toBe(-1);

    await key(tab(container, 'chimera-kiro'), 'End');
    expect(tab(container, 'provenance').getAttribute('aria-selected')).toBe('true');
    await key(tab(container, 'provenance'), 'ArrowRight');
    expect(tab(container, 'scenarios').getAttribute('aria-selected')).toBe('true');
    await key(tab(container, 'scenarios'), 'ArrowLeft');
    expect(tab(container, 'provenance').getAttribute('aria-selected')).toBe('true');
    await key(tab(container, 'provenance'), 'Home');
    expect(tab(container, 'scenarios').getAttribute('aria-selected')).toBe('true');
  });

  it('renders the gate slot above the tablist, with the tab strip first below the gate', async () => {
    const { container } = await mountPanel();
    const gate = must(container, 'disclosure-gate-slot');
    const list = must(container, 'studio-tabs');
    expect(gate.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.closest('[data-testid="experiment-panel"]')?.contains(gate)).toBe(true);
    // No panel content sits between the gate and the tab strip.
    for (const id of TABS) {
      expect(gate.compareDocumentPosition(panel(container, id)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('keeps the runtime switcher inside the scenarios panel, functional while another tab is active', async () => {
    const { container, store } = await mountPanel();
    const switcher = must(container, 'runtime-switcher');
    expect(panel(container, 'scenarios').contains(switcher)).toBe(true);
    expect(must(container, 'experiment-toolbar').contains(switcher)).toBe(true);
    expect(switcher.hasAttribute('data-highlight')).toBe(false);

    await click(tab(container, 'provenance'));
    expect(switcher.closest('[hidden]')).not.toBeNull();
    await click(must(container, 'runtime-1.6.13'));
    expect(store.getState().runtime).toBe('1.6.13');
    expect(must(container, 'runtime-1.6.13').getAttribute('aria-checked')).toBe('true');
    await click(must(container, 'runtime-1.7.4'));
    expect(store.getState().runtime).toBe('1.7.4');
  });

  it('shows the version boundary callout and highlights the switcher only for F5', async () => {
    const { container } = await mountPanel();
    expect(q(container, 'f5-runtime-callout')).toBeNull();
    await click(must(container, 'experiment-F5'));
    expect(must(container, 'f5-runtime-callout').textContent).toContain(
      'Switch runtime to compare 1.6.13 and 1.7.4 on the +2.00 s boundary',
    );
    expect(must(container, 'runtime-switcher').getAttribute('data-highlight')).toBe('true');
    await click(must(container, 'experiment-F1'));
    expect(q(container, 'f5-runtime-callout')).toBeNull();
  });

  it('houses the donor manifest check, the disclosure list, the ledger and the runtime rows in the provenance panel', async () => {
    const { container } = await mountPanel();
    const provenance = panel(container, 'provenance');
    expect(provenance.contains(must(container, 'donor-manifest'))).toBe(true);
    expect(must(container, 'donor-manifest').getAttribute('data-state')).toBe('match');
    expect(must(container, 'donor-manifest-id').textContent).toBe('donor-video-2s');
    expect(provenance.querySelectorAll('[data-testid^="donor-seg-"]').length).toBeGreaterThan(0);
    for (const row of provenance.querySelectorAll('[data-testid^="donor-seg-"], [data-testid="donor-init-row"]')) {
      expect(row.getAttribute('data-match')).toBe('true');
    }
    expect(provenance.contains(must(container, 'disclosure-list-default'))).toBe(true);
    expect(provenance.contains(must(container, 'evidence-ledger'))).toBe(true);
    expect(provenance.contains(must(container, 'runtime-status'))).toBe(true);
    expect(panel(container, 'scenarios').contains(must(container, 'findings-default'))).toBe(true);
    expect(panel(container, 'scenarios').contains(must(container, 'patch-default'))).toBe(true);
  });
});

describe('Blind Replay entry sanity', () => {
  it('is disabled with an explanation until the disclosure is confirmed, then navigates to the recipe hash', async () => {
    const { container } = await mountPanel();
    const enter = must<HTMLButtonElement>(container, 'enter-blind-replay');
    const hint = must(container, 'blind-replay-hint');
    expect(enter.disabled).toBe(true);
    expect(enter.getAttribute('aria-describedby')).toBe(hint.id);
    expect(hint.textContent).toContain('Confirm the public timing disclosure');
    await click(enter);
    expect(navigations).toEqual([]);

    await click(must(container, 'gate-confirm'));
    expect(enter.disabled).toBe(false);
    expect(hint.textContent).toContain('sealed');
    await click(enter);
    expect(navigations).toHaveLength(1);
    expect(navigations[0]).toMatch(/^#p1\.f1-tfdt-jump\./);
  });
});

describe('Blind Replay entry in the shell', () => {
  it('moves the whole app into recipient mode after the disclosure is confirmed and the entry is clicked', async () => {
    window.location.hash = '';
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <AppShell
          loadInitialState={async () => state}
          performanceSource={{ getEntries: () => [] }}
          origin="http://localhost:3000"
          recipient={{ replayDriver: null }}
        />,
      );
    });
    mounted.push({ root, container });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('sender');
    await click(must(container, 'gate-confirm'));
    await click(must(container, 'enter-blind-replay'));
    expect(window.location.hash).toMatch(/^#p1\.f1-tfdt-jump\./);
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('recipient');
    expect(q(container, 'recipient-shell')).not.toBeNull();
    // The way back is the recipient's own control.
    await click(must(container, 'back-to-sender'));
    expect(window.location.hash).toBe('');
    // The test DOM does not fire hashchange for a hash assignment, so deliver it as a browser would.
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(must(container, 'app-shell').getAttribute('data-mode')).toBe('sender');
  });
});

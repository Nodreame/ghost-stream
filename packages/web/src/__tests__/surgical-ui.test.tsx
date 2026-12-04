/**
 * Traceability tests for the Frankenstein Surgical Stage (task 22.5; Requirements 31.1, 31.2, 31.5,
 * 31.6, 31.7, 31.8, plus the art assets of 31.3, 31.4 and 31.8).
 *
 * One `describe` per requirement id and one per task bullet (a) to (d). Every UI test renders the real
 * `AppShell` through its existing seams (store, collector, engine runtime loader and session factory,
 * recipient replay driver, export deps). The CSS and source checks read the shipped files.
 *
 * Earlier tasks (22.1 to 22.4) already cover the component level (shell, surgical-monitors,
 * surgical-stage, studio-tabs, kiro-lab). This file adds the cross-cutting contracts and the paths
 * through the whole shell that those files do not exercise, and does not repeat their assertions.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { buildF1Recipe, decodeHash, encodeRecipe, isTypedError } from '@ghost-stream/core';
import type { TimelineRecipe } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { EXPERIMENTS, getExperimentModel, isExperimentModelError } from '../experiments';
import type { CaseModel, FaultId } from '../experiments';
import { ExportDepsProvider } from '../export';
import { enterBlindReplay } from '../export/actions';
import type { ExportDeps } from '../export/actions';
import { EXCEEDS_BUDGET_HINT, replayFeedback } from '../export/disclosure-gate-panel';
import type { CreateSession } from '../engine';
import { createPinnedRuntime, createPlayerSession } from '../player';
import type { PinnedHlsClass, PinnedRuntime, PlayerSession, RuntimeVersion } from '../player';
import { TelemetryCollector } from '../telemetry';
import type { PerformanceSource, RvfcMetadata, TelemetryVideo } from '../telemetry';
import { AppShell, VALUE_SENTENCE, createWorkbenchStore } from '../ui';
import type { WorkbenchStore } from '../ui';
import { KIRO_TOOLS } from '../ui/kiro-preview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------------------------
// Shipped sources

const SRC = join(__dirname, '..');
const WEB_ROOT = join(SRC, '..');

function walk(dir: string, accept: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...walk(full, accept));
    } else if (accept(full)) out.push(full);
  }
  return out.sort();
}

const CSS_FILES = walk(SRC, (f) => f.endsWith('.css'));
const SOURCE_FILES = walk(SRC, (f) => /\.(ts|tsx|css)$/.test(f) && !/\.test\.tsx?$/.test(f) && !f.endsWith('.d.ts'));
const TSX_FILES = walk(SRC, (f) => f.endsWith('.tsx'));
const rel = (file: string): string => file.slice(SRC.length + 1);
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
const readCss = (file: string): string => stripComments(readFileSync(file, 'utf8'));
const INDEX_CSS = readCss(join(SRC, 'index.css'));

interface Rule {
  readonly file: string;
  readonly selector: string;
  readonly decls: ReadonlyMap<string, string>;
}

/** Innermost `selector { declarations }` blocks. Nested at-rules (`@layer`, `@media`) are flattened. */
function parseRules(file: string): Rule[] {
  const css = readCss(file);
  const rules: Rule[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decls = new Map<string, string>();
    for (const part of m[2]!.split(';')) {
      const at = part.indexOf(':');
      if (at < 0) continue;
      decls.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
    }
    // A preceding statement such as `@import "tailwindcss";` is not part of the selector.
    const selector = m[1]!.split(';').pop()!.trim().replace(/\s+/g, ' ');
    rules.push({ file: rel(file), selector, decls });
  }
  return rules;
}

const ALL_RULES = CSS_FILES.flatMap(parseRules);
const rulesFor = (selector: string): Rule[] => ALL_RULES.filter((r) => r.selector === selector);

/** Custom properties of `:root` and `@theme` in index.css. */
const CUSTOM_PROPS = new Map<string, string>();
for (const rule of ALL_RULES.filter((r) => r.file === 'index.css' && (r.selector === ':root' || r.selector === '@theme'))) {
  for (const [name, value] of rule.decls) if (name.startsWith('--')) CUSTOM_PROPS.set(name, value);
}

function resolveVars(value: string): string {
  let out = value;
  for (let i = 0; i < 6; i++) {
    out = out.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/g, (_all, name: string, fallback?: string) => {
      const known = CUSTOM_PROPS.get(name);
      return known ?? fallback?.trim() ?? `var(${name})`;
    });
  }
  return out;
}

/** Pixel size of a `font-size` value, or `null` when it is a keyword such as `inherit`. */
function fontSizePx(value: string): number | null {
  const v = resolveVars(value).replace(/!important/, '').trim();
  const clamp = /^clamp\(\s*([^,]+),/.exec(v);
  const first = clamp === null ? v : clamp[1]!.trim();
  const m = /^(\d*\.?\d+)(px|rem)$/.exec(first);
  if (m === null) return null;
  return Number(m[1]) * (m[2] === 'rem' ? 16 : 1);
}

const luminance = (hex: string): number => {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
};
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

// ---------------------------------------------------------------------------------------------
// Fixtures and harness

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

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

/** A media element for the collector, as the browser drives it (rVFC frames and buffered ranges). */
class FakeVideo implements TelemetryVideo {
  currentTime = 0;
  private frame: ((now: number, metadata: RvfcMetadata) => void) | null = null;
  requestVideoFrameCallback = (cb: (now: number, metadata: RvfcMetadata) => void): number => {
    this.frame = cb;
    return 1;
  };
  cancelVideoFrameCallback = (): void => {
    this.frame = null;
  };
  get buffered() {
    return { length: 0, start: (): number => 0, end: (): number => 0 };
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  present(mediaTime: number, now = 0): void {
    this.frame?.(now, { mediaTime, presentationTime: now });
  }
}

const emptySource: PerformanceSource = { getEntries: () => [] };

interface Harness {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly store: WorkbenchStore;
  readonly collector: TelemetryCollector;
  readonly sessions: PlayerSession[];
}
const mounted: Harness[] = [];

async function mount(options: { exportDeps?: Partial<ExportDeps> } = {}): Promise<Harness> {
  const runtimes = { '1.6.13': makeFakeRuntime('1.6.13'), '1.7.4': makeFakeRuntime('1.7.4') };
  const sessions: PlayerSession[] = [];
  const createSession: CreateSession = (opts) => {
    const result = createPlayerSession(opts);
    if (result.ok) sessions.push(result.value);
    return result;
  };
  let t = 0;
  const collector = new TelemetryCollector({ now: () => (t += 1) });
  const store = createWorkbenchStore();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const shell: ReactNode = (
    <AppShell
      store={store}
      telemetry={collector}
      loadInitialState={async () => state}
      performanceSource={emptySource}
      origin="http://localhost:3000"
      recipient={{ replayDriver: null }}
      engine={{
        loadRuntime: (async (version: RuntimeVersion) => ({ ok: true, value: runtimes[version] })) as never,
        createSession,
      }}
    />
  );
  await act(async () => {
    root.render(options.exportDeps === undefined ? shell : <ExportDepsProvider deps={options.exportDeps}>{shell}</ExportDepsProvider>);
  });
  const harness: Harness = { container, root, store, collector, sessions };
  mounted.push(harness);
  await waitFor(() => q(harness, 'disclosure-gate') !== null, 'the initial state to load');
  await settle();
  return harness;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(ms = 30): Promise<void> {
  await act(async () => {
    await sleep(ms);
  });
}
async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(20);
  }
}
const q = (h: Harness, id: string): HTMLElement | null => h.container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function must<T extends HTMLElement = HTMLElement>(h: Harness, id: string): T {
  const el = q(h, id);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el as T;
}
async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}
async function press(el: Element, key: string): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}
const follows = (a: Element, b: Element): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
const before = (a: Element, b: Element): boolean => follows(a, b);

/** Presses Play, then lets each real `<video>` report `playing`, as a browser does. */
async function play(h: Harness): Promise<void> {
  await click(must(h, 'play-comparison'));
  await waitFor(() => h.sessions.length >= 2 && h.store.getState().playbackState === 'playing', 'playing');
  await act(async () => {
    for (const side of ['left', 'right'] as const) must<HTMLVideoElement>(h, `video-${side}`).dispatchEvent(new Event('playing'));
  });
}

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;
let beaconSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.location.hash = '';
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is forbidden in this test')));
  xhrSpy = vi.fn();
  beaconSpy = vi.fn(() => false);
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', xhrSpy);
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, writable: true, value: beaconSpy });
});
afterEach(async () => {
  for (const h of mounted.splice(0)) {
    await act(async () => h.root.unmount());
    h.container.remove();
  }
  window.location.hash = '';
  delete (navigator as unknown as { sendBeacon?: unknown }).sendBeacon;
  vi.unstubAllGlobals();
});
const expectNoNetwork = (): void => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(xhrSpy).not.toHaveBeenCalled();
  expect(beaconSpy).not.toHaveBeenCalled();
};

// ---------------------------------------------------------------------------------------------
// 31.1

describe('31.1 palette, typography and zero external font requests (shipped CSS)', () => {
  it('defines the eight brand tokens and keeps the two text colors at WCAG AA on the obsidian surfaces', () => {
    const hexes = new Set([...CUSTOM_PROPS.values()].filter((v) => /^#[0-9a-f]{6}$/i.test(v)).map((v) => v.toLowerCase()));
    for (const brand of ['#08090c', '#10131a', '#1e2430', '#2dd4bf', '#f43f5e', '#34d399', '#f1f5f9', '#94a3b8']) {
      expect(hexes.has(brand), brand).toBe(true);
    }
    expect(resolveVars(rulesFor('body')[0]!.decls.get('background-color') ?? '')).toBe('#08090c');
    for (const text of ['#f1f5f9', '#94a3b8']) {
      for (const surface of ['#08090c', '#10131a']) expect(contrast(text, surface), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    // The faint ink is also used for text, so it keeps the same floor.
    expect(contrast(CUSTOM_PROPS.get('--color-ink-faint')!, '#08090c')).toBeGreaterThanOrEqual(4.5);
  });

  it('draws the canvas without a graph-paper grid or scanline sweep', () => {
    const canvas = rulesFor('.canvas-bg')[0]!;
    const background = canvas.decls.get('background-image') ?? '';
    expect(background).not.toMatch(/repeating-/);
    expect(background).not.toMatch(/\b32px\b/);
    expect(CSS_FILES.map(readCss).join('\n')).not.toMatch(/scanline|crt/i);
  });

  it('uses exactly two font stacks (system sans and system mono) and loads no web font', () => {
    const fontProps = [...CUSTOM_PROPS.keys()].filter((k) => k.startsWith('--font-')).sort();
    expect(fontProps).toEqual(['--font-mono', '--font-sans']);
    expect(CUSTOM_PROPS.get('--font-sans')).toBe('-apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif');
    expect(CUSTOM_PROPS.get('--font-mono')).toMatch(/^ui-monospace, .*monospace$/);
    for (const rule of ALL_RULES) {
      const family = rule.decls.get('font-family');
      if (family === undefined) continue;
      expect(family, `${rule.file} ${rule.selector}`).toMatch(/^(inherit|var\(--font-(sans|mono)(,[^)]*)?\))$/);
    }
    for (const file of CSS_FILES) {
      const css = readCss(file);
      expect(css, rel(file)).not.toMatch(/@font-face/);
      expect(css, rel(file)).not.toMatch(/@import\s+url\(/);
    }
  });

  it('restricts monospace to code, digest and diff classes', () => {
    const monoRules = ALL_RULES.filter((r) => /^var\(--font-mono/.test(r.decls.get('font-family') ?? ''));
    expect(monoRules.length).toBeGreaterThan(5);
    const allowed = /^(code|kbd|samp|pre)$|^\.mono$|(hash|diff|preview|request|code|readout|digest|sha)/;
    for (const rule of monoRules) {
      for (const selector of rule.selector.split(',').map((s) => s.trim())) {
        expect(selector, `${rule.file}: ${selector}`).toMatch(allowed);
      }
    }
    // The body, the headings and the controls stay on the sans stack.
    expect(rulesFor('body')[0]!.decls.get('font-family')).toBe('var(--font-sans)');
  });

  it('never sets text below 13px (0.8125rem), in CSS, theme tokens or arbitrary utilities', () => {
    const small: string[] = [];
    let seen = 0;
    for (const rule of ALL_RULES) {
      const value = rule.decls.get('font-size');
      if (value === undefined) continue;
      seen++;
      const px = fontSizePx(value);
      if (px === null) small.push(`${rule.file} ${rule.selector}: unresolved ${value}`);
      else if (px < 13) small.push(`${rule.file} ${rule.selector}: ${value} = ${px}px`);
    }
    expect(seen).toBeGreaterThan(40);
    expect(small).toEqual([]);
    // Theme scale: Tailwind's text-xs / text-sm / text-lg map onto 13 / 15 / 20 px.
    const theme = [...CUSTOM_PROPS].filter(([k]) => /^--text-[\w]+$/.test(k) || /^--fs-/.test(k));
    expect(theme.length).toBeGreaterThanOrEqual(7);
    for (const [name, value] of theme) expect(fontSizePx(value), name).toBeGreaterThanOrEqual(13);
    expect(fontSizePx(CUSTOM_PROPS.get('--text-xs')!)).toBe(13);
    expect(fontSizePx(CUSTOM_PROPS.get('--fs-h2')!)).toBe(20);
    expect(fontSizePx(CUSTOM_PROPS.get('--fs-body')!)).toBe(15);
    for (const file of TSX_FILES) {
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(/text-\[(\d*\.?\d+)(px|rem)\]/g)) {
        expect(Number(m[1]) * (m[2] === 'rem' ? 16 : 1), `${rel(file)} ${m[0]}`).toBeGreaterThanOrEqual(13);
      }
      for (const m of source.matchAll(/fontSize\s*[:=]\s*\{?\s*['"]?(\d*\.?\d+)(px|rem)?/g)) {
        expect(Number(m[1]) * (m[2] === 'rem' ? 16 : 1), `${rel(file)} ${m[0]}`).toBeGreaterThanOrEqual(13);
      }
    }
  });

  it('uses explicit 160ms to 220ms transitions, never `transition: all`, and honors reduced motion', () => {
    let transitions = 0;
    for (const rule of ALL_RULES) {
      for (const [name, raw] of rule.decls) {
        if (name !== 'transition' && name !== 'transition-property') continue;
        expect(raw, `${rule.file} ${rule.selector}`).not.toMatch(/\ball\b/);
        if (name === 'transition' && raw !== 'none') {
          transitions++;
          const value = resolveVars(raw);
          const durations = [...value.matchAll(/(\d*\.?\d+)(ms|s)\b/g)].map((m) => Number(m[1]) * (m[2] === 's' ? 1000 : 1));
          expect(durations.length, `${rule.file} ${rule.selector}`).toBeGreaterThan(0);
          for (const ms of durations) expect(ms, `${rule.file} ${rule.selector}`).toBeGreaterThanOrEqual(160);
          for (const ms of durations) expect(ms, `${rule.file} ${rule.selector}`).toBeLessThanOrEqual(220);
        }
      }
    }
    expect(transitions).toBeGreaterThan(10);
    for (const file of SOURCE_FILES) expect(readFileSync(file, 'utf8'), rel(file)).not.toMatch(/transition-all/);
    expect(readFileSync(join(SRC, 'index.css'), 'utf8')).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });

  it('has no `.eyebrow` kicker class in any stylesheet or component', () => {
    for (const file of SOURCE_FILES) expect(readFileSync(file, 'utf8'), rel(file)).not.toMatch(/eyebrow/i);
  });

  it('references no URL from CSS or index.html and no web-font import', () => {
    for (const file of CSS_FILES) {
      const css = readCss(file);
      expect(css, rel(file)).not.toMatch(/https?:\/\//);
      expect(css, rel(file)).not.toMatch(/url\(/);
      expect(css, rel(file)).not.toMatch(/@import\s+url\(/);
      // The only import is the Tailwind entry.
      for (const m of css.matchAll(/@import\s+([^;]+);/g)) expect(m[1]!.trim()).toBe('"tailwindcss"');
    }
    const html = readFileSync(join(WEB_ROOT, 'index.html'), 'utf8');
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/fonts\.(googleapis|gstatic)/);
  });

  it('keeps every http(s) URL in the web sources to the known non-request string constants', () => {
    const allowlist = [/^http:\/\/www\.w3\.org\/(2000\/svg|1999\/xlink)/, /^https:\/\/github\.com\/video-dev\/hls\.js\//];
    const offenders: string[] = [];
    for (const file of SOURCE_FILES) {
      for (const m of readFileSync(file, 'utf8').matchAll(/https?:\/\/[^\s'"`)>\]]+/g)) {
        if (!allowlist.some((re) => re.test(m[0]))) offenders.push(`${rel(file)}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
    // The watermark is plain text without a scheme, so nothing can resolve it.
    const left = readFileSync(join(SRC, 'ui', 'chamber-left.tsx'), 'utf8');
    expect(left).toContain('corp-live.internal');
    expect(left).not.toMatch(/https?:\/\/corp-live/);
  });
});

describe('31.1 headings and the value sentence in the real shell', () => {
  it('shows the exact em-dash-free sentence as the page h1, and no heading carries an em-dash', async () => {
    const h = await mount();
    expect(VALUE_SENTENCE).toBe('Reproduce confidential video bugs on a safe Ghost body without exposing a single frame.');
    expect(VALUE_SENTENCE).not.toMatch(/[\u2014\u2013]|--/);
    expect(h.container.querySelectorAll('h1')).toHaveLength(1);
    expect(must(h, 'value-sentence').textContent).toBe(VALUE_SENTENCE);
    const headings = [...h.container.querySelectorAll('h1, h2')];
    expect(headings.length).toBeGreaterThanOrEqual(6);
    for (const heading of headings) {
      expect(heading.textContent, 'heading text').not.toMatch(/\u2014/);
      // Sentence case: the first letter is upper case and the text is not shouted.
      expect(heading.textContent).not.toBe(heading.textContent?.toUpperCase());
    }
    // Section headings carry the 20px SemiBold rule; the hero sentence is the only larger text.
    for (const h2 of h.container.querySelectorAll('h2')) expect(h2.className).toContain('section-title');
    const section = rulesFor('.section-title')[0]!.decls;
    expect(fontSizePx(section.get('font-size')!)).toBe(20);
    expect(section.get('font-weight')).toBe('600');
  });
});

// ---------------------------------------------------------------------------------------------
// 31.2

describe('31.2 the global header', () => {
  it('is one compact row: the wordmark on the left, then exactly the mode status, Open Repro Pack and the egress readout', async () => {
    const h = await mount();
    const header = must(h, 'app-header');
    const wordmark = must(h, 'wordmark');
    expect(header.children).toHaveLength(2);
    expect(header.children[0]).toBe(wordmark);
    expect(wordmark.textContent).toBe('Ghost Stream');
    const status = header.children[1] as HTMLElement;
    expect(status.className).toContain('header-status');
    const visible = [...status.children].filter((el) => !el.hasAttribute('hidden'));
    expect(visible.map((el) => el.getAttribute('data-testid'))).toEqual(['mode-badge', 'open-pack', 'cross-origin-counter']);
    expect(visible.map((el) => el.textContent)).toEqual(['Sender mode', 'Open Repro Pack (.zip)', '0 cross-origin requests']);
    // The only hidden control is the file input behind the Open Repro Pack button.
    expect([...status.children].filter((el) => el.hasAttribute('hidden')).map((el) => el.getAttribute('data-testid'))).toEqual(['open-pack-input']);
    // Nothing else lives in the banner row: no runtime switcher, patch toggle, play control or tab.
    expect(header.querySelectorAll('button')).toHaveLength(1);
    expect(header.querySelector('[role="radiogroup"], [role="radio"], [role="tablist"], [data-testid^="runtime-"]')).toBeNull();
    expect(header.querySelector('h1, h2, h3, nav')).toBeNull();
  });

  it('gives the wordmark 20px bold primary weight on a single flex row', async () => {
    const wordmark = rulesFor('.wordmark')[0]!.decls;
    expect(fontSizePx(wordmark.get('font-size')!)).toBe(20);
    expect(wordmark.get('font-weight')).toBe('700');
    expect(parseFloat(wordmark.get('letter-spacing') ?? '0')).toBeLessThan(0);
    const row = rulesFor('.app-header')[0]!.decls;
    expect(row.get('display')).toBe('flex');
    expect(row.get('align-items')).toBe('center');
    expect(row.get('flex-direction')).toBeUndefined();
    expect(row.get('flex-wrap')).toBeUndefined();
    // The status cluster sits on the right of the row.
    expect(rulesFor('.header-status')[0]!.decls.get('justify-content')).toBe('flex-end');
    // The wordmark is the biggest text in the row: the other header items use the 13px metadata size.
    expect(fontSizePx(rulesFor('.mode-badge')[0]!.decls.get('font-size')!)).toBe(13);
    expect(fontSizePx(rulesFor('.btn-ghost')[0]!.decls.get('font-size')!)).toBe(13);
  });

  it('keeps the runtime switcher out of the header, inside the Fault Lab toolbar, and working', async () => {
    const h = await mount();
    const header = must(h, 'app-header');
    const switchers = h.container.querySelectorAll('[data-testid="runtime-switcher"]');
    expect(switchers).toHaveLength(1);
    expect(header.contains(switchers[0]!)).toBe(false);
    expect(must(h, 'experiment-toolbar').contains(switchers[0]!)).toBe(true);
    expect(must(h, 'panel-scenarios').contains(switchers[0]!)).toBe(true);
    expect(h.container.querySelectorAll('[data-testid="runtime-1.7.4"], [data-testid="runtime-1.6.13"]')).toHaveLength(2);
    await click(must(h, 'runtime-1.6.13'));
    expect(h.store.getState().runtime).toBe('1.6.13');
    expect(must(h, 'runtime-1.6.13').getAttribute('aria-checked')).toBe('true');
  });
});

// ---------------------------------------------------------------------------------------------
// 31.5 and 31.6, task bullet (a)

describe('31.5 and 31.6 (task bullet a): the suture bridge, the X-ray spine and their drawers', () => {
  it('has both drawers collapsed while the inner conduit and lane nodes stay queryable', async () => {
    const h = await mount();
    const conduit = must<HTMLDetailsElement>(h, 'conduit-inspector-drawer');
    const lanes = must<HTMLDetailsElement>(h, 'live-lanes-drawer');
    for (const drawer of [conduit, lanes]) {
      expect(drawer.tagName).toBe('DETAILS');
      expect(drawer.open).toBe(false);
      expect(drawer.hasAttribute('open')).toBe(false);
    }
    const conduitNodes = [...conduit.querySelectorAll('[data-testid^="conduit-"]')].map((el) => el.getAttribute('data-testid'));
    expect(conduitNodes).toEqual(
      expect.arrayContaining(['conduit-source-sample', 'conduit-source-ghost', 'conduit-sample-0', 'conduit-ghost-0', 'conduit-ghost-3']),
    );
    // Four segments in each of the two sources, three lanes each, all mounted inside the closed drawer.
    for (let i = 0; i < 4; i++) {
      for (const source of ['sample', 'ghost']) {
        for (const lane of ['expected', 'sampled', 'presented']) {
          expect(conduit.contains(must(h, `conduit-${source}-${i}-${lane}`)), `${source} ${i} ${lane}`).toBe(true);
        }
      }
    }
    for (const lane of ['expected', 'sampled', 'buffered', 'presented']) {
      expect(lanes.contains(must(h, `lane-${lane}`))).toBe(true);
      for (const player of ['left', 'right']) expect(lanes.contains(must(h, `lane-${lane}-${player}`))).toBe(true);
    }
    // The bridge and the spine are the above-the-fold content, outside both drawers.
    expect(must(h, 'surgical-suture-svg').closest('details')).toBeNull();
    expect(must(h, 'xray-spine').closest('details')).toBeNull();
    // The summary comes before the body, so a closed drawer shows only its one line.
    expect(conduit.firstElementChild?.tagName).toBe('SUMMARY');
    expect(lanes.firstElementChild?.tagName).toBe('SUMMARY');
  });

  it('keeps a drawer the user opened open, and its nodes mounted, through patch toggles and playback', async () => {
    const h = await mount();
    const lanes = must<HTMLDetailsElement>(h, 'live-lanes-drawer');
    const conduit = must<HTMLDetailsElement>(h, 'conduit-inspector-drawer');
    const presented = must(h, 'lane-presented');
    const ghost0 = must(h, 'conduit-ghost-0');
    await act(async () => {
      lanes.open = true;
    });
    await click(must(h, 'patch-toggle'));
    await play(h);
    expect(lanes.open).toBe(true);
    expect(conduit.open).toBe(false);
    expect(must(h, 'lane-presented')).toBe(presented);
    expect(must(h, 'conduit-ghost-0')).toBe(ghost0);
  });

  it('flips the bridge and the spine together with the hero patch toggle, with fracture and stitches never both on', async () => {
    const h = await mount();
    const bridge = (): HTMLElement => must(h, 'surgical-suture-svg');
    const spine = (): HTMLElement => must(h, 'xray-spine');
    const shown = (id: string): boolean => q(h, id) !== null;

    expect([bridge().getAttribute('data-patched'), spine().getAttribute('data-patched')]).toEqual(['false', 'false']);
    expect([shown('suture-fracture'), shown('suture-stitches'), shown('spine-chasm'), shown('spine-stitches')]).toEqual([true, false, true, false]);
    expect(bridge().textContent).not.toContain('╳─╳─╳');

    await click(must(h, 'patch-toggle'));
    expect(h.store.getState().patchApplied).toBe(true);
    expect([bridge().getAttribute('data-patched'), spine().getAttribute('data-patched')]).toEqual(['true', 'true']);
    expect([shown('suture-fracture'), shown('suture-stitches'), shown('spine-chasm'), shown('spine-stitches')]).toEqual([false, true, false, true]);
    expect(bridge().textContent).toContain('╳─╳─╳');
    expect(must(h, 'spine-stitches').textContent).toContain('╳─╳─╳');
    expect(must(h, 'spine-stitches').getAttribute('data-range')).toBe('[2.00, 3.25)');

    await click(must(h, 'patch-toggle'));
    expect([bridge().getAttribute('data-patched'), spine().getAttribute('data-patched')]).toEqual(['false', 'false']);
    expect([shown('suture-fracture'), shown('suture-stitches'), shown('spine-chasm'), shown('spine-stitches')]).toEqual([true, false, true, false]);
  });

  it('leaves the bridge structural: starting playback changes neither its patch state nor its fracture', async () => {
    const h = await mount();
    await play(h);
    expect(must(h, 'surgical-suture-svg').getAttribute('data-patched')).toBe('false');
    expect(q(h, 'suture-fracture')).not.toBeNull();
    expect(q(h, 'suture-stitches')).toBeNull();
    expectNoNetwork();
  });
});

describe('31.5 the center conduit in the stage', () => {
  it('sits between the two monitors in the three-column stage and is matched to the monitor row', async () => {
    const h = await mount();
    const stage = h.container.querySelector<HTMLElement>('.surgical-stage')!;
    expect([...stage.children].map((el) => el.getAttribute('data-testid'))).toEqual(['chamber-left', 'chamber-center', 'chamber-right']);
    expect(must(h, 'chamber-center').contains(must(h, 'surgical-suture-svg'))).toBe(true);
    const svg = must(h, 'surgical-suture-svg');
    expect(svg.getAttribute('viewBox')).toMatch(/^0 0 \d+ \d+$/);
    // The SVG scales with the column (no fixed pixel height), so it follows the 16:9 monitor row.
    expect(svg.getAttribute('height')).toBeNull();
    expect(svg.querySelector('[data-testid="suture-blocked"]')).not.toBeNull();
    expect(svg.querySelector('[data-testid="suture-crossing"]')).not.toBeNull();
  });
});

describe('31.6 the X-ray spine below the stage', () => {
  it('is a full-width row after the three-column stage and before the studio, with four vertebrae over the whole axis', async () => {
    const h = await mount();
    const lanesSection = must(h, 'live-lanes');
    const workbench = must(h, 'sender-workbench');
    const stage = h.container.querySelector<HTMLElement>('.surgical-stage')!;
    // A direct row of the workbench column, not a cell of the three-column grid.
    expect(lanesSection.parentElement).toBe(workbench);
    expect(stage.contains(lanesSection)).toBe(false);
    expect(before(stage, lanesSection)).toBe(true);
    expect(before(lanesSection, must(h, 'experiment-panel'))).toBe(true);
    const spine = must(h, 'xray-spine');
    expect(lanesSection.contains(spine)).toBe(true);
    expect(before(spine, must(h, 'live-lanes-drawer'))).toBe(true);

    const vertebrae = [...spine.querySelectorAll('[data-testid^="spine-vertebra-"]')];
    expect(vertebrae.map((el) => el.textContent?.match(/Seg \d/)?.[0])).toEqual(['Seg 1', 'Seg 2', 'Seg 3', 'Seg 4']);
    expect(spine.textContent).toContain('0.0 s');
    expect(spine.textContent).toContain(`${spine.getAttribute('data-axis-end')} s`);
    // Vertebrae are laid out left to right in time order.
    const lefts = vertebrae.map((el) => parseFloat((el as HTMLElement).style.left));
    expect([...lefts].sort((a, b) => a - b)).toEqual(lefts);
  });

  it('draws a needle only from the shared collector: structural records move nothing, an rVFC frame does', async () => {
    const h = await mount();
    expect(q(h, 'spine-needle-left')).toBeNull();
    expect(q(h, 'spine-needle-right')).toBeNull();
    // A structural record of the right player is not an observation.
    h.collector.recordStructural({ playerId: 'right', runtimeVersion: '1.7.4' }, 'holes', { holes: '[2,3.25)', count: 1 });
    await settle(250);
    expect(q(h, 'spine-needle-right')).toBeNull();
    expect(must(h, 'live-lanes-state').getAttribute('data-observing')).toBe('false');

    // A presented frame arrives through the media-element hook, and only then the needle appears.
    const video = new FakeVideo();
    h.collector.attachMedia(video, { playerId: 'right', runtimeVersion: '1.7.4' });
    await act(async () => video.present(4.625, 10));
    await waitFor(() => q(h, 'spine-needle-right') !== null, 'the right needle');
    const needle = must(h, 'spine-needle-right');
    const axisEnd = Number(must(h, 'xray-spine').getAttribute('data-axis-end'));
    expect(needle.getAttribute('data-layer')).toBe('observable');
    expect(parseFloat(needle.style.left)).toBeCloseTo((4.625 / axisEnd) * 100, 3);
    expect(q(h, 'spine-needle-left')).toBeNull();
    expect(must(h, 'live-lanes-state').getAttribute('data-observing')).toBe('true');
    expectNoNetwork();
  });
});

// ---------------------------------------------------------------------------------------------
// 31.7, task bullet (b)

/** The cases of an experiment that can be exported (they carry a Candidate_Patch), in gate order. */
function exportableCases(faultId: FaultId): readonly CaseModel[] {
  const model = getExperimentModel(faultId, state.donors);
  if (isExperimentModelError(model)) throw new Error(`${faultId} model failed`);
  return model.cases.filter((c) => c.patch !== null);
}
const hashOf = (recipe: TimelineRecipe): string => {
  const encoded = encodeRecipe(recipe);
  if (encoded.kind === 'preset') return `#${encoded.code}`;
  if (encoded.kind === 'self-contained') return `#${encoded.hash}`;
  throw new Error(`recipe does not encode: ${encoded.kind}`);
};

describe('31.7 (task bullet b): Enter Recipient Blind Replay', () => {
  it('is disabled until the disclosure is confirmed, and a click does nothing: no hash, no mode change', async () => {
    const h = await mount();
    const enter = must<HTMLButtonElement>(h, 'enter-blind-replay');
    expect(enter.tagName).toBe('BUTTON');
    expect(enter.disabled).toBe(true);
    expect(enter.textContent).toBe('Enter Recipient Blind Replay');
    expect(must(h, 'gate-confirm').getAttribute('aria-checked')).toBe('false');
    await click(enter);
    expect(window.location.hash).toBe('');
    expect(must(h, 'app-shell').getAttribute('data-mode')).toBe('sender');
    expect(q(h, 'recipient-shell')).toBeNull();
    // It sits with the other export actions, in the same gate, and they are disabled too.
    const gate = must(h, 'disclosure-gate');
    for (const id of ['enter-blind-replay', 'export-url-hash', 'export-zip', 'export-issue']) {
      expect(gate.contains(must(h, id)), id).toBe(true);
      expect(must<HTMLButtonElement>(h, id).disabled, id).toBe(true);
    }
    // Revoking the confirmation disables it again.
    await click(must(h, 'gate-confirm'));
    expect(enter.disabled).toBe(false);
    await click(must(h, 'gate-confirm'));
    expect(enter.disabled).toBe(true);
    await click(enter);
    expect(window.location.hash).toBe('');
  });

  it('opens the recipient view for the F1 recipe in one click and offers the way back', async () => {
    const h = await mount();
    await click(must(h, 'gate-confirm'));
    const enter = must<HTMLButtonElement>(h, 'enter-blind-replay');
    expect(enter.disabled).toBe(false);
    await click(enter);

    expect(window.location.hash).toBe('#p1.f1-tfdt-jump.1.0.0');
    expect(window.location.hash).toBe(hashOf(buildF1Recipe()));
    expect(must(h, 'app-shell').getAttribute('data-mode')).toBe('recipient');
    expect(must(h, 'mode-badge').textContent).toBe('Recipient mode');
    // The sender workbench is replaced, and the recipient is told which recipe it opened.
    expect(q(h, 'sender-workbench')).toBeNull();
    expect(q(h, 'enter-blind-replay')).toBeNull();
    const shell = must(h, 'recipient-shell');
    expect(shell.getAttribute('data-source')).toBe('hash');
    expect(must(h, 'recipient-hash').textContent).toBe('#p1.f1-tfdt-jump.1.0.0');
    expect(must(h, 'recipient-detail').textContent).toContain('F1');

    // The 4-state stepper, starting at the first reachable state.
    const steps = ['loading', 'replaying', 'revealing', 'compared'] as const;
    expect([...must(h, 'recipient-stepper').querySelectorAll('li')].map((li) => li.getAttribute('data-testid'))).toEqual(steps.map((s) => `step-${s}`));
    await waitFor(() => shell.getAttribute('data-state') === 'replaying', 'the replaying state');
    expect(steps.map((s) => must(h, `step-${s}`).getAttribute('data-status'))).toEqual(['done', 'current', 'upcoming', 'upcoming']);
    expect(must(h, 'sealed-notice').textContent).toContain('sealed');

    await click(must(h, 'back-to-sender'));
    expect(window.location.hash).toBe('');
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(must(h, 'app-shell').getAttribute('data-mode')).toBe('sender');
    expect(q(h, 'recipient-shell')).toBeNull();
    // The workbench is back with a fresh, unconfirmed gate.
    expect(must<HTMLButtonElement>(h, 'enter-blind-replay').disabled).toBe(true);
    expectNoNetwork();
  });

  it('encodes the ACTIVE experiment, and an experiment change resets the confirmation first', async () => {
    const h = await mount();
    await click(must(h, 'gate-confirm'));
    expect(must<HTMLButtonElement>(h, 'enter-blind-replay').disabled).toBe(false);

    await click(must(h, 'experiment-F5'));
    // A confirmation is for one disclosure: F5 starts unconfirmed.
    expect(must(h, 'disclosure-gate').getAttribute('data-fault')).toBe('F5');
    expect(must(h, 'gate-confirm').getAttribute('aria-checked')).toBe('false');
    expect(must(h, 'gate-state-label').textContent).toBe('disclosure not confirmed');
    expect(must<HTMLButtonElement>(h, 'enter-blind-replay').disabled).toBe(true);
    await click(must(h, 'enter-blind-replay'));
    expect(window.location.hash).toBe('');

    // Going back to F1 does not bring the old confirmation back.
    await click(must(h, 'experiment-F1'));
    expect(must<HTMLButtonElement>(h, 'enter-blind-replay').disabled).toBe(true);
    await click(must(h, 'experiment-F5'));
    await click(must(h, 'gate-confirm'));

    const f5 = exportableCases('F5');
    expect(f5.length).toBeGreaterThan(0);
    const expected = hashOf(f5[0]!.recipe);
    expect(expected).not.toBe('#p1.f1-tfdt-jump.1.0.0');
    await click(must(h, 'enter-blind-replay'));
    expect(window.location.hash).toBe(expected);
    const decoded = decodeHash(window.location.hash);
    expect(isTypedError(decoded)).toBe(false);
    expect((decoded as TimelineRecipe).faultExperiment).toBe('F5');
    expect(must(h, 'app-shell').getAttribute('data-mode')).toBe('recipient');
    expect(must(h, 'recipient-detail').textContent).toContain('F5');
  });

  it('follows the selected case of an experiment, and a case change also resets the confirmation', async () => {
    const h = await mount();
    const f5 = exportableCases('F5');
    expect(f5.length).toBeGreaterThanOrEqual(2);
    expect(hashOf(f5[0]!.recipe)).not.toBe(hashOf(f5[1]!.recipe));
    await click(must(h, 'experiment-F5'));
    await click(must(h, 'gate-confirm'));
    expect(must<HTMLButtonElement>(h, 'enter-blind-replay').disabled).toBe(false);

    const select = must<HTMLSelectElement>(h, 'gate-case');
    await act(async () => {
      select.value = f5[1]!.caseId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(must(h, 'disclosure-gate').getAttribute('data-case')).toBe(f5[1]!.caseId);
    expect(must<HTMLButtonElement>(h, 'enter-blind-replay').disabled).toBe(true);
    await click(must(h, 'gate-confirm'));
    await click(must(h, 'enter-blind-replay'));
    expect(window.location.hash).toBe(hashOf(f5[1]!.recipe));
    expect(must(h, 'app-shell').getAttribute('data-mode')).toBe('recipient');
  });

  it('does not navigate for a recipe that is too large for a URL, and says so', async () => {
    const base = buildF1Recipe();
    const oversized: TimelineRecipe = {
      ...base,
      recipeVersion: 'oversized',
      segments: Array.from({ length: 150 }, () => ({ ...base.segments[0]! })),
    };
    const navigations: string[] = [];
    const result = enterBlindReplay(oversized, { navigateToHash: (hash) => navigations.push(hash) });
    expect(result.kind).toBe('exceeds-budget');
    if (result.kind === 'exceeds-budget') {
      expect(result.redirect).toBe('zip');
      expect(result.length).toBeGreaterThan(result.budget);
    }
    expect(navigations).toEqual([]);
    expect(window.location.hash).toBe('');
    expect(replayFeedback('k', result)).toEqual({
      key: 'k',
      action: 'replay',
      code: 'exceeds-budget',
      tone: 'info',
      message: EXCEEDS_BUDGET_HINT,
    });
    // The gate routes its click through the injected navigation, so the seam is the one the button uses.
    const h = await mount({ exportDeps: { navigateToHash: (hash) => navigations.push(hash) } });
    await click(must(h, 'gate-confirm'));
    await click(must(h, 'enter-blind-replay'));
    expect(navigations).toEqual(['#p1.f1-tfdt-jump.1.0.0']);
    expect(window.location.hash).toBe('');
    expectNoNetwork();
  });
});

// ---------------------------------------------------------------------------------------------
// 31.8, task bullet (c)

const TAB_IDS = ['scenarios', 'chimera-kiro', 'provenance'] as const;

describe('31.8 (task bullet c): the studio tabs in the real shell', () => {
  it('is an ARIA tablist whose tabs control existing tabpanels, with unique ids across the page', async () => {
    const h = await mount();
    const list = must(h, 'studio-tabs');
    expect(list.getAttribute('role')).toBe('tablist');
    expect(list.getAttribute('aria-label')).toBeTruthy();
    const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs).toHaveLength(3);
    for (const tab of tabs) {
      expect(list.contains(tab)).toBe(true);
      const panel = document.getElementById(tab.getAttribute('aria-controls') ?? '');
      expect(panel, tab.id).not.toBeNull();
      expect(panel!.getAttribute('role')).toBe('tabpanel');
      expect(panel!.getAttribute('aria-labelledby')).toBe(tab.id);
      expect(h.container.contains(panel)).toBe(true);
    }
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    const ids = [...h.container.querySelectorAll('[id]')].map((el) => el.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it('shows exactly one panel at a time while all three stay mounted, and keeps state across switches', async () => {
    const h = await mount();
    const panels = (): HTMLElement[] => TAB_IDS.map((id) => must(h, `panel-${id}`));
    const visiblePanels = (): string[] => panels().filter((p) => !p.hidden && !p.hasAttribute('hidden')).map((p) => p.id);
    expect(visiblePanels()).toEqual(['panel-scenarios']);
    expect(must(h, 'experiment-summary').textContent).toContain('F1');

    await click(must(h, 'experiment-F5'));
    await click(must(h, 'runtime-1.6.13'));
    for (const id of ['chimera-kiro', 'provenance', 'scenarios'] as const) {
      await click(must(h, `tab-${id}`));
      expect(visiblePanels()).toEqual([`panel-${id}`]);
      expect(must(h, `tab-${id}`).getAttribute('aria-selected')).toBe('true');
      expect(must(h, `tab-${id}`).tabIndex).toBe(0);
      for (const other of TAB_IDS.filter((t) => t !== id)) {
        expect(must(h, `tab-${other}`).getAttribute('aria-selected')).toBe('false');
        expect(must(h, `tab-${other}`).tabIndex).toBe(-1);
      }
      expect(panels().every((p) => p.isConnected)).toBe(true);
    }
    // The experiment and the runtime chosen before the switches are still selected.
    expect(must(h, 'experiment-panel').getAttribute('data-fault')).toBe('F5');
    expect(must(h, 'experiment-F5').getAttribute('aria-checked')).toBe('true');
    expect(must(h, 'runtime-1.6.13').getAttribute('aria-checked')).toBe('true');
    expect(must(h, 'chimera-kiro-lab').getAttribute('data-fault')).toBe('F5');
    expect(must(h, 'f5-runtime-callout').textContent).toContain('1.6.13 and 1.7.4');
  });

  it('moves with ArrowDown, ArrowUp, Home and End from the focused tab and wraps around', async () => {
    const h = await mount();
    const selected = (): string[] => TAB_IDS.filter((id) => must(h, `tab-${id}`).getAttribute('aria-selected') === 'true');
    await press(must(h, 'tab-scenarios'), 'ArrowUp');
    expect(selected()).toEqual(['provenance']);
    expect(document.activeElement).toBe(must(h, 'tab-provenance'));
    await press(must(h, 'tab-provenance'), 'ArrowDown');
    expect(selected()).toEqual(['scenarios']);
    await press(must(h, 'tab-scenarios'), 'End');
    expect(selected()).toEqual(['provenance']);
    await press(must(h, 'tab-provenance'), 'Home');
    expect(selected()).toEqual(['scenarios']);
    // Keys that are not tab navigation change nothing.
    await press(must(h, 'tab-scenarios'), 'a');
    await press(must(h, 'tab-scenarios'), 'Enter');
    expect(selected()).toEqual(['scenarios']);
  });

  it('places the export gate above the tablist, outside every panel, and visible on every tab', async () => {
    const h = await mount();
    const gate = must(h, 'disclosure-gate-slot');
    const list = must(h, 'studio-tabs');
    expect(before(gate, list)).toBe(true);
    expect(gate.closest('[role="tabpanel"]')).toBeNull();
    expect(list.closest('[role="tabpanel"]')).toBeNull();
    for (const id of TAB_IDS) {
      expect(before(gate, must(h, `panel-${id}`))).toBe(true);
      expect(before(list, must(h, `panel-${id}`))).toBe(true);
    }
    for (const id of ['chimera-kiro', 'provenance'] as const) {
      await click(must(h, `tab-${id}`));
      expect(gate.closest('[hidden]')).toBeNull();
      expect(must<HTMLButtonElement>(h, 'enter-blind-replay').closest('[hidden]')).toBeNull();
    }
    // The gate is part of the studio panel, directly below its heading.
    expect(must(h, 'experiment-panel').contains(gate)).toBe(true);
  });

  it('keeps the runtime switcher and its functions in tab 1 only, never in the header, even while tab 2 is open', async () => {
    const h = await mount();
    await click(must(h, 'tab-chimera-kiro'));
    const switcher = must(h, 'runtime-switcher');
    expect(must(h, 'panel-scenarios').contains(switcher)).toBe(true);
    expect(must(h, 'panel-chimera-kiro').contains(switcher)).toBe(false);
    expect(must(h, 'app-header').contains(switcher)).toBe(false);
    await click(must(h, 'runtime-1.6.13'));
    // The Lab reads the runtime from the same store and shows it.
    expect(must(h, 'organ-state-cdn').textContent).toContain('hls.js 1.6.13');
  });

  it('shows the same Kiro MCP output twice for every tool, across a fresh shell, with zero network calls', async () => {
    const first = await mount();
    await click(must(first, 'tab-chimera-kiro'));
    const second = await mount();
    await click(must(second, 'tab-chimera-kiro'));
    const preview = (h: Harness): HTMLElement => must(h, 'kiro-mcp-preview');
    expect(preview(first).closest('[role="tabpanel"]')?.id).toBe('panel-chimera-kiro');
    expect(KIRO_TOOLS).toEqual(['inspect_public_recipe', 'verify_sanitization', 'graft_from_recipe']);

    const texts = new Map<string, string>();
    for (const tool of KIRO_TOOLS) {
      await click(must(first, `kiro-tool-${tool}`));
      await click(must(second, `kiro-tool-${tool}`));
      expect(preview(first).getAttribute('data-tool')).toBe(tool);
      const text = must(first, 'kiro-mcp-output').textContent ?? '';
      const parsed = JSON.parse(text) as { tool?: string };
      expect(parsed.tool).toBe(tool);
      expect(must(second, 'kiro-mcp-output').textContent).toBe(text);
      // Reading it again after another tool and a tab round trip gives the identical text.
      await click(must(first, 'tab-provenance'));
      await click(must(first, 'tab-chimera-kiro'));
      expect(must(first, 'kiro-mcp-output').textContent).toBe(text);
      texts.set(tool, text);
    }
    expect(new Set(texts.values()).size).toBe(3);
    expect(preview(first).getAttribute('data-state')).toBe('ready');
    expectNoNetwork();
  });

  it('reflects the selected experiment in the Lab preview and keeps the preview read only', async () => {
    const h = await mount();
    await click(must(h, 'experiment-F3'));
    await click(must(h, 'tab-chimera-kiro'));
    expect(JSON.parse(must(h, 'kiro-mcp-output').textContent ?? '')).toMatchObject({ faultExperiment: 'F3' });
    expect(must(h, 'kiro-mcp-preview').querySelector('textarea, input, [contenteditable="true"]')).toBeNull();
    expect(must(h, 'kiro-mcp-output').tagName).toBe('PRE');
    expectNoNetwork();
  });
});

// ---------------------------------------------------------------------------------------------
// Task bullet (d): the bundled art and the poster fade (31.3, 31.4, 31.8)

/** Pixel size of a lossy (VP8), lossless (VP8L) or extended (VP8X) WebP, or null when it is not a WebP. */
function webpSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return null;
  const kind = bytes.toString('ascii', 12, 16);
  if (kind === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8L') {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (kind === 'VP8X') return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  return null;
}

const ART = [
  ['art-confidential-poster', 'confidential-boardroom.webp', 'video-slot-left'],
  ['art-ghost-poster', 'ghost-vessel.webp', 'video-slot-right'],
  ['art-chimera-spine', 'chimera-spine.webp', 'chimera-plate'],
] as const;

describe('31.3, 31.4 and 31.8 (task bullet d): bundled .webp art in the real shell', () => {
  it.each(ART)('%s renders the bundled %s as a same-origin, decorative, non-interactive image in its slot', async (testId, file, slotId) => {
    const h = await mount();
    if (testId === 'art-chimera-spine') await click(must(h, 'tab-chimera-kiro'));
    const img = must<HTMLImageElement>(h, testId);
    expect(img.tagName).toBe('IMG');
    expect(must(h, slotId).contains(img)).toBe(true);
    const src = img.getAttribute('src') ?? '';
    expect(src).toMatch(/\.webp$/);
    expect(basename(src)).toMatch(new RegExp(`^${file.replace('.webp', '')}.*\\.webp$`));
    expect(src).not.toMatch(/^(https?:)?\/\//);
    expect(src.startsWith('data:')).toBe(false);
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('aria-hidden')).toBe('true');
    expect(img.hasAttribute('tabindex')).toBe(false);
    expect(img.closest('a, button')).toBeNull();
  });

  it.each(ART)('%s ships as a real 16:9 WebP file in src/assets/art', (_testId, file) => {
    const bytes = readFileSync(join(SRC, 'assets', 'art', file));
    const size = webpSize(bytes);
    expect(size, file).not.toBeNull();
    expect(size!.width / size!.height).toBeCloseTo(16 / 9, 2);
    expect(bytes.length).toBeGreaterThan(1000);
    expect(bytes.length).toBeLessThan(250 * 1024);
  });

  it('declares pointer-events: none for the posters, the broadcast HUDs and the chimera plate, and 16:9 frames', () => {
    for (const selector of ['.monitor-poster', '.hud', '.lab-plate-img']) {
      expect(rulesFor(selector)[0]?.decls.get('pointer-events'), selector).toBe('none');
    }
    expect(rulesFor('.lab-plate')[0]!.decls.get('aspect-ratio')).toBe('16 / 9');
    expect(rulesFor('.video-slot')[0]!.decls.get('aspect-ratio')).toBe('16 / 9');
    expect(rulesFor('.monitor-poster[data-visible="false"]')[0]!.decls.get('opacity')).toBe('0');
    expect(rulesFor('.monitor-poster')[0]!.decls.get('object-fit')).toBe('cover');
  });

  it('builds the art as same-origin files, never inlined as data: URIs', () => {
    const config = readFileSync(join(WEB_ROOT, 'vite.config.ts'), 'utf8');
    expect(config).toMatch(/assetsInlineLimit:\s*0/);
    for (const file of ['chamber-left.tsx', 'chamber-right.tsx', 'chimera-kiro-lab.tsx']) {
      expect(readFileSync(join(SRC, 'ui', file), 'utf8'), file).toMatch(/from '\.\.\/assets\/art\/[\w-]+\.webp'/);
    }
  });

  it('fades the left poster back in when the left player fails, while the right one keeps playing', async () => {
    const h = await mount();
    const visible = (id: string): string | null => must(h, id).getAttribute('data-visible');
    expect([visible('art-confidential-poster'), visible('art-ghost-poster')]).toEqual(['true', 'true']);
    await play(h);
    await waitFor(() => visible('art-confidential-poster') === 'false' && visible('art-ghost-poster') === 'false', 'both posters hidden');
    await act(async () => {
      const left = h.sessions.find((s) => s.id === 'left')!;
      (left.hls as unknown as { emit(e: string, d: unknown): void }).emit(EVENTS.ERROR, { fatal: true, details: 'manifestLoadError' });
    });
    await waitFor(() => must(h, 'phase-left').getAttribute('data-phase') === 'error', 'left error');
    expect([visible('art-confidential-poster'), visible('art-ghost-poster')]).toEqual(['true', 'false']);
    // The poster never takes the video's place in the DOM: both elements are still the ones in the slots.
    expect(must(h, 'video-slot-left').contains(must(h, 'video-left'))).toBe(true);
    expect(must(h, 'video-slot-right').contains(must(h, 'video-right'))).toBe(true);
  });

  it('shows both posters again after a patch-independent reset and keeps them out of the accessibility tree', async () => {
    const h = await mount();
    await play(h);
    await waitFor(() => must(h, 'art-ghost-poster').getAttribute('data-visible') === 'false', 'ghost poster hidden');
    await click(must(h, 'runtime-1.6.13'));
    await waitFor(
      () => must(h, 'art-confidential-poster').getAttribute('data-visible') === 'true' && must(h, 'art-ghost-poster').getAttribute('data-visible') === 'true',
      'both posters back after the reset',
    );
    for (const id of ['art-confidential-poster', 'art-ghost-poster']) expect(must(h, id).getAttribute('aria-hidden')).toBe('true');
    expectNoNetwork();
  });
});

// ---------------------------------------------------------------------------------------------
// The experiment catalogue the Blind Replay entry relies on

describe('31.7 every experiment has an exportable case that encodes to a URL hash', () => {
  it.each(EXPERIMENTS.map((e) => e.id))('%s', (faultId) => {
    const cases = exportableCases(faultId);
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      const hash = hashOf(c.recipe);
      const decoded = decodeHash(hash);
      expect(isTypedError(decoded), `${faultId} ${c.caseId}`).toBe(false);
      expect((decoded as TimelineRecipe).faultExperiment).toBe(faultId);
    }
  });
});

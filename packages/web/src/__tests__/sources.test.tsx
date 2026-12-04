/**
 * Source loading tests (task 16.2; Requirements 18.2, 18.3, 18.8, 19.1; Architecture Invariants 1, 4).
 * Uses react-dom/client + act directly (no testing-library installed).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { isTypedError } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { AppShell } from '../ui';
import { InitialStateProvider } from '../ui/use-initial-state';
import {
  DROPPED_FOLDER_LABEL,
  SourcesProvider,
  analyzeDroppedVfs,
  buildDroppedVfs,
  createSourcesStore,
  describeSourceError,
  pickPlaylistPath,
  useSources,
} from '../sources';
import type { DroppedFile, SourcesStore, SourcesView } from '../sources';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const enc = new TextEncoder();
const text = (s: string): Uint8Array => enc.encode(s);

const PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:7',
  '#EXT-X-TARGETDURATION:2',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:2.000,',
  's1.m4s',
  '#EXTINF:2.000,',
  's2.m4s',
  '#EXTINF:1.500,',
  's3.m4s',
  '#EXT-X-ENDLIST',
  '',
].join('\n');

/** A small synthetic customer folder named `acme-board-q4`. */
function syntheticFolder(root = 'acme-board-q4'): DroppedFile[] {
  return [
    { path: `${root}/index.m3u8`, bytes: text(PLAYLIST) },
    { path: `${root}/init.mp4`, bytes: new Uint8Array([1, 2, 3]) },
    { path: `${root}/s1.m4s`, bytes: new Uint8Array([4, 5]) },
    { path: `${root}/s2.m4s`, bytes: new Uint8Array([6]) },
    { path: `${root}/s3.m4s`, bytes: new Uint8Array([7, 8, 9, 10]) },
  ];
}

function makeFile(bytes: Uint8Array, relativePath: string): File {
  const name = relativePath.split('/').pop()!;
  const file = new File([bytes as BlobPart], name);
  Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

/** Browser-shaped `FileSystemEntry` doubles. `readEntries` returns one entry per call, then `[]`. */
function fileEntry(name: string, bytes: Uint8Array): FileSystemEntry {
  return {
    isFile: true,
    isDirectory: false,
    name,
    file: (ok: (f: File) => void) => ok(new File([bytes as BlobPart], name)),
  } as unknown as FileSystemEntry;
}
function dirEntry(name: string, children: FileSystemEntry[]): FileSystemEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let next = 0;
      return {
        readEntries: (ok: (e: FileSystemEntry[]) => void) => ok(next < children.length ? [children[next++]!] : []),
      };
    },
  } as unknown as FileSystemEntry;
}
function dataTransferOf(entries: FileSystemEntry[]): DataTransfer {
  return {
    items: entries.map((entry) => ({ kind: 'file', webkitGetAsEntry: () => entry })),
    files: [],
    dropEffect: 'none',
  } as unknown as DataTransfer;
}

// Vitest runs with the package directory as cwd (`packages/web`).
const ASSET_DIR = `${resolve(process.cwd(), '../donors/assets/sample-confidential-board')}/`;
function realSampleFolder(): DroppedFile[] {
  return readdirSync(ASSET_DIR).map((name) => ({
    path: `sample-confidential-board/${name}`,
    bytes: new Uint8Array(readFileSync(`${ASSET_DIR}${name}`)),
  }));
}

let initial: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${built.kind}`);
  initial = built as InitialState;
});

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
  Object.defineProperty(navigator, 'sendBeacon', { value: beaconSpy, configurable: true, writable: true });
});

const mountedRoots: { root: Root; container: HTMLElement }[] = [];
afterEach(async () => {
  for (const m of mountedRoots.splice(0)) {
    await act(async () => m.root.unmount());
    m.container.remove();
  }
  vi.unstubAllGlobals();
});

function expectNoNetwork(): void {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(xhrSpy).not.toHaveBeenCalled();
  expect(beaconSpy).not.toHaveBeenCalled();
}

async function mountShell(store: SourcesStore): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });
  await act(async () => {
    root.render(
      <AppShell
        sourcesStore={store}
        loadInitialState={async () => initial}
        performanceSource={{ getEntries: () => [] }}
        origin="http://localhost:3000"
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

async function mountProbe(store: SourcesStore): Promise<{ current: () => SourcesView }> {
  let latest: SourcesView | null = null;
  function Probe() {
    latest = useSources();
    return null;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  mountedRoots.push({ root, container });
  await act(async () => {
    root.render(
      <InitialStateProvider value={{ status: 'ready', state: initial }}>
        <SourcesProvider store={store}>
          <Probe />
        </SourcesProvider>
      </InitialStateProvider>,
    );
  });
  return { current: () => latest! };
}

const must = <T extends Element = HTMLElement>(c: HTMLElement, id: string): T => {
  const el = c.querySelector<T>(`[data-testid="${id}"]`);
  if (el === null) throw new Error(`missing [data-testid="${id}"]`);
  return el;
};

/** Dispatches a `drop` carrying `dataTransfer`, as a browser would. */
async function dropOn(el: Element, dataTransfer: DataTransfer): Promise<void> {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  await act(async () => {
    el.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe('built-in sample source', () => {
  it('is the active source with no interaction, labelled CONFIDENTIAL Q4 BOARD', async () => {
    const probe = await mountProbe(createSourcesStore());
    const s = probe.current();
    expect(s.kind).toBe('builtin-sample');
    expect(s.label).toBe('CONFIDENTIAL Q4 BOARD');
    expect(s.status).toBe('ready');
    expect(s.senderLocalOnly).toBe(false);
    expect(s.vfs).toBe(initial.sampleVfs);
    expect(s.playlistUrl).toBe('sample/index.m3u8');
    expect(s.vfs.has(s.playlistUrl)).toBe(true);
    expect(s.fileCount).toBe(6);
    expect(s.bytes).toBeGreaterThan(0);
    expect(s.customerPlaylistInfo?.segmentCount).toBe(4);
    expect(s.lastError).toBeNull();
    expectNoNetwork();
  });

  it('reports loading, then ready, as the initial state arrives', async () => {
    const container = await mountShell(createSourcesStore());
    expect(must(container, 'sample-status').textContent).toContain('staged in memory · 6 files');
    expect(must(container, 'sample-label').textContent).toBe('CONFIDENTIAL Q4 BOARD');
  });

  it('places the F1 ghost and patched streams in the right-side VFS maps', () => {
    expect(initial.ghostVfs.has('ghost/index.m3u8')).toBe(true);
    expect(initial.ghostVfs.has('ghost/init.mp4')).toBe(true);
    expect(initial.patchedVfs.has('patched/index.m3u8')).toBe(true);
  });
});

describe('loading the real sample-confidential-board as a dropped folder', () => {
  it('normalizes paths, picks index.m3u8, and parses 4 segments', async () => {
    const store = createSourcesStore();
    const result = await store.loadDroppedFiles(realSampleFolder());
    if (!result.ok) throw new Error(`load failed: ${result.error.kind}`);
    const { source } = result;
    expect([...source.vfs.keys()].sort()).toEqual(
      ['index.m3u8', 'init.mp4', 's1.m4s', 's2.m4s', 's3.m4s', 's4.m4s'],
    );
    expect(source.playlistUrl).toBe('index.m3u8');
    expect(source.customerPlaylistInfo?.segmentCount).toBe(4);
    expect(source.customerPlaylistInfo?.extinfSumSeconds).toBe(8);
    expect(source.customerPlaylistInfo?.hasInitMap).toBe(true);
    expect(source.fileCount).toBe(6);
    expect(source.bytes).toBe(realSampleFolder().reduce((n, f) => n + f.bytes.byteLength, 0));
    expect(source.senderLocalOnly).toBe(true);
    expectNoNetwork();
  });
});

describe('dropped folder (plain-array API)', () => {
  it('keys the vfs by normalized paths and strips the top-level folder name', async () => {
    const store = createSourcesStore();
    const result = await store.loadDroppedFiles(syntheticFolder());
    if (!result.ok) throw new Error(result.error.kind);
    expect([...result.source.vfs.keys()].sort()).toEqual(['index.m3u8', 'init.mp4', 's1.m4s', 's2.m4s', 's3.m4s']);
    expect(result.source.kind).toBe('dropped-folder');
    expect(result.source.label).toBe(DROPPED_FOLDER_LABEL);
    expect(result.source.playlistUrl).toBe('index.m3u8');
    expect(result.source.customerPlaylistInfo).toMatchObject({ segmentCount: 3, extinfSumSeconds: 5.5 });
    expect(result.source.fileCount).toBe(5);
    expect(result.source.bytes).toBe(3 + 2 + 1 + 4 + enc.encode(PLAYLIST).byteLength);
    expect(store.getState().dropped).toBe(result.source);
    expectNoNetwork();
  });

  it('does not put the customer folder name in the label or error text', async () => {
    const store = createSourcesStore();
    const result = await store.loadDroppedFiles(syntheticFolder('acme-board-q4'));
    if (!result.ok) throw new Error(result.error.kind);
    const shown = [result.source.label, result.source.customerPlaylistInfo, ...result.source.vfs.keys()];
    expect(JSON.stringify(shown, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('acme');
  });

  it('keeps names with spaces and percent signs as real keys', () => {
    const vfs = buildDroppedVfs([
      { path: 'f/a b/s 1.m4s', bytes: new Uint8Array() },
      { path: 'f/100%/x.m4s', bytes: new Uint8Array() },
      { path: 'f/../../escape.m4s', bytes: new Uint8Array() },
    ]);
    if (isTypedError(vfs)) throw new Error('unexpected error');
    expect([...vfs.keys()].sort()).toEqual(['100%/x.m4s', 'a b/s 1.m4s', 'escape.m4s']);
  });

  it('picks the master playlist variant that is present and keeps every file', async () => {
    const store = createSourcesStore();
    const files: DroppedFile[] = [
      { path: 'cust/master.m3u8', bytes: text('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmissing/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nv0/index.m3u8\n') },
      { path: 'cust/v0/index.m3u8', bytes: text(PLAYLIST) },
      { path: 'cust/v0/init.mp4', bytes: new Uint8Array([1]) },
      { path: 'cust/v0/s1.m4s', bytes: new Uint8Array([2]) },
    ];
    const result = await store.loadDroppedFiles(files);
    if (!result.ok) throw new Error(result.error.kind);
    expect(result.source.playlistUrl).toBe('v0/index.m3u8');
    expect(result.source.fileCount).toBe(4);
    expect(result.source.vfs.has('master.m3u8')).toBe(true);
  });

  it('ranks playlists: shallowest, then index, then master, then path order', () => {
    expect(pickPlaylistPath(['a/index.m3u8', 'z.m3u8', 'master.m3u8', 'index.m3u8'])).toBe('index.m3u8');
    expect(pickPlaylistPath(['b.m3u8', 'master.m3u8', 'a.m3u8'])).toBe('master.m3u8');
    expect(pickPlaylistPath(['b.m3u8', 'a.m3u8'])).toBe('a.m3u8');
    expect(pickPlaylistPath(['v/deep/index.m3u8', 'x.m3u8'])).toBe('x.m3u8');
    expect(pickPlaylistPath(['s1.m4s'])).toBeNull();
  });
});

describe('dropped folder (browser file APIs)', () => {
  it('reads File objects by webkitRelativePath via File.arrayBuffer()', async () => {
    const store = createSourcesStore();
    const files = syntheticFolder().map((f) => makeFile(f.bytes, f.path));
    const result = await store.loadDroppedFiles(files);
    if (!result.ok) throw new Error(result.error.kind);
    expect(result.source.playlistUrl).toBe('index.m3u8');
    expect(result.source.vfs.get('s3.m4s')).toEqual(new Uint8Array([7, 8, 9, 10]));
    expectNoNetwork();
  });

  it('walks a dropped directory with webkitGetAsEntry, across readEntries batches', async () => {
    const store = createSourcesStore();
    const entry = dirEntry('cust', [
      fileEntry('index.m3u8', text(PLAYLIST)),
      dirEntry('seg', [fileEntry('s1.m4s', new Uint8Array([1, 2]))]),
      fileEntry('init.mp4', new Uint8Array([9])),
    ]);
    const result = await store.loadDroppedFiles(dataTransferOf([entry]));
    if (!result.ok) throw new Error(result.error.kind);
    expect([...result.source.vfs.keys()].sort()).toEqual(['index.m3u8', 'init.mp4', 'seg/s1.m4s']);
    expect(result.source.vfs.get('seg/s1.m4s')).toEqual(new Uint8Array([1, 2]));
    expectNoNetwork();
  });

  it('falls back to DataTransfer.files when webkitGetAsEntry is unavailable', async () => {
    const store = createSourcesStore();
    const files = syntheticFolder().map((f) => makeFile(f.bytes, f.path));
    const dt = { items: [{ kind: 'file' }], files } as unknown as DataTransfer;
    const result = await store.loadDroppedFiles(dt);
    expect(result.ok).toBe(true);
  });
});

describe('invalid folders', () => {
  it('reports no-playlist when no .m3u8 exists, and keeps the previous source', async () => {
    const store = createSourcesStore();
    const result = await store.loadDroppedFiles([{ path: 'x/a.mp4', bytes: new Uint8Array([1]) }]);
    expect(result).toEqual({ ok: false, error: { kind: 'no-playlist' } });
    expect(store.getState()).toMatchObject({ dropped: null, error: { kind: 'no-playlist' }, busy: false });
  });

  it('reports no-files for an empty drop', async () => {
    const store = createSourcesStore();
    const result = await store.loadDroppedFiles([]);
    expect(result).toEqual({ ok: false, error: { kind: 'no-files' } });
  });

  it('reports a parse error with a line number and without echoing file content', async () => {
    const store = createSourcesStore();
    const secret = 'SECRET-CUSTOMER-TEXT';
    const bad = `#EXTM3U\n#EXT-X-VERSION:${secret}\n`;
    const result = await store.loadDroppedFiles([{ path: 'f/index.m3u8', bytes: text(bad) }]);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toEqual({ kind: 'playlist-parse-error', line: 2 });
    expect(JSON.stringify(result.error)).not.toContain(secret);
    expect(describeSourceError(result.error)).not.toContain(secret);
  });

  it('reports playlist-empty for a playlist with no segments', () => {
    const vfs = buildDroppedVfs([{ path: 'index.m3u8', bytes: text('#EXTM3U\n#EXT-X-ENDLIST\n') }]);
    if (isTypedError(vfs)) throw new Error('unexpected');
    expect(analyzeDroppedVfs(vfs)).toEqual({ kind: 'playlist-empty' });
  });

  it('reports variant-missing when a master lists no variant present in the folder', () => {
    const vfs = buildDroppedVfs([{ path: 'master.m3u8', bytes: text('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nnope.m3u8\n') }]);
    if (isTypedError(vfs)) throw new Error('unexpected');
    expect(analyzeDroppedVfs(vfs)).toEqual({ kind: 'variant-missing' });
  });

  it('reports read-failed when a file cannot be read', async () => {
    const store = createSourcesStore();
    const broken = { name: 'a.m3u8', webkitRelativePath: 'f/a.m3u8', arrayBuffer: () => Promise.reject(new Error('x')) };
    const result = await store.loadDroppedFiles([broken as unknown as File]);
    expect(result).toEqual({ ok: false, error: { kind: 'read-failed' } });
  });

  it('lets only the newest load win', async () => {
    const store = createSourcesStore();
    const slow = { name: 'index.m3u8', webkitRelativePath: 'f/index.m3u8', arrayBuffer: () => new Promise<ArrayBuffer>((r) => setTimeout(() => r(text(PLAYLIST).buffer as ArrayBuffer), 30)) };
    const first = store.loadDroppedFiles([slow as unknown as File]);
    const second = await store.loadDroppedFiles(syntheticFolder());
    expect(second.ok).toBe(true);
    expect(await first).toEqual({ ok: false, error: { kind: 'superseded' } });
    expect(store.getState().dropped?.fileCount).toBe(5);
  });
});

describe('isolation of customer data', () => {
  it('shares no key or byte buffer between a dropped folder and the ghost or patched VFS', async () => {
    const store = createSourcesStore();
    const result = await store.loadDroppedFiles(syntheticFolder());
    if (!result.ok) throw new Error(result.error.kind);
    const droppedBuffers = new Set(result.source.vfs.values());
    for (const [name, vfs] of [['ghost', initial.ghostVfs], ['patched', initial.patchedVfs]] as const) {
      for (const [key, bytes] of vfs) {
        expect(result.source.vfs.has(key), `${name} key ${key}`).toBe(false);
        expect(droppedBuffers.has(bytes), `${name} bytes ${key}`).toBe(false);
      }
    }
    // The initial state itself is unchanged by the drop.
    expect([...initial.ghostVfs.keys()].every((k) => k.startsWith('ghost/'))).toBe(true);
    expect([...initial.patchedVfs.keys()].every((k) => k.startsWith('patched/'))).toBe(true);
  });

  it('marks dropped folders senderLocalOnly and the built-in sample not', async () => {
    const store = createSourcesStore();
    const probe = await mountProbe(store);
    expect(probe.current().senderLocalOnly).toBe(false);
    await act(async () => {
      await store.loadDroppedFiles(syntheticFolder());
    });
    expect(probe.current().senderLocalOnly).toBe(true);
    expect(probe.current().vfs).not.toBe(initial.sampleVfs);
  });
});

describe('reset', () => {
  it('returns to the built-in sample and drops the folder from memory', async () => {
    const store = createSourcesStore();
    const probe = await mountProbe(store);
    await act(async () => {
      await store.loadDroppedFiles(syntheticFolder());
    });
    expect(probe.current().kind).toBe('dropped-folder');
    await act(async () => {
      probe.current().resetToBuiltinSample();
    });
    expect(probe.current().kind).toBe('builtin-sample');
    expect(probe.current().vfs).toBe(initial.sampleVfs);
    expect(store.getState().dropped).toBeNull();
  });

  it('clears an error banner', async () => {
    const store = createSourcesStore();
    await store.loadDroppedFiles([]);
    expect(store.getState().error).not.toBeNull();
    store.resetToBuiltinSample();
    expect(store.getState().error).toBeNull();
  });
});

describe('left chamber UI', () => {
  it('renders an accessible drop zone with a focusable Choose folder button and upload status', async () => {
    const container = await mountShell(createSourcesStore());
    const zone = must(container, 'drop-zone');
    expect(zone.getAttribute('role')).toBe('group');
    expect(zone.getAttribute('aria-disabled')).toBeNull();
    expect(zone.className).toContain('drop-zone');
    expect(must(container, 'upload-status').textContent).toBe('Local only · 0 bytes uploaded');
    const choose = must<HTMLButtonElement>(container, 'choose-folder');
    expect(choose.tagName).toBe('BUTTON');
    expect(choose.disabled).toBe(false);
    expect(choose.tabIndex).toBeGreaterThanOrEqual(0);
    document.body.appendChild(container);
    choose.focus();
    expect(document.activeElement).toBe(choose);
    const input = must<HTMLInputElement>(container, 'folder-input');
    expect(input.type).toBe('file');
    expect(input.multiple).toBe(true);
    expect(input.hasAttribute('webkitdirectory')).toBe(true);
    expect(must<HTMLButtonElement>(container, 'reset-sample').textContent).toBe('Use built-in CONFIDENTIAL Q4 BOARD');
    expect(must<HTMLButtonElement>(container, 'reset-sample').disabled).toBe(true);
  });

  it('toggles dragover styling state', async () => {
    const container = await mountShell(createSourcesStore());
    const zone = must(container, 'drop-zone');
    await act(async () => {
      const e = new Event('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'dataTransfer', { value: { dropEffect: 'none' } });
      zone.dispatchEvent(e);
    });
    expect(zone.getAttribute('data-dragover')).toBe('true');
    await act(async () => {
      zone.dispatchEvent(new Event('dragleave', { bubbles: true }));
    });
    expect(zone.getAttribute('data-dragover')).toBe('false');
  });

  it('loads a dropped folder: status, file count, reset button, and no network', async () => {
    const container = await mountShell(createSourcesStore());
    const entry = dirEntry('acme-board-q4', syntheticFolder().map((f) => fileEntry(f.path.split('/')[1]!, f.bytes)));
    await dropOn(must(container, 'drop-zone'), dataTransferOf([entry]));
    expect(must(container, 'chamber-left').getAttribute('data-source-kind')).toBe('dropped-folder');
    expect(must(container, 'sample-label').textContent).toBe(DROPPED_FOLDER_LABEL);
    expect(must(container, 'sample-status').textContent).toContain('5 files');
    expect(must(container, 'sample-status').textContent).toContain('3 segments');
    expect(must(container, 'upload-status').textContent).toBe('Local only · 0 bytes uploaded');
    expect(container.textContent).not.toContain('acme');
    const reset = must<HTMLButtonElement>(container, 'reset-sample');
    expect(reset.disabled).toBe(false);
    await act(async () => reset.click());
    expect(must(container, 'chamber-left').getAttribute('data-source-kind')).toBe('builtin-sample');
    expect(must(container, 'sample-label').textContent).toBe('CONFIDENTIAL Q4 BOARD');
    expectNoNetwork();
  });

  it('loads files chosen through the folder input', async () => {
    const container = await mountShell(createSourcesStore());
    const input = must<HTMLInputElement>(container, 'folder-input');
    const files = syntheticFolder().map((f) => makeFile(f.bytes, f.path));
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(must(container, 'chamber-left').getAttribute('data-source-kind')).toBe('dropped-folder');
    expectNoNetwork();
  });

  it('shows a typed error banner for an invalid folder without echoing contents', async () => {
    const container = await mountShell(createSourcesStore());
    const entry = dirEntry('secret-folder', [fileEntry('notes-SECRET.txt', text('SECRET CONTENT'))]);
    await dropOn(must(container, 'drop-zone'), dataTransferOf([entry]));
    const banner = must(container, 'source-error');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.getAttribute('data-error-kind')).toBe('no-playlist');
    expect(banner.textContent).toBe('No .m3u8 playlist was found in that folder.');
    expect(container.textContent).not.toContain('SECRET');
    expect(must(container, 'chamber-left').getAttribute('data-source-kind')).toBe('builtin-sample');
    expectNoNetwork();
  });
});

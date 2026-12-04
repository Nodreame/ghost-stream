/**
 * Disclosure gate and export action tests (task 16.7; Requirements 18.5, 18.6, 18.10, 16.11, 16.12,
 * 15.3, 17.1, 17.2).
 *
 * Real pieces: the bundled donors, Core's grafter, Hash_Codec, Pack_Builder and Issue_Generator, the
 * real pinned runtime bytes, and the React gate. Only the browser effects (download, clipboard) are
 * spies, injected through `ExportDeps`.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { unzipSync } from 'fflate';
import {
  applyCandidatePatch,
  buildF1Recipe,
  canonicalRecipeJson,
  extractPack,
  isTypedError,
  sha256Hex,
} from '@ghost-stream/core';
import type { PatchResult, TimelineRecipe } from '@ghost-stream/core';
import { buildInitialState } from '../app-data';
import type { InitialState } from '../app-data';
import { EXPERIMENTS, getExperiment, getExperimentModel, isExperimentModelError } from '../experiments';
import type { CaseModel, FaultId } from '../experiments';
import {
  EXCEEDS_BUDGET_HINT,
  GATE_HINT_CONFIRMED,
  GATE_HINT_UNCONFIRMED,
  ExportDepsProvider,
  INITIAL_DISCLOSURE_STATE,
  MARKDOWN_MIME,
  ZIP_MIME,
  buildIssueInput,
  buildTrace,
  copyText,
  describeBrowser,
  downloadBytes,
  exportIssueMarkdown,
  exportUrlHash,
  exportZip,
  recipeLinkFor,
  reduceDisclosure,
  zipFileName,
} from '../export';
import type { CopyDeps, DownloadDeps, ExportDeps, ZipExportInput } from '../export';
import { urlFeedback } from '../export/disclosure-gate-panel';
import { RUNTIME_FILE_NAMES, loadDonorBytes, loadRuntimeBundle } from '../runtime/assets';
import { TelemetryCollector } from '../telemetry';
import type { PerformanceSource, RvfcMetadata, TelemetryVideo } from '../telemetry';
import { TelemetryProvider } from '../telemetry/react';
import { AppShell, ExperimentPanel, WorkbenchProvider, createWorkbenchStore } from '../ui';
import { InitialStateProvider } from '../ui/use-initial-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------------------------
// Fixtures

let state: InitialState;
beforeAll(async () => {
  const built = await buildInitialState();
  if (isTypedError(built)) throw new Error(`initial state failed: ${JSON.stringify(built)}`);
  state = built as InitialState;
});

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

interface Download {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly mime: string | undefined;
}

function makeDeps(overrides: Partial<ExportDeps> = {}) {
  const downloads: Download[] = [];
  const copies: string[] = [];
  const deps: ExportDeps = {
    loadRuntimeBundle: async () => ({
      [RUNTIME_FILE_NAMES['1.7.4']]: encode('/* stub "1.7.4" */'),
      [RUNTIME_FILE_NAMES['1.6.13']]: encode('/* stub "1.6.13" */'),
    }),
    downloadBytes: (fileName, bytes, mime) => {
      downloads.push({ fileName, bytes, mime });
    },
    copyText: async (text) => {
      copies.push(text);
      return true;
    },
    location: { origin: 'https://ghost.example', pathname: '/app/' },
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    ...overrides,
  };
  return { deps, downloads, copies };
}

function caseModel(faultId: FaultId, caseId?: string): CaseModel {
  const model = getExperimentModel(faultId, state.donors);
  if (isExperimentModelError(model)) throw new Error(`${faultId} failed: ${JSON.stringify(model)}`);
  const found = caseId === undefined ? model.cases[0] : model.cases.find((c) => c.caseId === caseId);
  if (found === undefined) throw new Error(`no case ${caseId}`);
  return found;
}

function patchOf(faultId: FaultId, c: CaseModel): PatchResult {
  const patched = applyCandidatePatch(c.output, faultId);
  if (isTypedError(patched)) throw new Error(`patch failed: ${JSON.stringify(patched)}`);
  return patched as PatchResult;
}

function zipInput(faultId: FaultId, caseId?: string): ZipExportInput {
  const c = caseModel(faultId, caseId);
  const experiment = getExperiment(faultId);
  const descriptor = experiment.cases.find((d) => d.id === c.caseId)!;
  return {
    fault: faultId,
    presetId: descriptor.presetId,
    recipe: c.recipe,
    broken: c.output,
    patched: patchOf(faultId, c).output,
    donor: state.donors.byId[experiment.donorId]!,
  };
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

const F1_HOLE: Array<[number, number]> = [
  [0, 2],
  [3.25, 5.25],
];

/** Records a real F1 hole and two presented frames for `playerId`, as a playing browser would. */
function recordHole(collector: TelemetryCollector, playerId: string, runtimeVersion: '1.7.4' | '1.6.13'): void {
  const video = new FakeVideo();
  collector.attachMedia(video, { playerId, runtimeVersion });
  video.buffer(F1_HOLE);
  video.present(1.9);
}

const TEXT_ONLY_RECORDS = (collector: TelemetryCollector, playerId: string): void => {
  const video = new FakeVideo();
  collector.attachMedia(video, { playerId, runtimeVersion: '1.7.4' });
  video.buffer([[0, 8]]); // continuous: no hole
};

// ---------------------------------------------------------------------------------------------
// Reducer

describe('disclosure reducer', () => {
  it('starts unconfirmed and moves between the two states', () => {
    expect(INITIAL_DISCLOSURE_STATE).toBe('unconfirmed');
    expect(reduceDisclosure('unconfirmed', 'confirm')).toBe('confirmed');
    expect(reduceDisclosure('confirmed', 'confirm')).toBe('confirmed');
    expect(reduceDisclosure('confirmed', 'revoke')).toBe('unconfirmed');
    expect(reduceDisclosure('confirmed', 'reset')).toBe('unconfirmed');
    expect(reduceDisclosure('unconfirmed', 'revoke')).toBe('unconfirmed');
    expect(reduceDisclosure('unconfirmed', 'reset')).toBe('unconfirmed');
  });
});

// ---------------------------------------------------------------------------------------------
// URL hash

describe('exportUrlHash', () => {
  it('copies the short code of the F1 preset as #p1.f1-tfdt-jump.1.0.0', async () => {
    const { deps, copies } = makeDeps();
    const result = await exportUrlHash(buildF1Recipe(), deps);
    expect(result).toMatchObject({
      kind: 'ok',
      hash: '#p1.f1-tfdt-jump.1.0.0',
      code: 'p1.f1-tfdt-jump.1.0.0',
      format: 'preset',
      url: 'https://ghost.example/app/#p1.f1-tfdt-jump.1.0.0',
    });
    expect(copies).toEqual(['https://ghost.example/app/#p1.f1-tfdt-jump.1.0.0']);
  });

  it('copies only the hash when there is no page location', async () => {
    const { deps, copies } = makeDeps({ location: null });
    const result = await exportUrlHash(buildF1Recipe(), deps);
    expect(result).toMatchObject({ kind: 'ok', url: null, hash: '#p1.f1-tfdt-jump.1.0.0' });
    expect(copies).toEqual(['#p1.f1-tfdt-jump.1.0.0']);
  });

  it('uses a self-contained hash for a recipe that is not a preset', async () => {
    const recipe: TimelineRecipe = { ...buildF1Recipe(), recipeVersion: '9.9.9' };
    const { deps } = makeDeps();
    const result = await exportUrlHash(recipe, deps);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.format).toBe('self-contained');
      expect(result.code.startsWith('r1.')).toBe(true);
    }
  });

  it('returns exceeds-budget with a redirect to the ZIP for an oversized recipe, and copies nothing', async () => {
    const base = buildF1Recipe();
    const oversized: TimelineRecipe = {
      ...base,
      recipeVersion: 'oversized',
      segments: Array.from({ length: 150 }, () => ({ ...base.segments[0]! })),
    };
    const { deps, copies } = makeDeps();
    const result = await exportUrlHash(oversized, deps);
    expect(result.kind).toBe('exceeds-budget');
    if (result.kind === 'exceeds-budget') {
      expect(result.redirect).toBe('zip');
      expect(result.length).toBeGreaterThan(result.budget);
      expect(result.message).toBe(EXCEEDS_BUDGET_HINT);
    }
    expect(copies).toEqual([]);
    const feedback = urlFeedback('k', result);
    expect(feedback).toMatchObject({ code: 'exceeds-budget', tone: 'info', message: 'Too large for a URL — use the Repro Pack ZIP' });
  });

  it('reports a copy failure with the hash so it can be shown', async () => {
    const { deps } = makeDeps({ copyText: async () => false });
    const result = await exportUrlHash(buildF1Recipe(), deps);
    expect(result).toMatchObject({ kind: 'copy-failed', hash: '#p1.f1-tfdt-jump.1.0.0', copied: false });
  });
});

// ---------------------------------------------------------------------------------------------
// ZIP

const REAL_RUNTIME_KEYS = [RUNTIME_FILE_NAMES['1.6.13'], RUNTIME_FILE_NAMES['1.7.4']].sort();

describe('exportZip', () => {
  it('refuses with the typed runtime-not-bundled error and exports nothing when the runtimes are unavailable', async () => {
    const { deps, downloads } = makeDeps({
      loadRuntimeBundle: async () => ({ kind: 'runtime-not-bundled', version: '1.7.4', reason: 'runtime file is not part of this build' }),
    });
    const result = await exportZip(zipInput('F1'), deps);
    expect(result.kind).toBe('runtime-not-bundled');
    if (result.kind === 'runtime-not-bundled') {
      expect(result.version).toBe('1.7.4');
      expect(result.message).toContain('is not bundled');
      expect(result.message).toContain('never exported');
    }
    expect(downloads).toEqual([]);
  });

  it('refuses when the runtime loader throws, or when one of the two files is missing or empty', async () => {
    const thrown = makeDeps({
      loadRuntimeBundle: async () => {
        throw new Error('boom');
      },
    });
    expect((await exportZip(zipInput('F1'), thrown.deps)).kind).toBe('runtime-not-bundled');
    expect(thrown.downloads).toEqual([]);

    const half = makeDeps({ loadRuntimeBundle: async () => ({ [RUNTIME_FILE_NAMES['1.7.4']]: encode('x') }) });
    const halfResult = await exportZip(zipInput('F1'), half.deps);
    expect(halfResult).toMatchObject({ kind: 'runtime-not-bundled', version: '1.6.13' });
    expect(half.downloads).toEqual([]);

    const empty = makeDeps({
      loadRuntimeBundle: async () => ({
        [RUNTIME_FILE_NAMES['1.7.4']]: new Uint8Array(0),
        [RUNTIME_FILE_NAMES['1.6.13']]: encode('x'),
      }),
    });
    expect((await exportZip(zipInput('F1'), empty.deps)).kind).toBe('runtime-not-bundled');
    expect(empty.downloads).toEqual([]);
  });

  it('builds a valid pack with the real pinned runtime bytes and downloads it once', async () => {
    const realBundle = await loadRuntimeBundle();
    if ('kind' in realBundle) throw new Error(`runtimes unavailable: ${JSON.stringify(realBundle)}`);
    const { deps, downloads } = makeDeps({ loadRuntimeBundle });
    const input = zipInput('F1');
    const result = await exportZip(input, deps);

    expect(result.kind).toBe('ok');
    expect(downloads).toHaveLength(1);
    const download = downloads[0]!;
    expect(download.fileName).toBe('ghost-stream-f1-f1-tfdt-jump.zip');
    expect(download.mime).toBe(ZIP_MIME);
    if (result.kind === 'ok') {
      expect(result.runtimeFiles).toEqual(REAL_RUNTIME_KEYS);
      expect(result.byteLength).toBe(download.bytes.length);
    }

    // Core accepts it: every entry is in the allowlist, and the recipe and runtimes round-trip.
    const pack = extractPack(download.bytes);
    expect(isTypedError(pack)).toBe(false);
    if (isTypedError(pack)) return;
    expect(canonicalRecipeJson(pack.recipe)).toBe(canonicalRecipeJson(input.recipe));
    expect(Object.keys(pack.runtime).sort()).toEqual(REAL_RUNTIME_KEYS);
    for (const key of REAL_RUNTIME_KEYS) {
      expect(Buffer.from(pack.runtime[key]!).equals(Buffer.from(realBundle[key]!))).toBe(true);
    }
    expect(pack.manifest.runtime.bundled).toBe(true);
    expect(pack.report.title).toBe('Media Provenance Report');
    expect(pack.report.overall).toBe('pass');
    const names = Object.keys(unzipSync(download.bytes));
    for (const name of names) {
      expect(
        /^(broken|patched)\/(index\.m3u8|init\.mp4|s[1-9][0-9]*\.m4s)$|^runtime\/|^(recipe|media-provenance-report|sender-expectation|pack-manifest)\.json$|^launcher\.html$/.test(name),
      ).toBe(true);
    }
  });

  it('is deterministic: exporting twice gives byte-identical ZIPs', async () => {
    const { deps, downloads } = makeDeps({ loadRuntimeBundle });
    await exportZip(zipInput('F1'), deps);
    await exportZip(zipInput('F1'), deps);
    expect(downloads).toHaveLength(2);
    expect(Buffer.from(downloads[0]!.bytes).equals(Buffer.from(downloads[1]!.bytes))).toBe(true);
  });

  it('exports every exportable case of F1 to F5 with a passing Media Provenance Report', async () => {
    const { deps, downloads } = makeDeps();
    for (const experiment of EXPERIMENTS) {
      for (const c of experiment.cases.filter((d) => d.patchable)) {
        const result = await exportZip(zipInput(experiment.id, c.id), deps);
        expect(result, `${experiment.id} ${c.id}`).toMatchObject({ kind: 'ok' });
      }
    }
    expect(downloads.length).toBeGreaterThanOrEqual(6);
    for (const d of downloads) expect(d.fileName).toMatch(/^ghost-stream-f[1-5]-[a-z0-9-]+\.zip$/);
  });

  it('carries no byte of the confidential sample', async () => {
    const sample = await loadDonorBytes('sample-confidential-board');
    if (isTypedError(sample)) throw new Error('sample did not load');
    const set = sample as Exclude<typeof sample, { kind: string }>;
    const { deps, downloads } = makeDeps({ loadRuntimeBundle });
    await exportZip(zipInput('F1'), deps);
    const entries = unzipSync(downloads[0]!.bytes);

    const sampleHashes = new Set(set.segments.map((s) => sha256Hex(s)));
    for (const [name, bytes] of Object.entries(entries)) {
      if (name.startsWith('runtime/')) continue;
      expect(sampleHashes.has(sha256Hex(bytes)), name).toBe(false);
      for (const segment of set.segments) {
        expect(Buffer.from(bytes).includes(Buffer.from(segment)), name).toBe(false);
        expect(Buffer.from(bytes).includes(Buffer.from(segment).toString('base64')), name).toBe(false);
      }
      expect(Buffer.from(bytes).includes('CONFIDENTIAL'), name).toBe(false);
    }
  });

  it('names the file with fixed vocabulary only', () => {
    expect(zipFileName('F1', 'f1-tfdt-jump')).toBe('ghost-stream-f1-f1-tfdt-jump.zip');
    expect(zipFileName('F5', '../Board Q4/ü')).toBe('ghost-stream-f5-board-q4.zip');
    expect(zipFileName('F2', '///')).toBe('ghost-stream-f2-recipe.zip');
  });

  it('reports a failed download as a typed result', async () => {
    const { deps } = makeDeps({
      downloadBytes: () => {
        throw new Error('blocked');
      },
    });
    expect(await exportZip(zipInput('F1'), deps)).toMatchObject({ kind: 'download-failed', message: 'blocked' });
  });
});

// ---------------------------------------------------------------------------------------------
// Issue Markdown

function issueInput(faultId: FaultId, records: TelemetryCollector['records'], caseId?: string) {
  const c = caseModel(faultId, caseId);
  const descriptor = getExperiment(faultId).cases.find((d) => d.id === c.caseId)!;
  return {
    fault: faultId,
    recipe: c.recipe,
    patchDiff: patchOf(faultId, c).diff,
    findings: c.findings,
    records,
    signature: descriptor.signature,
    playerIds: descriptor.playerIds,
  };
}

describe('exportIssueMarkdown', () => {
  it('labels every evidence item with its layer and says reproduced only for matching player evidence', async () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    recordHole(collector, 'right', '1.7.4');
    const { deps, copies } = makeDeps();
    const result = await exportIssueMarkdown(issueInput('F1', collector.records), deps);

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.observed).toBe(true);
    expect(result.hlsVersion).toBe('1.7.4');
    expect(copies).toEqual([result.markdown]);
    const md = result.markdown;
    expect(md).toContain('**[structural]**');
    expect(md).toContain('**[player]**');
    expect(md).toContain('**[observable]**');
    expect(md).toContain('was reproduced in real playback');
    expect(md).toContain('`1.7.4`');
    expect(md).toContain('segments[1].discontinuity');
    expect(md).toContain('`#p1.f1-tfdt-jump.1.0.0`');
    expect(md).toContain('Chrome 126');
    // Trace comes from the recorded frame, with the buffered ranges sampled before it.
    expect(md).toContain('| 0 | 1.900 |');
    expect(md).toContain('0.000-2.000, 3.250-5.250');
  });

  it('never says reproduced without a matching player or observable record', async () => {
    const { deps } = makeDeps();
    const empty = await exportIssueMarkdown(issueInput('F1', []), deps);
    expect(empty.kind).toBe('ok');
    if (empty.kind !== 'ok') return;
    expect(empty.observed).toBe(false);
    expect(empty.markdown).toContain('structurally present and not observed');
    expect(empty.markdown).not.toMatch(/reproduced/i);
    expect(empty.markdown).toContain('**[structural]**');
    expect(empty.markdown).not.toContain('**[player]**');

    // Real records that do not match the signature (a continuous timeline) change nothing.
    const collector = new TelemetryCollector({ now: () => 1 });
    TEXT_ONLY_RECORDS(collector, 'right');
    const noMatch = await exportIssueMarkdown(issueInput('F1', collector.records), deps);
    expect(noMatch.kind === 'ok' && noMatch.observed).toBe(false);
    if (noMatch.kind === 'ok') {
      expect(noMatch.markdown).not.toMatch(/reproduced/i);
      expect(noMatch.markdown).toContain('did not match the fault signature');
    }

    // Records of another experiment's player never label F1.
    const other = new TelemetryCollector({ now: () => 1 });
    recordHole(other, 'f5-boundary-1.7.4', '1.7.4');
    const wrongPlayer = await exportIssueMarkdown(issueInput('F1', other.records), deps);
    expect(wrongPlayer.kind === 'ok' && wrongPlayer.observed).toBe(false);
  });

  it('never says reproduced for an experiment without an honest signature, even with records', async () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    recordHole(collector, 'f3-ghost', '1.7.4');
    const { deps } = makeDeps();
    const result = await exportIssueMarkdown(issueInput('F3', collector.records), deps);
    expect(result.kind === 'ok' && result.observed).toBe(false);
    if (result.kind === 'ok') {
      expect(result.markdown).not.toMatch(/reproduced/i);
      expect(result.markdown).toContain('no fault signature is defined for this experiment');
    }
  });

  it('reports the runtime that has data, and falls back to the newest pinned runtime', async () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    recordHole(collector, 'right', '1.6.13');
    const { deps } = makeDeps();
    const withData = await exportIssueMarkdown(issueInput('F1', collector.records), deps);
    expect(withData.kind === 'ok' && withData.hlsVersion).toBe('1.6.13');
    const without = await exportIssueMarkdown({ ...issueInput('F1', []), preferredRuntime: '1.6.13' }, deps);
    expect(without.kind === 'ok' && without.hlsVersion).toBe('1.6.13');
    const fallback = await exportIssueMarkdown(issueInput('F1', []), deps);
    expect(fallback.kind === 'ok' && fallback.hlsVersion).toBe('1.7.4');
  });

  it('is deterministic and carries no URL or file name', async () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    recordHole(collector, 'right', '1.7.4');
    const { deps } = makeDeps();
    const a = await exportIssueMarkdown(issueInput('F2', collector.records), deps);
    const b = await exportIssueMarkdown(issueInput('F2', collector.records), deps);
    expect(a.kind === 'ok' && b.kind === 'ok' && a.markdown === b.markdown).toBe(true);
    if (a.kind === 'ok') {
      expect(a.markdown).not.toMatch(/https?:\/\/(?!github\.com\/video-dev\/hls\.js\/)/);
      expect(a.markdown).not.toMatch(/\.m4s|\.mp4|CONFIDENTIAL/);
    }
  });

  it('thins a long trace at an even stride and keeps the first and last frame', () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    const video = new FakeVideo();
    collector.attachMedia(video, { playerId: 'right', runtimeVersion: '1.7.4' });
    for (let i = 0; i < 100; i++) video.present(i / 10);
    const trace = buildTrace(collector.records);
    expect(trace).toHaveLength(40);
    expect(trace[0]!.mediaTime).toBe(0);
    expect(trace[39]!.mediaTime).toBe(9.9);
  });

  it('builds the input with the right link, patch diff and runtime', () => {
    const c = caseModel('F1');
    const built = buildIssueInput({ ...issueInput('F1', []), browser: describeBrowser('Mozilla/5.0 Firefox/130.0') });
    expect(built.input.recipeLink).toBe('#p1.f1-tfdt-jump.1.0.0');
    expect(built.input.browser).toBe('Firefox 130');
    expect(built.input.candidatePatchDiff.field).toBe('segments[1].discontinuity');
    expect(recipeLinkFor(c.recipe)).toBe('#p1.f1-tfdt-jump.1.0.0');
    expect(describeBrowser('curl/8')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// Browser helpers

describe('downloadBytes and copyText', () => {
  it('downloads through a Blob, an object URL and an anchor click, then revokes the URL', () => {
    const anchor = { href: '', download: '', rel: '', style: { display: '' }, click: vi.fn(), remove: vi.fn() };
    const deferred: Array<() => void> = [];
    const revoked: string[] = [];
    let blob: Blob | null = null;
    const deps: DownloadDeps = {
      createObjectURL: (b) => {
        blob = b;
        return 'blob:test';
      },
      revokeObjectURL: (url) => revoked.push(url),
      createAnchor: () => anchor as unknown as HTMLAnchorElement,
      appendAnchor: vi.fn(),
      defer: (fn) => deferred.push(fn),
    };
    downloadBytes('pack.zip', Uint8Array.of(1, 2, 3), ZIP_MIME, deps);
    expect(anchor.href).toBe('blob:test');
    expect(anchor.download).toBe('pack.zip');
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect((blob as Blob | null)?.size).toBe(3);
    expect((blob as Blob | null)?.type).toBe(ZIP_MIME);
    expect(revoked).toEqual([]);
    deferred.forEach((fn) => fn());
    expect(revoked).toEqual(['blob:test']);
    expect(MARKDOWN_MIME).toContain('text/markdown');
  });

  it('copies through the clipboard, falls back to selection copy, and returns false when both fail', async () => {
    const legacy = vi.fn(() => true);
    const ok: CopyDeps = { writeText: vi.fn(async () => undefined), legacyCopy: legacy };
    expect(await copyText('a', ok)).toBe(true);
    expect(legacy).not.toHaveBeenCalled();

    const denied: CopyDeps = {
      writeText: async () => {
        throw new Error('denied');
      },
      legacyCopy: legacy,
    };
    expect(await copyText('a', denied)).toBe(true);
    expect(legacy).toHaveBeenCalledTimes(1);

    expect(await copyText('a', { writeText: null, legacyCopy: () => false })).toBe(false);
    expect(
      await copyText('a', {
        writeText: null,
        legacyCopy: () => {
          throw new Error('x');
        },
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// The gate UI

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function Providers(props: { collector: TelemetryCollector; deps: Partial<ExportDeps>; children: ReactNode }) {
  return (
    <TelemetryProvider collector={props.collector}>
      <InitialStateProvider value={{ status: 'ready', state }}>
        <ExportDepsProvider deps={props.deps}>{props.children}</ExportDepsProvider>
      </InitialStateProvider>
    </TelemetryProvider>
  );
}

async function mountPanel(deps: Partial<ExportDeps>, collector = new TelemetryCollector({ now: () => 1 })) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <WorkbenchProvider>
        <Providers collector={collector} deps={deps}>
          <ExperimentPanel />
        </Providers>
      </WorkbenchProvider>,
    );
  });
  mounted.push({ root, container });
  return { container, collector };
}

const emptySource: PerformanceSource = { getEntries: () => [] };

async function mountShell(deps: Partial<ExportDeps>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ExportDepsProvider deps={deps}>
        <AppShell
          store={createWorkbenchStore()}
          loadInitialState={async () => state}
          performanceSource={emptySource}
          origin="http://localhost:3000"
        />
      </ExportDepsProvider>,
    );
  });
  mounted.push({ root, container });
  return { container };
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
const EXPORT_IDS = ['export-url-hash', 'export-zip', 'export-issue'] as const;
const exportButtons = (c: HTMLElement) => EXPORT_IDS.map((id) => must<HTMLButtonElement>(c, id));

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;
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
  // The assertion every UI test shares: no export path touched the network.
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(xhrSpy).not.toHaveBeenCalled();
});

describe('DisclosureGate', () => {
  it('keeps the three exports disabled until the disclosure is confirmed, and says why', async () => {
    const { deps } = makeDeps();
    const { container } = await mountPanel(deps);
    const gate = must(container, 'disclosure-gate');
    expect(gate.getAttribute('data-gate-state')).toBe('unconfirmed');
    const hint = must(container, 'export-hint');
    expect(hint.textContent).toBe(GATE_HINT_UNCONFIRMED);
    for (const button of exportButtons(container)) {
      expect(button.disabled).toBe(true);
      expect(button.getAttribute('aria-describedby')).toBe(hint.id);
    }
    expect(exportButtons(container).map((b) => b.textContent)).toEqual([
      'Copy URL hash',
      'Download Repro Pack (.zip)',
      'Copy GitHub Issue Markdown',
    ]);

    const confirm = must(container, 'gate-confirm');
    expect(confirm.getAttribute('role')).toBe('checkbox');
    expect(confirm.getAttribute('aria-checked')).toBe('false');
    const count = caseModel('F1').disclosure.length;
    expect(confirm.textContent).toBe(`I confirm this timing is public: ${count} values incl. baseShift will be disclosed`);

    await click(confirm);
    expect(confirm.getAttribute('aria-checked')).toBe('true');
    expect(gate.getAttribute('data-gate-state')).toBe('confirmed');
    expect(hint.textContent).toBe(GATE_HINT_CONFIRMED);
    for (const button of exportButtons(container)) expect(button.disabled).toBe(false);

    await click(confirm);
    expect(gate.getAttribute('data-gate-state')).toBe('unconfirmed');
    for (const button of exportButtons(container)) expect(button.disabled).toBe(true);
  });

  it('starts unconfirmed again when the selected experiment changes, and does not bring the old confirmation back', async () => {
    const { deps } = makeDeps();
    const { container } = await mountPanel(deps);
    await click(must(container, 'gate-confirm'));
    expect(must(container, 'disclosure-gate').getAttribute('data-gate-state')).toBe('confirmed');

    await click(must(container, 'experiment-F5'));
    expect(must(container, 'disclosure-gate').getAttribute('data-fault')).toBe('F5');
    expect(must(container, 'disclosure-gate').getAttribute('data-gate-state')).toBe('unconfirmed');
    for (const button of exportButtons(container)) expect(button.disabled).toBe(true);

    await click(must(container, 'experiment-F1'));
    expect(must(container, 'disclosure-gate').getAttribute('data-gate-state')).toBe('unconfirmed');
  });

  it('offers a case choice for F5, and a new case is a new disclosure', async () => {
    const { deps } = makeDeps();
    const { container } = await mountPanel(deps);
    await click(must(container, 'experiment-F5'));
    const select = must<HTMLSelectElement>(container, 'gate-case');
    expect(select.options.length).toBe(2);
    await click(must(container, 'gate-confirm'));
    expect(must(container, 'disclosure-gate').getAttribute('data-gate-state')).toBe('confirmed');
    await act(async () => {
      select.value = 'boundary-2s';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(must(container, 'disclosure-gate').getAttribute('data-case')).toBe('boundary-2s');
    expect(must(container, 'disclosure-gate').getAttribute('data-gate-state')).toBe('unconfirmed');
    // F1 has a single case, so no choice is shown.
    await click(must(container, 'experiment-F1'));
    expect(q(container, 'gate-case')).toBeNull();
  });

  it('copies the F1 URL hash after confirmation and shows it', async () => {
    const { deps, copies } = makeDeps();
    const { container } = await mountPanel(deps);
    await click(must(container, 'gate-confirm'));
    await click(must(container, 'export-url-hash'));
    expect(copies).toEqual(['https://ghost.example/app/#p1.f1-tfdt-jump.1.0.0']);
    const result = must(container, 'export-result');
    expect(result.getAttribute('data-result')).toBe('ok');
    expect(result.getAttribute('data-tone')).toBe('ok');
    expect(result.textContent).toContain('#p1.f1-tfdt-jump.1.0.0');
    expect(must(container, 'export-feedback').getAttribute('aria-live')).toBe('polite');

    // Revoking hides the result of the earlier confirmation.
    await click(must(container, 'gate-confirm'));
    expect(q(container, 'export-result')).toBeNull();
    await click(must(container, 'gate-confirm'));
    expect(q(container, 'export-result')).toBeNull();
  });

  it('shows a crimson refusal and downloads nothing when the runtimes are not bundled', async () => {
    const { deps, downloads } = makeDeps({
      loadRuntimeBundle: async () => ({ kind: 'runtime-not-bundled', version: '1.6.13', reason: 'runtime file is not part of this build' }),
    });
    const { container } = await mountPanel(deps);
    await click(must(container, 'gate-confirm'));
    await click(must(container, 'export-zip'));
    const result = must(container, 'export-result');
    expect(result.getAttribute('data-result')).toBe('runtime-not-bundled');
    expect(result.getAttribute('data-tone')).toBe('error');
    expect(result.getAttribute('role')).toBe('alert');
    expect(result.textContent).toContain('is not bundled');
    expect(downloads).toEqual([]);
  });

  it('downloads the pack and shows the file name after a confirmed ZIP export', async () => {
    const { deps, downloads } = makeDeps();
    const { container } = await mountPanel(deps);
    await click(must(container, 'gate-confirm'));
    await click(must(container, 'export-zip'));
    expect(downloads.map((d) => d.fileName)).toEqual(['ghost-stream-f1-f1-tfdt-jump.zip']);
    expect(must(container, 'export-result').getAttribute('data-result')).toBe('ok');
    expect(must(container, 'export-result').textContent).toContain('ghost-stream-f1-f1-tfdt-jump.zip');
  });

  it('copies issue Markdown that says structurally present, not observed, before any playback, with a preview', async () => {
    const { deps, copies, downloads } = makeDeps();
    const { container } = await mountPanel(deps);
    await click(must(container, 'gate-confirm'));
    await click(must(container, 'export-issue'));
    expect(copies).toHaveLength(1);
    expect(copies[0]).toContain('structurally present and not observed');
    expect(copies[0]).not.toMatch(/reproduced/i);
    expect(must(container, 'export-result').textContent).toContain('structurally present, not observed');
    expect(must<HTMLTextAreaElement>(container, 'issue-markdown').value).toBe(copies[0]);
    await click(must(container, 'issue-download'));
    expect(downloads.map((d) => [d.fileName, d.mime])).toEqual([['ghost-stream-f1-issue.md', MARKDOWN_MIME]]);
  });

  it('uses the recorded telemetry for the issue and labels F1 observed only with matching evidence', async () => {
    const collector = new TelemetryCollector({ now: () => 1 });
    recordHole(collector, 'right', '1.7.4');
    const { deps, copies } = makeDeps();
    const { container } = await mountPanel(deps, collector);
    await click(must(container, 'gate-confirm'));
    await click(must(container, 'export-issue'));
    expect(copies[0]).toContain('was reproduced in real playback');
    expect(must(container, 'export-result').textContent).toContain('observed in playback');
  });

  it('keeps Play comparison and the evidence controls enabled while unconfirmed and after confirming', async () => {
    const { deps } = makeDeps();
    const { container } = await mountShell(deps);
    const controls = (): HTMLButtonElement[] => [
      must<HTMLButtonElement>(container, 'play-comparison'),
      must<HTMLButtonElement>(container, 'patch-toggle'),
      ...(['F1', 'F2', 'F3', 'F4', 'F5'] as const).map((id) => must<HTMLButtonElement>(container, `experiment-${id}`)),
    ];
    expect(must(container, 'disclosure-gate').getAttribute('data-gate-state')).toBe('unconfirmed');
    for (const control of controls()) expect(control.disabled).toBe(false);
    for (const button of exportButtons(container)) expect(button.disabled).toBe(true);

    await click(must(container, 'gate-confirm'));
    expect(must(container, 'disclosure-gate').getAttribute('data-gate-state')).toBe('confirmed');
    for (const control of controls()) expect(control.disabled).toBe(false);
    for (const button of exportButtons(container)) expect(button.disabled).toBe(false);
    expect(must(container, 'play-comparison').textContent).toBe('⚡ Play Live Fault Comparison');
  });
});

// ---------------------------------------------------------------------------------------------
// Static checks

const SRC = join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe('static boundaries', () => {
  const gateReaders = /from ['"][^'"]*\/export(\/[^'"]*)?['"]|useDisclosureGate|disclosure-gate|DisclosureGate/;

  it('keeps the gate state out of playback, the hero, the conduit, the evidence view and the experiment panel', () => {
    const files = [
      ...['engine', 'conduit', 'experiments', 'telemetry', 'player', 'virtual-fs', 'comparator', 'sources', 'app-data', 'runtime'].flatMap(
        (dir) => sourceFiles(join(SRC, dir)),
      ),
      ...readdirSync(join(SRC, 'ui'))
        .filter((n) => /^(hero|chamber-|conduit-|live-lanes|engine-panels|video-slots|runtime-switcher|cross-origin|evidence-legend)/.test(n))
        .map((n) => join(SRC, 'ui', n)),
    ];
    expect(files.length).toBeGreaterThan(30);
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), relative(SRC, file)).not.toMatch(gateReaders);
    }
  });

  it('lets the experiment panel mention only the slot, never the gate state or the export barrel', () => {
    const panel = readFileSync(join(SRC, 'ui', 'experiment-panel.tsx'), 'utf8');
    expect(panel).not.toMatch(/useDisclosureGate|from ['"]\.\.\/export|reduceDisclosure|INITIAL_DISCLOSURE_STATE/);
    expect(panel).toContain('<DisclosureGateSlot faultId={selected} />');
  });

  it('has no network call and no grafter call anywhere in the export code', () => {
    for (const file of sourceFiles(join(SRC, 'export'))) {
      const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      expect(text, relative(SRC, file)).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|new EventSource/);
      expect(text, relative(SRC, file)).not.toMatch(/graftGhostStream|parsePlaylist|extractRecipe|buildParsedCustomerStream/);
    }
  });
});

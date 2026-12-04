import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractMdatPayloads,
  isParseError,
  isTypedError,
  loadDonorTemplate,
  parseInitSegment,
  parseMediaSegment,
  sha256Hex,
} from '@ghost-stream/core';
import type { DonorManifest } from '@ghost-stream/core';
import {
  GHOST_PLAYLIST_URL,
  PATCHED_PLAYLIST_URL,
  SAMPLE_LABEL,
  SAMPLE_PLAYLIST_URL,
  buildInitialState,
  loadDonorTemplates,
  loadRuntimeFiles,
} from '../app-data';
import type { InitialState, VfsMap } from '../app-data';
import { loadManifestJson, loadRuntimeBytes } from '../runtime/assets';
import type { RuntimeVersion } from '../runtime/assets';

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const countTag = (text: string, tag: string): number => text.split('\n').filter((l) => l.trim() === tag).length;

async function initialState(): Promise<InitialState> {
  const state = await buildInitialState();
  if (isTypedError(state)) throw new Error(`initial state failed: ${JSON.stringify(state)}`);
  return state;
}

/** SHA-256 of the first `mdat` payload of each `.m4s` in `vfs` under `dir`, in segment order. */
function mdatHashes(vfs: VfsMap, dir: string, count: number): string[] {
  const init = parseInitSegment(vfs.get(`${dir}/init.mp4`)!);
  if (isParseError(init)) throw new Error('init does not parse');
  const hashes: string[] = [];
  for (let i = 1; i <= count; i++) {
    const bytes = vfs.get(`${dir}/s${i}.m4s`)!;
    const parsed = parseMediaSegment(bytes, init);
    if (isParseError(parsed)) throw new Error(`s${i}.m4s does not parse`);
    hashes.push(sha256Hex(extractMdatPayloads(parsed, bytes)[0]!));
  }
  return hashes;
}

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn(() => Promise.reject(new Error('network is forbidden in this test')));
  xhrSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('XMLHttpRequest', xhrSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadDonorTemplates', () => {
  it('builds verified templates for both public donors', async () => {
    const donors = await loadDonorTemplates();
    if (isTypedError(donors)) throw new Error(`donors failed: ${donors.kind}`);
    expect(Object.keys(donors.byId).sort()).toEqual(['donor-av-beat', 'donor-video-2s']);
    expect(donors.byId['donor-video-2s'].segments).toHaveLength(4);
    expect(donors.byId['donor-av-beat'].hasAudio).toBe(true);
  });

  it('refuses the confidential sample as a donor id', async () => {
    const manifest = await loadManifestJson();
    if (isTypedError(manifest)) throw new Error('manifest unavailable');
    const result = loadDonorTemplate(manifest, 'sample-confidential-board', new Uint8Array(), []);
    expect(result).toEqual({ kind: 'UnknownDonorError', donorId: 'sample-confidential-board' });
  });

  it('surfaces a typed integrity error instead of throwing when the manifest hash is wrong', async () => {
    const manifest = (await loadManifestJson()) as DonorManifest;
    const bad: DonorManifest = structuredClone(manifest);
    bad.donors['donor-video-2s']!.initSha256 = '0'.repeat(64);
    const donors = await loadDonorTemplates();
    if (isTypedError(donors)) throw new Error('donors unavailable');
    const donor = donors.byId['donor-video-2s'];
    expect(loadDonorTemplate(bad, 'donor-video-2s', donor.initBytes, donor.segments)).toEqual({
      kind: 'DonorIntegrityError',
      file: 'init.mp4',
    });
  });
});

describe('buildInitialState', () => {
  it('builds without error', async () => {
    const state = await initialState();
    expect(state.sampleLabel).toBe('CONFIDENTIAL Q4 BOARD');
    expect(SAMPLE_LABEL).toBe(state.sampleLabel);
    expect(state.recipe.faultExperiment).toBe('F1');
    expect(state.recipe.donorId).toBe('donor-video-2s');
    expect(state.ghostOutput.donorId).toBe('donor-video-2s');
  });

  it('ghost F1 playlist has no discontinuity and the patched one has exactly one', async () => {
    const state = await initialState();
    const ghost = decode(state.ghostVfs.get(GHOST_PLAYLIST_URL)!);
    const patched = decode(state.patchedVfs.get(PATCHED_PLAYLIST_URL)!);
    expect(countTag(ghost, '#EXT-X-DISCONTINUITY')).toBe(0);
    expect(countTag(patched, '#EXT-X-DISCONTINUITY')).toBe(1);
  });

  it('lays out the expected paths for every set with consistent relative URIs', async () => {
    const state = await initialState();
    const expected = (dir: string): string[] =>
      ['index.m3u8', 'init.mp4', 's1.m4s', 's2.m4s', 's3.m4s', 's4.m4s'].map((f) => `${dir}/${f}`);
    expect([...state.sampleVfs.keys()].sort()).toEqual(expected('sample'));
    expect([...state.ghostVfs.keys()].sort()).toEqual(expected('ghost'));
    expect([...state.patchedVfs.keys()].sort()).toEqual(expected('patched'));
    expect(state.playlistUrls).toEqual({
      sample: SAMPLE_PLAYLIST_URL,
      ghost: GHOST_PLAYLIST_URL,
      patched: PATCHED_PLAYLIST_URL,
    });

    // Every URI in each playlist, resolved against the playlist's folder, is a VFS key.
    for (const [vfs, url] of [
      [state.sampleVfs, SAMPLE_PLAYLIST_URL],
      [state.ghostVfs, GHOST_PLAYLIST_URL],
      [state.patchedVfs, PATCHED_PLAYLIST_URL],
    ] as const) {
      const dir = url.slice(0, url.lastIndexOf('/'));
      const uris = decode(vfs.get(url)!)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '' && !l.startsWith('#'));
      const mapUri = /#EXT-X-MAP:URI="([^"]+)"/.exec(decode(vfs.get(url)!))![1]!;
      expect(uris).toHaveLength(4);
      for (const uri of [mapUri, ...uris]) expect(vfs.has(`${dir}/${uri}`)).toBe(true);
    }
  });

  it('stores the sample bytes unchanged and keeps them out of the donor templates', async () => {
    const state = await initialState();
    const manifest = (await loadManifestJson()) as DonorManifest;
    const sampleEntry = manifest.samples!['sample-confidential-board'] as { initSha256: string };
    expect(sha256Hex(state.sampleVfs.get('sample/init.mp4')!)).toBe(sampleEntry.initSha256);
    expect(Object.keys(state.donors.byId)).not.toContain('sample-confidential-board');
    // The sample's mdat differs from the public donor's, so no donor template carries sample bytes.
    expect(mdatHashes(state.sampleVfs, 'sample', 4)).not.toEqual(mdatHashes(state.ghostVfs, 'ghost', 4));
  });

  it('serves ghost and patched mdat payloads that match the public donor manifest hashes', async () => {
    const state = await initialState();
    const manifest = (await loadManifestJson()) as DonorManifest;
    const expected = manifest.donors['donor-video-2s']!.segments.map((s) => s.mdatSha256);
    expect(mdatHashes(state.ghostVfs, 'ghost', 4)).toEqual(expected);
    expect(mdatHashes(state.patchedVfs, 'patched', 4)).toEqual(expected);
  });

  it('never calls fetch or XMLHttpRequest', async () => {
    await initialState();
    await loadDonorTemplates();
    await loadRuntimeFiles();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
  });
});

describe('runtime file loader', () => {
  it('returns a typed runtime-not-bundled value for a runtime that is not part of the build', async () => {
    const result = await loadRuntimeBytes('0.0.0' as RuntimeVersion);
    expect(result).toEqual({
      kind: 'runtime-not-bundled',
      version: '0.0.0',
      reason: 'unknown runtime version',
    });
  });

  it('returns both pinned runtimes keyed by pack file name when bundled', async () => {
    const files = await loadRuntimeFiles();
    if (isTypedError(files)) throw new Error(`runtime failed: ${JSON.stringify(files)}`);
    expect(Object.keys(files).sort()).toEqual(['hls-1.6.13.min.js', 'hls-1.7.4.min.js']);
  });
});

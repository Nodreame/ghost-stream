import { describe, expect, it } from 'vitest';
import { isTypedError, loadDonorTemplate, sha256Hex } from '@ghost-stream/core';
import {
  ASSET_IDS,
  RUNTIME_FILE_NAMES,
  loadDonorBytes,
  loadManifestJson,
  loadRuntimeBundle,
  loadRuntimeBytes,
  loadRuntimeScriptUrl,
} from '../runtime/assets';

describe('bundled donor assets', () => {
  it('loads the manifest with donors and the confidential sample', async () => {
    const manifest = await loadManifestJson();
    if (isTypedError(manifest)) throw new Error(`manifest failed: ${manifest.kind}`);
    expect(manifest.schemaVersion).toBe(1);
    expect(Object.keys(manifest.donors).sort()).toEqual(['donor-av-beat', 'donor-video-2s']);
    expect(Object.keys(manifest.samples ?? {})).toEqual(['sample-confidential-board']);
  });

  it.each(ASSET_IDS)('loads %s with init, playlist, and all segments non-empty', async (id) => {
    const set = await loadDonorBytes(id);
    if (isTypedError(set)) throw new Error(`${id} failed: ${set.kind}`);
    expect(set.initBytes.length).toBeGreaterThan(0);
    expect(set.segments).toHaveLength(4);
    for (const segment of set.segments) expect(segment.length).toBeGreaterThan(0);
    expect(set.files['index.m3u8']!.length).toBeGreaterThan(0);
  });

  it.each(['donor-video-2s', 'donor-av-beat'])('delivers %s bytes intact (hashes validate in Core)', async (id) => {
    const manifest = await loadManifestJson();
    const set = await loadDonorBytes(id);
    if (isTypedError(manifest) || isTypedError(set)) throw new Error('assets unavailable');
    expect(sha256Hex(set.initBytes)).toBe(manifest.donors[id]!.initSha256);
    const template = loadDonorTemplate(manifest, id, set.initBytes, set.segments);
    expect(isTypedError(template)).toBe(false);
  });

  it('returns typed errors for unknown ids', async () => {
    expect(await loadDonorBytes('not-a-donor')).toEqual({ kind: 'unknown-asset', id: 'not-a-donor' });
  });
});

describe('pinned hls.js runtimes', () => {
  it.each([
    ['1.7.4', '1.6.13'],
    ['1.6.13', '1.7.4'],
  ] as const)('runtime %s is bundled as bytes and does not contain %s', async (version, other) => {
    const bytes = await loadRuntimeBytes(version);
    if (isTypedError(bytes)) throw new Error(`runtime ${version} failed: ${bytes.reason}`);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBeGreaterThan(100_000);
    const text = new TextDecoder('latin1').decode(bytes);
    expect(text).toContain(`"${version}"`);
    expect(text).not.toContain(`"${other}"`);
  });

  it('exposes a same-origin script URL for each runtime', async () => {
    for (const version of ['1.6.13', '1.7.4'] as const) {
      const url = await loadRuntimeScriptUrl(version);
      expect(typeof url).toBe('string');
      expect(url as string).not.toMatch(/^https?:\/\//);
    }
  });

  it('builds a runtimeBundle keyed by the pack file names', async () => {
    const bundle = await loadRuntimeBundle();
    if (isTypedError(bundle)) throw new Error(`bundle failed: ${bundle.reason}`);
    expect(Object.keys(bundle).sort()).toEqual(Object.values(RUNTIME_FILE_NAMES).sort());
  });
});

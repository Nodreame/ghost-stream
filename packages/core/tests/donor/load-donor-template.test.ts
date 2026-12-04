import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../../src/donor/index.js';
import type { DonorManifest } from '../../src/donor/index.js';
import { isTypedError } from '../../src/errors.js';
import { parseMediaSegment, isParseError } from '../../src/isobmff/index.js';
import { getDonorFixture, getSampleFixture, loadDonorFixtures } from '../helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;

function copy(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

describe('loadDonorTemplate', () => {
  it.each(Object.keys(manifest.donors))('loads %s with matching hashes', (id) => {
    const asset = getDonorFixture(id);
    const result = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
    expect(isTypedError(result)).toBe(false);
    if (isTypedError(result)) return;
    expect(result.id).toBe(id);
    expect(result.segmentDurationSec).toBe(asset.segmentDurationSec);
    expect(result.videoTimescale).toBe(asset.videoTimescale);
    expect(result.hasAudio).toBe(asset.hasAudio);
    expect(result.initBytes).toBe(asset.initBytes);
    expect(result.segments).toEqual(asset.segments);
  });

  it('rejects a samples ID with UnknownDonorError naming the ID', () => {
    const sampleId = Object.keys(manifest.samples ?? {})[0]!;
    const sample = getSampleFixture(sampleId);
    expect(loadDonorTemplate(manifest, sampleId, sample.initBytes, sample.segments)).toEqual({
      kind: 'UnknownDonorError',
      donorId: sampleId,
    });
  });

  it('rejects an unknown ID, including Object.prototype keys', () => {
    const asset = getDonorFixture('donor-video-2s');
    for (const id of ['nope', 'constructor', '__proto__']) {
      expect(loadDonorTemplate(manifest, id, asset.initBytes, asset.segments)).toEqual({
        kind: 'UnknownDonorError',
        donorId: id,
      });
    }
  });

  it('returns DonorIntegrityError naming init.mp4 when an init byte is flipped', () => {
    const asset = getDonorFixture('donor-video-2s');
    const init = copy(asset.initBytes);
    init[init.length - 1]! ^= 0x01;
    expect(loadDonorTemplate(manifest, asset.id, init, asset.segments)).toEqual({
      kind: 'DonorIntegrityError',
      file: 'init.mp4',
    });
  });

  it('returns DonorIntegrityError naming the segment when an mdat byte is flipped', () => {
    const asset = getDonorFixture('donor-av-beat');
    const segments = asset.segments.map(copy);
    const target = segments[2]!;
    const parsed = parseMediaSegment(target);
    expect(isParseError(parsed)).toBe(false);
    if (isParseError(parsed)) return;
    const range = parsed.mdatRanges[0]!;
    target[range.start + 3]! ^= 0x80;
    expect(loadDonorTemplate(manifest, asset.id, asset.initBytes, segments)).toEqual({
      kind: 'DonorIntegrityError',
      file: asset.entry.segments[2]!.file,
    });
  });

  it('returns DonorIntegrityError for a missing or extra segment', () => {
    const asset = getDonorFixture('donor-video-2s');
    expect(
      loadDonorTemplate(manifest, asset.id, asset.initBytes, asset.segments.slice(0, 3)),
    ).toEqual({ kind: 'DonorIntegrityError', file: asset.entry.segments[3]!.file });
    expect(
      loadDonorTemplate(manifest, asset.id, asset.initBytes, [...asset.segments, asset.segments[0]!]),
    ).toMatchObject({ kind: 'DonorIntegrityError' });
  });

  it('returns DonorIntegrityError instead of throwing on garbage segment bytes', () => {
    const asset = getDonorFixture('donor-video-2s');
    const segments = asset.segments.slice();
    segments[0] = new Uint8Array([1, 2, 3]);
    expect(loadDonorTemplate(manifest, asset.id, asset.initBytes, segments)).toEqual({
      kind: 'DonorIntegrityError',
      file: asset.entry.segments[0]!.file,
    });
  });
});

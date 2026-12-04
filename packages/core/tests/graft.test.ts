import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../src/donor/index.js';
import { isTypedError } from '../src/errors.js';
import { GHOST_INIT_FILE, graftGhostStream, ghostSegmentFileName } from '../src/graft.js';
import type { GhostStreamOutput } from '../src/graft.js';
import { sha256Hex } from '../src/hash/sha256.js';
import {
  extractMdatPayloads,
  isParseError,
  parseInitSegment,
  parseMediaSegment,
} from '../src/isobmff/index.js';
import type { ParsedSegment } from '../src/isobmff/index.js';
import type { TimelineRecipe } from '../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from './helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;

function donorTemplate(id: string): DonorTemplate {
  const asset = getDonorFixture(id);
  const t = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

const R = (num: bigint, den = 1n) => ({ num, den });

/** F1-shaped recipe on donor-video-2s: recipe timescale 90000, tfdt 0, 3.25, 5.25, 7.25 s. */
function videoRecipe(overrides: Partial<TimelineRecipe> = {}): TimelineRecipe {
  return {
    schemaVersion: 1,
    recipeVersion: '1.0.0',
    faultExperiment: 'F1',
    donorId: 'donor-video-2s',
    baseShift: R(0n),
    tracks: [{ trackId: 1, timescale: 90000, tickBoundaries: [0n, 292500n, 472500n, 652500n] }],
    segments: [0, 1, 2, 3].map(() => ({
      extinf: R(2n),
      sampleDurationTotal: 180000n,
      discontinuity: false,
      gap: false,
    })),
    ...overrides,
  };
}

/** F3-shaped recipe on donor-av-beat with the donor's own video/audio timing (+ audio offset ticks @48000). */
function avRecipe(audioOffsetTicks = 0n, overrides: Partial<TimelineRecipe> = {}): TimelineRecipe {
  const audio = [0n, 93184n, 185344n, 277504n].map((t) => t + audioOffsetTicks);
  return {
    schemaVersion: 1,
    recipeVersion: '1.0.0',
    faultExperiment: 'F3',
    donorId: 'donor-av-beat',
    baseShift: R(0n),
    tracks: [
      { trackId: 1, timescale: 90000, tickBoundaries: [0n, 174720n, 347520n, 520320n] },
      { trackId: 2, timescale: 48000, tickBoundaries: audio },
    ],
    segments: [174720n, 172800n, 172800n, 172800n].map((d) => ({
      extinf: R(48n, 25n),
      sampleDurationTotal: d,
      discontinuity: false,
      gap: false,
    })),
    f3: { offset: R(0n), drift: R(0n) },
    ...overrides,
  };
}

function ok(result: GhostStreamOutput | { kind: string }): GhostStreamOutput {
  if (isTypedError(result)) throw new Error(`graft failed: ${JSON.stringify(result)}`);
  return result;
}

function parseOut(output: GhostStreamOutput, index: number): ParsedSegment {
  const init = parseInitSegment(output.initSegment);
  if (isParseError(init)) throw new Error('init parse failed');
  const bytes = output.mediaSegments[index];
  if (bytes === null || bytes === undefined) throw new Error(`segment ${index} is absent`);
  const parsed = parseMediaSegment(bytes, init);
  if (isParseError(parsed)) throw new Error(`segment ${index} parse failed: ${parsed.message}`);
  return parsed;
}

function tfdts(output: GhostStreamOutput, trackId: number): bigint[] {
  return output.mediaSegments.map((_, i) => {
    const traf = parseOut(output, i).moofs[0]!.trafs.find((t) => t.trackId === trackId)!;
    return traf.tfdt.baseMediaDecodeTime;
  });
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

describe('graftGhostStream', () => {
  it('copies every mdat payload byte-for-byte: SHA-256 equals the manifest for donor-video-2s', () => {
    const donor = donorTemplate('donor-video-2s');
    const out = ok(graftGhostStream(videoRecipe(), donor));
    const entry = manifest.donors['donor-video-2s']!;
    expect(out.mediaSegments).toHaveLength(entry.segments.length);
    out.mediaSegments.forEach((bytes, i) => {
      const payloads = extractMdatPayloads(parseOut(out, i), bytes!);
      expect(payloads).toHaveLength(1);
      expect(sha256Hex(payloads[0]!)).toBe(entry.segments[i]!.mdatSha256);
    });
    // The init is the donor init minus udta/meta: same tracks, different bytes.
    const outInit = parseInitSegment(out.initSegment);
    const donorInit = parseInitSegment(donor.initBytes);
    if (isParseError(outInit) || isParseError(donorInit)) throw new Error('init parse failed');
    expect(outInit.tracks).toEqual(donorInit.tracks);
    expect(out.initSegment.length).toBeLessThan(donor.initBytes.length);
    expect(out.initSegment).not.toBe(donor.initBytes);
  });

  it('writes recipe tfdt quantized to the donor timescale and keeps donor sample durations', () => {
    const out = ok(graftGhostStream(videoRecipe(), donorTemplate('donor-video-2s')));
    expect(tfdts(out, 1)).toEqual([0n, 3250n, 5250n, 7250n]);
    expect(out.trackTimings[0]!.tfdtTicks).toEqual([0n, 3250n, 5250n, 7250n]);
    expect(out.trackTimings[0]!.donorTimescale).toBe(1000);
    expect(out.trackTimings[0]!.recipeTimescale).toBe(90000);
    expect(out.quantizationErrors).toEqual([R(0n), R(0n), R(0n), R(0n)]);
    expect(out.trackTimings[0]!.sampleDurationTicks).toEqual([2000n, 2000n, 2000n, 2000n]);
    for (let i = 0; i < 4; i++) {
      const samples = parseOut(out, i).moofs[0]!.trafs[0]!.truns.flatMap((r) => r.samples);
      expect(samples.reduce((a, s) => a + s.duration, 0n)).toBe(2000n);
    }
  });

  it('records the per-segment quantization error (round half up)', () => {
    // 270045 / 90000 s = 3.0005 s = 3000.5 ticks of 1/1000 s -> 3001, error -1/2.
    const recipe = videoRecipe({
      tracks: [{ trackId: 1, timescale: 90000, tickBoundaries: [0n, 270045n, 472500n, 652500n] }],
    });
    const out = ok(graftGhostStream(recipe, donorTemplate('donor-video-2s')));
    expect(tfdts(out, 1)[1]).toBe(3001n);
    expect(out.quantizationErrors[1]).toEqual(R(-1n, 2n));
  });

  it('subtracts one Common_Origin from every track', () => {
    const base = avRecipe();
    const shiftedTracks = base.tracks.map((t) => ({
      ...t,
      // Everything starts 1 second (in its own timescale) later; the origin is the earliest first tick.
      tickBoundaries: t.tickBoundaries.map((v) => v + BigInt(t.timescale)),
    }));
    const out = ok(graftGhostStream({ ...base, tracks: shiftedTracks }, donorTemplate('donor-av-beat')));
    const ref = ok(graftGhostStream(base, donorTemplate('donor-av-beat')));
    expect(out.baseShift.commonOrigin).toEqual(R(1n));
    expect(tfdts(out, 1)).toEqual(tfdts(ref, 1));
    expect(tfdts(out, 2)).toEqual(tfdts(ref, 2));
  });

  it('adds the recipe baseShift to all tracks and leaves the A/V delta unchanged', () => {
    // Video tick 1 is earlier than tick 0, so one second of baseShift is required.
    const tracks = [
      { trackId: 1, timescale: 90000, tickBoundaries: [90000n, 0n, 90000n, 180000n] },
      { trackId: 2, timescale: 48000, tickBoundaries: [48000n, 0n, 48000n, 96000n] },
    ];
    const donor = donorTemplate('donor-av-beat');
    const recipe = avRecipe(0n, { tracks });

    const tooSmall = graftGhostStream(recipe, donor);
    expect(tooSmall).toEqual({
      kind: 'BaseShiftTooSmallError',
      requiredMinimum: R(1n),
      reason: 'below-minimum',
      granularity: R(1n, 6000n),
    });

    const one = ok(graftGhostStream({ ...recipe, baseShift: R(1n) }, donor));
    // Origin is 1 s; (t - 1 s) is quantized, then 1 s of baseShift is added, so the ticks equal the recipe ticks.
    expect(tfdts(one, 1)).toEqual([90000n, 0n, 90000n, 180000n]);
    expect(tfdts(one, 2)).toEqual([48000n, 0n, 48000n, 96000n]);
    expect(one.baseShift.perTrackTicks).toEqual({ 1: 90000n, 2: 48000n });

    const two = ok(graftGhostStream({ ...recipe, baseShift: R(2n) }, donor));
    expect(two.baseShift.requiredMinimum).toEqual(R(1n));
    const delta = (o: GhostStreamOutput) =>
      tfdts(o, 1).map((v, k) => v * 48000n - tfdts(o, 2)[k]! * 90000n);
    expect(delta(two)).toEqual(delta(one));
    expect(tfdts(two, 1).map((v, k) => v - tfdts(one, 1)[k]!)).toEqual([90000n, 90000n, 90000n, 90000n]);
    expect(tfdts(two, 2).map((v, k) => v - tfdts(one, 2)[k]!)).toEqual([48000n, 48000n, 48000n, 48000n]);
  });

  it('rejects a baseShift that is not a multiple of 1/gcd(timescales)', () => {
    const result = graftGhostStream(avRecipe(0n, { baseShift: R(1n, 7n) }), donorTemplate('donor-av-beat'));
    expect(result).toEqual({
      kind: 'BaseShiftTooSmallError',
      requiredMinimum: R(0n),
      reason: 'not-a-multiple',
      granularity: R(1n, 6000n),
    });
  });

  it('applies an F3 audio offset only to the audio track', () => {
    const donor = donorTemplate('donor-av-beat');
    const ref = ok(graftGhostStream(avRecipe(), donor));
    const out = ok(graftGhostStream(avRecipe(4800n), donor));
    expect(tfdts(out, 1)).toEqual(tfdts(ref, 1));
    expect(tfdts(out, 2)).toEqual(tfdts(ref, 2).map((v) => v + 4800n));
    // The recipe equals the donor timing, so the donor mdat hashes also hold for the muxed donor.
    const entry = manifest.donors['donor-av-beat']!;
    out.mediaSegments.forEach((bytes, i) => {
      const payload = extractMdatPayloads(parseOut(out, i), bytes!)[0]!;
      expect(sha256Hex(payload)).toBe(entry.segments[i]!.mdatSha256);
    });
  });

  it('spreads a recipe sampleDurationTotal over the donor samples independently of EXTINF', () => {
    const recipe = videoRecipe();
    recipe.segments[1] = { ...recipe.segments[1]!, sampleDurationTotal: 270000n }; // 3 s of media, EXTINF stays 2 s
    const out = ok(graftGhostStream(recipe, donorTemplate('donor-video-2s')));
    expect(out.trackTimings[0]!.sampleDurationTicks).toEqual([2000n, 3000n, 2000n, 2000n]);
    const samples = parseOut(out, 1).moofs[0]!.trafs[0]!.truns.flatMap((r) => r.samples);
    expect(samples).toHaveLength(20);
    expect(samples.reduce((a, s) => a + s.duration, 0n)).toBe(3000n);
    expect(out.playlist.segments[1]!.extinf).toEqual(R(2n));
  });

  it('regenerates the playlist from the allowlisted tags with donor-relative URIs', () => {
    const recipe = videoRecipe();
    recipe.segments[1] = { ...recipe.segments[1]!, discontinuity: true };
    recipe.segments[2] = { ...recipe.segments[2]!, gap: true };
    const out = ok(graftGhostStream(recipe, donorTemplate('donor-video-2s')));
    expect(out.playlistText).toBe(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:1',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        `#EXT-X-MAP:URI="${GHOST_INIT_FILE}"`,
        '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXTINF:2.000,',
        's1.m4s',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.000,',
        's2.m4s',
        '#EXT-X-GAP',
        '#EXTINF:2.000,',
        's3.m4s',
        '#EXTINF:2.000,',
        's4.m4s',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'),
    );
    expect(out.segmentFileNames).toEqual([0, 1, 2, 3].map(ghostSegmentFileName));
    // The F1 recipe above has a +1.25 s tfdt jump and no discontinuity tag by default.
    expect(ok(graftGhostStream(videoRecipe(), donorTemplate('donor-video-2s'))).playlistText).not.toContain(
      'DISCONTINUITY',
    );
  });

  it('represents an omitted segment as null while the playlist still lists its URI', () => {
    const recipe = videoRecipe();
    recipe.segments[2] = { ...recipe.segments[2]!, sampleDurationTotal: 0n };
    const out = ok(graftGhostStream(recipe, donorTemplate('donor-video-2s')));
    expect(out.mediaSegments.map((m) => m === null)).toEqual([false, false, true, false]);
    expect(out.playlistText).toContain('s3.m4s');
    expect(out.playlistText).not.toContain('#EXT-X-GAP');
    expect(out.trackTimings[0]!.tfdtTicks[2]).toBe(5250n);
    expect(out.trackTimings[0]!.sampleDurationTicks[2]).toBe(0n);
  });

  it('is deterministic: the same inputs twice give byte-identical output', () => {
    const run = () => ok(graftGhostStream(videoRecipe(), donorTemplate('donor-video-2s')));
    const a = run();
    const b = run();
    expect(sameBytes(a.initSegment, b.initSegment)).toBe(true);
    expect(a.mediaSegments.every((m, i) => sameBytes(m, b.mediaSegments[i]!))).toBe(true);
    expect(a.playlistText).toBe(b.playlistText);
    expect(a.quantizationErrors).toEqual(b.quantizationErrors);
    // Repeat on the same template object as well.
    const donor = donorTemplate('donor-av-beat');
    const c = ok(graftGhostStream(avRecipe(4800n), donor));
    const d = ok(graftGhostStream(avRecipe(4800n), donor));
    expect(c.mediaSegments.every((m, i) => sameBytes(m, d.mediaSegments[i]!))).toBe(true);
  });

  it('does not modify the recipe or the donor, and returns an independent recipe copy', () => {
    const donor = donorTemplate('donor-video-2s');
    const before = donor.segments.map((s) => sha256Hex(s));
    const recipe = videoRecipe();
    const out = ok(graftGhostStream(recipe, donor));
    expect(donor.segments.map((s) => sha256Hex(s))).toEqual(before);
    expect(out.recipe).toEqual(recipe);
    expect(out.recipe).not.toBe(recipe);
    recipe.tracks[0]!.tickBoundaries[0] = 5n;
    expect(out.recipe.tracks[0]!.tickBoundaries[0]).toBe(0n);
  });

  it('contains no udta or meta box and no URL outside the donor mdat payloads', () => {
    const out = ok(graftGhostStream(videoRecipe(), donorTemplate('donor-video-2s')));
    // The donor mdat carries the x264 SEI string, which includes a URL, and is hash-pinned by the
    // manifest. Boxes and strings are therefore scanned in the init and in everything before the mdat payload.
    const files = [out.initSegment];
    out.mediaSegments.forEach((bytes, i) => files.push(bytes!.subarray(0, parseOut(out, i).mdatRanges[0]!.start)));
    for (const f of files) {
      const text = new TextDecoder('latin1').decode(f);
      expect(text).not.toContain('udta');
      expect(text).not.toMatch(/\bmeta\b/);
      expect(text).not.toMatch(/https?:\/\//);
    }
    for (const bytes of out.mediaSegments) {
      expect(new TextDecoder('latin1').decode(bytes!)).not.toContain('udta');
    }
    expect(out.playlistText).not.toMatch(/https?:|\//);
  });

  describe('typed errors', () => {
    it('returns SegmentCountMismatchError stating both counts', () => {
      const recipe = videoRecipe();
      recipe.segments.push({ ...recipe.segments[0]! });
      expect(graftGhostStream(recipe, donorTemplate('donor-video-2s'))).toEqual({
        kind: 'SegmentCountMismatchError',
        recipeCount: 5,
        donorCount: 4,
      });
    });

    it('returns WrongDonorForFaultError for an F3 recipe on any donor but donor-av-beat', () => {
      const recipe = videoRecipe({ faultExperiment: 'F3' });
      expect(graftGhostStream(recipe, donorTemplate('donor-video-2s'))).toEqual({
        kind: 'WrongDonorForFaultError',
        donorId: 'donor-video-2s',
        faultExperiment: 'F3',
      });
      // The recipe names the right donor but a different template is supplied.
      expect(graftGhostStream(avRecipe(), donorTemplate('donor-video-2s'))).toEqual({
        kind: 'WrongDonorForFaultError',
        donorId: 'donor-video-2s',
        faultExperiment: 'F3',
      });
    });

    it('returns UnknownDonorError naming a recipe donor that is a sample or unknown', () => {
      const donor = donorTemplate('donor-video-2s');
      for (const id of ['sample-confidential-board', 'no-such-donor']) {
        expect(graftGhostStream(videoRecipe({ donorId: id }), donor)).toEqual({
          kind: 'UnknownDonorError',
          donorId: id,
        });
      }
    });

    it('re-checks donor hashes at graft time and names the file', () => {
      const donor = donorTemplate('donor-video-2s');
      const tampered = donor.segments.map((s) => s.slice());
      tampered[1]![tampered[1]!.length - 1]! ^= 0xff; // last byte is inside the mdat payload
      expect(graftGhostStream(videoRecipe(), { ...donor, segments: tampered })).toEqual({
        kind: 'DonorIntegrityError',
        file: 's2.m4s',
      });

      const init = donor.initBytes.slice();
      init[init.length - 1]! ^= 0x01;
      expect(graftGhostStream(videoRecipe(), { ...donor, initBytes: init })).toEqual({
        kind: 'DonorIntegrityError',
        file: 'init.mp4',
      });

      expect(graftGhostStream(videoRecipe(), { ...donor, segments: donor.segments.slice(0, 3) })).toEqual({
        kind: 'DonorIntegrityError',
        file: 's4.m4s',
      });
    });

    it('returns RecipeDonorMismatchError when recipe tracks do not fit the donor', () => {
      const donor = donorTemplate('donor-av-beat');
      const missingAudio = avRecipe(0n, { tracks: [avRecipe().tracks[0]!] });
      expect(graftGhostStream(missingAudio, donor)).toMatchObject({
        kind: 'RecipeDonorMismatchError',
        trackId: 2,
      });
      const extra = videoRecipe({
        tracks: [{ trackId: 9, timescale: 90000, tickBoundaries: [0n, 1n, 2n, 3n] }],
      });
      expect(graftGhostStream(extra, donorTemplate('donor-video-2s'))).toMatchObject({
        kind: 'RecipeDonorMismatchError',
        trackId: 9,
      });
    });

    it('returns a RangeError instead of throwing when a tick exceeds 2^64 - 1', () => {
      const recipe = videoRecipe({
        tracks: [{ trackId: 1, timescale: 1000, tickBoundaries: [0n, 1n << 63n, 1n << 64n, 3n] }],
      });
      expect(graftGhostStream(recipe, donorTemplate('donor-video-2s'))).toMatchObject({
        kind: 'RangeError',
        trackId: 1,
      });
    });
  });
});

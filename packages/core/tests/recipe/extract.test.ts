import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildParsedCustomerStream,
  canonicalRecipeJson,
  extractRecipe,
  normalizeRecipe,
  publicTimingDisclosure,
  type ParsedCustomerStream,
  type RecipeError,
  type TimelineRecipe,
} from '../../src/recipe/index.js';
import { parsePlaylist, type ParsedPlaylist } from '../../src/hls/parse.js';
import { parseInitSegment, parseMediaSegment } from '../../src/isobmff/parse.js';
import type { ParsedInit, ParsedSegment } from '../../src/isobmff/types.js';
import { DONOR_ASSETS_DIR, getSampleFixture } from '../helpers/donors.js';

const SAMPLE_ID = 'sample-confidential-board';

function loadSample(
  transformPlaylist: (text: string) => string = (t) => t,
  transformSegment: (bytes: Uint8Array, index: number) => Uint8Array = (b) => b,
): { init: ParsedInit; playlist: ParsedPlaylist; segments: ParsedSegment[] } {
  const asset = getSampleFixture(SAMPLE_ID);
  const init = parseInitSegment(asset.initBytes);
  if ('kind' in init) throw new Error(`init parse failed: ${init.message}`);
  const text = readFileSync(join(DONOR_ASSETS_DIR, SAMPLE_ID, 'index.m3u8'), 'utf8');
  const playlist = parsePlaylist(transformPlaylist(text));
  if ('kind' in playlist) throw new Error(`playlist parse failed: ${playlist.message}`);
  const segments = asset.segments.map((bytes, i) => {
    const seg = parseMediaSegment(transformSegment(bytes, i), init);
    if ('kind' in seg) throw new Error(`segment ${i} parse failed: ${seg.message}`);
    return seg;
  });
  return { init, playlist, segments };
}

function sampleStream(...args: Parameters<typeof loadSample>): ParsedCustomerStream {
  const { init, playlist, segments } = loadSample(...args);
  const stream = buildParsedCustomerStream(init, playlist, segments);
  if ('kind' in stream) throw new Error(`unexpected RecipeError: ${stream.message}`);
  return stream;
}

const asRecipe = (v: TimelineRecipe | RecipeError): TimelineRecipe => {
  expect(v).not.toHaveProperty('kind');
  return v as TimelineRecipe;
};

const asError = (v: TimelineRecipe | RecipeError): RecipeError => {
  expect(v).toMatchObject({ kind: 'RecipeError' });
  return v as RecipeError;
};

const R = (num: bigint, den = 1n) => ({ num, den });

/** Hand-built single-track stream: `tfdts[i]` per segment, each 2 s at timescale 90000. */
const videoOnly = (tfdts: Array<bigint | null>): ParsedCustomerStream => ({
  tracks: [{ trackId: 1, timescale: 90000 }],
  segments: tfdts.map((tfdt) => ({
    extinf: R(2n),
    discontinuity: false,
    gap: false,
    tracks: [{ trackId: 1, tfdt, sampleDurationTotal: 180000n }],
  })),
});

describe('extractRecipe on sample-confidential-board (task 6.2)', () => {
  it('records the +112500 tick jump at timescale 90000 and baseShift 0', () => {
    const recipe = asRecipe(extractRecipe(sampleStream(), 'F1'));
    expect(recipe.schemaVersion).toBe(1);
    expect(recipe.faultExperiment).toBe('F1');
    expect(recipe.donorId).toBe('donor-video-2s');
    expect(recipe.baseShift).toEqual(R(0n));
    expect(recipe.f3).toBeUndefined();
    expect(recipe.tracks).toEqual([
      { trackId: 1, timescale: 90000, tickBoundaries: [0n, 292500n, 472500n, 652500n] },
    ]);
    expect(recipe.segments).toHaveLength(4);
    for (const seg of recipe.segments) {
      expect(seg).toEqual({
        extinf: R(2n),
        sampleDurationTotal: 180000n,
        discontinuity: false,
        gap: false,
      });
    }
    const t = recipe.tracks[0]?.tickBoundaries ?? [];
    expect((t[1] ?? 0n) - (t[0] ?? 0n) - 180000n).toBe(112500n);
  });

  it('returns a recipe that normalizeRecipe accepts unchanged', () => {
    const recipe = asRecipe(extractRecipe(sampleStream(), 'F1'));
    expect(normalizeRecipe(recipe)).toEqual(recipe);
  });

  it('is independent of mdat bytes, filenames, URIs, and unmodeled tags', () => {
    const baseline = canonicalRecipeJson(asRecipe(extractRecipe(sampleStream(), 'F1')));

    const cdn = 'https://cdn.customer.example/secret-board/';
    const rewritten = sampleStream(
      (text) =>
        text
          .replace('init.mp4', `${cdn}private-init.mp4`)
          .replace(/s(\d)\.m4s/g, `${cdn}board-$1.m4s?token=abc`)
          .replace('#EXT-X-ENDLIST', `#EXT-X-CUSTOMER-NOTE:${cdn}notes\n#EXT-X-ENDLIST`),
      (bytes) => {
        // Corrupt every byte of every mdat payload; timing boxes are untouched.
        const copy = bytes.slice();
        const probe = parseMediaSegment(bytes, parseInitSegment(getSampleFixture(SAMPLE_ID).initBytes) as ParsedInit);
        if ('kind' in probe) throw new Error('probe parse failed');
        for (const r of probe.mdatRanges) {
          for (let i = r.start; i < r.end; i++) copy[i] = (copy[i] ?? 0) ^ 0xa5;
        }
        return copy;
      },
    );
    const recipe = asRecipe(extractRecipe(rewritten, 'F1'));
    const json = canonicalRecipeJson(recipe);
    expect(json).toBe(baseline);
    expect(json).not.toContain('cdn.customer');
    expect(json).not.toContain('m4s');
    expect(json).not.toContain('init.mp4');
    const disclosureText = JSON.stringify(publicTimingDisclosure(recipe));
    expect(disclosureText).not.toContain('cdn.customer');
    expect(disclosureText).not.toContain('m4s');
  });

  it('carries no string from the input playlist URIs', () => {
    const { init, playlist, segments } = loadSample();
    const stream = buildParsedCustomerStream(init, playlist, segments);
    const text = JSON.stringify(stream, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    for (const seg of playlist.segments) expect(text).not.toContain(seg.uri);
    expect(text).not.toContain(playlist.mapUri ?? 'init.mp4');
  });

  it('copies discontinuity and gap flags from the playlist tags', () => {
    const recipe = asRecipe(
      extractRecipe(
        sampleStream((t) => t.replace('#EXTINF:2.000,\ns2.m4s', '#EXT-X-DISCONTINUITY\n#EXT-X-GAP\n#EXTINF:2.000,\ns2.m4s')),
        'F2',
      ),
    );
    expect(recipe.segments.map((s) => [s.discontinuity, s.gap])).toEqual([
      [false, false],
      [true, true],
      [false, false],
      [false, false],
    ]);
  });
});

describe('extractRecipe errors (task 6.2)', () => {
  it('names the missing tfdt when a segment file is absent', () => {
    const { init, playlist, segments } = loadSample();
    const stream = buildParsedCustomerStream(init, playlist, [segments[0] ?? null, null, ...segments.slice(2)]);
    expect(stream).not.toHaveProperty('kind');
    const err = asError(extractRecipe(stream as ParsedCustomerStream, 'F1'));
    expect(err.field).toBe('segments[1].tracks[trackId=1].tfdt');
    expect(err.message).toContain('tfdt');
  });

  it('names the missing EXTINF', () => {
    const stream = videoOnly([0n, 180000n]);
    const broken: ParsedCustomerStream = {
      ...stream,
      segments: stream.segments.map((s, i) => (i === 1 ? { ...s, extinf: null } : s)),
    };
    const err = asError(extractRecipe(broken, 'F4'));
    expect(err.field).toBe('segments[1].extinf');
    expect(err.message).toContain('EXTINF');
  });

  it('rejects an unknown fault experiment, an empty stream, and a bad timescale', () => {
    expect(asError(extractRecipe(videoOnly([0n]), 'F9')).field).toBe('faultExperiment');
    expect(asError(extractRecipe({ tracks: [], segments: [] }, 'F1')).field).toBe('tracks');
    expect(asError(extractRecipe({ tracks: [{ trackId: 1, timescale: 90000 }], segments: [] }, 'F1')).field).toBe(
      'segments',
    );
    const bad: ParsedCustomerStream = { ...videoOnly([0n]), tracks: [{ trackId: 1, timescale: 0 }] };
    expect(asError(extractRecipe(bad, 'F1')).field).toBe('tracks[0].timescale');
  });

  it('rejects F3 without two distinct tracks', () => {
    expect(asError(extractRecipe(videoOnly([0n, 180000n]), 'F3')).field).toBe('f3Tracks');
  });

  it('rejects a parsed-segment count that differs from the playlist', () => {
    const { init, playlist, segments } = loadSample();
    const result = buildParsedCustomerStream(init, playlist, segments.slice(1));
    expect(asError(result as RecipeError).field).toBe('segments');
  });
});

describe('baseShift (task 6.2)', () => {
  it('is 0 when no output tick would be negative', () => {
    const recipe = asRecipe(extractRecipe(videoOnly([0n, 180000n, 360000n]), 'F1'));
    expect(recipe.baseShift).toEqual(R(0n));
  });

  it('records the Timeline_Arithmetic minimum when a later tick falls below the origin', () => {
    // Origin = 1 s (first tick). The second tick, 0 s, is 1 s below it, so baseShift = 1 s.
    const recipe = asRecipe(extractRecipe(videoOnly([90000n, 0n]), 'F1'));
    expect(recipe.baseShift).toEqual(R(1n));
    expect(recipe.tracks[0]?.tickBoundaries).toEqual([90000n, 0n]);
  });
});

describe('F3 extraction (task 6.2)', () => {
  // Video 90000 Hz and audio 48000 Hz, 2 s segments. AV_Delta_k = 1/20 + k/100 seconds.
  const f3Stream = (): ParsedCustomerStream => ({
    tracks: [
      { trackId: 1, timescale: 90000 },
      { trackId: 2, timescale: 48000 },
    ],
    segments: [0n, 1n, 2n, 3n].map((k) => ({
      extinf: R(2n),
      discontinuity: false,
      gap: false,
      tracks: [
        { trackId: 1, tfdt: k * 180000n, sampleDurationTotal: 180000n },
        { trackId: 2, tfdt: k * 96000n + 2400n + 480n * k, sampleDurationTotal: 96000n },
      ],
    })),
  });

  it('extracts offset and drift, stores the audio track without its skew, and uses donor-av-beat', () => {
    const recipe = asRecipe(extractRecipe(f3Stream(), 'F3'));
    expect(recipe.donorId).toBe('donor-av-beat');
    expect(recipe.f3).toEqual({ offset: R(1n, 20n), drift: R(1n, 100n) });
    expect(recipe.baseShift).toEqual(R(0n));
    expect(recipe.tracks[0]?.tickBoundaries).toEqual([0n, 180000n, 360000n, 540000n]);
    expect(recipe.tracks[1]?.tickBoundaries).toEqual([0n, 96000n, 192000n, 288000n]);
    // sampleDurationTotal comes from the video track.
    expect(recipe.segments.every((s) => s.sampleDurationTotal === 180000n)).toBe(true);
  });

  it('honours explicit f3Tracks and omits f3 for other faults', () => {
    const swapped = asRecipe(
      extractRecipe(f3Stream(), 'F3', { f3Tracks: { videoTrackId: 2, audioTrackId: 1 } }),
    );
    expect(swapped.f3?.offset).toEqual(R(-1n, 20n));
    expect(asRecipe(extractRecipe(f3Stream(), 'F1')).f3).toBeUndefined();
  });
});

describe('publicTimingDisclosure (task 6.2)', () => {
  it('lists baseShift and every timing value of a recipe', () => {
    const recipe = asRecipe(extractRecipe(videoOnly([90000n, 0n]), 'F1'));
    const d = publicTimingDisclosure(recipe);
    expect(d.schemaVersion).toBe(1);
    const byField = new Map(d.items.map((i) => [i.field, i.value]));
    expect(byField.get('baseShift')).toBe('1/1');
    expect(byField.get('tracks[trackId=1].timescale')).toBe('90000');
    expect(byField.get('tracks[trackId=1].tickBoundaries[0]')).toBe('90000');
    expect(byField.get('tracks[trackId=1].tickBoundaries[1]')).toBe('0');
    expect(byField.get('segments[1].extinf')).toBe('2/1');
    expect(byField.get('segments[1].sampleDurationTotal')).toBe('180000');
    expect(byField.get('segments[1].discontinuity')).toBe('false');
    expect(byField.get('segments[1].gap')).toBe('false');
    // baseShift + timescale + 2 ticks + 2 segments x 4 fields
    expect(d.items).toHaveLength(1 + 1 + 2 + 8);
    expect(new Set(d.items.map((i) => i.field)).size).toBe(d.items.length);
  });

  it('includes f3 offset and drift, reduced', () => {
    const d = publicTimingDisclosure(asRecipe(extractRecipe(
      {
        tracks: [
          { trackId: 1, timescale: 90000 },
          { trackId: 2, timescale: 48000 },
        ],
        segments: [0n, 1n].map((k) => ({
          extinf: R(2n),
          discontinuity: false,
          gap: false,
          tracks: [
            { trackId: 1, tfdt: k * 180000n, sampleDurationTotal: 180000n },
            { trackId: 2, tfdt: k * 96000n + 2400n + 480n * k, sampleDurationTotal: 96000n },
          ],
        })),
      },
      'F3',
    )));
    const byField = new Map(d.items.map((i) => [i.field, i.value]));
    expect(byField.get('f3.offset')).toBe('1/20');
    expect(byField.get('f3.drift')).toBe('1/100');
  });

  it('is deterministic', () => {
    const recipe = asRecipe(extractRecipe(sampleStream(), 'F1'));
    expect(publicTimingDisclosure(recipe)).toEqual(publicTimingDisclosure(recipe));
  });
});

import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../../src/donor/index.js';
import { isTypedError } from '../../src/errors.js';
import { graftGhostStream } from '../../src/graft.js';
import type { GhostStreamOutput } from '../../src/graft.js';
import { sha256Hex } from '../../src/hash/sha256.js';
import {
  extractMdatPayloads,
  isParseError,
  parseInitSegment,
  parseMediaSegment,
} from '../../src/isobmff/index.js';
import { analyzeBounds, buildF4PresetRecipe, buildF4Recipe } from '../../src/presets/f4.js';
import { buildF5AbsorbedJumpRecipe, buildF5BoundaryRecipe } from '../../src/presets/f5.js';
import { normalizeRecipe } from '../../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;
const R = (num: bigint, den = 1n) => ({ num, den });

function donor(): DonorTemplate {
  const asset = getDonorFixture('donor-video-2s');
  const t = loadDonorTemplate(manifest, 'donor-video-2s', asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

function graft(recipe: Parameters<typeof graftGhostStream>[0]): GhostStreamOutput {
  const out = graftGhostStream(recipe, donor());
  if (isTypedError(out)) throw new Error(`graft failed: ${JSON.stringify(out)}`);
  return out;
}

/** Parse the written bytes (not the timing summary) so the assertions look at the real container. */
function parsedSegments(out: GhostStreamOutput) {
  const init = parseInitSegment(out.initSegment);
  if (isParseError(init)) throw new Error('init parse failed');
  return out.mediaSegments.map((bytes) => {
    const parsed = parseMediaSegment(bytes!, init);
    if (isParseError(parsed)) throw new Error(`segment parse failed: ${parsed.message}`);
    return { parsed, bytes: bytes! };
  });
}

const tfdts = (out: GhostStreamOutput) =>
  parsedSegments(out).map(({ parsed }) => parsed.moofs[0]!.trafs[0]!.tfdt.baseMediaDecodeTime);

const mediaDurations = (out: GhostStreamOutput) =>
  parsedSegments(out).map(({ parsed }) =>
    parsed.moofs[0]!.trafs[0]!.truns.flatMap((r) => r.samples).reduce((a, s) => a + s.duration, 0n),
  );

function expectDonorMdat(out: GhostStreamOutput): void {
  const entry = manifest.donors['donor-video-2s']!;
  const segs = parsedSegments(out);
  expect(segs).toHaveLength(entry.segments.length);
  segs.forEach(({ parsed, bytes }, i) => {
    const payloads = extractMdatPayloads(parsed, bytes);
    expect(payloads).toHaveLength(1);
    expect(sha256Hex(payloads[0]!)).toBe(entry.segments[i]!.mdatSha256);
  });
}

describe('F4 preset and analyzeBounds', () => {
  it('sets EXTINF and trun duration sums independently (Req 11.1)', () => {
    const recipe = buildF4Recipe([R(5n, 2n), R(2n), R(3n), R(2n)], [2000n, 3500n, 1500n, 2000n]);
    expect(recipe.faultExperiment).toBe('F4');
    expect(recipe.donorId).toBe('donor-video-2s');
    expect(recipe.segments.map((s) => s.extinf)).toEqual([R(5n, 2n), R(2n), R(3n), R(2n)]);
    expect(recipe.segments.map((s) => s.sampleDurationTotal)).toEqual([2000n, 3500n, 1500n, 2000n]);
    expect(recipe.segments.every((s) => !s.discontinuity && !s.gap)).toBe(true);

    const out = graft(recipe);
    expect(mediaDurations(out)).toEqual([2000n, 3500n, 1500n, 2000n]);
    expect(out.playlist.segments.map((s) => s.extinf)).toEqual([R(5n, 2n), R(2n), R(3n), R(2n)]);
    // The media timeline stays continuous: tfdt is the cumulative media duration.
    expect(tfdts(out)).toEqual([0n, 2000n, 5500n, 7000n]);
    expectDonorMdat(out);
  });

  it('reports diverging cumulative playlist and media bounds, tagged structural (Req 11.2)', () => {
    const out = graft(buildF4PresetRecipe());
    const bounds = analyzeBounds(out);
    expect(bounds.evidenceLayer).toBe('structural');
    expect(bounds.playlistBounds).toEqual([R(2n), R(4n), R(6n), R(8n)]);
    expect(bounds.mediaBounds).toEqual([R(2n), R(5n), R(7n), R(9n)]);
    expect(bounds.playlistBounds).not.toEqual(bounds.mediaBounds);
    expectDonorMdat(out);
  });

  it('reports equal bounds when no override is given', () => {
    const bounds = analyzeBounds(graft(buildF4Recipe()));
    expect(bounds.playlistBounds).toEqual(bounds.mediaBounds);
    expect(bounds.mediaBounds).toEqual([R(2n), R(4n), R(6n), R(8n)]);
  });

  it('keeps a fractional EXTINF exact and uses lowest terms for media bounds', () => {
    const out = graft(buildF4Recipe([R(1n, 3n)], [1500n]));
    const bounds = analyzeBounds(out);
    expect(bounds.playlistBounds[0]).toEqual(R(1n, 3n));
    expect(bounds.mediaBounds[0]).toEqual(R(3n, 2n));
  });

  it('rejects overrides that cannot form a valid recipe', () => {
    expect(() => buildF4Recipe([], [0n])).toThrow(RangeError);
    expect(() => buildF4Recipe([], [-1n])).toThrow(RangeError);
    expect(() => buildF4Recipe([R(0n)], [])).toThrow(RangeError);
    expect(() => buildF4Recipe([], [1n, 1n, 1n, 1n, 1n])).toThrow(RangeError);
  });

  it('builds a recipe that survives normalizeRecipe unchanged', () => {
    const recipe = buildF4PresetRecipe();
    expect(normalizeRecipe(recipe)).toEqual(recipe);
  });
});

describe('F5 presets', () => {
  it('absorbed jump: tfdt 0, 32, 34, 36 s with no discontinuity tag (Req 12.1)', () => {
    const recipe = buildF5AbsorbedJumpRecipe();
    expect(recipe.faultExperiment).toBe('F5');
    expect(recipe.donorId).toBe('donor-video-2s');
    const out = graft(recipe);
    expect(tfdts(out)).toEqual([0n, 32000n, 34000n, 36000n]);
    expect(mediaDurations(out)).toEqual([2000n, 2000n, 2000n, 2000n]);
    expect(out.playlist.segments.some((s) => s.discontinuity || s.gap)).toBe(false);
    expect(out.playlistText).not.toContain('DISCONTINUITY');
    expect(out.playlistText).not.toContain('EXT-X-GAP');
    expectDonorMdat(out);
  });

  it('boundary: tfdt 0, 4, 6, 8 s, a +2.00 s jump equal to the segment duration (Req 12.2)', () => {
    const recipe = buildF5BoundaryRecipe();
    expect(recipe.faultExperiment).toBe('F5');
    const out = graft(recipe);
    expect(tfdts(out)).toEqual([0n, 4000n, 6000n, 8000n]);
    // Jump over a contiguous timeline (0, 2, 4, 6 s) at segment 2 equals the 2.00 s segment duration.
    const jump = tfdts(out)[1]! - mediaDurations(out)[0]!;
    expect(jump).toBe(2000n);
    expect(out.playlistText).not.toContain('DISCONTINUITY');
    expectDonorMdat(out);
  });

  it('is deterministic and survives normalizeRecipe unchanged', () => {
    for (const build of [buildF5AbsorbedJumpRecipe, buildF5BoundaryRecipe]) {
      expect(normalizeRecipe(build())).toEqual(build());
      const a = graft(build());
      const b = graft(build());
      expect(a.playlistText).toBe(b.playlistText);
      expect(a.mediaSegments.map((m) => sha256Hex(m!))).toEqual(b.mediaSegments.map((m) => sha256Hex(m!)));
    }
  });
});

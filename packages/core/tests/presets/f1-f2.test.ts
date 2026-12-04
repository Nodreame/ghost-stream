import { describe, expect, it } from 'vitest';
import { loadDonorTemplate } from '../../src/donor/index.js';
import type { DonorManifest, DonorTemplate } from '../../src/donor/index.js';
import { isTypedError } from '../../src/errors.js';
import { graftGhostStream } from '../../src/graft.js';
import type { GhostStreamOutput } from '../../src/graft.js';
import { analyzeF1Hole, buildF1Recipe } from '../../src/presets/f1.js';
import { buildF2CounterExampleRecipe, buildF2Recipe } from '../../src/presets/f2.js';
import { normalizeRecipe } from '../../src/recipe/index.js';
import { getDonorFixture, loadDonorFixtures } from '../helpers/donors.js';

const manifest = loadDonorFixtures().manifest as unknown as DonorManifest;

function donorTemplate(id: string): DonorTemplate {
  const asset = getDonorFixture(id);
  const t = loadDonorTemplate(manifest, id, asset.initBytes, asset.segments);
  if (isTypedError(t)) throw new Error(`fixture donor failed to load: ${JSON.stringify(t)}`);
  return t;
}

function graft(recipe: Parameters<typeof graftGhostStream>[0]): GhostStreamOutput {
  const out = graftGhostStream(recipe, donorTemplate('donor-video-2s'));
  if (isTypedError(out)) throw new Error(`graft failed: ${JSON.stringify(out)}`);
  return out;
}

describe('F1 preset', () => {
  it('builds a valid recipe with no discontinuity and no gap', () => {
    const recipe = buildF1Recipe();
    expect(normalizeRecipe(recipe)).toEqual(recipe);
    expect(recipe.faultExperiment).toBe('F1');
    expect(recipe.donorId).toBe('donor-video-2s');
    expect(recipe.segments.every((s) => !s.discontinuity && !s.gap)).toBe(true);
  });

  it('grafts to tfdt starts 0, 3.25, 5.25, 7.25 s and a playlist without EXT-X-DISCONTINUITY', () => {
    const out = graft(buildF1Recipe());
    const t = out.trackTimings[0]!;
    expect(t.donorTimescale).toBe(1000);
    expect(t.tfdtTicks).toEqual([0n, 3250n, 5250n, 7250n]);
    expect(out.playlistText).not.toContain('#EXT-X-DISCONTINUITY');
    expect(out.mediaSegments.every((s) => s !== null)).toBe(true);
    expect(out.playlist.segments.map((s) => s.extinf)).toEqual(Array(4).fill({ num: 2n, den: 1n }));
  });

  it('reports the [2.00, 3.25) hole of 1.25 s tagged structural', () => {
    const hole = analyzeF1Hole(graft(buildF1Recipe()));
    expect(hole).toEqual({
      start: { num: 2n, den: 1n },
      end: { num: 13n, den: 4n },
      duration: { num: 5n, den: 4n },
      segmentIndex: 1,
      evidenceLayer: 'structural',
    });
  });

  it('reports no hole for a continuous timeline', () => {
    expect(analyzeF1Hole(graft(buildF2Recipe(0)))).toBeNull();
  });
});

describe('F2 preset', () => {
  it.each([0, 1, 2, 3])('phantom gap at segment %i: GAP tag present and file present', (idx) => {
    const out = graft(buildF2Recipe(idx));
    expect(out.playlist.segments.map((s) => s.gap)).toEqual([0, 1, 2, 3].map((i) => i === idx));
    expect(out.playlistText.match(/#EXT-X-GAP/g)).toHaveLength(1);
    const lines = out.playlistText.split('\n');
    const gapLine = lines.indexOf('#EXT-X-GAP');
    expect(lines[gapLine + 1]).toBe('#EXTINF:2.000,');
    expect(lines[gapLine + 2]).toBe(out.segmentFileNames[idx]);
    expect(out.mediaSegments[idx]).not.toBeNull();
    expect(out.mediaSegments.every((s) => s !== null)).toBe(true);
    expect(out.trackTimings[0]!.tfdtTicks).toEqual([0n, 2000n, 4000n, 6000n]);
  });

  it.each([0, 1, 2, 3])('counter-example at segment %i: no GAP tag, file omitted, URI still listed', (idx) => {
    const out = graft(buildF2CounterExampleRecipe(idx));
    expect(out.playlistText).not.toContain('#EXT-X-GAP');
    expect(out.playlist.segments.every((s) => !s.gap)).toBe(true);
    expect(out.mediaSegments.map((s) => s === null)).toEqual([0, 1, 2, 3].map((i) => i === idx));
    expect(out.playlistText).toContain(out.segmentFileNames[idx]!);
    expect(out.playlist.segments[idx]!.uri).toBe(out.segmentFileNames[idx]);
    expect(out.trackTimings[0]!.tfdtTicks).toEqual([0n, 2000n, 4000n, 6000n]);
  });

  it('builds valid recipes and rejects an out-of-range target index', () => {
    expect(normalizeRecipe(buildF2Recipe(1))).toEqual(buildF2Recipe(1));
    expect(normalizeRecipe(buildF2CounterExampleRecipe(1))).toEqual(buildF2CounterExampleRecipe(1));
    for (const bad of [-1, 4, 1.5, Number.NaN]) {
      expect(() => buildF2Recipe(bad)).toThrow(RangeError);
      expect(() => buildF2CounterExampleRecipe(bad)).toThrow(RangeError);
    }
  });

  it('phantom and counter-example differ only in the targeted segment', () => {
    const a = buildF2Recipe(2);
    const b = buildF2CounterExampleRecipe(2);
    expect(a.segments[2]).not.toEqual(b.segments[2]);
    expect(a.segments.filter((_, i) => i !== 2)).toEqual(b.segments.filter((_, i) => i !== 2));
    expect(a.tracks).toEqual(b.tracks);
  });
});
